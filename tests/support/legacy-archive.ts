import { Database } from "bun:sqlite";
import type { TelegramMessage, TelegramUpdate } from "../../src/shared/types.ts";

export type LegacyMessage = { message: TelegramMessage; source: string };

export function writeLegacyArchive(
  path: string,
  messages: LegacyMessage[],
  updates: TelegramUpdate[] = [],
): string {
  const legacy = new Database(path, { create: true });
  legacy.exec(`CREATE TABLE IF NOT EXISTS messages (
    chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, date INTEGER NOT NULL,
    raw_json TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (chat_id, message_id))`);
  legacy.exec(`CREATE TABLE IF NOT EXISTS updates (
    update_id INTEGER PRIMARY KEY, event_type TEXT NOT NULL,
    received_at INTEGER NOT NULL, raw_json TEXT NOT NULL)`);
  legacy.transaction(() => {
    for (const { message, source } of messages)
      legacy
        .query("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
        .run(message.chat.id, message.message_id, message.date, JSON.stringify(message), source);
    for (const update of updates)
      legacy.query("INSERT INTO updates VALUES (?, ?, ?, ?)").run(
        update.update_id,
        Object.keys(update)
          .filter((key) => key !== "update_id")
          .join(),
        update.update_id * 1_000,
        JSON.stringify(update),
      );
  })();
  legacy.close();
  return path;
}
