import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "../src/agent/bridge.ts";
import {
  type SessionRegistry,
  type SessionSocket,
  startSessionSocket,
} from "../src/agent/session/socket.ts";
import type { JsonObject } from "../src/shared/types.ts";
import { FakeBridge, fakeBot } from "./support/fake-bridge.ts";

type Recorded = { jobId: number; messageId: number; text: string };

let bridge: FakeBridge;
let socket: SessionSocket;
let path: string;
let recorded: Recorded[];
let silenced: number[];
let socketCount = 0;

const noSessions: SessionRegistry = {
  jobForToken: () => null,
  approvalTarget: () => ({ chatId: 0, replyTo: 0, messageThreadId: null }),
  recordSent() {},
  async reportT3() {},
  markSilent() {},
};

function botMessage(messageId: number, extra: JsonObject = {}): JsonObject {
  return {
    message_id: messageId,
    date: 1,
    chat: { id: -100, type: "supergroup" },
    from: { id: fakeBot.id, is_bot: true, first_name: fakeBot.first_name },
    ...extra,
  };
}

function call(route: string, init: RequestInit = {}, token: string | null = null) {
  const headers = new Headers(init.headers);
  if (token !== null) headers.set("x-loylex-session", token);
  return fetch(`http://router${route}`, { ...init, headers, unix: path });
}

function postJson(route: string, body: object, token: string | null = null) {
  return call(
    route,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    token,
  );
}

beforeEach(() => {
  bridge = new FakeBridge();
  recorded = [];
  silenced = [];
  socketCount += 1;
  path = join(tmpdir(), `loylex-session-${process.pid}-${socketCount}.sock`);
  writeFileSync(path, "stale socket from a crashed router");
  socket = startSessionSocket({
    path,
    stateDatabasePath: "",
    bridge: new BridgeClient(bridge.url, bridge.token),
    sessions: {
      jobForToken: (token) => (token === "session-7" ? 7 : null),
      approvalTarget: (jobId) => ({ chatId: -100, replyTo: jobId * 10, messageThreadId: null }),
      recordSent: (jobId, message, text) =>
        recorded.push({ jobId, messageId: message.message_id, text }),
      async reportT3() {},
      markSilent: (jobId) => silenced.push(jobId),
    },
  });
});

afterEach(() => {
  socket.stop();
  bridge.stop();
});

test("forwards Bot API calls verbatim and returns the bridge body and status unchanged", async () => {
  const failure = { ok: false, error_code: 400, description: "Bad Request: chat not found" };
  bridge.telegramResponder = (telegramCall) =>
    telegramCall.method === "sendMessage" ? failure : null;
  const failed = await postJson("/v1/telegram/sendMessage", { chat_id: -100, text: "hi" });
  expect(failed.status).toBe(400);
  expect(await failed.json()).toEqual(failure);
  const succeeded = await postJson("/v1/telegram/getMe", {});
  expect(succeeded.status).toBe(200);
  expect(await succeeded.json()).toEqual({ ok: true, result: fakeBot });
  expect(bridge.calls).toEqual([
    { method: "sendMessage", params: { chat_id: -100, text: "hi" }, files: [] },
    { method: "getMe", params: {}, files: [] },
  ]);
  expect(recorded).toEqual([]);
});

test("records sent messages only for a valid session token and a successful result", async () => {
  bridge.telegramResponder = (telegramCall) => {
    if (telegramCall.method === "sendRichMessage") return { ok: true, result: botMessage(1) };
    if (telegramCall.method === "sendMessage") {
      return { ok: true, result: botMessage(2, { text: "plain text" }) };
    }
    if (telegramCall.method === "editMessageCaption") {
      return { ok: true, result: botMessage(3, { caption: "new caption" }) };
    }
    if (telegramCall.method === "sendDocument") {
      return { ok: false, error_code: 400, description: "Bad Request: file is empty" };
    }
    return null;
  };
  const rich = { chat_id: -100, rich_message: { markdown: "**rich** reply" } };
  await postJson("/v1/telegram/sendRichMessage", rich, "session-7");
  await postJson("/v1/telegram/sendMessage", { chat_id: -100, text: "ignored" }, "session-7");
  await postJson("/v1/telegram/editMessageCaption", { chat_id: -100, message_id: 3 }, "session-7");
  await postJson("/v1/telegram/deleteMessage", { chat_id: -100, message_id: 3 }, "session-7");
  await postJson("/v1/telegram/sendDocument", { chat_id: -100, caption: "x" }, "session-7");
  await postJson("/v1/telegram/sendRichMessage", rich, "unknown-session");
  await postJson("/v1/telegram/sendRichMessage", rich);
  expect(recorded).toEqual([
    { jobId: 7, messageId: 1, text: "**rich** reply" },
    { jobId: 7, messageId: 2, text: "plain text" },
    { jobId: 7, messageId: 3, text: "new caption" },
  ]);
});

test("a sent message is attributed to the session's job and never to a job the caller names", async () => {
  const spoofed = { "x-loylex-origin": "job:99" };
  const send = (token: string | null) =>
    call(
      "/v1/telegram/sendMessage",
      {
        method: "POST",
        headers: { "content-type": "application/json", ...spoofed },
        body: JSON.stringify({ chat_id: -100, text: "hi" }),
      },
      token,
    );
  await send("session-7");
  await send(null);
  expect(bridge.events.map((event) => (event.kind === "sent" ? event.origin : event.kind))).toEqual(
    ["job:7", null],
  );
});

