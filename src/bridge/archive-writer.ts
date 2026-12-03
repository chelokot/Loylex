import type { Database } from "bun:sqlite";
import {
  archiveViews,
  eventMessages,
  loggedEventDocument,
  type MessageDocument,
  messageDeletions,
} from "./archive-documents.ts";
import type { BridgeTimings } from "./config.ts";
import { type ArchiveStore, writeArchive } from "./dreamdb.ts";
import type { EventLog } from "./event-log.ts";

export type ArchiveLag = { pendingEvents: number; lagMs: number; failingSince: string | null };

const windowEvents = 500;
const firstRetryMs = 500;
const lastRetryMs = 60_000;
const editCountsTable =
  "CREATE TABLE IF NOT EXISTS archive_edit_counts (id TEXT PRIMARY KEY, count INTEGER NOT NULL)";

export function seedEditCounts(database: Database, counts: Map<string, number>): void {
  database.exec(editCountsTable);
  database.transaction(() => {
    for (const [id, count] of counts)
      database
        .query("INSERT OR IGNORE INTO archive_edit_counts (id, count) VALUES (?, ?)")
        .run(id, count);
  })();
}

function reportWriteFailure(details: Record<string, unknown>): void {
  console.error(
    JSON.stringify({ level: "error", component: "archive", event: "write_failed", ...details }),
  );
}

export class ArchiveWriter {
  #stopped = false;
  #wakeOnAppend = false;
  #resume: () => void = () => {};
  #failingSince: number | null = null;
  #alerted = false;
  readonly done: Promise<void>;

  constructor(
    private readonly log: EventLog,
    private readonly store: ArchiveStore,
    private readonly timings: Pick<BridgeTimings, "archiveWindowMs" | "archiveAlertMs">,
    private readonly alert: (markdown: string) => Promise<void>,
  ) {
    log.database.exec(editCountsTable);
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

  lag(): ArchiveLag {
    const oldest = this.log.oldestPendingAt("archive");
    return {
      pendingEvents: this.log.countAfter(this.log.cursor("archive"), Number.MAX_SAFE_INTEGER),
      lagMs: oldest === null ? 0 : Date.now() - oldest,
      failingSince: this.#failingSince === null ? null : new Date(this.#failingSince).toISOString(),
    };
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
    this.#failingSince = null;
    this.#alerted = false;
  }

  #failed(reason: string, retryMs: number): void {
    reportWriteFailure({ afterSeq: this.log.cursor("archive"), retryMs, message: reason });
    const failingSince = this.#failingSince ?? Date.now();
    this.#failingSince = failingSince;
    if (this.#alerted || Date.now() - failingSince < this.timings.archiveAlertMs) return;
    this.#alerted = true;
    const { pendingEvents } = this.lag();
    void this.alert(
      [
        `**Архив в dreamdb не пишется с ${new Date(failingSince).toISOString()}.**`,
        `Событий ждут записи: ${pendingEvents}. Последняя ошибка:`,
        "```",
        reason,
        "```",
      ].join("\n"),
    );
  }

  #pending(): number {
    return this.log.countAfter(this.log.cursor("archive"), windowEvents);
  }

  async #windowClosed(): Promise<boolean> {
    if (this.#pending() === 0) {
      await this.#wait(null, true);
      return false;
    }
    const flushAt = Date.now() + this.timings.archiveWindowMs;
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
          deleted: messageDeletions(events),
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
        this.#failed(error instanceof Error ? error.message : String(error), retryMs);
        if (this.#stopped) return;
        await this.#wait(retryMs, false);
        retryMs = Math.min(retryMs * 2, lastRetryMs);
        backlog = true;
      }
    }
  }
}
