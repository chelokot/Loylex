import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { JsonObject } from "../shared/types.ts";
import { embedLocalMedia, runMediaCommand } from "./cli-media.ts";
import {
  chatIdArgument,
  deliveryFlags,
  deliveryParams,
  jsonArgument,
  jsonObjectArgument,
  jsonPost,
  positiveIdArgument,
  printJson,
  requestJson,
  splitTrailingFlags,
  telegramCall,
  type UploadFile,
} from "./cli-router.ts";
import type { StateCommand } from "./cli-state.ts";
import { runT3 } from "./t3.ts";

const commandUsage =
  "Usage: loylex <telegram|send|upload|upload-album|upload-animation|upload-voice|forward|delete|media|silent|approve|query|memory|metrics|usage|bucks-mode|trigger|t3>";
const dreamdbServerVariables = new Map([
  ["search", "DREAMDB_SEARCH_URL"],
  ["query", "DREAMDB_SYNC_URL"],
  ["aggregate", "DREAMDB_SYNC_URL"],
  ["documents", "DREAMDB_SYNC_URL"],
]);
const stateCommands: readonly string[] = [
  "usage",
  "bucks-mode",
  "trigger",
] satisfies StateCommand[];

function isStateCommand(command: string): command is StateCommand {
  return stateCommands.includes(command);
}

async function telegram(arguments_: string[]): Promise<unknown> {
  const usage = "Usage: loylex telegram METHOD [PARAMS_JSON] [--file FIELD PATH]...";
  const [method, ...rest] = arguments_;
  if (method === undefined) throw new Error(usage);
  const hasParams = rest[0] !== undefined && !rest[0].startsWith("--");
  const params = hasParams ? await jsonObjectArgument(rest[0], usage) : {};
  const fileArguments = hasParams ? rest.slice(1) : rest;
  const files: UploadFile[] = [];
  for (let index = 0; index < fileArguments.length; index += 3) {
    const [flag, field, path] = fileArguments.slice(index, index + 3);
    if (flag !== "--file" || field === undefined || path === undefined) throw new Error(usage);
    files.push({ field, path, filename: basename(path) });
  }
  return telegramCall(method, params, files);
}

function expandNewlinesOutsideFormulas(markdown: string): string {
  return markdown
    .split(/(\$\$[\s\S]*?\$\$)/)
    .map((part, index) => (index % 2 === 0 ? part.replaceAll("\\n", "\n") : part))
    .join("");
}

function send(arguments_: string[]): Promise<unknown> {
  const usage = "Usage: loylex send CHAT_ID MARKDOWN [--reply-to MESSAGE_ID] [--thread THREAD_ID]";
  const { positional, values } = splitTrailingFlags(arguments_, deliveryFlags);
  const [rawChatId, ...markdown] = positional;
  if (markdown.length === 0) throw new Error(usage);
  const embedded = embedLocalMedia(expandNewlinesOutsideFormulas(markdown.join(" ")));
  return telegramCall(
    "sendRichMessage",
    {
      chat_id: chatIdArgument(rawChatId, usage),
      rich_message: {
        markdown: embedded.markdown,
        ...(embedded.media.length === 0 ? {} : { media: embedded.media }),
      },
      ...deliveryParams(values, usage),
    },
    embedded.files,
  );
}

function forward(arguments_: string[]): Promise<unknown> {
  const usage =
    "Usage: loylex forward SOURCE_CHAT_ID MESSAGE_ID DESTINATION_CHAT_ID [--thread THREAD_ID]";
  const { positional, values } = splitTrailingFlags(arguments_, ["--thread"]);
  const [sourceChatId, messageId, destinationChatId] = positional;
  if (positional.length !== 3) throw new Error(usage);
  return telegramCall("forwardMessage", {
    chat_id: chatIdArgument(destinationChatId, usage),
    from_chat_id: chatIdArgument(sourceChatId, usage),
    message_id: positiveIdArgument(messageId, usage),
    ...deliveryParams(values, usage),
  });
}

