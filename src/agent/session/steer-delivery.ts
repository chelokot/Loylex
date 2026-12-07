import type { AgentJob } from "../../shared/types.ts";
import type { SteerControl } from "../agent-run.ts";
import { buildPrompt } from "../prompt.ts";
import type { StateDatabase } from "../state/database.ts";
import type { SessionLogKind } from "../state/session-log.ts";
import type { PendingSteer } from "../state/types.ts";
import type { Telegram } from "../telegram.ts";

const rejectedNotice = "Уточнение не удалось передать: задача уже завершилась или steer отклонён.";
const undeliveredNotice = "Уточнение не передано: задача завершилась до его доставки.";

export class SteerDelivery {
  #control: SteerControl | null = null;
  readonly #sending = new Map<number, Promise<void>>();
  readonly #loop: Promise<void>;

  constructor(
    private readonly state: StateDatabase,
    private readonly telegram: Telegram,
    private readonly job: AgentJob,
    private readonly signal: AbortSignal,
    private readonly record: (kind: SessionLogKind, text: string, raw: unknown) => void,
  ) {
    this.#loop = this.#poll();
  }

  attach(control: SteerControl | null): void {
    this.#control = control;
  }

  async settle(): Promise<void> {
    this.#control = null;
    await Promise.all(this.#sending.values());
    for (const steer of this.state.pendingSteers(this.job.id)) {
      await this.#finish(steer.id, false);
    }
  }

  async notifyUndelivered(): Promise<void> {
    await this.#loop;
    await Promise.all(this.#sending.values());
    for (const messageId of this.state.failPendingSteers(this.job.id)) {
      await this.#reply(messageId, undeliveredNotice);
    }
  }

  async #poll(): Promise<void> {
    while (!this.signal.aborted) {
      const control = this.#control;
      if (control) {
        for (const steer of this.state.pendingSteers(this.job.id)) {
          if (!this.#sending.has(steer.id))
            this.#sending.set(steer.id, this.#deliver(control, steer));
        }
      }
      await Promise.race([
        Bun.sleep(500),
        new Promise((resolve) => this.signal.addEventListener("abort", resolve)),
      ]);
    }
  }

  // A steer settles only once the model has read it. Input the run never read goes back to its
  // own job, and input left pending by a worker that died is delivered again by the resumed run.
  async #deliver(control: SteerControl, steer: PendingSteer): Promise<void> {
    const prompt = buildPrompt({
      ...this.job,
      messageId: steer.messageId,
      userId: steer.userId,
      replyToMessageId: steer.replyToMessageId,
      replyContext: null,
      prompt: steer.prompt,
      context: "",
      attachments: [],
    });
    const accepted = await control.send(prompt, `telegram-steer-${steer.id}`).then(
      () => true,
      () => false,
    );
    if (accepted) {
      this.record("steer", prompt, {
        steer_id: steer.id,
        message_id: steer.messageId,
        user_id: steer.userId,
      });
    }
    await this.#finish(steer.id, accepted);
  }

  async #finish(steerId: number, accepted: boolean): Promise<void> {
    const messageId = this.state.finishSteer(this.job.id, steerId, accepted);
    if (messageId !== null && !accepted) await this.#reply(messageId, rejectedNotice);
  }

  async #reply(messageId: number, text: string): Promise<void> {
    await this.telegram
      .sendRich(this.job.chatId, text, { replyTo: messageId, threadId: this.job.messageThreadId })
      .catch(() => {});
  }
}
