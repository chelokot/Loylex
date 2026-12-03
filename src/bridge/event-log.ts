import { Database } from "bun:sqlite";
import type { BridgeNotice } from "../shared/protocol.ts";
import type { TelegramMessage, TelegramUpdate } from "../shared/types.ts";

export type EventBody =
  | { kind: "update"; payload: TelegramUpdate }
  | { kind: "sent"; payload: TelegramMessage; origin: string | null }
  | { kind: "bridge"; payload: BridgeNotice };

export type LoggedEvent = EventBody & { seq: number; createdAt: number };

type Cursor = "router" | "archive" | "telegram";

const retentionMs = 7 * 24 * 60 * 60 * 1_000;
const retentionEvents = 100_000;

const loggedMessage = `coalesce(
  iif(kind = 'sent', payload, NULL),
  payload -> '$.message',
  payload -> '$.edited_message',
  payload -> '$.channel_post',
  payload -> '$.edited_channel_post'
)`;
const loggedMessageKey = `(${loggedMessage} ->> '$.chat.id', ${loggedMessage} ->> '$.message_id')`;

export class EventLog {
  readonly database: Database;
  readonly #listeners = new Set<() => void>();

  constructor(path: string) {
    this.database = new Database(path, { create: true, strict: true });
    this.database.exec("PRAGMA journal_mode = WAL");
    this.database.exec("PRAGMA synchronous = FULL");
    this.database.exec("PRAGMA busy_timeout = 5000");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK (kind IN ('update', 'sent', 'bridge')),
        payload TEXT NOT NULL,
        origin TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cursors (
        name TEXT PRIMARY KEY CHECK (name IN ('router', 'archive', 'telegram')),
        value INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_message ON events ${loggedMessageKey};
    `);
  }

  close(): void {
    this.database.close();
  }

  onAppend(listener: () => void): void {
    this.#listeners.add(listener);
  }

  appendUpdates(updates: TelegramUpdate[]): void {
    const last = updates.at(-1);
    if (last === undefined) return;
    this.database.transaction(() => {
      for (const update of updates) this.#insert({ kind: "update", payload: update });
      this.#setCursor("telegram", last.update_id + 1);
    })();
    this.#notify();
  }

  append(events: EventBody[]): void {
    if (events.length === 0) return;
    this.database.transaction(() => {
      for (const event of events) this.#insert(event);
    })();
    this.#notify();
  }

  after(seq: number, limit: number): LoggedEvent[] {
    return this.database
      .query<
        { seq: number; kind: string; payload: string; origin: string | null; created_at: number },
        [number, number]
      >(
        "SELECT seq, kind, payload, origin, created_at FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
      )
      .all(seq, limit)
      .map(
        (row) =>
          ({
            seq: row.seq,
            createdAt: row.created_at,
            kind: row.kind,
            payload: JSON.parse(row.payload),
            ...(row.kind === "sent" ? { origin: row.origin } : {}),
          }) as LoggedEvent,
      );
  }

  message(chatId: number, messageId: number): TelegramMessage | null {
    const row = this.database
      .query<{ message: string }, [number, number]>(`
        SELECT ${loggedMessage} AS message FROM events
        WHERE ${loggedMessageKey} = (?, ?)
        ORDER BY seq DESC LIMIT 1
      `)
      .get(chatId, messageId);
    return row === null ? null : JSON.parse(row.message);
  }

  countAfter(seq: number, limit: number): number {
    return (
      this.database
        .query<{ count: number }, [number, number]>(
          "SELECT count(*) AS count FROM (SELECT 1 FROM events WHERE seq > ? LIMIT ?)",
        )
        .get(seq, limit)?.count ?? 0
    );
  }

  cursor(name: Cursor): number {
    return (
      this.database
        .query<{ value: number }, [string]>("SELECT value FROM cursors WHERE name = ?")
        .get(name)?.value ?? 0
    );
  }

  advance(name: "router" | "archive", seq: number): void {
    this.database
      .query(`
        INSERT INTO cursors (name, value) VALUES (?, ?)
        ON CONFLICT(name) DO UPDATE SET value = max(value, excluded.value)
      `)
      .run(name, seq);
  }

  oldestPendingAt(cursor: "router" | "archive"): number | null {
    return (
      this.database
        .query<{ created_at: number }, [number]>(
          "SELECT created_at FROM events WHERE seq > ? ORDER BY seq LIMIT 1",
        )
        .get(this.cursor(cursor))?.created_at ?? null
    );
  }

  prune(now: number): number {
    return this.database
      .query(`
        DELETE FROM events
        WHERE created_at < ?
          AND seq <= (SELECT max(seq) FROM events) - ?
          AND seq <= ?
      `)
      .run(
        now - retentionMs,
        retentionEvents,
        Math.min(this.cursor("router"), this.cursor("archive")),
      ).changes;
  }

  #insert(event: EventBody): void {
    this.database
      .query("INSERT INTO events (kind, payload, origin, created_at) VALUES (?, ?, ?, ?)")
      .run(
        event.kind,
        JSON.stringify(event.payload),
        event.kind === "sent" ? event.origin : null,
        Date.now(),
      );
  }

  #setCursor(name: Cursor, value: number): void {
    this.database
      .query(
        "INSERT INTO cursors (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      )
      .run(name, value);
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}