function deleteMessage(arguments_: string[]): Promise<unknown> {
  const usage = "Usage: loylex delete CHAT_ID MESSAGE_ID";
  const [chatId, messageId] = arguments_;
  if (arguments_.length !== 2) throw new Error(usage);
  return telegramCall("deleteMessage", {
    chat_id: chatIdArgument(chatId, usage),
    message_id: positiveIdArgument(messageId, usage),
  });
}

async function approve(arguments_: string[]): Promise<unknown> {
  const usage = "Usage: loylex approve REQUEST_JSON|@REQUEST_FILE | status ID";
  const [first, id] = arguments_;
  if (first === "status") {
    if (id === undefined || !/^[a-f0-9]{32}$/.test(id) || arguments_.length !== 2) {
      throw new Error(usage);
    }
    return requestJson(`/v1/approvals/${id}`, {}, true);
  }
  if (arguments_.length !== 1) throw new Error(usage);
  return requestJson("/v1/approvals", jsonPost(await jsonObjectArgument(first, usage)));
}

async function memoryRequest(arguments_: string[]): Promise<JsonObject> {
  const usage =
    "Usage: loylex memory describe | search FTS_QUERY [--limit N] | query SQL [PARAMS_JSON] [--max-rows N]";
  const { positional, values } = splitTrailingFlags(arguments_, ["--limit", "--max-rows"]);
  const [operation, text, params, ...extra] = positional;
  if (operation === "describe" && text === undefined && values.size === 0) return { operation };
  if (operation === "search" && text !== undefined && params === undefined) {
    if (values.has("--max-rows")) throw new Error(usage);
    return {
      operation,
      query: text,
      limit: positiveIdArgument(values.get("--limit") ?? "20", usage),
    };
  }
  if (operation === "query" && text !== undefined && extra.length === 0) {
    if (values.has("--limit")) throw new Error(usage);
    return {
      operation,
      sql: text,
      params: params === undefined ? [] : await jsonArgument(params, usage),
      maxRows: positiveIdArgument(values.get("--max-rows") ?? "100", usage),
    };
  }
  throw new Error(usage);
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function query(arguments_: string[]): Promise<void> {
  const usage = `Usage: loylex query COLLECTION ${[...dreamdbServerVariables.keys()].join("|")} JSON|@JSON_FILE`;
  const [collection, endpoint, rawBody] = arguments_;
  const serverVariable = dreamdbServerVariables.get(endpoint ?? "");
  if (!collection || serverVariable === undefined || arguments_.length !== 3) {
    throw new Error(usage);
  }
  const body = JSON.stringify(await jsonObjectArgument(rawBody, usage));
  const key = readFileSync(requiredEnvironment("DREAMDB_READ_KEY_FILE"), "utf8").trim();
  const response = await fetch(
    `${requiredEnvironment(serverVariable)}/api/collections/${encodeURIComponent(collection)}/${endpoint}`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body,
    },
  );
  const text = await response.text();
  if (response.ok) {
    console.log(text);
    return;
  }
  console.error(text);
  process.exitCode = 1;
}

const commands = new Map<string, (arguments_: string[]) => Promise<unknown>>([
  ["telegram", telegram],
  ["send", send],
  ["forward", forward],
  ["delete", deleteMessage],
  ["silent", () => requestJson("/v1/session/silent", { method: "POST" })],
  ["approve", approve],
  [
    "memory",
    async (arguments_) => requestJson("/v1/memory", jsonPost(await memoryRequest(arguments_))),
  ],
  ["metrics", () => requestJson("/v1/metrics", {}, true)],
]);

async function run(): Promise<void> {
  const [command, ...arguments_] = process.argv.slice(2);
  if (command === undefined) throw new Error(commandUsage);
  if (command === "t3") {
    await runT3(arguments_, requestJson);
    return;
  }
  if (command === "query") {
    await query(arguments_);
    return;
  }
  if (isStateCommand(command)) {
    const { runStateCommand } = await import("./cli-state.ts");
    printJson(runStateCommand(command, arguments_));
    return;
  }
  const handler = commands.get(command);
  if (handler !== undefined) {
    printJson(await handler(arguments_));
    return;
  }
  if (!(await runMediaCommand(command, arguments_))) throw new Error(commandUsage);
}

await run();
