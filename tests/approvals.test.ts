import { afterAll, expect, test } from "bun:test";
import { ApprovalClient } from "../src/bridge/approvals.ts";
import { approvalSubmission } from "../src/bridge/requests.ts";
import type { TelegramCallbackQuery } from "../src/shared/types.ts";

test("merge keeps the reviewed SHA and discards caller-provided identity", () => {
  const request = { kind: "merge", pr: 7, expectedHead: "a".repeat(40) } as const;
  const submission = { chatId: -100, replyTo: 10, messageThreadId: null, request };
  expect(approvalSubmission({ ...submission, actor: 426043802 })).toEqual(submission);
  expect(
    approvalSubmission({ ...submission, request: { ...request, expectedHead: "main" } }),
  ).toBeNull();
});

const identifier = "a".repeat(32);
const received: Array<{
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
}> = [];
const supervisor = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const body = request.method === "POST" ? await request.json() : null;
    received.push({
      method: request.method,
      path,
      authorization: request.headers.get("authorization"),
      body,
    });
    if (path === "/v1/approvals/submit")
      return Response.json({ id: identifier, state: "pending", result: null }, { status: 202 });
    if (path === `/v1/approvals/${identifier}`)
      return Response.json({
        id: identifier,
        state: "done",
        result: { exitCode: 0, output: "ok" },
      });
    if (path === "/v1/approvals/callback")
      return Response.json({ accepted: true, state: "executing" });
    if (path === "/v1/bridge/rollback-agent") return Response.json({ ok: true, slot: "green" });
    if (path === "/v1/bridge/status")
      return Response.json({
        deployedSha: "1".repeat(40),
        activeSlot: "blue",
        components: { bridge: "active", "agent-blue": "active", "agent-green": "inactive" },
      });
    return Response.json({ error: "Approval queue limit reached" }, { status: 400 });
  },
});
afterAll(() => supervisor.stop(true));
const client = new ApprovalClient("bridge-secret", supervisor.url.origin.toString(), "unused");

test("submit sends the protocol request with the Telegram address and returns its status", async () => {
  received.length = 0;
  const status = await client.submit({
    chatId: -100,
    replyTo: 10,
    messageThreadId: null,
    request: { kind: "command", command: "uptime", cwd: null, timeoutSeconds: 30 },
  });
  expect(status).toEqual({ id: identifier, state: "pending", result: null });
  expect(received).toEqual([
    {
      method: "POST",
      path: "/v1/approvals/submit",
      authorization: "Bearer bridge-secret",
      body: {
        chatId: -100,
        replyId: 10,
        threadId: null,
        operation: { kind: "command", command: "uptime", cwd: null, timeoutSeconds: 30 },
      },
    },
  ]);
});

test("status, callback, rollback and deployment status use the supervisor routes", async () => {
  received.length = 0;
  const callback: TelegramCallbackQuery = {
    id: "1",
    from: { id: 426043802, is_bot: false, first_name: "Operator" },
    chat_instance: "1",
    data: `approve:${identifier}`,
  };
  expect(await client.status(identifier)).toEqual({
    id: identifier,
    state: "done",
    result: { exitCode: 0, output: "ok" },
  });
  expect(await client.callback(callback)).toEqual({ accepted: true, state: "executing" });
  expect(await client.rollbackAgent()).toEqual({ ok: true, slot: "green" });
  expect((await client.deploymentStatus()).activeSlot).toBe("blue");
  expect(received.map(({ method, path, body }) => [method, path, body])).toEqual([
    ["GET", `/v1/approvals/${identifier}`, null],
    ["POST", "/v1/approvals/callback", callback],
    ["POST", "/v1/bridge/rollback-agent", {}],
    ["GET", "/v1/bridge/status", null],
  ]);
});

test("a supervisor refusal surfaces its status and message", async () => {
  await expect(client.status("b".repeat(32))).rejects.toThrow(
    `Supervisor 400: ${JSON.stringify({ error: "Approval queue limit reached" })}`,
  );
});
