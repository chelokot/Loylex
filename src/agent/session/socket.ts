import { rmSync } from "node:fs";
import { type ApprovalSubmission, originHeader } from "../../shared/protocol.ts";
import { isJsonObject } from "../../shared/telegram-api.ts";
import type { JsonObject, TelegramMessage } from "../../shared/types.ts";
import { type BridgeClient, jobOrigin } from "../bridge.ts";
import { runMemory } from "./memory.ts";

export const sessionTokenHeader = "x-loylex-session";

export type ApprovalTarget = Omit<ApprovalSubmission, "request">;

export type SessionRegistry = {
  jobForToken(token: string): number | null;
  approvalTarget(jobId: number): ApprovalTarget;
  recordSent(jobId: number, message: TelegramMessage, text: string): void;
  markSilent(jobId: number): void;
  guestChat(jobId: number): number | null;
  replyAsGuest(jobId: number, markdown: string): Promise<void>;
};

export type SessionSocket = { stop(): void };

const bridgeTimeoutMs = 600_000;
const unforwardedHeaders = [
  sessionTokenHeader,
  originHeader,
  "authorization",
  "host",
  "content-length",
];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMessage(value: unknown): value is TelegramMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.message_id === "number" &&
    typeof candidate.chat === "object" &&
    candidate.chat !== null
  );
}

async function requestParams(body: ArrayBuffer, contentType: string): Promise<JsonObject> {
  if (!contentType.startsWith("multipart/form-data")) {
    return JSON.parse(new TextDecoder().decode(body)) as JsonObject;
  }
  const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
  const params = form.get("params");
  return typeof params === "string" ? (JSON.parse(params) as JsonObject) : {};
}

function requestText(params: JsonObject): string {
  const richMessage = params.rich_message;
  const candidates = [
    isJsonObject(richMessage) ? richMessage.markdown : null,
    params.text,
    params.caption,
  ];
  const text = candidates.find((candidate) => typeof candidate === "string");
  return typeof text === "string" ? text : "";
}

function telegramRefusal(description: string): Response {
  return Response.json({ ok: false, error_code: 400, description }, { status: 400 });
}

// The chat that summoned a guest only takes its one reply, which `loylex send` delivers.
async function guestReply(
  sessions: SessionRegistry,
  jobId: number,
  method: string,
  params: JsonObject,
  multipart: boolean,
): Promise<Response> {
  const richMessage = params.rich_message;
  if (
    method !== "sendRichMessage" ||
    multipart ||
    !isJsonObject(richMessage) ||
    typeof richMessage.markdown !== "string"
  ) {
    return telegramRefusal(
      "Loylex is a guest in this chat: its only message is the reply that `loylex send` sets, without media",
    );
  }
  try {
    await sessions.replyAsGuest(jobId, richMessage.markdown);
  } catch (error) {
    return telegramRefusal(`the guest reply failed: ${errorText(error)}`);
  }
  return Response.json({ ok: true, result: true });
}

async function recordSent(
  sessions: SessionRegistry,
  jobId: number,
  responseBody: ArrayBuffer,
  requestBody: ArrayBuffer,
  contentType: string,
): Promise<void> {
  const payload = JSON.parse(new TextDecoder().decode(responseBody)) as {
    ok: boolean;
    result: unknown;
  };
  if (payload.ok !== true) return;
  const messages = (Array.isArray(payload.result) ? payload.result : [payload.result]).filter(
    isMessage,
  );
  if (messages.length === 0) return;
  const fallbackText = requestText(await requestParams(requestBody, contentType));
  for (const message of messages) {
    const text = [message.text, message.caption].find((value) => typeof value === "string");
    sessions.recordSent(jobId, message, text ?? fallbackText);
  }
}

export function startSessionSocket(options: {
  path: string;
  bridge: BridgeClient;
  sessions: SessionRegistry;
  stateDatabasePath: string;
}): SessionSocket {
  const { bridge, sessions } = options;

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const token = request.headers.get(sessionTokenHeader);
    const jobId = token === null ? null : sessions.jobForToken(token);
    if (request.method === "POST" && url.pathname === "/v1/session/silent") {
      if (jobId === null) {
        return Response.json({ error: "a valid session token is required" }, { status: 400 });
      }
      if (sessions.guestChat(jobId) !== null) {
        return Response.json(
          { error: "a guest job must answer the chat that summoned it" },
          { status: 400 },
        );
      }
      sessions.markSilent(jobId);
      return Response.json({ ok: true });
    }
    if (request.method === "POST" && url.pathname === "/v1/memory") {
      if (jobId === null) {
        return Response.json({ error: "memory needs a session token" }, { status: 400 });
      }
      return runMemory(options.stateDatabasePath, jobId, await request.text());
    }
    if (!url.pathname.startsWith("/v1/")) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    const headers = new Headers(request.headers);
    for (const name of unforwardedHeaders) headers.delete(name);
    if (jobId !== null) headers.set(originHeader, jobOrigin(jobId));
    const forward = (body: string | ArrayBuffer | null) =>
      bridge
        .fetch(
          url.pathname + url.search,
          { method: request.method, headers, body },
          bridgeTimeoutMs,
        )
        .catch((error: unknown) =>
          Response.json({ error: `bridge unreachable: ${errorText(error)}` }, { status: 502 }),
        );
    if (request.method === "POST" && url.pathname === "/v1/approvals") {
      if (jobId === null) {
        return Response.json({ error: "approvals need a session token" }, { status: 400 });
      }
      const approvalRequest: unknown = await request.json().catch(() => null);
      if (!isJsonObject(approvalRequest)) {
        return Response.json(
          { error: "the approval request must be a JSON object" },
          { status: 400 },
        );
      }
      return forward(
        JSON.stringify({ ...sessions.approvalTarget(jobId), request: approvalRequest }),
      );
    }
    const body =
      request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
    if (jobId === null || body === null || !url.pathname.startsWith("/v1/telegram/")) {
      return forward(body);
    }
    const contentType = headers.get("content-type") ?? "";
    const guestChatId = sessions.guestChat(jobId);
    if (guestChatId !== null) {
      const params = await requestParams(body, contentType);
      if (Number(params.chat_id) === guestChatId) {
        return guestReply(
          sessions,
          jobId,
          url.pathname.slice("/v1/telegram/".length),
          params,
          contentType.startsWith("multipart/form-data"),
        );
      }
    }
    const response = await forward(body);
    const responseBody = await response.arrayBuffer();
    if (response.ok) {
      if (url.pathname === "/v1/telegram/setMessageReaction") sessions.markSilent(jobId);
      await recordSent(sessions, jobId, responseBody, body, contentType).catch((error: unknown) =>
        console.error(
          JSON.stringify({
            level: "error",
            jobId,
            event: "session_message_record_failed",
            message: errorText(error),
          }),
        ),
      );
    }
    return new Response(responseBody, { status: response.status, headers: response.headers });
  }

  rmSync(options.path, { force: true });
  const unixServerWithoutIdleTimeout = { unix: options.path, idleTimeout: 0, fetch: handle };
  const server = Bun.serve(unixServerWithoutIdleTimeout as unknown as Bun.Serve.Options<undefined>);
  return {
    stop() {
      server.stop(true);
      rmSync(options.path, { force: true });
    },
  };
}
