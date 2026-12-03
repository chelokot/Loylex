import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { TelegramMessage, TelegramUpdate } from "../shared/types.ts";
import {
  type ArchiveBatch,
  type ArchivedMessage,
  type ArchiveSource,
  archiveViews,
  eventMessages,
  legacyEventDocument,
  messageDocumentId,
} from "./archive-documents.ts";
import { seedEditCounts } from "./archive-writer.ts";
import { bridgeDatabasePath, legacyDatabasePath, loadDreamdbConfig } from "./config.ts";
import { type ArchiveCollection, Dreamdb } from "./dreamdb.ts";
import { EventLog } from "./event-log.ts";
import { openLegacyDatabase } from "./legacy-export.ts";
import { Metrics } from "./metrics.ts";

const usage =
  "Usage: bun src/bridge/migrate-archive.ts sources <directory> [--database <bridge sqlite>] | compare [--legacy <sqlite>]";
const batchSize = 1_000;

function* legacyMessages(legacy: Database): Generator<ArchivedMessage> {
  for (const row of legacy
    .query<{ raw_json: string; source: ArchiveSource }, []>(
      "SELECT raw_json, source FROM messages ORDER BY date, chat_id, message_id",
    )
    .iterate())
    yield { message: JSON.parse(row.raw_json) as TelegramMessage, source: row.source, edit: false };
}

function* legacyUpdates(legacy: Database): Generator<[TelegramUpdate, number]> {
  for (const row of legacy
    .query<{ raw_json: string; received_at: number }, []>(
      "SELECT raw_json, received_at FROM updates ORDER BY update_id",
    )
    .iterate())
    yield [JSON.parse(row.raw_json) as TelegramUpdate, row.received_at];
}

async function writeSources(
  legacy: Database,
  directory: string,
  bridgeDatabase: string,
): Promise<void> {
  const collections = ["events", "messages", "users", "chats"] as const;
  const sinks = Object.fromEntries(
    collections.map((collection) => {
      mkdirSync(join(directory, collection), { recursive: true });
      return [collection, Bun.file(join(directory, collection, "posts.jsonl")).writer()];
    }),
  ) as Record<ArchiveCollection, Bun.FileSink>;
  const edits = new Map<string, number>();
  let events = 0;
  for (const [update, receivedAt] of legacyUpdates(legacy)) {
    sinks.events.write(`${JSON.stringify(legacyEventDocument(update, receivedAt))}\n`);
    events += 1;
    for (const { message } of eventMessages({ kind: "update", payload: update }).filter(
      ({ edit }) => edit,
    )) {
      const id = messageDocumentId(message);
      edits.set(id, (edits.get(id) ?? 0) + 1);
    }
  }
  const bridge = new EventLog(bridgeDatabase);
  try {
    seedEditCounts(bridge.database, edits);
  } finally {
    bridge.close();
  }
  const users = new Map<string, ArchiveBatch["users"][number]>();
  const chats = new Map<string, ArchiveBatch["chats"][number]>();
  let messages = 0;
  let batch: ArchivedMessage[] = [];
  const flush = () => {
    const documents = archiveViews(batch, (id) => edits.get(id) ?? 0);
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
  console.log(JSON.stringify({ events, messages, users: users.size, chats: chats.size }));
}

async function compare(legacy: Database): Promise<boolean> {
  const dreamdb = new Dreamdb(loadDreamdbConfig("DREAMDB_READ_KEY_FILE"), new Metrics());
  const legacyChats = legacy
    .query<{ chat_id: number; count: number }, []>(
      "SELECT chat_id, count(*) AS count FROM messages GROUP BY chat_id ORDER BY chat_id",
    )
    .all();
  const archived = await dreamdb.countsBy(
    "messages",
    "chat_id",
    legacyChats.map(({ chat_id }) => chat_id),
  );
  const archivedEvents = await dreamdb.countWithout("events", "seq");
  const events = {
    legacy:
      legacy.query<{ count: number }, []>("SELECT count(*) AS count FROM updates").get()?.count ??
      0,
    dreamdb: archivedEvents.count,
  };
  const chats = legacyChats.map(({ chat_id, count }) => ({
    chatId: chat_id,
    legacy: count,
    dreamdb: archived.counts.get(chat_id) ?? 0,
  }));
  for (const chat of chats) console.log(JSON.stringify(chat));
  const incomplete = chats.filter((chat) => chat.dreamdb < chat.legacy).length;
  const exact = archived.exact && archivedEvents.exact;
  console.log(JSON.stringify({ exact, chats: chats.length, incomplete, events }));
  return incomplete === 0 && events.dreamdb >= events.legacy && exact;
}

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    legacy: { type: "string", default: legacyDatabasePath() },
    database: { type: "string", default: bridgeDatabasePath() },
  },
});
const [command, directory] = positionals;
const legacy = openLegacyDatabase(values.legacy);
try {
  if (command === "sources" && directory !== undefined)
    await writeSources(legacy, directory, values.database);
  else if (command === "compare") process.exitCode = (await compare(legacy)) ? 0 : 1;
  else throw new Error(usage);
} finally {
  legacy.close();
}
