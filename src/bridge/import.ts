import { parseArgs } from "node:util";
import { type TelegramExport, telegramExportMessages } from "../shared/telegram-export.ts";
import { archiveViews } from "./archive-documents.ts";
import { loadDreamdbConfig } from "./config.ts";
import { Dreamdb, writeArchive } from "./dreamdb.ts";
import { Metrics } from "./metrics.ts";

const batchSize = 500;

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: { "chat-id": { type: "string" } },
});
const path = positionals[0];
if (!path) {
  throw new Error("Usage: bun src/bridge/import.ts result.json [--chat-id ID]");
}

const exported = (await Bun.file(path).json()) as TelegramExport;
const chatId = values["chat-id"] ? Number(values["chat-id"]) : exported.id;
if (!chatId || !Number.isSafeInteger(chatId)) {
  throw new Error("Telegram chat ID is missing; pass --chat-id");
}
const dreamdb = new Dreamdb(loadDreamdbConfig("DREAMDB_WRITE_KEY_FILE"), new Metrics());
const messages = telegramExportMessages(exported, chatId).map((message) => ({
  message,
  source: "telegram_export" as const,
  edit: false,
}));
let rejected = 0;
for (let start = 0; start < messages.length; start += batchSize) {
  const views = archiveViews(messages.slice(start, start + batchSize), () => 0);
  const forwards = views.messages.flatMap(({ id, forward_origin }) =>
    forward_origin === null ? [] : [{ id, forward_origin }],
  );
  for (const rejection of [
    ...(await writeArchive(dreamdb, { events: [], deleted: [], ...views }, true)),
    ...(await dreamdb.upsert("messages", forwards, false)),
  ]) {
    rejected += 1;
    console.error(JSON.stringify(rejection));
  }
}
console.log(JSON.stringify({ chatId, messages: messages.length, rejected }));
