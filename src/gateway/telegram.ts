import { isTelegramApiFieldName, isTelegramApiMethod } from "../shared/telegram-api.ts";
import type {
  JsonObject,
  JsonValue,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "../shared/types.ts";

type TelegramResponse<T> = {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
};

const videoExtensions = new Set([
  "3gp",
  "avi",
  "gif",
  "m4v",
  "mkv",
  "mov",
  "mp4",
  "mpeg",
  "mpg",
  "ogv",
  "webm",
]);

function mediaGroupType(file: Blob & { readonly name: string }): "photo" | "video" {
  if (file.type.toLowerCase().startsWith("video/")) {
    return "video";
  }
  const extension = file.name.toLowerCase().split(".").pop() ?? "";
  return videoExtensions.has(extension) ? "video" : "photo";
}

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

export class TelegramClient {
  readonly #baseUrl: string;
  readonly #fileBaseUrl: string;

  constructor(token: string) {
    this.#baseUrl = `https://api.telegram.org/bot${token}`;
    this.#fileBaseUrl = `https://api.telegram.org/file/bot${token}`;
  }

  onSent?: (message: TelegramMessage, markdown: string) => void;

  async call<T>(method: string, body: JsonObject = {}): Promise<T> {
    if (!isTelegramApiMethod(method)) {
      throw new Error("invalid Telegram API method");
    }
    const response = await fetch(`${this.#baseUrl}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const payload = (await response.json()) as TelegramResponse<T>;
    if (!response.ok || !payload.ok || payload.result === undefined) {
      throw new TelegramApiError(
        method,
        payload.error_code ?? response.status,
        payload.description ?? response.statusText,
      );
    }
    return payload.result;
  }

  async callMultipart<T>(
    method: string,
    parameters: JsonObject,
    files: ReadonlyArray<{ field: string; file: Blob & { readonly name: string } }>,
  ): Promise<T> {
    if (!isTelegramApiMethod(method) || files.some(({ field }) => !isTelegramApiFieldName(field))) {
      throw new Error("invalid Telegram API method or file field");
    }
    const form = new FormData();
    for (const [key, value] of Object.entries(parameters)) {
      form.set(key, typeof value === "string" ? value : (JSON.stringify(value) ?? "null"));
    }
    for (const { field, file } of files) {
      form.set(field, file, file.name);
    }
    const response = await fetch(`${this.#baseUrl}/${method}`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    const payload = (await response.json()) as TelegramResponse<T>;
    if (!response.ok || !payload.ok || payload.result === undefined) {
      throw new TelegramApiError(
        method,
        payload.error_code ?? response.status,
        payload.description ?? response.statusText,
      );
    }
    return payload.result;
  }

  getMe(): Promise<TelegramUser> {
    return this.call<TelegramUser>("getMe");
  }

  getUpdates(offset: number, timeout: number): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>("getUpdates", {
      offset,
      timeout,
      allowed_updates: [
        "message",
        "edited_message",
        "channel_post",
        "edited_channel_post",
        "business_connection",
        "business_message",
        "edited_business_message",
        "deleted_business_messages",
        "guest_message",
        "message_reaction",
        "message_reaction_count",
        "inline_query",
        "chosen_inline_result",
        "callback_query",
        "shipping_query",
        "pre_checkout_query",
        "purchased_paid_media",
        "poll",
        "poll_answer",
        "my_chat_member",
        "chat_member",
        "chat_join_request",
        "chat_boost",
        "removed_chat_boost",
        "managed_bot",
        "subscription",
        "stopped_message_generation",
      ],
    });
  }

  async sendRich(
    chatId: number,
    markdown: string,
    options: {
      replyTo?: number;
      threadId?: number | null;
      disableLinkPreview?: boolean;
      photo?: File;
    } = {},
  ): Promise<TelegramMessage> {
    const photo = options.photo;
    const body: JsonObject = {
      chat_id: chatId,
      rich_message: photo
        ? {
            markdown: `${markdown}\n\n![](tg://photo?id=final_photo)`,
            media: [{ id: "final_photo", media: { type: "photo", media: "attach://photo" } }],
          }
        : { markdown },
    };
    if (options.replyTo !== undefined) {
      body.reply_parameters = { message_id: options.replyTo, allow_sending_without_reply: true };
    }
    if (options.threadId !== undefined && options.threadId !== null) {
      body.message_thread_id = options.threadId;
    }
    if (options.disableLinkPreview) {
      body.link_preview_options = { is_disabled: true };
    }
    const message = photo
      ? await this.callMultipart<TelegramMessage>("sendRichMessage", body, [
          { field: "photo", file: photo },
        ])
      : await this.call<TelegramMessage>("sendRichMessage", body);
    try {
      this.onSent?.(message, markdown);
    } catch {
      // Archiving must never fail a delivered reply.
    }
    return message;
  }

  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
    const body: JsonObject = { callback_query_id: callbackQueryId };
    if (text !== undefined) {
      body.text = text;
    }
    return this.call<boolean>("answerCallbackQuery", body);
  }

  forwardMessage(chatId: number, fromChatId: number, messageId: number): Promise<TelegramMessage> {
    return this.call<TelegramMessage>("forwardMessage", {
      chat_id: chatId,
      from_chat_id: fromChatId,
      message_id: messageId,
    });
  }

  copyMessage(chatId: number, fromChatId: number, messageId: number): Promise<number> {
    return this.call<{ message_id: number }>("copyMessage", {
      chat_id: chatId,
      from_chat_id: fromChatId,
      message_id: messageId,
    }).then((result) => result.message_id);
  }

  editMessageCaption(
    chatId: number,
    messageId: number,
    caption: string,
  ): Promise<TelegramMessage | true> {
    return this.call<TelegramMessage | true>("editMessageCaption", {
      chat_id: chatId,
      message_id: messageId,
      caption: caption.slice(0, 1_024),
    });
  }

  sendRichMessageDraft(
    chatId: number,
    markdown: string,
    options: { draftId: number; threadId?: number | null; canStop?: boolean },
  ): Promise<boolean> {
    const body: JsonObject = {
      chat_id: chatId,
      draft_id: options.draftId,
      rich_message: { markdown },
    };
    if (options.threadId !== undefined && options.threadId !== null) {
      body.message_thread_id = options.threadId;
    }
    if (options.canStop) {
      body.can_stop = true;
    }
    return this.call<boolean>("sendRichMessageDraft", body);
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
      if (
        error instanceof TelegramApiError &&
        error.errorCode === 400 &&
        /message is not modified|canceled by new edit message request/i.test(error.message)
      ) {
        // Telegram treats an idempotent edit as an error, and cancels an edit that a newer edit of
        // the same message replaced. The message already shows the requested or a newer state, so
        // keep the job successful and return the edited message reference to the caller.
        return {
          message_id: messageId,
          date: Math.floor(Date.now() / 1_000),
          chat: { id: chatId, type: "private" },
        };
      }
      if (
        error instanceof TelegramApiError &&
        error.errorCode === 400 &&
        /message to edit not found/i.test(error.message)
      ) {
        return null;
      }
      throw error;
    }
  }

  async deleteMessage(chatId: number, messageId: number): Promise<boolean> {
    try {
      return await this.call<boolean>("deleteMessage", {
        chat_id: chatId,
        message_id: messageId,
      });
    } catch (error) {
      if (
        error instanceof TelegramApiError &&
        error.errorCode === 400 &&
        /message to delete not found/i.test(error.message)
      ) {
        return true;
      }
      throw error;
    }
  }

  sendTyping(chatId: number, threadId: number | null = null): Promise<boolean> {
    const body: JsonObject = { chat_id: chatId, action: "typing" };
    if (threadId !== null) {
      body.message_thread_id = threadId;
    }
    return this.call<boolean>("sendChatAction", body);
  }

  setThinkingReaction(chatId: number, messageId: number): Promise<boolean> {
    return this.setMessageReaction(chatId, messageId, "🤔");
  }

  setMessageReaction(chatId: number, messageId: number, emoji: string): Promise<boolean> {
    return this.call<boolean>("setMessageReaction", {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: "emoji", emoji }] as JsonValue[],
    });
  }

  clearMessageReaction(chatId: number, messageId: number): Promise<boolean> {
    return this.call<boolean>("setMessageReaction", {
      chat_id: chatId,
      message_id: messageId,
      reaction: [],
    });
  }

  setCommands(): Promise<boolean> {
    return this.call<boolean>("setMyCommands", {
      commands: [
        { command: "start", description: "Как обратиться к Loylex" },
        { command: "help", description: "Возможности и синтаксис" },
        { command: "stop", description: "Остановить работу" },
        { command: "steer", description: "Уточнить активную задачу" },
        { command: "mines", description: "Сапёр: одинаковое поле для друзей" },
        { command: "progress", description: "Включить или выключить ход работы для себя" },
        { command: "tasks", description: "Показать последние задачи" },
        { command: "resume", description: "Продолжить задачу по ID" },
        { command: "blind", description: "Запрос без истории чата" },
        { command: "newchat", description: "Начать новый тред в личке" },
        { command: "bucks", description: "Баланс и магазин лейлобаксов" },
      ] as JsonValue[],
    });
  }

  async download(fileId: string): Promise<Response> {
    const file = await this.call<{ file_path: string }>("getFile", { file_id: fileId });
    const response = await fetch(`${this.#fileBaseUrl}/${file.file_path}`, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`Telegram file download failed with ${response.status}`);
    }
    return response;
  }

  async sendDocument(
    chatId: number,
    file: Blob,
    filename: string,
    caption: string | null,
    options: { replyTo?: number; threadId?: number | null } = {},
  ): Promise<TelegramMessage> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("document", file, filename);
    if (caption) {
      form.set("caption", caption.slice(0, 1_024));
    }
    if (options.replyTo !== undefined) {
      form.set(
        "reply_parameters",
        JSON.stringify({ message_id: options.replyTo, allow_sending_without_reply: true }),
      );
    }
    if (options.threadId !== undefined && options.threadId !== null) {
      form.set("message_thread_id", String(options.threadId));
    }
    const response = await fetch(`${this.#baseUrl}/sendDocument`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    const payload = (await response.json()) as TelegramResponse<TelegramMessage>;
    if (!response.ok || !payload.ok || !payload.result) {
      throw new TelegramApiError(
        "sendDocument",
        payload.error_code ?? response.status,
        payload.description ?? response.statusText,
      );
    }
    return payload.result;
  }

  async sendAnimation(
    chatId: number,
    file: Blob,
    filename: string,
    caption: string | null,
    options: { replyTo?: number; threadId?: number | null } = {},
  ): Promise<TelegramMessage> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("animation", file, filename);
    if (caption) {
      form.set("caption", caption.slice(0, 1_024));
    }
    if (options.replyTo !== undefined) {
      form.set(
        "reply_parameters",
        JSON.stringify({ message_id: options.replyTo, allow_sending_without_reply: true }),
      );
    }
    if (options.threadId !== undefined && options.threadId !== null) {
      form.set("message_thread_id", String(options.threadId));
    }
    const response = await fetch(`${this.#baseUrl}/sendAnimation`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    const payload = (await response.json()) as TelegramResponse<TelegramMessage>;
    if (!response.ok || !payload.ok || !payload.result) {
      throw new TelegramApiError(
        "sendAnimation",
        payload.error_code ?? response.status,
        payload.description ?? response.statusText,
      );
    }
    return payload.result;
  }

  async sendVoice(
    chatId: number,
    file: Blob,
    filename: string,
    caption: string | null,
    options: { replyTo?: number; threadId?: number | null } = {},
  ): Promise<TelegramMessage> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("voice", file, filename);
    if (caption) {
      form.set("caption", caption.slice(0, 1_024));
    }
    if (options.replyTo !== undefined) {
      form.set(
        "reply_parameters",
        JSON.stringify({ message_id: options.replyTo, allow_sending_without_reply: true }),
      );
    }
    if (options.threadId !== undefined && options.threadId !== null) {
      form.set("message_thread_id", String(options.threadId));
    }
    const response = await fetch(`${this.#baseUrl}/sendVoice`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    const payload = (await response.json()) as TelegramResponse<TelegramMessage>;
    if (!response.ok || !payload.ok || !payload.result) {
      throw new TelegramApiError(
        "sendVoice",
        payload.error_code ?? response.status,
        payload.description ?? response.statusText,
      );
    }
    return payload.result;
  }

  async sendMediaGroup(
    chatId: number,
    files: ReadonlyArray<Blob & { readonly name: string }>,
    caption: string | null,
  ): Promise<TelegramMessage[]> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set(
      "media",
      JSON.stringify(
        files.map((file, index) => ({
          type: mediaGroupType(file),
          media: `attach://file${index}`,
          ...(index === 0 && caption ? { caption: caption.slice(0, 1_024) } : {}),
        })),
      ),
    );
    files.forEach((file, index) => {
      form.set(`file${index}`, file, file.name);
    });
    const response = await fetch(`${this.#baseUrl}/sendMediaGroup`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    const payload = (await response.json()) as TelegramResponse<TelegramMessage[]>;
    if (!response.ok || !payload.ok || !payload.result) {
      throw new TelegramApiError(
        "sendMediaGroup",
        payload.error_code ?? response.status,
        payload.description ?? response.statusText,
      );
    }
    return payload.result;
  }
}
