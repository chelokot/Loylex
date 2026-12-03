import { copiedMessage, type Delivery, forwardedMessage } from "../shared/message-copies.ts";
import { bridgeOnlyTelegramMethods, originHeader } from "../shared/protocol.ts";
import {
  isJsonObject,
  isTelegramApiFieldName,
  telegramApiMaxFileBytes,
  telegramApiMaxFileCount,
  telegramApiMaxTotalFileBytes,
} from "../shared/telegram-api.ts";
import type { JsonObject, JsonValue, TelegramMessage } from "../shared/types.ts";
import { type BotApi, BotApiError } from "./bot-api.ts";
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
  return (await telegram.getChat(value)).id;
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

async function copies(
  params: JsonObject,
  sourceMessageIds: JsonValue | undefined,
  rebuilt: (delivery: Delivery, source: TelegramMessage | null) => TelegramMessage,
  origin: string | null,
  telegram: BotApi,
  log: EventLog,
): Promise<Recorder> {
  const [bot, chat, fromChatId] = await Promise.all([
    telegram.getMe(),
    telegram.getChat(params.chat_id ?? null),
    chatId(params.from_chat_id, telegram),
  ]);
  const sourceIds = messageIds(sourceMessageIds);
  const sources = sourceIds.map((id) => ({ id, message: log.message(fromChatId, id) }));
  const messageThreadId =
    params.message_thread_id === undefined ? null : Number(params.message_thread_id);
  return (result) => {
    const sent = [result].flat() as Array<{ message_id: number }>;
    const paired = sent.length === sources.length;
    return sent.map(({ message_id }, index) => {
      const source = paired ? sources[index] : undefined;
      const copyOf = {
        chat_id: fromChatId,
        message_ids: source === undefined ? sourceIds : [source.id],
      };
      return {
        kind: "sent",
        payload: rebuilt(
          { messageId: message_id, chat, messageThreadId, bot, copyOf },
          source === undefined ? null : source.message,
        ),
        origin,
      };
    });
  };
}

function recorder(
  method: string,
  params: JsonObject,
  origin: string | null,
  telegram: BotApi,
  log: EventLog,
): Promise<Recorder> | Recorder {
  const copy = (delivery: Delivery, source: TelegramMessage | null) =>
    copiedMessage(delivery, source, params);
  switch (method.toLowerCase()) {
    case "deletemessage":
      return deletion(params, params.message_id, telegram);
    case "deletemessages":
      return deletion(params, params.message_ids, telegram);
    case "copymessage":
      return copies(params, params.message_id, copy, origin, telegram, log);
    case "copymessages":
      return copies(params, params.message_ids, copy, origin, telegram, log);
    case "forwardmessages":
      return copies(params, params.message_ids, forwardedMessage, origin, telegram, log);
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
  let record: Recorder;
  try {
    record = await recorder(method, call.params, request.headers.get(originHeader), telegram, log);
  } catch (error) {
    if (!(error instanceof BotApiError)) throw error;
    return refusal(error.errorCode, error.description);
  }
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
