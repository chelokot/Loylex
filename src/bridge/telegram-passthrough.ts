import { bridgeOnlyTelegramMethods, originHeader } from "../shared/protocol.ts";
import {
  isJsonObject,
  isTelegramApiFieldName,
  telegramApiMaxFileBytes,
  telegramApiMaxFileCount,
  telegramApiMaxTotalFileBytes,
} from "../shared/telegram-api.ts";
import type { JsonObject, JsonValue, TelegramChat, TelegramMessage } from "../shared/types.ts";
import type { BotApi } from "./bot-api.ts";
import type { EventBody, EventLog } from "./event-log.ts";

type TelegramCall = { params: JsonObject; body: JsonObject | FormData };

type Recorder = (result: unknown) => EventBody[];

const bridgeOnly = new Set<string>(bridgeOnlyTelegramMethods.map((method) => method.toLowerCase()));

function refusal(status: number, description: string): Response {
  return Response.json({ ok: false, error_code: status, description }, { status });
}

function isMessage(value: unknown): value is TelegramMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    "message_id" in value &&
    "date" in value &&
    "chat" in value
  );
}

function sentMessages(result: unknown): TelegramMessage[] {
  if (Array.isArray(result)) return result.filter(isMessage);
  return isMessage(result) ? [result] : [];
}

function parameters(raw: unknown): JsonObject | string {
  if (typeof raw !== "string") return "params must be a JSON object field";
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : "params must be a JSON object";
  } catch {
    return "params must be valid JSON";
  }
}

async function multipartCall(request: Request): Promise<TelegramCall | string> {
  const form = await request.formData();
  const params = parameters(form.get("params"));
  if (typeof params === "string") return params;
  const body = new FormData();
  for (const [key, value] of Object.entries(params))
    body.set(key, typeof value === "string" ? value : JSON.stringify(value));
  let files = 0;
  let totalBytes = 0;
  for (const [field, value] of form.entries()) {
    if (field === "params") continue;
    if (!isTelegramApiFieldName(field) || typeof value === "string")
      return `field ${field} must be a named file`;
    if (body.has(field)) return `field ${field} was provided more than once`;
    if (value.size > telegramApiMaxFileBytes)
      return `file ${field} exceeds ${telegramApiMaxFileBytes} bytes`;
    totalBytes += value.size;
    files += 1;
    body.set(field, value, value.name);
  }
  if (files === 0 || files > telegramApiMaxFileCount)
    return `multipart requests must contain 1-${telegramApiMaxFileCount} files`;
  if (totalBytes > telegramApiMaxTotalFileBytes)
    return `files exceed ${telegramApiMaxTotalFileBytes} bytes in total`;
  return { params, body };
}

async function jsonCall(request: Request): Promise<TelegramCall | string> {
  const text = await request.text();
  const params = text.trim() === "" ? {} : parameters(text);
  return typeof params === "string" ? params : { params, body: params };
}

function messageIds(value: JsonValue | undefined): number[] {
  return [value].flat().map(Number);
}

async function chatId(value: JsonValue | undefined, telegram: BotApi): Promise<number> {
  if (typeof value !== "string") return Number(value);
  return (await telegram.call<TelegramChat>("getChat", { chat_id: value })).id;
}

async function deletion(
  params: JsonObject,
  deleted: JsonValue | undefined,
  telegram: BotApi,
): Promise<Recorder> {
  const deletedIn = await chatId(params.chat_id, telegram);
  return () => [
    {
      kind: "bridge",
      payload: { notice: "deleted", chatId: deletedIn, messageIds: messageIds(deleted) },
    },
  ];
}

function recorder(
  method: string,
  params: JsonObject,
  origin: string | null,
  telegram: BotApi,
): Promise<Recorder> | Recorder {
  switch (method.toLowerCase()) {
    case "deletemessage":
      return deletion(params, params.message_id, telegram);
    case "deletemessages":
      return deletion(params, params.message_ids, telegram);
    default:
      return (result) =>
        sentMessages(result).map((message) => ({ kind: "sent", payload: message, origin }));
  }
}

export async function telegramPassthrough(
  request: Request,
  method: string,
  telegram: BotApi,
  log: EventLog,
): Promise<Response> {
  if (bridgeOnly.has(method.toLowerCase()))
    return refusal(403, `${method} belongs to the bridge and cannot be called through it`);
  const call = request.headers.get("content-type")?.startsWith("multipart/form-data")
    ? await multipartCall(request)
    : await jsonCall(request);
  if (typeof call === "string") return refusal(400, call);
  const record = await recorder(method, call.params, request.headers.get(originHeader), telegram);
  const reply = await telegram.forward(method, call.body);
  if (reply.body.ok) log.append(record(reply.body.result));
  return new Response(reply.text, {
    status: reply.status,
    headers: { "content-type": "application/json" },
  });
}

export async function telegramMedia(fileId: string, telegram: BotApi): Promise<Response> {
  const downloaded = await telegram.download(fileId);
  return new Response(downloaded.body, {
    headers: {
      "content-type": downloaded.headers.get("content-type") ?? "application/octet-stream",
    },
  });
}
