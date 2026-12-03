import type { JsonObject, TelegramChat, TelegramMessage, TelegramUser } from "./types.ts";

export type Delivery = {
  messageId: number;
  chat: TelegramChat;
  messageThreadId: number | null;
  bot: TelegramUser;
  copyOf: { chat_id: number; message_ids: number[] };
};

const contentFields = [
  "text",
  "entities",
  "link_preview_options",
  "rich_message",
  "animation",
  "audio",
  "document",
  "live_photo",
  "paid_media",
  "photo",
  "sticker",
  "story",
  "video",
  "video_note",
  "voice",
  "widget",
  "caption",
  "caption_entities",
  "show_caption_above_media",
  "has_media_spoiler",
  "checklist",
  "contact",
  "dice",
  "game",
  "poll",
  "venue",
  "location",
  "invoice",
  "giveaway",
];

const captionFields = ["caption", "caption_entities", "show_caption_above_media"];

function picked(fields: string[], from: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(from).filter(([field]) => fields.includes(field)));
}

function delivered(delivery: Delivery, body: Record<string, unknown>): TelegramMessage {
  return {
    ...body,
    message_id: delivery.messageId,
    ...(delivery.messageThreadId === null ? {} : { message_thread_id: delivery.messageThreadId }),
    date: Math.floor(Date.now() / 1_000),
    chat: delivery.chat,
    from: delivery.bot,
    copy_of: delivery.copyOf,
  };
}

function origin(source: TelegramMessage): TelegramMessage["forward_origin"] {
  if (source.forward_origin !== undefined) return source.forward_origin;
  const signature = source.author_signature;
  const signed = typeof signature === "string" ? { author_signature: signature } : {};
  if (source.chat.type === "channel")
    return {
      type: "channel",
      date: source.date,
      chat: source.chat,
      message_id: source.message_id,
      ...signed,
    };
  if (source.sender_chat !== undefined)
    return { type: "chat", date: source.date, sender_chat: source.sender_chat, ...signed };
  return source.from && { type: "user", date: source.date, sender_user: source.from };
}

export function copiedMessage(
  delivery: Delivery,
  source: TelegramMessage | null,
  params: JsonObject,
): TelegramMessage {
  const captionReplaced = params.caption !== undefined || params.remove_caption === true;
  const kept = captionReplaced
    ? contentFields.filter((field) => !captionFields.includes(field))
    : contentFields;
  return delivered(delivery, {
    ...(source === null ? {} : picked(kept, source)),
    ...picked(
      params.caption === undefined ? ["reply_markup"] : [...captionFields, "reply_markup"],
      params,
    ),
  });
}

export function forwardedMessage(
  delivery: Delivery,
  source: TelegramMessage | null,
): TelegramMessage {
  return delivered(
    delivery,
    source === null ? {} : { ...picked(contentFields, source), forward_origin: origin(source) },
  );
}
