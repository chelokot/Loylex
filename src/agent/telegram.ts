import type { JsonObject, TelegramMessage, TelegramUser } from "../shared/types.ts";
import { type BridgeClient, jobOrigin } from "./bridge.ts";

export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly errorCode: number,
    message: string,
  ) {
    super(`${method}: ${message}`);
    this.name = "TelegramApiError";
  }
}

export type BotIdentity = { id: number; username: string };

export type RichOptions = {
  replyTo?: number;
  threadId?: number | null;
  disableLinkPreview?: boolean;
};

export class Telegram {
  constructor(
    private readonly bridge: Pick<BridgeClient, "telegram">,
    private readonly origin: string | null,
  ) {}

  forJob(jobId: number): Telegram {
    return new Telegram(this.bridge, jobOrigin(jobId));
  }

  async call<T>(method: string, params: JsonObject = {}): Promise<T> {
    const response = await this.bridge.telegram(method, params, this.origin);
    if (!response.ok) {
      throw new TelegramApiError(
        method,
        response.error_code ?? 0,
        response.description ?? "request failed",
      );
    }
    return response.result as T;
  }

  async getMe(): Promise<BotIdentity> {
    const bot = await this.call<TelegramUser>("getMe");
    if (!bot.username) throw new Error("getMe returned a bot without a username");
    return { id: bot.id, username: bot.username };
  }

  sendRich(chatId: number, markdown: string, options: RichOptions = {}): Promise<TelegramMessage> {
    return this.call<TelegramMessage>("sendRichMessage", {
      chat_id: chatId,
      rich_message: { markdown },
      ...(options.replyTo === undefined
        ? {}
        : {
            reply_parameters: { message_id: options.replyTo, allow_sending_without_reply: true },
          }),
      ...(options.threadId === undefined || options.threadId === null
        ? {}
        : { message_thread_id: options.threadId }),
      ...(options.disableLinkPreview ? { link_preview_options: { is_disabled: true } } : {}),
    });
  }

  async editRich(
    chatId: number,
    messageId: number,
    markdown: string,
  ): Promise<TelegramMessage | null> {
    try {
      return await this.call<TelegramMessage>("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        rich_message: { markdown },
      });
    } catch (error) {
      if (!(error instanceof TelegramApiError) || error.errorCode !== 400) throw error;
      if (/message is not modified|canceled by new edit message request/i.test(error.message)) {
        return {
          message_id: messageId,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: chatId, type: "private" },
        };
      }
      if (/message to edit not found/i.test(error.message)) return null;
      throw error;
    }
  }

  setCommands(): Promise<boolean> {
    return this.call<boolean>("setMyCommands", {
      commands: [
        { command: "start", description: "Как обратиться к Loylex" },
        { command: "help", description: "Возможности и синтаксис" },
        { command: "stop", description: "Остановить работу" },
        { command: "steer", description: "Уточнить активную задачу" },
        { command: "mines", description: "Сапёр: одинаковое поле для друзей" },
        { command: "packer", description: "Productive Packer: игра с рекордами чата" },
        { command: "progress", description: "Оставлять ход работы после ответа или удалять" },
        { command: "triggers", description: "Слова, на которые я отзываюсь" },
        { command: "add_trigger", description: "Добавить слово-триггер" },
        { command: "remove_trigger", description: "Убрать слово-триггер" },
        { command: "tasks", description: "Показать последние задачи" },
        { command: "resume", description: "Продолжить задачу по ID" },
        { command: "blind", description: "Запрос без истории чата" },
        { command: "newchat", description: "Начать новый тред в личке" },
        { command: "bucks", description: "Баланс и магазин лейлобаксов" },
      ],
    });
  }

  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
    return this.call<boolean>("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text === undefined ? {} : { text }),
    });
  }

  sendTyping(chatId: number, threadId: number | null = null): Promise<boolean> {
    return this.call<boolean>("sendChatAction", {
      chat_id: chatId,
      action: "typing",
      ...(threadId === null ? {} : { message_thread_id: threadId }),
    });
  }

  setMessageReaction(chatId: number, messageId: number, emoji: string): Promise<boolean> {
    return this.call<boolean>("setMessageReaction", {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: "emoji", emoji }],
    });
  }

  setThinkingReaction(chatId: number, messageId: number): Promise<boolean> {
    return this.setMessageReaction(chatId, messageId, "🤔");
  }
}
