import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TelegramMembership, TelegramUpdate } from "./types.ts";

type Snapshot = { chats: number[]; members: number[] };
const snapshotDigest = "ddf6d269649f95cd3ef03acbfb3c4105a9d41ad12244f70773f8bb9aa1cb373e";

export function loadAccess(memoryPath: string) {
  const snapshot = readFileSync(join(memoryPath, "telegram-access-5281.json"));
  if (createHash("sha256").update(snapshot).digest("hex") !== snapshotDigest)
    throw new Error("Telegram access snapshot does not match the reviewed membership");
  return telegramAccess(JSON.parse(snapshot.toString()) as Snapshot);
}

export function telegramAccess(snapshot: Snapshot) {
  const chats = new Set(snapshot.chats);
  const members = new Set(snapshot.members);
  return (update: TelegramUpdate): boolean => {
    const change = update.my_chat_member;
    if (change) return chats.has(change.chat.id);
    const event =
      update.message ?? update.edited_message ?? update.channel_post ?? update.edited_channel_post;
    if (event)
      return (
        chats.has(event.chat.id) && !event.sender_chat && !!event.from && members.has(event.from.id)
      );
    const callback = update.callback_query;
    if (callback)
      return (
        !!callback.message && chats.has(callback.message.chat.id) && members.has(callback.from.id)
      );
    const reaction = update.message_reaction;
    if (reaction)
      return chats.has(reaction.chat.id) && !!reaction.user && members.has(reaction.user.id);
    return false;
  };
}

export function joinedChat(update: TelegramUpdate): boolean {
  const change = update.my_chat_member;
  if (!change || change.chat.type === "private") return false;
  const present = (member: TelegramMembership) =>
    member.status === "restricted"
      ? member.is_member
      : ["member", "administrator", "creator"].includes(member.status);
  return !present(change.old_chat_member) && present(change.new_chat_member);
}
