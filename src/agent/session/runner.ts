import { randomInt, randomUUID } from "node:crypto";
import type { AgentEvent, AgentJob, TelegramMessage } from "../../shared/types.ts";
import type { AgentTokenUsage } from "../../shared/usage.ts";
import type { AgentProvider } from "../agent-run.ts";
import { stageAttachments } from "../attachments.ts";
import type { BridgeClient } from "../bridge.ts";
import type { AgentConfig } from "../config.ts";
import { OperatorStandards } from "../operator-standards.ts";
import {
  executeJobWithFallback,
  ProviderLimitCooldown,
  type ProviderRunner,
  providerLabel,
} from "../provider-runner.ts";
import { responseOptions } from "../router/message-options.ts";
import { failureMessage } from "../router/presentation.ts";
import type { StateDatabase } from "../state/database.ts";
import type { SessionLogKind } from "../state/session-log.ts";
import type { Telegram } from "../telegram.ts";
import { LiveStatus } from "./live-status.ts";
import type { ApprovalTarget } from "./socket.ts";
import { SteerDelivery } from "./steer-delivery.ts";

export const missingReplyNotice =
  "Не получилось ответить: сессия завершилась, не отправив сообщение. Повторите запрос или ответьте на это сообщение, чтобы продолжить.";

export type JobRunnerOptions = {
  config: AgentConfig;
  state: StateDatabase;
  bridge: BridgeClient;
  telegram: Telegram;
  runners: Record<AgentProvider, ProviderRunner>;
};

export class JobRunner {
  readonly #leaseOwner = randomInt(1, 2 ** 48);
  readonly #live = new Map<number, LiveStatus>();
  readonly #sessions = new Map<string, number>();
  readonly #active = new Set<Promise<void>>();
  readonly #cooldown = new ProviderLimitCooldown();
  readonly #standards: OperatorStandards;
  #claiming = true;
  #wake: (() => void) | null = null;

