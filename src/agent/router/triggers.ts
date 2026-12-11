import { messageText } from "../../shared/message-text.ts";
import type { TelegramMessage } from "../../shared/types.ts";
import type { BotIdentity } from "../telegram.ts";

const stopPattern = /^\/stop(?:@[a-z0-9_]+)?$/iu;
const tasksPattern = /^\/tasks(?:@[a-z0-9_]+)?$/iu;
const cancelPattern = /^\/cancel_(\d+)(?:@([a-z0-9_]+))?$/iu;
const resumePattern = /^\/resume_(\d+)(?:@([a-z0-9_]+))?$/iu;
const helpPattern = /^\/(?:start|help)(?:@([a-z0-9_]+))?$/iu;
const newChatCommandPattern = /^\/newchat(?:@[a-z0-9_]+)?(?:\s+[\s\S]*)?$/iu;
const newChatPattern = /^\/newchat(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/iu;
const leylobucksPattern = /^\/(?:bucks|leylobucks)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/iu;
const testBumpPattern = /^\/test_bump(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/iu;
const leylobucksNaturalPattern = /^(?:лейлобаксы|лб)(?:\s+([\s\S]*))?$/iu;
const quizPattern = /^\/(?:quiz|викторина)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/iu;
const quizCallbackPattern = /^quiz:([abcd])$/iu;

export type LeylobucksCommand =
  | { kind: "status" }
  | { kind: "buy"; cost: 100 | 250 | 500 }
  | { kind: "toggle"; enabled: boolean }
  | { kind: "invalid" };

export type QuizCommand = { answer: string | null };

export type QuizCallbackAnswer = "A" | "B" | "C" | "D";

export type TestBumpCommand = { amount: number | null };

export type TriggerDecision = {
  prompt: string;
  kind: "prefix" | "mention" | "private" | "reply";
};

const triggerDelimiters = "[\\s:;,—–-]";
const leyloHead = "(?:л(?:[аеёиоуыя]й|ои|ин|яр)|дуй)";
const leyloSuffix = "(?:кс|пикс|шк[аи]|чк[аи]|ин[аоя]|к|чик|г[аи]|гей|с)";
const leyloVariants = `${leyloHead}(?:др|[лд])[аеёиоуыяю]{0,2}${leyloSuffix}?`;
const emptyPrompt = "Ответь на это сообщение.";

function escapeRegExp(value: string): string {
  return value.replaceAll(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
}

function triggerNamePattern(name: string): string {
  return name === "лейло" ? leyloVariants : escapeRegExp(name);
}

function triggerPrefix(text: string, triggerNames: readonly string[]): RegExpExecArray | null {
  if (triggerNames.length === 0) return null;
  return new RegExp(
    `^\\s*(?:${triggerNames.map(triggerNamePattern).join("|")})(?=$|${triggerDelimiters})${triggerDelimiters}*`,
    "iu",
  ).exec(text);
}

function mentionPattern(username: string): RegExp {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_@])@${escapeRegExp(username)}(?![\\p{L}\\p{N}_])${triggerDelimiters}*`,
    "giu",
  );
}

export function promptWithQuote(message: TelegramMessage, prompt: string): string {
  const quote = message.quote?.text.trim();
  return quote ? `> In reply to: ${JSON.stringify(quote)}\n${prompt}` : prompt;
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

function parseLeylobucksArgument(argument: string | undefined): LeylobucksCommand | null {
  const normalized = argument?.trim() ?? "";
  if (!normalized || /^(?:status|баланс|магазин|shop)$/iu.test(normalized)) {
    return { kind: "status" };
  }
  if (/^(?:on|вкл|включить)$/iu.test(normalized)) {
    return { kind: "toggle", enabled: true };
  }
  if (/^(?:off|выкл|выключить)$/iu.test(normalized)) {
    return { kind: "toggle", enabled: false };
  }
  const buy =
    normalized.match(/^(?:buy|купить)\s+(100|250|500)$/iu) ?? normalized.match(/^(100|250|500)$/u);
  const cost = Number.parseInt(buy?.[1] ?? "", 10);
  return cost === 100 || cost === 250 || cost === 500 ? { kind: "buy", cost } : { kind: "invalid" };
}

export function parseLeylobucksCommand(
  message: TelegramMessage,
  botUsername?: string,
): LeylobucksCommand | null {
  const text = messageText(message).trim();
  const slash = text.match(leylobucksPattern);
  if (slash) {
    return commandMentionMatches(slash[1], botUsername) ? parseLeylobucksArgument(slash[2]) : null;
  }
  const natural = text.match(leylobucksNaturalPattern);
  return natural ? parseLeylobucksArgument(natural[1]) : null;
}

export function parseTestBumpCommand(
  message: TelegramMessage,
  botUsername?: string,
): TestBumpCommand | null {
  const text = messageText(message).trim();
  const match = text.match(testBumpPattern);
  if (!match || !commandMentionMatches(match[1], botUsername)) {
    return null;
  }
  const rawAmount = match[2]?.trim() ?? "";
  if (!rawAmount) {
    return { amount: null };
  }
  const normalized = rawAmount.replace(/[,_\s]/gu, "");
  if (!/^\+?\d+$/u.test(normalized)) {
    return { amount: null };
  }
  const amount = Number(normalized);
  return Number.isSafeInteger(amount) && amount > 0 ? { amount } : { amount: null };
}

export function parseQuizCommand(
  message: TelegramMessage,
  botUsername?: string,
): QuizCommand | null {
  const text = messageText(message).trim();
  const match = text.match(quizPattern);
  if (!match || !commandMentionMatches(match[1], botUsername)) {
    return null;
  }
  const argument = match[2]?.trim() ?? "";
  return { answer: argument || null };
}

export function parseQuizCallbackData(data: string | undefined): QuizCallbackAnswer | null {
  const match = data?.match(quizCallbackPattern);
  const answer = match?.[1]?.toLocaleUpperCase();
  return answer === "A" || answer === "B" || answer === "C" || answer === "D" ? answer : null;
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
  if (isSlashCommand(message)) {
    return null;
  }
  const prefix = triggerPrefix(text, triggerNames);
  if (prefix) {
    const prompt = text.slice(prefix[0].length).trim();
    return { kind: "prefix", prompt: prompt || emptyPrompt };
  }

  const withoutMention = text.replace(mentionPattern(bot.username), "");
  if (withoutMention !== text) {
    return { kind: "mention", prompt: withoutMention.trim() || emptyPrompt };
  }

  if (message.reply_to_message?.from?.id === bot.id) {
    return { kind: "reply", prompt: text.trim() || "Продолжай по вложению." };
  }

  if (message.chat.type === "private") {
    return { kind: "private", prompt: text.trim() || emptyPrompt };
  }

  return null;
}
