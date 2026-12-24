import { stat } from "node:fs/promises";
import {
  isJsonObject,
  isTelegramApiFieldName,
  isTelegramApiMethod,
  telegramApiMaxFileBytes,
  telegramApiMaxFileCount,
  telegramApiMaxTotalFileBytes,
} from "../shared/telegram-api.ts";
import type { JsonObject, JsonValue } from "../shared/types.ts";
import { routerSocketPath } from "./config.ts";
import { retryTransient } from "./retry.ts";
import { sessionTokenHeader } from "./session/socket.ts";

export type UploadFile = { field: string; path: string; filename: string };

export const deliveryFlags = ["--reply-to", "--thread"] as const;

export async function routerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const sessionToken = process.env.LOYLEX_SESSION_TOKEN;
  if (sessionToken) headers.set(sessionTokenHeader, sessionToken);
  const response = await fetch(`http://loylex-router${path}`, {
    ...init,
    headers,
    unix: routerSocketPath(),
  });
  if (!response.ok) throw new Error(`Bridge ${response.status}: ${await response.text()}`);
  return response;
}

export function requestJson<T = unknown>(
  path: string,
  init: RequestInit = {},
  retry = false,
): Promise<T> {
  const operation = async (): Promise<T> => (await (await routerFetch(path, init)).json()) as T;
  return retry ? retryTransient(operation) : operation();
}

export function jsonPost(body: JsonObject): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function multipart(params: JsonObject, files: UploadFile[]): FormData {
  const form = new FormData();
  form.set("params", JSON.stringify(params));
  for (const file of files) form.set(file.field, Bun.file(file.path), file.filename);
  return form;
}

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export async function jsonArgument(value: string | undefined, usage: string): Promise<JsonValue> {
  if (value === undefined) throw new Error(usage);
  const text = value.startsWith("@") ? await Bun.file(value.slice(1)).text() : value;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    throw new Error(`${value} is not valid JSON\n${usage}`);
  }
}

export async function jsonObjectArgument(
  value: string | undefined,
  usage: string,
): Promise<JsonObject> {
  const parsed = await jsonArgument(value, usage);
  if (!isJsonObject(parsed)) throw new Error(`${value} is not a JSON object\n${usage}`);
  return parsed;
}

export function chatIdArgument(value: string | undefined, usage: string): number {
  const parsed = Number(value);
  if (value === undefined || !/^-?\d+$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(usage);
  }
  return parsed;
}

export function positiveIdArgument(value: string | undefined, usage: string): number {
  const parsed = chatIdArgument(value, usage);
  if (parsed <= 0) throw new Error(usage);
  return parsed;
}

export function splitFlags<Flag extends string>(
  arguments_: string[],
  flags: readonly Flag[],
): { positional: string[]; values: Map<Flag, string> } {
  const positional = [...arguments_];
  const values = new Map<Flag, string>();
  for (const index of [-2, 1]) {
    for (;;) {
      const flag = flags.find((candidate) => candidate === positional.at(index));
      const value = positional.at(index + 1);
      if (flag === undefined || value === undefined || values.has(flag)) break;
      values.set(flag, value);
      positional.splice(index, 2);
    }
  }
  return { positional, values };
}

export function deliveryParams(values: ReadonlyMap<string, string>, usage: string): JsonObject {
  const replyTo = values.get("--reply-to");
  const threadId = values.get("--thread");
  return {
    ...(replyTo === undefined
      ? {}
      : {
          reply_parameters: {
            message_id: positiveIdArgument(replyTo, usage),
            allow_sending_without_reply: true,
          },
        }),
    ...(threadId === undefined ? {} : { message_thread_id: positiveIdArgument(threadId, usage) }),
  };
}

export async function telegramCall(
  method: string,
  params: JsonObject,
  files: UploadFile[] = [],
): Promise<unknown> {
  if (!isTelegramApiMethod(method)) throw new Error(`invalid Telegram method: ${method}`);
  if (files.length > telegramApiMaxFileCount) {
    throw new Error(`at most ${telegramApiMaxFileCount} files may be uploaded`);
  }
  let totalBytes = 0;
  for (const [index, file] of files.entries()) {
    if (!isTelegramApiFieldName(file.field)) throw new Error(`invalid file field: ${file.field}`);
    if (files.findIndex((other) => other.field === file.field) !== index) {
      throw new Error(`duplicate file field: ${file.field}`);
    }
    const fileStats = await stat(file.path);
    if (!fileStats.isFile()) throw new Error(`file is not regular: ${file.path}`);
    if (fileStats.size > telegramApiMaxFileBytes) {
      throw new Error(`file is larger than ${telegramApiMaxFileBytes} bytes: ${file.path}`);
    }
    totalBytes += fileStats.size;
    if (totalBytes > telegramApiMaxTotalFileBytes) {
      throw new Error(`files exceed ${telegramApiMaxTotalFileBytes} bytes in total`);
    }
  }
  const response = await requestJson<{ result: unknown }>(
    `/v1/telegram/${method}`,
    files.length === 0 ? jsonPost(params) : { method: "POST", body: multipart(params, files) },
  );
  return response.result;
}
