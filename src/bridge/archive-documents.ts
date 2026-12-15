import { messageText } from "../shared/message-text.ts";
import type {
  JsonValue,
  TelegramChat,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "../shared/types.ts";
import type { EventBody, LoggedEvent } from "./event-log.ts";

export type ArchiveSource = "bot_api" | "telegram_export" | "sent";

export type ArchivedMessage = { message: TelegramMessage; source: ArchiveSource; edit: boolean };

export type EventDocument = {
  id: string;
  seq: number | null;
  at: number;
  kind: EventBody["kind"];
  update_type: string | null;
  chat_id: number | null;
  message_id: number | null;
  from_user_id: number | null;
  reply_to_message_id: number | null;
  text: string | null;
  raw: string;
};

type MediaDocument = {
  kind: string;
  file_id: string | null;
  file_unique_id: string | null;
  file_name: string | null;
  mime_type: string | null;
  file_size: number | null;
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
  forward_origin: string | null;
  copy_of: string | null;
  media: MediaDocument[];
  source: ArchiveSource;
  edit_count: number;
  raw: string;
};

export type MessageDeletion = Pick<MessageDocument, "id" | "chat_id" | "message_id"> & {
  deleted_at: number;
};

export type MessageForward = Pick<MessageDocument, "id" | "forward_origin">;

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

export type ArchiveViews = {
  messages: MessageDocument[];
  users: UserDocument[];
  chats: ChatDocument[];
};

export type ArchiveBatch = ArchiveViews & { events: EventDocument[]; deleted: MessageDeletion[] };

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

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function fields(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function valueAt(value: unknown, ...path: string[]): unknown {
  return path.reduce((current, key) => fields(current)[key], value);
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

function documentId(chatId: number, messageId: number): string {
  return `${chatId}:${messageId}`;
}

export function messageDocumentId(message: TelegramMessage): string {
  return documentId(message.chat.id, message.message_id);
}

function messageDocument({ message, source }: ArchivedMessage, editCount: number): MessageDocument {
  return {
    id: messageDocumentId(message),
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
    forward_origin: message.forward_origin ? JSON.stringify(message.forward_origin) : null,
    copy_of: message.copy_of === undefined ? null : JSON.stringify(message.copy_of),
    media: mediaKinds.flatMap((kind) =>
      mediaDocument(kind, message[kind] as JsonValue | undefined),
    ),
    source,
    edit_count: editCount,
    raw: JSON.stringify(message),
  };
}

type EventSubject = Pick<
  EventDocument,
  "chat_id" | "message_id" | "from_user_id" | "reply_to_message_id" | "text"
>;

function subject(value: unknown): EventSubject {
  return {
    chat_id: count(valueAt(value, "chat", "id")) ?? count(valueAt(value, "message", "chat", "id")),
    message_id:
      count(valueAt(value, "message_id")) ?? count(valueAt(value, "message", "message_id")),
    from_user_id: count(valueAt(value, "from", "id")) ?? count(valueAt(value, "user", "id")),
    reply_to_message_id: count(valueAt(value, "reply_to_message", "message_id")),
    text: messageText(fields(value)) || text(valueAt(value, "data")),
  };
}

function eventSubject(event: EventBody, updateType: string | null): EventSubject {
  if (event.kind === "sent") return subject(event.payload);
  if (event.kind === "update")
    return subject(updateType === null ? null : event.payload[updateType]);
  const notice = event.payload;
  if (notice.notice === "status_expired")
    return { ...subject(null), chat_id: notice.chatId, message_id: notice.messageId };
  return notice.notice === "deleted" ? { ...subject(null), chat_id: notice.chatId } : subject(null);
}

function eventDocument(
  id: string,
  seq: number | null,
  at: number,
  event: EventBody,
): EventDocument {
  const updateType =
    event.kind === "update"
      ? (Object.keys(event.payload).find((key) => key !== "update_id") ?? null)
      : null;
  return {
    id,
    seq,
    at,
    kind: event.kind,
    update_type: updateType,
    ...eventSubject(event, updateType),
    raw: JSON.stringify(event.payload),
  };
}

export function loggedEventDocument(event: LoggedEvent): EventDocument {
  return eventDocument(String(event.seq), event.seq, event.createdAt, event);
}

export function legacyEventDocument(update: TelegramUpdate, receivedAt: number): EventDocument {
  return eventDocument(`legacy-${update.update_id}`, null, receivedAt, {
    kind: "update",
    payload: update,
  });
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

function byId<T extends { id: string }>(documents: T[]): T[] {
  return [...new Map(documents.map((document) => [document.id, document])).values()];
}

export function messageDeletions(events: LoggedEvent[]): MessageDeletion[] {
  return byId(
    events.flatMap(({ kind, payload, createdAt }) =>
      kind === "bridge" && payload.notice === "deleted"
        ? payload.messageIds.map((messageId) => ({
            id: documentId(payload.chatId, messageId),
            chat_id: payload.chatId,
            message_id: messageId,
            deleted_at: createdAt,
          }))
        : [],
    ),
  );
}

export function archiveViews(
  messages: ArchivedMessage[],
  editsBefore: (id: string) => number,
): ArchiveViews {
  const edits = new Map<string, number>();
  const editCount = ({ message, edit }: ArchivedMessage): number => {
    const id = messageDocumentId(message);
    const counted = (edits.get(id) ?? editsBefore(id)) + (edit ? 1 : 0);
    edits.set(id, counted);
    return counted;
  };
  return {
    messages: byId(messages.map((archived) => messageDocument(archived, editCount(archived)))),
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

export function eventMessages(event: EventBody): ArchivedMessage[] {
  if (event.kind === "sent")
    return [
      { message: event.payload, source: "sent", edit: event.payload.edit_date !== undefined },
    ];
  if (event.kind === "bridge") return [];
  const update = event.payload;
  const received = (message: TelegramMessage | undefined, edit: boolean): ArchivedMessage[] =>
    message === undefined ? [] : [{ message, source: "bot_api", edit }];
  const callbackMessage = update.callback_query?.message;
  return [
    ...received(update.message, false),
    ...received(update.channel_post, false),
    ...received(update.edited_message, true),
    ...received(update.edited_channel_post, true),
    ...(callbackMessage && callbackMessage.date !== 0
      ? [{ message: callbackMessage, source: "sent" as const, edit: false }]
      : []),
  ];
}
