import type { AgentEvent, AgentJob } from "../../shared/types.ts";
import { type BridgeClient, statusOrigin } from "../bridge.ts";
import { workDocument } from "../router/presentation.ts";
import type { StateDatabase } from "../state/database.ts";
import { eventStatusLine } from "./event-status.ts";

export const statusLeaseSeconds = 120;
const statusUpdateTimeoutMs = 10_000;

function warn(jobId: number, event: string, error: unknown): void {
  console.error(
    JSON.stringify({
      level: "warn",
      jobId,
      event,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
}

export class LiveStatus {
  #statusId: string | null = null;
  #lastDocument = "";

  constructor(
    private readonly bridge: BridgeClient,
    private readonly state: StateDatabase,
    private readonly job: AgentJob,
  ) {}

  async start(): Promise<void> {
    this.#lastDocument = workDocument(this.state.statusLog(this.job.id), true);
    const previous = this.state.statusId(this.job.id);
    if (
      previous !== null &&
      (await this.bridge.updateStatus(
        previous,
        { markdown: this.#lastDocument, leaseSeconds: statusLeaseSeconds },
        statusUpdateTimeoutMs,
      ))
    ) {
      this.#statusId = previous;
      return;
    }
    const created = await this.bridge.createStatus({
      chatId: this.job.chatId,
      replyTo: this.job.chatType === "private" ? null : this.job.messageId,
      messageThreadId: this.job.messageThreadId,
      guestQueryId: this.job.guestQueryId ?? null,
      markdown: this.#lastDocument,
      leaseSeconds: statusLeaseSeconds,
      origin: statusOrigin(this.job.id),
    });
    this.#statusId = created.statusId;
    this.state.setStatusId(this.job.id, created.statusId);
  }

  async renew(): Promise<void> {
    if (this.#statusId === null) return;
    await this.bridge
      .updateStatus(
        this.#statusId,
        { markdown: null, leaseSeconds: statusLeaseSeconds },
        statusUpdateTimeoutMs,
      )
      .catch((error) => warn(this.job.id, "status_renew_failed", error));
  }

  async report(event: AgentEvent): Promise<void> {
    const log = this.state.appendStatus(
      this.job.id,
      eventStatusLine(event),
      event.threadId ?? null,
    );
    if (log === null || this.#statusId === null) return;
    const document = workDocument(log, true);
    if (document === this.#lastDocument) return;
    this.#lastDocument = document;
    await this.bridge
      .updateStatus(
        this.#statusId,
        { markdown: document, leaseSeconds: null },
        statusUpdateTimeoutMs,
      )
      .catch((error) => warn(this.job.id, "status_update_failed", error));
  }

  // A guest owns one message in the chat, so its reply replaces the status for good.
  async reply(markdown: string): Promise<void> {
    if (this.#statusId === null) throw new Error("the guest reply has no status message");
    await this.bridge.finishStatus(this.#statusId, { keep: true, markdown });
    this.#statusId = null;
  }

  async finish(footer: string | null): Promise<void> {
    if (this.#statusId === null) return;
    const history = this.state.progressEnabled(this.job.userId)
      ? workDocument(this.state.statusLog(this.job.id), false)
      : "";
    const markdown = [history, footer ?? ""].filter(Boolean).join("\n\n");
    await this.bridge
      .finishStatus(this.#statusId, markdown ? { keep: true, markdown } : { keep: false })
      .catch((error) => warn(this.job.id, "status_finish_failed", error));
  }
}
