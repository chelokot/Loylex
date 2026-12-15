import type {
  JsonObject,
  JsonValue,
  TelegramChat,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "../shared/types.ts";
import type { Metrics } from "./metrics.ts";

type BotApiBody = {
  ok: boolean;
  result?: unknown;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
};

export type BotApiReply = { status: number; text: string; body: BotApiBody };

export type MessagePlacement = { replyTo: number | null; threadId: number | null };

export type RichMessage = { markdown: string; skip_entity_detection: boolean };

type Attempts = { signal: () => AbortSignal | null; maxRateLimitWaitMs: number };

const rateLimitRetries = 3;
const rateLimitWaitMs = 30_000;

export class BotApiError extends Error {
  constructor(
    readonly method: string,
    readonly errorCode: number,
    readonly description: string,
  ) {
    super(`${method}: ${description}`);
  }
}

function parsedBody(text: string, status: number): BotApiBody {
  try {
    return JSON.parse(text) as BotApiBody;
  } catch {
    return { ok: false, error_code: status, description: text.slice(0, 500) };
  }
}

function result<T>(method: string, { status, body }: BotApiReply): T {
  if (!body.ok) throw new BotApiError(method, body.error_code ?? status, body.description ?? "");
  return body.result as T;
}

function placement(chatId: number, { replyTo, threadId }: MessagePlacement): JsonObject {
  return {
    chat_id: chatId,
    ...(replyTo === null
      ? {}
      : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
    ...(threadId === null ? {} : { message_thread_id: threadId }),
  };
}

export class BotApi {
  readonly #baseUrl: string;
  readonly #fileBaseUrl: string;
  #bot: Promise<TelegramUser> | null = null;

  constructor(
    token: string,
    apiUrl: string,
    private readonly metrics: Metrics,
    private readonly maxRateLimitWaitMs = rateLimitWaitMs,
  ) {
    this.#baseUrl = `${apiUrl}/bot${token}`;
    this.#fileBaseUrl = `${apiUrl}/file/bot${token}`;
  }

  forward(method: string, payload: JsonObject | FormData): Promise<BotApiReply> {
    return this.#request("telegram", method, payload, {
      signal: () => null,
      maxRateLimitWaitMs: this.maxRateLimitWaitMs,
    });
  }

  async call<T>(method: string, payload: JsonObject): Promise<T> {
    return result<T>(method, await this.forward(method, payload));
  }

  async #request(
    group: "telegram" | "ingest",
    method: string,
    payload: JsonObject | FormData,
    attempts: Attempts,
  ): Promise<BotApiReply> {
    let waitedMs = 0;
    for (let attempt = 0; ; attempt++) {
      const reply = await this.metrics.time(group, method, async () => {
        const response = await fetch(`${this.#baseUrl}/${method}`, {
          method: "POST",
          ...(payload instanceof FormData
            ? { body: payload }
            : {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(payload),
              }),
          signal: attempts.signal(),
        });
        const text = await response.text();
        return { status: response.status, text, body: parsedBody(text, response.status) };
      });
      const retryAfter = reply.body.parameters?.retry_after;
      if (
        reply.status !== 429 ||
        retryAfter === undefined ||
        attempt === rateLimitRetries ||
        waitedMs + retryAfter * 1_000 > attempts.maxRateLimitWaitMs
      )
        return reply;
      waitedMs += retryAfter * 1_000;
      await Bun.sleep(retryAfter * 1_000);
    }
  }

  getMe(): Promise<TelegramUser> {
    this.#bot ??= this.call<TelegramUser>("getMe", {}).catch((error: unknown) => {
      this.#bot = null;
      throw error;
    });
    return this.#bot;
  }

  async getChat(chatId: JsonValue): Promise<TelegramChat> {
    const { id, type, title, username } = await this.call<TelegramChat>("getChat", {
      chat_id: chatId,
    });
    return { id, type, ...(title && { title }), ...(username && { username }) };
  }

  async getUpdates(
    offset: number,
    timeoutSeconds: number,
    signal: AbortSignal,
  ): Promise<TelegramUpdate[]> {
    return result(
      "getUpdates",
      await this.#request(
        "ingest",
        "getUpdates",
        { offset, timeout: timeoutSeconds, allowed_updates: allowedUpdates },
        {
          signal: () =>
            AbortSignal.any([signal, AbortSignal.timeout((timeoutSeconds + 30) * 1_000)]),
          maxRateLimitWaitMs: Number.POSITIVE_INFINITY,
        },
      ),
    );
  }

  sendRich(
    chatId: number,
    richMessage: RichMessage,
    where: MessagePlacement,
  ): Promise<TelegramMessage> {
    return this.call("sendRichMessage", {
      ...placement(chatId, where),
      rich_message: richMessage,
    });
  }

  sendDraft(
    chatId: number,
    draftId: number,
    richMessage: RichMessage,
    threadId: number | null,
  ): Promise<boolean> {
    return this.call<boolean>("sendRichMessageDraft", {
      ...placement(chatId, { replyTo: null, threadId }),
      draft_id: draftId,
      rich_message: richMessage,
      can_stop: true,
    });
  }

  async answerGuestQuery(guestQueryId: string, richMessage: RichMessage): Promise<string> {
    const sent = await this.call<{ inline_message_id: string }>("answerGuestQuery", {
      guest_query_id: guestQueryId,
      result: {
        type: "article",
        id: "reply",
        title: "Loylex",
        input_message_content: { rich_message: richMessage },
      },
    });
    return sent.inline_message_id;
  }

  editRich(
    chatId: number,
    messageId: number,
    richMessage: RichMessage,
  ): Promise<TelegramMessage | "unchanged" | "missing"> {
    return this.#edit({ chat_id: chatId, message_id: messageId }, richMessage);
  }

  editInlineRich(
    inlineMessageId: string,
    richMessage: RichMessage,
  ): Promise<true | "unchanged" | "missing"> {
    return this.#edit({ inline_message_id: inlineMessageId }, richMessage);
  }

  async #edit<Edited>(
    target: JsonObject,
    richMessage: RichMessage,
  ): Promise<Edited | "unchanged" | "missing"> {
    try {
      return await this.call<Edited>("editMessageText", { ...target, rich_message: richMessage });
    } catch (error) {
      if (!(error instanceof BotApiError) || error.errorCode !== 400) throw error;
      if (/message is not modified|canceled by new edit message request/i.test(error.message))
        return "unchanged";
      if (/message to edit not found/i.test(error.message)) return "missing";
      throw error;
    }
  }

  async deleteMessage(chatId: number, messageId: number): Promise<void> {
    try {
      await this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
    } catch (error) {
      if (
        !(error instanceof BotApiError) ||
        error.errorCode !== 400 ||
        !/message to delete not found/i.test(error.message)
      )
        throw error;
    }
  }

  answerCallbackQuery(callbackQueryId: string, text: string): Promise<boolean> {
    return this.call("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
  }

  async download(fileId: string): Promise<Response> {
    const file = await this.call<{ file_path: string }>("getFile", { file_id: fileId });
    const response = await fetch(`${this.#fileBaseUrl}/${file.file_path}`, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Telegram file download failed with ${response.status}`);
    return response;
  }
}

const allowedUpdates = [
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
];
