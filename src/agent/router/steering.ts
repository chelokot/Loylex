import { agentMessageText } from "../../shared/message-text.ts";
import type { TelegramMessage } from "../../shared/types.ts";
import type { StateDatabase } from "../state/database.ts";
import { media } from "../state/records.ts";
import { isOwnReply, promptWithQuote, steerCommandText } from "./triggers.ts";

export async function handleSteerCommand(
  database: StateDatabase,
  message: TelegramMessage,
  currentUserId: number | null,
  bot: { id: number; username?: string },
  respond: (text: string) => Promise<void>,
): Promise<boolean> {
  const steerText = steerCommandText(message, bot.id, bot.username);
  if (steerText !== null) {
    const jobs =
      steerText && currentUserId !== null && message.reply_to_message
        ? database.queueSteer(
            message.chat.id,
            message.reply_to_message.message_id,
            message.message_id,
            currentUserId,
            steerText,
            isOwnReply(message) ? { topicId: message.message_thread_id ?? null } : undefined,
          )
        : [];
    await respond(
      !steerText
        ? "Используй `/steer текст уточнения` в ответ на рабочее сообщение бота или на свой запрос в активной задаче."
        : jobs.length
          ? "Передаю уточнение в задачу…"
          : "Для этого сообщения нет активной задачи.",
    );
    return true;
  }
  return false;
}

export function queueOwnReplySteer(
  database: StateDatabase,
  message: TelegramMessage,
  currentUserId: number | null,
  prompt?: string,
): boolean {
  const reply = message.reply_to_message;
  if (!reply || !isOwnReply(message) || currentUserId === null) return false;
  const text = agentMessageText(message).trim();
  if (!text || media(message).length > 0) return false;
  return (
    database.queueSteer(
      message.chat.id,
      reply.message_id,
      message.message_id,
      currentUserId,
      promptWithQuote(message, prompt ?? text),
      { topicId: message.message_thread_id ?? null },
    ).length > 0
  );
}
