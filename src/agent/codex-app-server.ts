import { visibleTerminalCommand } from "../shared/terminal-command.ts";
import type { AgentEvent } from "../shared/types.ts";
import { type AgentTokenUsage, isAgentTokenUsage } from "../shared/usage.ts";
import {
  AgentCancelledError,
  type AgentRun,
  type AgentRunResult,
  AgentUnavailableError,
} from "./agent-run.ts";
import {
  isCodexUnavailableError,
  isCodexUnavailableMessage,
  isThreadStoreConflict,
  waitForThreadWriter,
} from "./codex.ts";
import { CodexSessionExtensions } from "./codex-session.ts";
import type { AgentConfig } from "./config.ts";
import { type ToolItem, toolActivity } from "./tool-activity.ts";

type RpcMessage = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
};
type TurnError = { message: string; codexErrorInfo?: unknown };
type Turn = { id: string; status: string; error?: TurnError | null };
type CodexProvider = "codex" | "codex-fallback";

// A private stdio server per job: no daemon, listening socket, or cross-job turn selection.
async function runCodexAppServerAttempt(
  config: AgentConfig,
  provider: CodexProvider,
  codexHome: string,
  {
    guest,
    instructions,
    prompt,
    resumeThreadId,
    signal,
    environment,
    onEvent,
    onUsage,
    onReady,
  }: AgentRun,
): Promise<AgentRunResult> {
  if (signal.aborted) throw new AgentCancelledError();
  const child = Bun.spawn(
    [
      config.codexBinary,
      "app-server",
      "--listen",
      "stdio://",
      "-c",
      "check_for_update_on_startup=false",
      "-c",
      `model_reasoning_effort=${config.reasoningEffort}`,
      "-c",
      `service_tier=${config.serviceTier}`,
    ],
    {
      cwd: config.repositoryPath,
      env: {
        ...process.env,
        ...environment,
        CODEX_HOME: codexHome,
        LOYLEX_MEMORY_PATH: config.memoryPath,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let stderr = "";
  const stderrReader = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) stderr = (stderr + decoder.decode(chunk)).slice(-4_000);
  })();
  const pending = new Map<
    number,
    { resolve(value: Record<string, unknown>): void; reject(error: Error): void }
  >();
  let sequence = 0;
  let threadId = resumeThreadId ?? "";
  let turnId = "";
  let completed = false;
  let answer = "";
  let pendingMessage = "";
  let usage: AgentTokenUsage | undefined;
  let baseline: AgentTokenUsage | undefined;
  const tools = new Set<string>();
  const extensions = new CodexSessionExtensions(codexHome);

  let resolveDone!: () => void;
  let rejectDone!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  // Failure can arrive during the handshake, before we start awaiting done.
  void done.catch(() => {});
  function write(value: unknown): void {
    child.stdin.write(`${JSON.stringify(value)}\n`);
    child.stdin.flush();
  }
  function request(method: string, params: unknown): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Codex ${method} timed out`));
      }, 30_000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
      try {
        write({ id, method, params });
      } catch (error) {
        pending.get(id)?.reject(error as Error);
        pending.delete(id);
      }
    });
  }
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  const terminate = (): void => {
    onReady(null);
    const error = new AgentCancelledError();
    if (threadId && turnId) {
      abortTimer = setTimeout(() => {
        rejectDone(error);
        child.kill("SIGTERM");
      }, 2_000);
      void request("turn/interrupt", { threadId, turnId })
        .catch(() => {})
        .finally(() => rejectDone(error));
    } else {
      rejectDone(error);
      child.kill("SIGTERM");
    }
  };
  signal.addEventListener("abort", terminate, { once: true });
  if (signal.aborted) terminate();
  async function emit(kind: AgentEvent["kind"], text: string, toolCallId?: string): Promise<void> {
    await onEvent({
      kind,
      text,
      ...(threadId ? { threadId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
    });
  }
  async function flushMessage(): Promise<void> {
    if (pendingMessage.trim()) await emit("commentary", pendingMessage);
    pendingMessage = "";
  }
  async function reportTool(item: ToolItem): Promise<void> {
    if (item.id && tools.has(item.id)) return;
    const types: Record<string, string> = {
      webSearch: "web_search_call",
      fileChange: "file_change",
      imageView: "image_view",
      imageGeneration: "image_generation_call",
    };
    const text = toolActivity({
      ...item,
      type: types[item.type ?? ""] ?? item.type ?? "",
    });
    if (!text) return;
    if (item.id) tools.add(item.id);
    await flushMessage();
    await emit("tool", text, item.id);
  }
  async function notification(message: RpcMessage): Promise<void> {
    const params = message.params ?? {};
    if (params.threadId && params.threadId !== threadId) return;
    if (message.method === "turn/started") turnId = (params.turn as Turn).id;
    if (message.method === "thread/tokenUsage/updated") {
      const tokenUsage = params.tokenUsage as { total?: unknown; last?: unknown };
      if (isAgentTokenUsage(tokenUsage.total) && isAgentTokenUsage(tokenUsage.last)) {
        if (!turnId || params.turnId !== turnId) {
          // Resume replays the previous turn's usage snapshot; it is a baseline, not new cost.
          baseline = { ...tokenUsage.total };
          return;
        }
        if (!baseline) {
          baseline = { ...tokenUsage.total };
          for (const key of Object.keys(baseline) as (keyof AgentTokenUsage)[]) {
            baseline[key] = Math.max(0, baseline[key] - tokenUsage.last[key]);
          }
        }
        usage = { ...tokenUsage.total };
        for (const key of Object.keys(usage) as (keyof AgentTokenUsage)[]) {
          usage[key] = Math.max(0, usage[key] - baseline[key]);
        }
        await onUsage(usage, threadId);
      }
    }
    const item = params.item as
      | (ToolItem & { phase?: string; summary?: string[]; content?: string[] })
      | undefined;
    if (item && message.method === "item/started") {
      if (item.type === "commandExecution") {
        await flushMessage();
        await emit(
          "command",
          visibleTerminalCommand(item.command ?? "terminal command").slice(0, 500),
        );
      } else await reportTool(item);
    }
    if (item && message.method === "item/completed") {
      if (item.type === "agentMessage") {
        await flushMessage();
        if (item.phase === "final_answer") answer = item.text ?? "";
        else pendingMessage = item.text ?? "";
      } else if (item.type === "commandExecution") {
        await emit("status", `Команда завершена с кодом ${item.exitCode ?? "unknown"}`);
      } else if (item.type === "reasoning") {
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join("\n");
        if (text.trim()) await emit("reasoning", text.slice(0, 1_500));
      } else await reportTool(item);
    }
    if (message.method === "turn/completed") {
      completed = true;
      onReady(null);
      const turn = params.turn as Turn;
      if (turn.status === "completed") {
        answer ||= pendingMessage;
        pendingMessage = "";
        resolveDone();
      } else if (turn.status === "interrupted") {
        rejectDone(new AgentCancelledError());
      } else {
        const message = turn.error?.message ?? "Codex turn failed";
        rejectDone(
          isCodexUnavailableError(turn.error, message)
            ? new AgentUnavailableError(provider, message)
            : new Error(message),
        );
      }
    }
    if (threadId && message.method?.startsWith("item/")) {
      try {
        for (const extension of await extensions.read(threadId))
          await reportTool(extension as ToolItem);
      } catch {
        // Optional journal extensions must not stop the active turn.
      }
    }
  }
  // Responses must not wait for notification callbacks: a callback can itself send steer.
  let notifications = Promise.resolve();
  const reader = (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const message = JSON.parse(line) as RpcMessage;
        if (message.id !== undefined && !message.method) {
          const call = pending.get(Number(message.id));
          pending.delete(Number(message.id));
          if (message.error) {
            const errMsg = message.error.message;
            call?.reject(
              isCodexUnavailableMessage(errMsg)
                ? new AgentUnavailableError(provider, errMsg)
                : new Error(errMsg),
            );
          } else call?.resolve(message.result ?? {});
        } else if (message.id !== undefined) {
          // Never invent approval or tool answers. Unsupported interactive requests fail closed.
          write({
            id: message.id,
            error: {
              code: -32601,
              message: "Interactive requests are unavailable in the Telegram worker",
            },
          });
        } else {
          notifications = notifications.then(() => notification(message));
          void notifications.catch(rejectDone);
        }
      }
    }
    await notifications;
  })();
  void reader.catch(rejectDone);
  void child.exited.then((code) => {
    const message = `Codex app-server exited with ${code}${stderr ? `: ${stderr}` : ""}`;
    const error = signal.aborted
      ? new AgentCancelledError()
      : isCodexUnavailableMessage(stderr)
        ? new AgentUnavailableError(provider, message)
        : new Error(message);
    for (const call of pending.values()) call.reject(error);
    pending.clear();
    rejectDone(error);
  });
  try {
    if (resumeThreadId) await extensions.skipExisting(resumeThreadId);
    await request("initialize", {
      clientInfo: { name: "loylex", version: "0.1.0" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    write({ method: "initialized" });
    const options = {
      model: config.model,
      serviceTier: config.serviceTier,
      cwd: config.repositoryPath,
      approvalPolicy: "never",
      sandbox: guest ? "read-only" : "danger-full-access",
      ...(guest
        ? {
            ephemeral: true,
            config: {
              features: {
                shell_tool: false,
                unified_exec: false,
                apps: false,
                plugins: false,
                computer_use: false,
                multi_agent: false,
              },
              mcp_servers: {},
              project_doc_max_bytes: 0,
            },
          }
        : {}),
      developerInstructions: instructions,
    };
    const thread = await request(resumeThreadId ? "thread/resume" : "thread/start", {
      ...options,
      ...(resumeThreadId ? { threadId: resumeThreadId, excludeTurns: true } : {}),
    });
    threadId = (thread.thread as { id: string }).id;
    if (!threadId) throw new Error("Codex did not provide a thread ID");
    const input = (text: string) => [{ type: "text", text, text_elements: [] }];
    const started = await request("turn/start", {
      threadId,
      input: input(prompt),
      effort: config.reasoningEffort,
    });
    turnId = (started.turn as Turn).id;
    await emit("status", "Начинаю работу");
    if (!completed)
      onReady({
        threadId,
        send: async (text, clientId) => {
          if (signal.aborted) throw new AgentCancelledError();
          if (completed) throw new Error("Codex turn has completed");
          await request("turn/steer", {
            threadId,
            expectedTurnId: turnId,
            clientUserMessageId: clientId,
            input: input(text),
          });
        },
      });
    await done;
    await notifications;
    if (signal.aborted) throw new AgentCancelledError();
    if (!answer.trim()) throw new Error("Codex completed without an answer");
    return { answer, threadId, ...(usage ? { usage } : {}) };
  } finally {
    onReady(null);
    signal.removeEventListener("abort", terminate);
    if (abortTimer !== undefined) clearTimeout(abortTimer);
    child.stdin.end();
    child.kill("SIGTERM");
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    await child.exited;
    clearTimeout(killTimer);
    await Promise.allSettled([reader, stderrReader]);
    for (const call of pending.values()) call.reject(new Error("Codex session closed"));
    pending.clear();
  }
}

async function runCodexAppServerWithHome(
  config: AgentConfig,
  run: AgentRun,
  provider: CodexProvider,
  codexHome: string,
): Promise<AgentRunResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await runCodexAppServerAttempt(config, provider, codexHome, run);
    } catch (error) {
      if (!run.resumeThreadId || !isThreadStoreConflict(error)) throw error;
      const delays = [1000, 2000, 5000, 10000, 20000, 30000, 60000];
      await waitForThreadWriter(delays[Math.min(attempt, delays.length - 1)] ?? 60000, run.signal);
    }
  }
}

export async function runCodexAppServer(
  config: AgentConfig,
  run: AgentRun,
): Promise<AgentRunResult> {
  return runCodexAppServerWithHome(config, run, "codex", config.codexHome);
}

export async function runCodexFallbackAppServer(
  config: AgentConfig,
  run: AgentRun,
): Promise<AgentRunResult> {
  return runCodexAppServerWithHome(config, run, "codex-fallback", config.codexFallbackHome);
}
