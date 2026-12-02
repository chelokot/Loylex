import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import type { TelegramMessage } from "../shared/types.ts";
import type { ArchivedMessage } from "./archive-documents.ts";
import { legacyDatabasePath, loadDreamdbConfig } from "./config.ts";
import { archiveMessages, Dreamdb } from "./dreamdb.ts";
import { Metrics } from "./metrics.ts";

const batchSize = 500;

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { legacy: { type: "string", default: legacyDatabasePath() } },
});
const legacy = new Database(values.legacy, { readonly: true, strict: true });
const dreamdb = new Dreamdb(loadDreamdbConfig(), new Metrics());

let written = 0;
let rejected = 0;
let batch: ArchivedMessage[] = [];
async function flush(): Promise<void> {
  for (const rejection of await archiveMessages(dreamdb, batch)) {
    rejected += 1;
    console.error(JSON.stringify({ event: "rejected", ...rejection }));
  }
  written += batch.length;
  batch = [];
  console.error(JSON.stringify({ event: "progress", written, rejected }));
}

for (const row of legacy
  .query<{ raw_json: string; source: "bot_api" | "telegram_export" }, []>(
    "SELECT raw_json, source FROM messages ORDER BY chat_id, message_id",
  )
  .iterate()) {
  batch.push({ message: JSON.parse(row.raw_json) as TelegramMessage, source: row.source });
  if (batch.length === batchSize) await flush();
}
await flush();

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
legacy.close();
for (const chat of chats) console.log(JSON.stringify(chat));
const incomplete = chats.filter((chat) => chat.dreamdb < chat.legacy).length;
console.log(
  JSON.stringify({ written, rejected, exact: archived.exact, chats: chats.length, incomplete }),
);
process.exitCode = incomplete === 0 && archived.exact ? 0 : 1;
