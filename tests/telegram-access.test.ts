import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { joinedChat, loadAccess, telegramAccess } from "../src/shared/access.ts";
import type { TelegramChat, TelegramUpdate } from "../src/shared/types.ts";
import { until } from "./support/agent-harness.ts";
import { richTexts, startStack } from "./support/stack.ts";

const group: TelegramChat = { id: -100900, type: "supergroup" };
const other: TelegramChat = { id: -100777, type: "supergroup" };
const member = { id: 11, first_name: "member", is_bot: false };
const outsider = { ...member, id: 123 };
const allowedUpdate = telegramAccess({ chats: [group.id, -100901], members: [member.id] });
const join = (chat: TelegramChat): TelegramUpdate => ({
  update_id: 1,
  my_chat_member: {
    chat,
    old_chat_member: { status: "left" },
    new_chat_member: { status: "member" },
  },
});

test("only identified snapshot members in either permitted chat can start or control tasks", () => {
  const message = { message_id: 1, date: 1, chat: group, from: member };
  expect(allowedUpdate({ update_id: 1, message })).toBe(true);
  expect(
    allowedUpdate({
      update_id: 2,
      channel_post: { ...message, chat: { type: "channel", id: -100901 } },
    }),
  ).toBe(true);
  expect(allowedUpdate({ update_id: 3, message: { ...message, chat: other } })).toBe(false);
  expect(
    allowedUpdate({
      update_id: 4,
      message: { ...message, from: outsider, reply_to_message: message },
    }),
  ).toBe(false);
  expect(allowedUpdate({ update_id: 5, edited_message: { ...message, from: outsider } })).toBe(
    false,
  );
  expect(allowedUpdate({ update_id: 6, message: { ...message, sender_chat: group } })).toBe(false);
  expect(
    allowedUpdate({
      update_id: 7,
      callback_query: { id: "a", chat_instance: "1", message, from: outsider },
    }),
  ).toBe(false);
  expect(
    allowedUpdate({
      update_id: 8,
      message: { ...message, chat: { type: "private", id: member.id } },
    }),
  ).toBe(false);
  expect(allowedUpdate(join(group))).toBe(true);
  expect(
    joinedChat({
      update_id: 9,
      my_chat_member: {
        chat: other,
        old_chat_member: { status: "member" },
        new_chat_member: { status: "administrator" },
      },
    }),
  ).toBe(false);
});

test("a new outside group gets one notice before exit and cannot start work", async () => {
  const stack = await startStack();
  try {
    stack.allow = allowedUpdate;
    await stack.start();
    const api = stack.bridge.telegram;
    const send = (chat: TelegramChat, from: typeof member, text: string) =>
      api.push({ message: api.message(chat.id, text, { chat, from }) });
    api.push(join(group));
    api.push(join(other));
    send(other, member, "loylex outside");
    send(group, outsider, "loylex outsider");
    send(group, member, "loylex accepted");
    await until(() => stack.runs.length === 1 && api.callsOf("leaveChat").length === 1);
    expect(stack.runs[0]?.prompt).toContain("loylex accepted");
    expect(stack.runs[0]?.prompt).not.toContain("loylex outsider");
    expect(richTexts(stack, other.id)).toEqual([expect.stringContaining("@Chelokot")]);
    expect(api.callsOf("leaveChat")[0]?.params.chat_id).toBe(other.id);
  } finally {
    await stack.stop();
  }
});

test("a modified membership file cannot grant access", () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), "access-"));
  try {
    writeFileSync(
      pathJoin(dir, "telegram-access-5281.json"),
      JSON.stringify({ chats: [other.id], members: [outsider.id] }),
    );
    expect(() => loadAccess(dir)).toThrow("does not match");
  } finally {
    rmSync(dir, { recursive: true });
  }
});
