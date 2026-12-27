import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t3Request } from "../src/agent/t3.ts";
import { type ApprovalRequest, routerOperatorId } from "../src/shared/protocol.ts";
import { eventually, type RouterClient, TestBridge } from "./support/bridge.ts";
import type { RecordedCall } from "./support/fake-telegram.ts";

let bridge: TestBridge;
const ackers: Timer[] = [];
const cleanups: Array<() => void> = [];

afterEach(async () => {
  for (const acker of ackers.splice(0)) clearInterval(acker);
  for (const cleanup of cleanups.splice(0)) cleanup();
  await bridge.stop();
});

const operatorMessages = () =>
  bridge.telegram
    .callsOf("sendRichMessage")
    .filter((call) => call.params.chat_id === routerOperatorId)
    .map((call: RecordedCall) => (call.params.rich_message as { markdown: string }).markdown);

function ackEverything(router: RouterClient): void {
  let acked = 0;
  ackers.push(
    setInterval(() => {
      const last = router.events.at(-1)?.seq ?? 0;
      if (last === acked) return;
      acked = last;
      router.ack(last);
    }, 20),
  );
}

test("a connected idle router keeps the bridge out of safe mode", async () => {
  bridge = await new TestBridge({ timings: { routerOfflineMs: 300 } }).start();
  const router = await bridge.router({ generation: 1, after: null });
  ackEverything(router);
  bridge.telegram.push({ message: bridge.telegram.message(-100, "acked") });
  await Bun.sleep(900);
  expect(operatorMessages()).toEqual([]);
  expect(router.events.filter((event) => event.kind === "bridge")).toEqual([]);
});

test("without a router the operator is told once, gets /status and /rollback, and hears when it returns", async () => {
  bridge = await new TestBridge({ timings: { routerOfflineMs: 300 } }).start();
  await eventually(() => expect(operatorMessages()).toHaveLength(1), 3_000);
  expect(operatorMessages()[0]).toContain("`0123abc`");
  await Bun.sleep(600);
  expect(operatorMessages()).toHaveLength(1);

  const operator = { id: routerOperatorId, is_bot: false, first_name: "Andrii" };
  const command = (text: string, from = operator) =>
    bridge.telegram.push({
      message: { ...bridge.telegram.message(from.id, text), from },
    });
  command("/status");
  await eventually(() => expect(operatorMessages()).toHaveLength(2));
  expect(operatorMessages()[1]).toContain("активный слот: **blue**");
  expect(operatorMessages()[1]).toContain("- agent-green: inactive");
  command("/rollback@loylex_bot");
  await eventually(() => expect(operatorMessages()).toHaveLength(3));
  expect(bridge.supervisor.rollbacks).toBe(1);
  expect(operatorMessages()[2]).toBe("Агент переключён на слот **green**.");
  command("help");
  await eventually(() => expect(operatorMessages()).toHaveLength(4));
  expect(operatorMessages()[3]).toContain("/rollback");
  command("/rollback", { id: 99, is_bot: false, first_name: "Stranger" });
  await Bun.sleep(100);
  expect(bridge.supervisor.rollbacks).toBe(1);

  const router = await bridge.router({ generation: 1, after: null });
  const offline = await router.waitFor((event) => event.kind === "bridge");
  expect(offline.payload).toMatchObject({ notice: "router_offline", since: expect.any(String) });
  ackEverything(router);
  await eventually(() => expect(operatorMessages()).toHaveLength(5));
  expect(operatorMessages()[4]).toBe("**Роутер снова на связи.**");
  await router.waitFor(
    (event) => event.kind === "bridge" && event.payload.notice === "router_online",
  );
});

test("a connected router that stops acknowledging pending events triggers safe mode", async () => {
  bridge = await new TestBridge({ timings: { routerOfflineMs: 300 } }).start();
  const router = await bridge.router({ generation: 1, after: null });
  bridge.telegram.push({ message: bridge.telegram.message(-100, "never acked") });
  await router.waitFor((event) => event.kind === "update");
  await eventually(() => expect(operatorMessages()).toHaveLength(1), 3_000);
  await router.waitFor(
    (event) => event.kind === "bridge" && event.payload.notice === "router_offline",
  );
});

test("approvals are forwarded to the supervisor and their callbacks are answered by the bridge", async () => {
  bridge = await new TestBridge().start();
  const request: ApprovalRequest = {
    kind: "command",
    command: "ls",
    cwd: null,
    timeoutSeconds: 30,
  };
  const submitted = await bridge.fetch("/v1/approvals", {
    method: "POST",
    body: JSON.stringify({ chatId: -100, replyTo: 9, messageThreadId: 4, request }),
  });
  expect(submitted.status).toBe(202);
  expect(await submitted.json()).toEqual({ id: "a".repeat(32), state: "pending", result: null });
  const queries = [
    t3Request(["status", "home", "mcp:t"]),
    t3Request(["connection", "home"]),
    t3Request(["read", "home", "mcp:t"]),
  ];
  const answers = [];
  for (const query of queries) {
    const response = await bridge.fetch("/v1/approvals", {
      method: "POST",
      body: JSON.stringify({ chatId: -100, replyTo: 9, messageThreadId: null, request: query }),
    });
    expect(response.status).toBe(202);
    answers.push(await response.json());
  }
  expect(answers).toEqual([
    { machine: "home", threadId: "mcp:t", runId: null, status: "idle" },
    { machine: "home", state: "disconnected" },
    { id: "a".repeat(32), state: "pending", result: null },
  ]);
  expect(bridge.supervisor.submitted).toEqual([
    { chatId: -100, replyTo: 9, messageThreadId: 4, request },
    ...queries.map((query) => ({
      chatId: -100,
      replyTo: 9,
      messageThreadId: null,
      request: query,
    })),
  ]);
  for (const invalidRequest of [{ kind: "shell" }, { kind: "t3-status", machine: "home" }]) {
    const invalid = await bridge.fetch("/v1/approvals", {
      method: "POST",
      body: JSON.stringify({ chatId: -100, replyTo: 9, request: invalidRequest }),
    });
    expect(invalid.status).toBe(400);
  }
  expect(await (await bridge.fetch(`/v1/approvals/${"b".repeat(32)}`)).json()).toMatchObject({
    id: "b".repeat(32),
    state: "done",
  });

  const router = await bridge.router({ generation: 1, after: null });
  bridge.telegram.push({
    callback_query: {
      id: "callback-1",
      from: { id: routerOperatorId, is_bot: false, first_name: "Andrii" },
      chat_instance: "instance",
      data: `approve:${"a".repeat(32)}`,
    },
  });
  await eventually(() =>
    expect(bridge.telegram.callsOf("answerCallbackQuery")[0]?.params).toEqual({
      callback_query_id: "callback-1",
      text: "Одобрено; операция выполняется",
    }),
  );
  expect(bridge.supervisor.callbacks.map((callback) => callback.id)).toEqual(["callback-1"]);
  await router.waitFor((event) => event.kind === "update" && "callback_query" in event.payload);
});