  constructor(private readonly options: JobRunnerOptions) {
    this.#standards = new OperatorStandards(
      options.config.operatorStandardsUrl,
      options.config.privateContextPath,
    );
  }

  async reportT3(jobId: number, status: string): Promise<void> {
    const label = new Map([
      ["queued", "В очереди"],
      ["preparing", "Подготовка"],
      ["starting", "Запуск"],
      ["running", "Выполняется"],
      ["waiting", "Ожидает ввода"],
      ["completed", "Завершено"],
      ["failed", "Ошибка"],
      ["cancelled", "Отменено"],
      ["interrupted", "Прервано"],
      ["rolled_back", "Изменения отменены"],
      ["idle", "Нет активной задачи"],
    ]).get(status);
    if (label) await this.#live.get(jobId)?.report({ kind: "tool", text: `T3 · ${label}` });
  }

  jobForToken(token: string): number | null {
    return this.#sessions.get(token) ?? null;
  }

  approvalTarget(jobId: number): ApprovalTarget {
    const address = this.options.state.jobAddress(jobId);
    return {
      chatId: address.chatId,
      replyTo: address.messageId,
      messageThreadId: address.threadId,
    };
  }

  recordSent(jobId: number, message: TelegramMessage, text: string): void {
    this.options.state.recordReply(jobId, message.chat.id, text);
  }

  markSilent(jobId: number): void {
    this.options.state.markSilent(jobId);
    this.options.state.appendSessionLog({
      jobId,
      threadId: null,
      provider: null,
      kind: "silent",
      text: "",
      raw: null,
    });
  }

  wake(): void {
    this.#wake?.();
  }

  stopClaiming(): void {
    this.#claiming = false;
    this.wake();
  }

  async run(): Promise<void> {
    const { config, state } = this.options;
    while (this.#claiming) {
      if (this.#active.size >= config.maxConcurrentJobs) {
        await Promise.race(this.#active);
        continue;
      }
      const job = state.claimNext(this.#leaseOwner, config.contextMessages);
      if (job) {
        const task: Promise<void> = this.#process(job).finally(() => this.#active.delete(task));
        this.#active.add(task);
        continue;
      }
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        setTimeout(resolve, config.pollIntervalMs);
      });
    }
    await Promise.allSettled(this.#active);
  }

  async #process(job: AgentJob): Promise<void> {
    const { config, state, bridge, telegram, runners } = this.options;
    const token = randomUUID();
    const guest = job.guestQueryId !== undefined;
    if (!guest) this.#sessions.set(token, job.id);
    const cancellation = new AbortController();
    let staged: Awaited<ReturnType<typeof stageAttachments>> | null = null;
    let usage: AgentTokenUsage | null = null;
    let threadId: string | null = null;
    let provider: AgentProvider | null = null;
    const record = (kind: SessionLogKind, text: string, raw: unknown): void =>
      state.appendSessionLog({ jobId: job.id, threadId, provider, kind, text, raw });
    const status = new LiveStatus(bridge, state, job);
    this.#live.set(job.id, status);
    const observe = async (event: AgentEvent): Promise<void> => {
      if (event.kind !== "reasoning") {
        record(
          event.kind,
          event.text,
          event.toolCallId ? { tool_call_id: event.toolCallId } : null,
        );
      }
      await status.report(event);
    };
    const steers = new SteerDelivery(state, bridge, telegram, job, cancellation.signal, record);
    const monitor = this.#monitor(job.id, status, cancellation);
    try {
      await status.start();
      if (!guest) staged = await stageAttachments(bridge, job);
      const executed = await executeJobWithFallback({
        config,
        job,
        stagedAttachments: staged?.files ?? [],
        operatorStandards: await this.#standards.current(),
        signal: cancellation.signal,
        environment: guest
          ? {}
          : {
              LOYLEX_SESSION_TOKEN: token,
              LOYLEX_ROUTER_SOCKET: config.routerSocketPath,
            },
        cooldown: this.#cooldown,
        runners,
        isCancelled: async () => cancellation.signal.aborted || state.isJobCancelled(job.id),
        loadFallbackContext: async () => state.fallbackContext(job.id, config.contextMessages),
        onEvent: observe,
        onUsage: async (observedUsage, observedThreadId) => {
          usage = observedUsage;
          threadId = observedThreadId;
          state.recordUsage(job.id, observedUsage, observedThreadId);
        },
        onReady: (control) => steers.attach(control),
        onPrompt: (attemptProvider, prompt, resumeThreadId) => {
          provider = attemptProvider;
          state.appendSessionLog({
            jobId: job.id,
            threadId: resumeThreadId,
            provider,
            kind: "prompt",
            text: prompt,
            raw: null,
          });
        },
        onThreadId: (observedThreadId) => {
          threadId = observedThreadId;
        },
        onFallback: (notice) => {
          console.error(
            JSON.stringify({ level: "warn", jobId: job.id, event: "provider_fallback", ...notice }),
          );
          return observe({
            kind: "status",
            text: `${providerLabel(notice.from)} недоступен — переключаюсь на ${providerLabel(notice.to)}`,
          });
        },
      });
      await steers.settle();
      threadId = executed.result.threadId;
      record("final", executed.result.answer, null);
      usage = executed.usage ?? executed.result.usage ?? usage;
      if (cancellation.signal.aborted) return;
      if (guest) {
        await status.reply(executed.result.answer);
        state.recordReply(job.id, job.chatId, executed.result.answer);
        record("sent", executed.result.answer, null);
      } else if (!state.jobReplied(job.id)) await this.#notify(job, status, missingReplyNotice);
      state.complete(job.id, this.#leaseOwner, threadId, usage);
      await status.finish();
    } catch (error) {
      if (cancellation.signal.aborted || state.isJobCancelled(job.id)) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ level: "error", jobId: job.id, message }));
      record("failure", message, null);
      await this.#notify(job, status, failureMessage(message));
      state.fail(job.id, this.#leaseOwner, message, usage, threadId);
      await status.finish();
    } finally {
      this.#live.delete(job.id);
      this.#sessions.delete(token);
      cancellation.abort();
      await monitor;
      await staged?.cleanup();
      if (state.isJobCancelled(job.id)) await status.finish();
      await steers.notifyUndelivered();
    }
  }

  async #notify(job: AgentJob, status: LiveStatus, markdown: string): Promise<void> {
    try {
      if (job.guestQueryId !== undefined) await status.reply(markdown);
      else
        await this.options.telegram
          .forJob(job.id)
          .sendRich(
            job.chatId,
            markdown,
            responseOptions(job.chatType, job.messageId, job.messageThreadId),
          );
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "warn",
          jobId: job.id,
          event: "notice_unavailable",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  async #monitor(jobId: number, status: LiveStatus, cancellation: AbortController): Promise<void> {
    const { config, state } = this.options;
    let nextHeartbeatAt = Date.now() + config.heartbeatIntervalMs;
    let renewing = false;
    while (!cancellation.signal.aborted) {
      if (state.isJobCancelled(jobId)) {
        cancellation.abort();
        return;
      }
      if (Date.now() >= nextHeartbeatAt) {
        if (!state.heartbeat(jobId, this.#leaseOwner)) {
          cancellation.abort();
          return;
        }
        if (!renewing) {
          renewing = true;
          void status.renew().finally(() => {
            renewing = false;
          });
        }
        nextHeartbeatAt += config.heartbeatIntervalMs;
      }
      await Promise.race([
        Bun.sleep(500),
        new Promise((resolve) => cancellation.signal.addEventListener("abort", resolve)),
      ]);
    }
  }
}
