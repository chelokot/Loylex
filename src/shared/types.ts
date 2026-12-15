export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = boolean | JsonObject | JsonValue[] | null | number | string;

export type TelegramUser = {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
};

export type TelegramChat = {
  id: number;
  type: "channel" | "group" | "private" | "supergroup";
  title?: string;
  username?: string;
};

type TelegramReactionType =
  | { type: "emoji"; emoji: string }
  | { type: "custom_emoji"; custom_emoji_id: string }
  | { type: "paid" };

type TelegramReactionCount = {
  type: TelegramReactionType;
  total_count: number;
};

export type TelegramMessageReactionUpdated = {
  chat: TelegramChat;
  message_id: number;
  user?: TelegramUser;
  actor_chat?: TelegramChat;
  date: number;
  old_reaction: TelegramReactionType[];
  new_reaction: TelegramReactionType[];
};

type TelegramMessageReactionCountUpdated = {
  chat: TelegramChat;
  message_id: number;
  date: number;
  reactions: TelegramReactionCount[];
};

type TelegramMessageOrigin =
  | {
      type: "user";
      date: number;
      sender_user: TelegramUser;
    }
  | {
      type: "hidden_user";
      date: number;
      sender_user_name: string;
    }
  | {
      type: "chat";
      date: number;
      sender_chat: TelegramChat;
      author_signature?: string;
    }
  | {
      type: "channel";
      date: number;
      chat: TelegramChat;
      message_id: number;
      author_signature?: string;
    }
  | {
      type: "telegram_export";
      sender_name: string;
      sender_id: number | null;
    };

export type TelegramMessageEntity = {
  type: string;
  offset: number;
  length: number;
};

export type TelegramMessage = {
  message_id: number;
  message_thread_id?: number;
  date: number;
  edit_date?: number;
  chat: TelegramChat;
  from?: TelegramUser;
  sender_chat?: TelegramChat;
  text?: string;
  entities?: TelegramMessageEntity[];
  caption?: string;
  caption_entities?: TelegramMessageEntity[];
  quote?: {
    text: string;
  };
  media_group_id?: string;
  forward_origin?: TelegramMessageOrigin;
  reply_to_message?: TelegramMessage;
  guest_query_id?: string;
  photo?: JsonValue[];
  document?: JsonObject;
  audio?: JsonObject;
  video?: JsonObject;
  voice?: JsonObject;
  animation?: JsonObject;
  [key: string]: unknown;
};

export type TelegramCallbackQuery = {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  chat_instance: string;
  data?: string;
  game_short_name?: string;
};

type TelegramMessageGenerationStopped = {
  chat: TelegramChat;
  message_thread_id?: number;
  draft_id: number;
};

export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  guest_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  edited_channel_post?: TelegramMessage;
  message_reaction?: TelegramMessageReactionUpdated;
  message_reaction_count?: TelegramMessageReactionCountUpdated;
  stopped_message_generation?: TelegramMessageGenerationStopped;
  callback_query?: TelegramCallbackQuery;
  [key: string]: unknown;
};

export type AgentContextMode = "full" | "delta" | "none";

export type AgentJobLeylobucks = {
  pendingAssessment?: boolean;
  assessmentReason?: string | undefined;
  qualityScore: number;
  delta: number;
  balance: number;
  catgirlMode: boolean;
  catgirlMessagesLeft: number;
};

export type AgentJobFallbackContext = {
  context: string;
  contextMode: AgentContextMode;
  replyContext: string | null;
  priorThread: string;
};

export type AgentJob = {
  id: number;
  updateId: number;
  chatId: number;
  chatType: TelegramChat["type"];
  messageId: number;
  messageThreadId: number | null;
  userId: number | null;
  prompt: string;
  resumeThreadId: string | null;
  context: string;
  assessmentContext?: string;
  assessmentReplyContext?: string | null;
  contextMode: AgentContextMode;
  replyToMessageId?: number | null;
  replyContext?: string | null;
  attachments: JsonValue[];
  leylobucks?: AgentJobLeylobucks;
  botExchangesLeft?: number;
  guestQueryId?: string;
};

export type AgentEvent = {
  kind: "command" | "commentary" | "reasoning" | "status" | "tool";
  text: string;
  threadId?: string;
  toolCallId?: string;
};
