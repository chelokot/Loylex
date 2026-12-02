import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { TelegramMessage } from "../shared/types.ts";
import {
  type ArchiveBatch,
  type ArchivedMessage,
  type ArchiveSource,
  archiveBatch,
} from "./archive-documents.ts";
import { legacyDatabasePath, loadDreamdbConfig } from "./config.ts";
import { Dreamdb } from "./dreamdb.ts";
import { openLegacyDatabase } from "./legacy-export.ts";
import { Metrics } from "./metrics.ts";

const usage =
  "Usage: bun src/bridge/migrate-archive.ts sources <directory> | compare [--legacy <sqlite>]";
const batchSize = 1_000;

function* legacyMessages(legacy: Database): Generator<ArchivedMessage> {
  for (const row of legacy
    .query<{ raw_json: string; source: ArchiveSource }, []>(
      "SELECT raw_json, source FROM messages ORDER BY date, chat_id, message_id",
    )
    .iterate())
    yield { message: JSON.parse(row.raw_json) as TelegramMessage, source: row.source };
}

async function writeSources(legacy: Database, directory: string): Promise<void> {
  const collections = ["messages", "users", "chats"] as const;
  const sinks = Object.fromEntries(
    collections.map((collection) => {
      mkdirSync(join(directory, collection), { recursive: true });
      return [collection, Bun.file(join(directory, collection, "posts.jsonl")).writer()];
    }),
  ) as Record<keyof ArchiveBatch, Bun.FileSink>;
  const users = new Map<string, ArchiveBatch["users"][number]>();
  const chats = new Map<string, ArchiveBatch["chats"][number]>();
  let messages = 0;
  let batch: ArchivedMessage[] = [];
  const flush = () => {
    const documents = archiveBatch(batch);
    for (const message of documents.messages) sinks.messages.write(`${JSON.stringify(message)}\n`);
    for (const user of documents.users) users.set(user.id, user);
    for (const chat of documents.chats) chats.set(chat.id, chat);
    messages += documents.messages.length;
    batch = [];
  };
  for (const message of legacyMessages(legacy)) {
    batch.push(message);
    if (batch.length === batchSize) flush();
  }
  flush();
  for (const user of users.values()) sinks.users.write(`${JSON.stringify(user)}\n`);
  for (const chat of chats.values()) sinks.chats.write(`${JSON.stringify(chat)}\n`);
  await Promise.all(collections.map((collection) => sinks[collection].end()));
  console.log(JSON.stringify({ messages, users: users.size, chats: chats.size }));
}

async function compare(legacy: Database): Promise<boolean> {
  const dreamdb = new Dreamdb(loadDreamdbConfig("DREAMDB_READ_KEY_FILE"), new Metrics());
  const archived = await dreamdb.countsBy("messages", "chat_id");
  const chats = legacy
    .query<{ chat_id: number; count: number }, []>(
      "SELECT chat_id, count(*) AS count FROM messages GROUP BY chat_id ORDER BY chat_id",
    )
    .all()
    .map(({ chat_id, count }) => ({
      chatId: chat_id,
      legacy: count,
      dreamdb: archived.counts.get(chat_id) ?? 0,
    }));
  for (const chat of chats) console.log(JSON.stringify(chat));
  const incomplete = chats.filter((chat) => chat.dreamdb < chat.legacy).length;
  console.log(JSON.stringify({ exact: archived.exact, chats: chats.length, incomplete }));
  return incomplete === 0 && archived.exact;
}

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: { legacy: { type: "string", default: legacyDatabasePath() } },
});
const [command, directory] = positionals;
const legacy = openLegacyDatabase(values.legacy);
try {
  if (command === "sources" && directory !== undefined) await writeSources(legacy, directory);
  else if (command === "compare") process.exitCode = (await compare(legacy)) ? 0 : 1;
  else throw new Error(usage);
} finally {
  legacy.close();
}
