import type { TelegramMessage } from "../../shared/types.ts";
import type { Telegram } from "../telegram.ts";
import { hasDanyaWrittenLoylexNameMistake } from "./name-reactions.ts";

export function createMessageActivity(telegram: Telegram) {
  function acknowledgeWork(message: TelegramMessage): Promise<void> {
    return Promise.allSettled([
      telegram.sendTyping(message.chat.id, message.message_thread_id ?? null),
      telegram.setThinkingReaction(message.chat.id, message.message_id),
    ]).then((results) => {
      const failures = results.filter((result) => result.status === "rejected");
      if (failures.length > 0) {
        console.log(
          JSON.stringify({
            level: "warn",
            component: "router",
            event: "telegram_activity_unavailable",
            messageId: message.message_id,
            failures: failures.map((result) =>
              result.reason instanceof Error ? result.reason.message : String(result.reason),
            ),
          }),
        );
      }
    });
  }

  function acknowledgeNameMistake(message: TelegramMessage): void {
    if (!hasDanyaWrittenLoylexNameMistake(message)) {
      return;
    }
    void telegram.setMessageReaction(message.chat.id, message.message_id, "🥴").catch((error) => {
      console.log(
        JSON.stringify({
          level: "warn",
          component: "router",
          event: "name_mistake_reaction_unavailable",
          messageId: message.message_id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    });
  }

  return {
    acknowledgeWork,
    acknowledgeNameMistake,
  };
}
