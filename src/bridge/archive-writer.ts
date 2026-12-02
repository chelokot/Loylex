import { eventMessages } from "./archive-documents.ts";
import { type ArchiveStore, archiveMessages } from "./dreamdb.ts";
import type { EventLog } from "./event-log.ts";

const batchSize = 200;
const firstRetryMs = 500;
const lastRetryMs = 60_000;

function report(level: "warn" | "error", event: string, details: Record<string, unknown>): void {
  console.error(JSON.stringify({ level, component: "archive", event, ...details }));
}

export class ArchiveWriter {
  #stopped = false;
  #idle = false;
  #resume: () => void = () => {};
  readonly done: Promise<void>;

  constructor(
    private readonly log: EventLog,
    private readonly store: ArchiveStore,
  ) {
    log.onAppend(() => {
      if (this.#idle) this.#resume();
    });
    this.done = this.#run();
  }

  stop(): Promise<void> {
    this.#stopped = true;
    this.#resume();
    return this.done;
  }

  #wait(idle: boolean, milliseconds: number | null): Promise<void> {
    this.#idle = idle;
    return new Promise<void>((resolve) => {
      this.#resume = resolve;
      if (milliseconds !== null) setTimeout(resolve, milliseconds);
    }).finally(() => {
      this.#idle = false;
    });
  }

  async #run(): Promise<void> {
    let retryMs = firstRetryMs;
    while (!this.#stopped) {
      const events = this.log.after(this.log.cursor("archive"), batchSize);
      const last = events.at(-1);
      if (last === undefined) {
        await this.#wait(true, null);
        continue;
      }
      try {
        for (const rejection of await archiveMessages(this.store, events.flatMap(eventMessages)))
          report("warn", "document_rejected", rejection);
        this.log.advance("archive", last.seq);
        retryMs = firstRetryMs;
      } catch (error) {
        report("error", "write_failed", {
          afterSeq: this.log.cursor("archive"),
          retryMs,
          message: error instanceof Error ? error.message : String(error),
        });
        await this.#wait(false, retryMs);
        retryMs = Math.min(retryMs * 2, lastRetryMs);
      }
    }
  }
}
