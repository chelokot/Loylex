import { messageText } from "../shared/message-text.ts";
import type {
  JsonValue,
  TelegramChat,
  TelegramMessage,
  TelegramMessageOrigin,
  TelegramUser,
} from "../shared/types.ts";
import type { LoggedEvent } from "./event-log.ts";

export type ArchiveSource = "bot_api" | "telegram_export" | "sent";

export type ArchivedMessage = { message: TelegramMessage; source: ArchiveSource };

type MediaDocument = {
  kind: string;
  file_id: string | null;
  file_unique_id: string | null;
  file_name: string | null;
  mime_type: string | null;
  file_size: number | null;
};

type ForwardOriginDocument = {
  type: TelegramMessageOrigin["type"];
  date: number;
  sender_user_id: number | null;
  sender_user_name: string | null;
  sender_chat_id: number | null;
  chat_id: number | null;
  message_id: number | null;
  author_signature: string | null;
};

export type MessageDocument = {
  id: string;
  chat_id: number;
  message_id: number;
  message_thread_id: number | null;
  date: number;
  edit_date: number | null;
  from_user_id: number | null;
  sender_chat_id: number | null;
  text: string | null;
  reply_to_message_id: number | null;
  media_group_id: string | null;
  forward_origin: ForwardOriginDocument | null;
  media: MediaDocument[];
  source: ArchiveSource;
  raw: string;
};

export type UserDocument = {
  id: string;
  is_bot: boolean;
  first_name: string;
  last_name: string | null;
  username: string | null;
};

export type ChatDocument = {
  id: string;
  type: TelegramChat["type"];
  title: string | null;
  username: string | null;
};

export type ArchiveBatch = {
  messages: MessageDocument[];
  users: UserDocument[];
  chats: ChatDocument[];
};

const mediaKinds = [
  "photo",
  "animation",
  "audio",
  "document",
  "sticker",
  "video",
  "video_note",
  "voice",
] as const;

function text(value: JsonValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function count(value: JsonValue | undefined): number | null {
  return typeof value === "number" ? value : null;
}

function mediaDocument(kind: string, value: JsonValue | undefined): MediaDocument[] {
  const file = Array.isArray(value) ? value.at(-1) : value;
  if (typeof file !== "object" || file === null || Array.isArray(file)) return [];
  if (Array.isArray(file.export_media))
    return file.export_media.flatMap((exported) =>
      typeof exported === "object" && exported !== null && !Array.isArray(exported)
        ? [
            {
              kind: text(exported.kind) ?? kind,
              file_id: null,
              file_unique_id: null,
              file_name: text(exported.export_path),
              mime_type: text(exported.mime_type),
              file_size: null,
            },
          ]
        : [],
    );
  return [
    {
      kind,
      file_id: text(file.file_id),
      file_unique_id: text(file.file_unique_id),
      file_name: text(file.file_name),
      mime_type: text(file.mime_type),
      file_size: count(file.file_size),
    },
  ];
}

function forwardOrigin(origin: TelegramMessageOrigin): ForwardOriginDocument {
  return {
    type: origin.type,
    date: origin.date * 1_000,
    sender_user_id: origin.type === "user" ? origin.sender_user.id : null,
    sender_user_name: origin.type === "hidden_user" ? origin.sender_user_name : null,
    sender_chat_id: origin.type === "chat" ? origin.sender_chat.id : null,
    chat_id: origin.type === "channel" ? origin.chat.id : null,
    message_id: origin.type === "channel" ? origin.message_id : null,
    author_signature:
      origin.type === "chat" || origin.type === "channel"
        ? (origin.author_signature ?? null)
        : null,
  };
}

function messageDocument({ message, source }: ArchivedMessage): MessageDocument {
  return {
    id: `${message.chat.id}:${message.message_id}`,
    chat_id: message.chat.id,
    message_id: message.message_id,
    message_thread_id: message.message_thread_id ?? null,
    date: message.date * 1_000,
    edit_date: message.edit_date === undefined ? null : message.edit_date * 1_000,
    from_user_id: message.from?.id ?? null,
    sender_chat_id: message.sender_chat?.id ?? null,
    text: messageText(message) || null,
    reply_to_message_id: message.reply_to_message?.message_id ?? null,
    media_group_id: message.media_group_id ?? null,
    forward_origin: message.forward_origin ? forwardOrigin(message.forward_origin) : null,
    media: mediaKinds.flatMap((kind) =>
      mediaDocument(kind, message[kind] as JsonValue | undefined),
    ),
    source,
    raw: JSON.stringify(message),
  };
}

function userDocument(user: TelegramUser): UserDocument {
  return {
    id: String(user.id),
    is_bot: user.is_bot,
    first_name: user.first_name,
    last_name: user.last_name ?? null,
    username: user.username ?? null,
  };
}

function chatDocument(chat: TelegramChat): ChatDocument {
  return {
    id: String(chat.id),
    type: chat.type,
    title: chat.title ?? null,
    username: chat.username ?? null,
  };
}

export function archiveBatch(messages: ArchivedMessage[]): ArchiveBatch {
  const byId = <T extends { id: string }>(documents: T[]): T[] => [
    ...new Map(documents.map((document) => [document.id, document])).values(),
  ];
  return {
    messages: byId(messages.map(messageDocument)),
    users: byId(
      messages.flatMap(({ message }) => (message.from ? [userDocument(message.from)] : [])),
    ),
    chats: byId(
      messages.flatMap(({ message }) => [
        chatDocument(message.chat),
        ...(message.sender_chat ? [chatDocument(message.sender_chat)] : []),
      ]),
    ),
  };
}

export function eventMessages(event: LoggedEvent): ArchivedMessage[] {
  if (event.kind === "sent") return [{ message: event.payload, source: "sent" }];
  if (event.kind === "bridge") return [];
  const update = event.payload;
  return [
    update.message,
    update.edited_message,
    update.channel_post,
    update.edited_channel_post,
    update.callback_query?.message,
  ].flatMap((message) => (message ? [{ message, source: "bot_api" as const }] : []));
}
