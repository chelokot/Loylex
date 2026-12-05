import type { TelegramMessage } from "../../shared/types.ts";
import type { StateDatabase } from "../state/database.ts";

export function isProgressCommand(message: TelegramMessage, botUsername?: string): boolean {
  const match = (message.text ?? "").trim().match(/^\/progress(?:@([a-z0-9_]+))?$/iu);
  return Boolean(
    match && (!match[1] || !botUsername || match[1].toLowerCase() === botUsername.toLowerCase()),
  );
}

export async function handleProgressCommand(
  database: StateDatabase,
  updateId: number,
  message: TelegramMessage,
  botUsername: string | undefined,
  userId: number | null,
  send: (text: string) => Promise<void>,
): Promise<boolean> {
  if (!isProgressCommand(message, botUsername)) return false;
  if (userId !== null) {
    const enabled = database.applyOnce(updateId, () => database.toggleProgress(userId));
    await send(
      enabled
        ? "Ход работы включён для твоих запросов: он останется после ответа."
        : "Ход работы выключен для твоих запросов: он виден, пока я работаю, и удаляется после ответа.",
    );
  }
  return true;
}