test("machine commands, sessions and queries reach the supervisor as typed requests", async () => {
  bridge = await new TestBridge().start();
  const submit = (request: unknown) =>
    bridge.fetch("/v1/approvals", {
      method: "POST",
      body: JSON.stringify({ chatId: -100, replyTo: 9, messageThreadId: null, request }),
    });
  const accepted = [
    { kind: "machine", machine: "fedora-pc-odesa", command: "rocm-smi", timeoutSeconds: 60 },
    { kind: "machine-status", machine: "fedora-pc-odesa" },
    { kind: "machine-key" },
    { kind: "machine-session", machine: "fedora-pc-odesa", minutes: 5 },
    { kind: "machine-session-run", session: "a".repeat(32), command: "uptime", timeoutSeconds: 30 },
  ];
  for (const request of accepted) expect((await submit(request)).status).toBe(202);
  for (const request of [
    { kind: "machine", machine: "fedora-pc-odesa", timeoutSeconds: 60 },
    { kind: "machine", command: "ls", timeoutSeconds: 60 },
    { kind: "machine-status" },
    { kind: "machine-session", machine: "fedora-pc-odesa" },
    { kind: "machine-session-run", command: "uptime", timeoutSeconds: 30 },
    { kind: "telegram", purpose: "Greet", calls: [] },
    { kind: "telegram", calls: "[]" },
    { kind: "telegram-login", apiId: 1, apiHash: "a" },
    { kind: "telegram-login-answer" },
  ])
    expect((await submit(request)).status).toBe(400);
  expect(bridge.supervisor.submitted.map((submission) => submission.request)).toEqual([
    {
      kind: "machine",
      machine: "fedora-pc-odesa",
      command: "rocm-smi",
      cwd: null,
      timeoutSeconds: 60,
    },
    { kind: "machine-status", machine: "fedora-pc-odesa" },
    { kind: "machine-key" },
    { kind: "machine-session", machine: "fedora-pc-odesa", minutes: 5 },
    {
      kind: "machine-session-run",
      session: "a".repeat(32),
      command: "uptime",
      cwd: null,
      timeoutSeconds: 30,
    },
  ]);
});

test("the legacy export reads the v1 tables that move to the agent from a read-only mount", async () => {
  const mount = mkdtempSync(join(tmpdir(), "loylex-legacy-"));
  const path = join(mount, "loylex.sqlite");
  const legacy = new Database(path, { create: true });
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE mines_players (user_id INTEGER PRIMARY KEY, balance INTEGER);
    INSERT INTO mines_players VALUES (7, 120), (8, 0);
    CREATE TABLE messages (chat_id INTEGER, message_id INTEGER);
  `);
  legacy.close();
  chmodSync(mount, 0o555);
  cleanups.push(() => {
    chmodSync(mount, 0o755);
    rmSync(mount, { recursive: true, force: true });
  });
  bridge = await new TestBridge({ legacyDatabasePath: path }).start();
  const exported = (await (await bridge.fetch("/v1/legacy/export")).json()) as Record<
    string,
    unknown[]
  >;
  expect(exported.mines_players).toEqual([
    { user_id: 7, balance: 120 },
    { user_id: 8, balance: 0 },
  ]);
  expect(exported.jobs).toEqual([]);
  expect(Object.keys(exported).sort()).toEqual([
    "job_steers",
    "jobs",
    "mines_players",
    "outbound_messages",
    "user_progress",
  ]);
});

test("the legacy export refuses a database whose writer did not stop cleanly", async () => {
  bridge = await new TestBridge().start();
  const writer = new Database(bridge.config.legacyDatabasePath, { create: true });
  writer.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE mines_players (user_id INTEGER PRIMARY KEY, balance INTEGER);
    INSERT INTO mines_players VALUES (7, 120);
  `);
  const refused = await bridge.fetch("/v1/legacy/export");
  expect(refused.status).toBe(502);
  expect(((await refused.json()) as { error: string }).error).toContain("stop the v1 bridge");
  writer.close();
  expect(
    ((await (await bridge.fetch("/v1/legacy/export")).json()) as { mines_players: unknown[] })
      .mines_players,
  ).toEqual([{ user_id: 7, balance: 120 }]);
});