test("forwards multipart files and records every message of an album", async () => {
  bridge.telegramResponder = (telegramCall) =>
    telegramCall.method === "sendMediaGroup"
      ? { ok: true, result: [botMessage(21), botMessage(22)] }
      : null;
  const form = new FormData();
  form.set("params", JSON.stringify({ chat_id: -100, caption: "album caption" }));
  form.set("file0", new File(["first"], "first.jpg"));
  form.set("file1", new File(["second"], "second.mp4"));
  const response = await call(
    "/v1/telegram/sendMediaGroup",
    { method: "POST", body: form },
    "session-7",
  );
  expect(response.status).toBe(200);
  expect(bridge.calls).toEqual([
    {
      method: "sendMediaGroup",
      params: { chat_id: -100, caption: "album caption" },
      files: ["file0", "file1"],
    },
  ]);
  expect(
    bridge.uploads.map((upload) => [
      upload.field,
      upload.name,
      new TextDecoder().decode(upload.bytes),
    ]),
  ).toEqual([
    ["file0", "first.jpg", "first"],
    ["file1", "second.mp4", "second"],
  ]);
  expect(recorded).toEqual([
    { jobId: 7, messageId: 21, text: "album caption" },
    { jobId: 7, messageId: 22, text: "album caption" },
  ]);
});

test("marks the session silent and refuses silent without a known session", async () => {
  const anonymous = await call("/v1/session/silent", { method: "POST" });
  expect(anonymous.status).toBe(400);
  const unknown = await call("/v1/session/silent", { method: "POST" }, "unknown-session");
  expect(unknown.status).toBe(400);
  const known = await call("/v1/session/silent", { method: "POST" }, "session-7");
  expect(known.status).toBe(200);
  expect(silenced).toEqual([7]);
  expect(bridge.calls).toEqual([]);
});

test("a successful reaction from a session answers its job without a message", async () => {
  bridge.telegramResponder = (telegramCall) =>
    telegramCall.method === "setMessageReaction" && telegramCall.params.message_id === 2
      ? { ok: false, error_code: 400, description: "Bad Request: message not found" }
      : null;
  const reaction = (messageId: number, token: string | null) =>
    postJson(
      "/v1/telegram/setMessageReaction",
      { chat_id: -100, message_id: messageId, reaction: [{ type: "emoji", emoji: "👍" }] },
      token,
    );
  await reaction(1, null);
  await reaction(2, "session-7");
  expect(silenced).toEqual([]);
  await reaction(1, "session-7");
  expect(silenced).toEqual([7]);
  expect(recorded).toEqual([]);
});

test("proxies other bridge routes with the bridge token", async () => {
  const media = await call("/v1/media?file_id=AgAD", {}, "session-7");
  expect(await media.text()).toBe("media:AgAD");
  const approval = await postJson("/v1/approvals", { kind: "merge", pr: 12 }, "session-7");
  expect(await approval.json()).toEqual({ id: "1".padStart(32, "0") });
  expect(bridge.approvals).toEqual([
    { chatId: -100, replyTo: 70, messageThreadId: null, request: { kind: "merge", pr: 12 } },
  ]);
  const anonymous = await postJson("/v1/approvals", { kind: "merge", pr: 12 });
  expect(anonymous.status).toBe(400);
  expect((await call(`/v1/approvals/${"1".padStart(32, "0")}`)).status).toBe(400);
  const malformed = await postJson("/v1/approvals", [1], "session-7");
  expect(malformed.status).toBe(400);
  expect(bridge.approvals).toHaveLength(1);
  const missing = await call("/elsewhere");
  expect(missing.status).toBe(404);
});

test("answers 502 when the bridge is unreachable so callers retry", async () => {
  const downPath = `${path}.down`;
  const downSocket = startSessionSocket({
    path: downPath,
    stateDatabasePath: "",
    bridge: new BridgeClient("http://127.0.0.1:9", "token"),
    sessions: noSessions,
  });
  try {
    const response = await fetch("http://router/v1/media?file_id=AgAD", { unix: downPath });
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: string }).error).toStartWith("bridge unreachable");
  } finally {
    downSocket.stop();
  }
});

test("replaces a stale socket file and removes the socket on stop", () => {
  expect(existsSync(path)).toBe(true);
  socket.stop();
  expect(existsSync(path)).toBe(false);
});

test("keeps a request open while the bridge takes longer than the default idle timeout", async () => {
  const slowBridge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch() {
      await Bun.sleep(11_000);
      return Response.json({ ok: true, result: true });
    },
  });
  const slowPath = `${path}.slow`;
  const slowSocket = startSessionSocket({
    path: slowPath,
    stateDatabasePath: "",
    bridge: new BridgeClient(`http://127.0.0.1:${slowBridge.port}`, "token"),
    sessions: noSessions,
  });
  try {
    const response = await fetch("http://router/v1/telegram/sendVideo", {
      method: "POST",
      body: "{}",
      unix: slowPath,
    });
    expect(await response.json()).toEqual({ ok: true, result: true });
  } finally {
    slowSocket.stop();
    slowBridge.stop(true);
  }
}, 20_000);
