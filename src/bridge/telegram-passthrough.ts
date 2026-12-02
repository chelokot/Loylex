import { bridgeOnlyTelegramMethods, originHeader } from "../shared/protocol.ts";
import {
  isJsonObject,
  isTelegramApiFieldName,
  telegramApiMaxFileBytes,
  telegramApiMaxFileCount,
  telegramApiMaxTotalFileBytes,
} from "../shared/telegram-api.ts";
import type { JsonObject, TelegramMessage } from "../shared/types.ts";
import type { BotApi } from "./bot-api.ts";
import type { EventLog } from "./event-log.ts";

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

async function multipartPayload(request: Request): Promise<FormData | string> {
  const form = await request.formData();
  const params = parameters(form.get("params"));
  if (typeof params === "string") return params;
  const payload = new FormData();
  for (const [key, value] of Object.entries(params))
    payload.set(key, typeof value === "string" ? value : JSON.stringify(value));
  let files = 0;
  let totalBytes = 0;
  for (const [field, value] of form.entries()) {
    if (field === "params") continue;
    if (!isTelegramApiFieldName(field) || typeof value === "string")
      return `field ${field} must be a named file`;
    if (payload.has(field)) return `field ${field} was provided more than once`;
    if (value.size > telegramApiMaxFileBytes)
      return `file ${field} exceeds ${telegramApiMaxFileBytes} bytes`;
    totalBytes += value.size;
    files += 1;
    payload.set(field, value, value.name);
  }
  if (files === 0 || files > telegramApiMaxFileCount)
    return `multipart requests must contain 1-${telegramApiMaxFileCount} files`;
  if (totalBytes > telegramApiMaxTotalFileBytes)
    return `files exceed ${telegramApiMaxTotalFileBytes} bytes in total`;
  return payload;
}

async function jsonPayload(request: Request): Promise<JsonObject | string> {
  const text = await request.text();
  return text.trim() === "" ? {} : parameters(text);
}

export async function telegramPassthrough(
  request: Request,
  method: string,
  telegram: BotApi,
  log: EventLog,
): Promise<Response> {
  if (bridgeOnly.has(method.toLowerCase()))
    return refusal(403, `${method} belongs to the bridge and cannot be called through it`);
  const payload = request.headers.get("content-type")?.startsWith("multipart/form-data")
    ? await multipartPayload(request)
    : await jsonPayload(request);
  if (typeof payload === "string") return refusal(400, payload);
  const reply = await telegram.forward(method, payload);
  const origin = request.headers.get(originHeader);
  if (reply.body.ok)
    log.append(
      sentMessages(reply.body.result).map((message) => ({
        kind: "sent",
        payload: message,
        origin,
      })),
    );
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
