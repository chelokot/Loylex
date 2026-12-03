import {
  archiveViews,
  eventMessages,
  loggedEventDocument,
  type MessageDocument,
} from "./archive-documents.ts";
import { type ArchiveStore, writeArchive } from "./dreamdb.ts";
import type { EventLog } from "./event-log.ts";

const windowEvents = 500;
const firstRetryMs = 500;
const lastRetryMs = 60_000;

function reportWriteFailure(details: Record<string, unknown>): void {
  console.error(
    JSON.stringify({ level: "error", component: "archive", event: "write_failed", ...details }),
  );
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
    log.database.exec(
      "CREATE TABLE IF NOT EXISTS archive_edit_counts (id TEXT PRIMARY KEY, count INTEGER NOT NULL)",
    );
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

  #editCount(id: string): number {
    return (
      this.log.database
        .query<{ count: number }, [string]>("SELECT count FROM archive_edit_counts WHERE id = ?")
        .get(id)?.count ?? 0
    );
  }

  #commit(messages: MessageDocument[], seq: number): void {
    this.log.database.transaction(() => {
      for (const message of messages.filter((message) => message.edit_count > 0))
        this.log.database
          .query("INSERT OR REPLACE INTO archive_edit_counts (id, count) VALUES (?, ?)")
          .run(message.id, message.edit_count);
      this.log.advance("archive", seq);
    })();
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
        const batch = {
          events: events.map(loggedEventDocument),
          ...archiveViews(events.flatMap(eventMessages), (id) => this.#editCount(id)),
        };
        const rejected = await writeArchive(this.store, batch, false);
        if (rejected.length > 0)
          throw new Error(
            `dreamdb rejected ${rejected.length} documents, first ${JSON.stringify(rejected[0])}`,
          );
        this.#commit(batch.messages, last.seq);
        backlog = events.length === windowEvents;
        retryMs = firstRetryMs;
      } catch (error) {
        reportWriteFailure({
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
