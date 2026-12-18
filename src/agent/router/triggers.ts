import { agentMessageText, messageText, quoteText } from "../../shared/message-text.ts";
import type { TelegramMessage } from "../../shared/types.ts";
import type { BotIdentity } from "../telegram.ts";

const stopPattern = /^\/stop(?:@[a-z0-9_]+)?$/iu;
const tasksPattern = /^\/tasks(?:@[a-z0-9_]+)?$/iu;
const cancelPattern = /^\/cancel_(\d+)(?:@([a-z0-9_]+))?$/iu;
const resumePattern = /^\/resume_(\d+)(?:@([a-z0-9_]+))?$/iu;
const helpPattern = /^\/(?:start|help)(?:@([a-z0-9_]+))?$/iu;
const newChatCommandPattern = /^\/newchat(?:@[a-z0-9_]+)?(?:\s+[\s\S]*)?$/iu;
const newChatPattern = /^\/newchat(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/iu;

export type TriggerDecision = {
  prompt: string;
  kind: "prefix" | "mention" | "private" | "reply";
};

const triggerBoundary = "[^\\p{L}\\p{N}_]";
const leyloHead = "(?:л(?:[аеёиоуыя]й|ои|[иа]н|яр)|дуй)";
const leyloSuffix = "(?:кс|п(?:икс|ий)|шк[аи]|чк[аи]|ин[аоя]|к|чик|г[аи]|с)";
const leyloCompound = "о(?!бакс)\\p{L}{3,}";
const leyloVariants = `${leyloHead}(?:др|[лд])(?:[аеёиоуыяю]{0,2}${leyloSuffix}?|${leyloCompound})`;
const emptyPrompt = "Ответь на это сообщение.";

function escapeRegExp(value: string): string {
  return value.replaceAll(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
}

function triggerNamePattern(name: string): string {
  return name === "лейло" ? leyloVariants : escapeRegExp(name);
}

function startsWithTrigger(text: string, triggerNames: readonly string[]): boolean {
  return (
    triggerNames.length > 0 &&
    new RegExp(
      `^\\s*(?:${triggerNames.map(triggerNamePattern).join("|")})(?=$|${triggerBoundary})`,
      "iu",
    ).test(text)
  );
}

function mentionsBot(text: string, username: string): boolean {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_@])@${escapeRegExp(username)}(?![\\p{L}\\p{N}_])`,
    "iu",
  ).test(text);
}

function withQuote(quote: string, prompt: string): string {
  const text = quote.trim();
  return text ? `> In reply to: ${JSON.stringify(text)}\n${prompt}` : prompt;
}

export function promptWithQuote(message: TelegramMessage, prompt: string): string {
  return withQuote(quoteText(message.quote), prompt);
}

// A guest sees no chat history, so the message it was summoned under travels with the prompt.
export function guestPrompt(message: TelegramMessage): string {
  const reply = message.reply_to_message;
  return withQuote(
    quoteText(message.quote) || (reply ? agentMessageText(reply) : ""),
    agentMessageText(message).trim() || emptyPrompt,
  );
}

export function isSlashCommand(message: TelegramMessage): boolean {
  return messageText(message).trimStart().startsWith("/");
}

function mentionsAnotherBot(mention: string | undefined, botUsername: string | undefined): boolean {
  return Boolean(
    mention && botUsername && mention.toLocaleLowerCase() !== botUsername.toLocaleLowerCase(),
  );
}

export function isNewChatCommand(message: TelegramMessage): boolean {
  return newChatCommandPattern.test(messageText(message).trim());
}

export function newChatPrompt(message: TelegramMessage, botUsername?: string): string | null {
  const match = messageText(message).trim().match(newChatPattern);
  if (!match || mentionsAnotherBot(match[1], botUsername)) {
    return null;
  }
  return match[2]?.trim() || emptyPrompt;
}

export function isStopCommand(
  message: TelegramMessage,
  botUserId: number,
  botUsername?: string,
): boolean {
  const target = message.reply_to_message?.from;
  if (target && target.id !== botUserId && target.is_bot) {
    return false;
  }
  const text = messageText(message).trim();
  const match = text.match(stopPattern);
  if (!match) {
    return false;
  }
  const mention = text.slice("/stop".length).trim();
  if (!mention || !botUsername) {
    return true;
  }
  return mention.slice(1).toLocaleLowerCase() === botUsername.toLocaleLowerCase();
}

export function isOwnReply(message: TelegramMessage): boolean {
  const repliedUserId = message.reply_to_message?.from?.id;
  return repliedUserId !== undefined && repliedUserId === message.from?.id;
}

export function steerCommandText(
  message: TelegramMessage,
  botUserId: number,
  botUsername?: string,
): string | null {
  if (message.reply_to_message?.from?.id !== botUserId && !isOwnReply(message)) return null;
  const match = messageText(message)
    .trim()
    .match(/^\/steer(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/iu);
  if (!match || mentionsAnotherBot(match[1], botUsername)) return null;
  return match[2]?.trim() ?? "";
}

export function isTasksCommand(message: TelegramMessage, botUsername?: string): boolean {
  const text = messageText(message).trim();
  if (!tasksPattern.test(text)) {
    return false;
  }
  const mention = text.slice("/tasks".length).trim();
  if (!mention || !botUsername) {
    return true;
  }
  return mention.slice(1).toLocaleLowerCase() === botUsername.toLocaleLowerCase();
}

export function isHelpCommand(message: TelegramMessage, botUsername?: string): boolean {
  const text = messageText(message).trim();
  const match = text.match(helpPattern);
  if (!match) {
    return false;
  }
  const mention = match[1];
  return (
    !mention || !botUsername || mention.toLocaleLowerCase() === botUsername.toLocaleLowerCase()
  );
}

function commandMentionMatches(
  mention: string | undefined,
  botUsername: string | undefined,
): boolean {
  return (
    !mention || !botUsername || mention.toLocaleLowerCase() === botUsername.toLocaleLowerCase()
  );
}

export function cancelTaskMessageId(message: TelegramMessage, botUsername?: string): number | null {
  const text = messageText(message).trim();
  const match = text.match(cancelPattern);
  if (!match) {
    return null;
  }
  const mention = match[2];
  if (mention && botUsername && mention.toLocaleLowerCase() !== botUsername.toLocaleLowerCase()) {
    return null;
  }
  const messageId = Number.parseInt(match[1] ?? "", 10);
  return Number.isSafeInteger(messageId) && messageId > 0 ? messageId : null;
}

export function resumeTaskMessageId(message: TelegramMessage, botUsername?: string): number | null {
  const text = messageText(message).trim();
  const match = text.match(resumePattern);
  if (!match) {
    return null;
  }
  const mention = match[2];
  if (mention && botUsername && mention.toLocaleLowerCase() !== botUsername.toLocaleLowerCase()) {
    return null;
  }
  const messageId = Number.parseInt(match[1] ?? "", 10);
  return Number.isSafeInteger(messageId) && messageId > 0 ? messageId : null;
}

export function blindTrigger(
  message: TelegramMessage,
  bot: BotIdentity,
  triggerNames: readonly string[],
): TriggerDecision | null {
  const text = messageText(message);
  const marker = /(^|\s)\/blind(?:@([a-z0-9_]+))?(?=\s|$)/giu;
  let found = false;
  const cleaned = text
    .replace(marker, (token, space: string, mention: string | undefined) => {
      if (!commandMentionMatches(mention, bot.username)) {
        return token;
      }
      found = true;
      return space;
    })
    .trim();
  if (!found) {
    return null;
  }
  const stripped = { ...message, text: cleaned };
  delete stripped.entities;
  delete stripped.caption;
  const trigger = detectTrigger(stripped, bot, triggerNames);
  if (trigger) {
    return trigger;
  }
  // A leading /blind is also a standalone command in groups.
  return /^\/blind(?:@[a-z0-9_]+)?(?=\s|$)/iu.test(text.trim())
    ? { kind: "prefix", prompt: cleaned || emptyPrompt }
    : null;
}

export function detectTrigger(
  message: TelegramMessage,
  bot: BotIdentity,
  triggerNames: readonly string[],
): TriggerDecision | null {
  const text = messageText(message);
  const prompt = agentMessageText(message).trim();
  if (isSlashCommand(message)) {
    return null;
  }
  if (startsWithTrigger(text, triggerNames)) {
    return { kind: "prefix", prompt };
  }

  if (mentionsBot(text, bot.username)) {
    return { kind: "mention", prompt };
  }

  if (message.reply_to_message?.from?.id === bot.id) {
    return { kind: "reply", prompt: prompt || "Продолжай по вложению." };
  }

  if (message.chat.type === "private") {
    return { kind: "private", prompt: prompt || emptyPrompt };
  }

  return null;
}
