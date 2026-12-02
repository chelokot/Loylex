import { eventMessages } from "./archive-documents.ts";
import { type ArchiveStore, archiveMessages } from "./dreamdb.ts";
import type { EventLog } from "./event-log.ts";

const windowEvents = 500;
const firstRetryMs = 500;
const lastRetryMs = 60_000;

function report(level: "warn" | "error", event: string, details: Record<string, unknown>): void {
  console.error(JSON.stringify({ level, component: "archive", event, ...details }));
}

export class ArchiveWriter {
  #stopped = false;
  #wakeOnAppend = false;
  #resume: () => void = () => {};
  readonly done: Promise<void>;

  constructor(
    private readonly log: EventLog,
    private readonly store: ArchiveStore,
    private readonly windowMs: number,
  ) {
    log.onAppend(() => {
      if (this.#wakeOnAppend) this.#resume();
    });
    this.done = this.#run();
  }

  stop(): Promise<void> {
    this.#stopped = true;
    this.#resume();
    return this.done;
  }

  #wait(milliseconds: number | null, wakeOnAppend: boolean): Promise<void> {
    this.#wakeOnAppend = wakeOnAppend;
    return new Promise<void>((resolve) => {
      const timer = milliseconds === null ? undefined : setTimeout(resolve, milliseconds);
      this.#resume = () => {
        clearTimeout(timer);
        resolve();
      };
    }).finally(() => {
      this.#wakeOnAppend = false;
    });
  }

  #pending(): number {
    return this.log.countAfter(this.log.cursor("archive"), windowEvents);
  }

  async #windowClosed(): Promise<boolean> {
    if (this.#pending() === 0) {
      await this.#wait(null, true);
      return false;
    }
    const flushAt = Date.now() + this.windowMs;
    while (!this.#stopped && this.#pending() < windowEvents && Date.now() < flushAt)
      await this.#wait(flushAt - Date.now(), true);
    return !this.#stopped;
  }

  async #run(): Promise<void> {
    let retryMs = firstRetryMs;
    let backlog = false;
    while (!this.#stopped) {
      if (!backlog && !(await this.#windowClosed())) continue;
      const events = this.log.after(this.log.cursor("archive"), windowEvents);
      const last = events.at(-1);
      if (last === undefined) {
        backlog = false;
        continue;
      }
      try {
        for (const rejection of await archiveMessages(
          this.store,
          events.flatMap(eventMessages),
          false,
        ))
          report("warn", "document_rejected", rejection);
        this.log.advance("archive", last.seq);
        backlog = events.length === windowEvents;
        retryMs = firstRetryMs;
      } catch (error) {
        report("error", "write_failed", {
          afterSeq: this.log.cursor("archive"),
          retryMs,
          message: error instanceof Error ? error.message : String(error),
        });
        if (this.#stopped) return;
        await this.#wait(retryMs, false);
        retryMs = Math.min(retryMs * 2, lastRetryMs);
        backlog = true;
      }
    }
  }
}
