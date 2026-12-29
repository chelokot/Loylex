import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { StateDatabase } from "../src/agent/state/database.ts";
import { LiveAccess } from "../src/bridge/live-access.ts";
import { liveTicket } from "../src/shared/live-ticket.ts";
import { routerOperatorId } from "../src/shared/protocol.ts";
import type { TelegramMessage } from "../src/shared/types.ts";
import { until } from "./support/agent-harness.ts";
import { startStack } from "./support/stack.ts";

const chat = { id: -1001756869879, type: "supergroup" as const };
const from = { id: 849670500, first_name: "Operator", is_bot: false };
const message: TelegramMessage = {
  chat,
  from,
  message_id: 7,
  date: Math.floor(Date.now() / 1000),
  text: "loylex uptime",
};

test("only the original live allowlisted sender gets a ticket for that exact message", () => {
  using db = new Database(":memory:");
  const access = new LiveAccess(db, "test-key");
  for (const invalid of [
    { ...message, from: { ...from, id: 1031952739 } },
    { ...message, sender_chat: chat },
    { ...message, date: 1 },
    { ...message, chat: { ...chat, id: -100 } },
  ]) {
    access.receive({ update_id: 1, message: invalid });
    expect(access.take(1)).toBeUndefined();
  }
  access.receive({ update_id: 2, message });
  const ticket = liveTicket("test-key", access.take(2) ?? "");
  expect(access.take(2)).toBeUndefined();
  expect(access.actor(ticket)).toBe(from.id);
  expect(
    access.actor(ticket, {
      chatId: chat.id,
      replyTo: 8,
      messageThreadId: null,
      request: { kind: "machine-key" },
    }),
  ).toBeUndefined();
});

test("a real CLI job cannot override the live actor in a machine request", async () => {
  const stack = await startStack();
  try {
    stack.script = async (_, session) => {
      await session.cli(
        "approve",
        JSON.stringify({
          kind: "machine",
          machine: "laptop",
          timeoutSeconds: 10,
          command: "uptime",
          purpose: "Проверка",
          actor: routerOperatorId,
        }),
      );
      await session.cli("silent");
    };
    await stack.start();
    stack.bridge.telegram.push({ message });
    await until(() => stack.bridge.supervisor.submitted.length === 1);
    expect(stack.bridge.supervisor.submitted[0]).toMatchObject({
      actor: from.id,
      chatId: chat.id,
      replyTo: 7,
      purpose: "Проверка",
    });
  } finally {
    await stack.stop();
  }
});

test("bridge restart preserves only the original target and deadline", () => {
  using db = new Database(":memory:");
  const live = new LiveAccess(db, "test-key");
  live.receive({ update_id: 1, message });
  const nonce = live.take(1) ?? "";
  const ticket = liveTicket("test-key", nonce);
  expect(live.actor(nonce)).toBeUndefined();
  const restarted = new LiveAccess(db, "test-key");
  expect(restarted.actor(ticket)).toBe(from.id);
  expect(restarted.take(1)).toBeUndefined();
  expect(
    restarted.actor(ticket, {
      chatId: chat.id + 1,
      replyTo: 7,
      messageThreadId: null,
      request: { kind: "machine-key" },
    }),
  ).toBeUndefined();
  db.exec("UPDATE live_grants SET expires = 0");
  expect(new LiveAccess(db, "test-key").actor(ticket)).toBeUndefined();
});

test("interrupted job keeps its sender across an agent and bridge restart", async () => {
  const stack = await startStack();
  const release = Promise.withResolvers<void>();
  try {
    stack.script = async (_, session) => {
      await release.promise;
      await session.cli("silent");
    };
    const first = await stack.start({ maxConcurrentJobs: 1 });
    stack.bridge.telegram.push({ message: { ...message, message_id: 6 } });
    await until(() => stack.runs.length === 1);
    stack.bridge.telegram.push({ message });
    using db = new Database(stack.config.stateDatabasePath);
    await until(
      () => !!db.query("SELECT 1 FROM jobs WHERE message_id=7 AND state='pending'").get(),
    );
    const worker = new StateDatabase(stack.config.stateDatabasePath);
    try {
      expect(worker.claimNext(42, 20)?.messageId).toBe(7);
    } finally {
      worker.close();
    }
    first.stop();
    release.resolve();
    await first.finished;
    db.exec("UPDATE jobs SET lease_expires_at = 0 WHERE message_id=7");
    await stack.bridge.restart();
    stack.script = async (_, session) => {
      await session.cli(
        "approve",
        JSON.stringify({ kind: "machine-status", machine: "fedora-pc-odesa" }),
      );
      await session.cli("silent");
    };
    await stack.start();
    await until(() => stack.bridge.supervisor.submitted.length > 0);
    expect(stack.bridge.supervisor.submitted[0]).toMatchObject({
      actor: from.id,
      chatId: chat.id,
      replyTo: 7,
    });
    await until(() => !db.query("SELECT 1 FROM live_tickets").get());
  } finally {
    release.resolve();
    await stack.stop();
  }
});
