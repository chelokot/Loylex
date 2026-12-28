import { expect, test } from "bun:test";
import { LiveAccess } from "../src/bridge/live-access.ts";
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
  const access = new LiveAccess();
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
  const ticket = access.take(2) ?? null;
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
