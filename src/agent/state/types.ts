import type {
  AgentContextMode,
  AgentJob,
  AgentJobLeylobucks,
  TelegramMessage,
} from "../../shared/types.ts";
import type { AgentTokenUsage } from "../../shared/usage.ts";
import type { LeylobucksPackage, LeylobucksQuizQuestion } from "../economy/leylobucks.ts";

export const jobLeaseDurationMs = 60_000;
export const albumSettleMs = 2_000;

export const messageRetentionMs = 14 * 24 * 60 * 60 * 1000;

export const botChainLimit = 10;

export type JobState = "pending" | "running" | "completed" | "failed" | "cancelled";

export type ChatType = AgentJob["chatType"];

export type PendingSteer = {
  id: number;
  messageId: number;
  replyToMessageId: number;
  userId: number;
  prompt: string;
};

export type JobRequest = {
  updateId: number;
  eventSeq: number;
  message: TelegramMessage;
  prompt: string;
  resumeThreadId: string | null;
  contextMode: AgentContextMode | null;
  botExchanges: number;
};

export type UsageTotals = AgentTokenUsage & {
  jobs: number;
  meteredJobs: number;
  unmeteredJobs: number;
  nonCachedInputTokens: number;
};

export type UsageUserBreakdown = UsageTotals & {
  userId: number | null;
  username: string | null;
  displayName: string | null;
};

export type UsageTelegramThreadBreakdown = UsageTotals & {
  chatId: number;
  chatType: ChatType;
  chatTitle: string | null;
  messageThreadId: number | null;
};

export type UsageCodexThreadBreakdown = UsageTotals & {
  threadId: string;
  chatId: number;
  chatTitle: string | null;
  users: UsageUserBreakdown[];
};

export type UsageDayBreakdown = UsageTotals & { day: string };

export type UsageReport = {
  generatedAt: number;
  chatId: number | null;
  summary: UsageTotals;
  byUser: UsageUserBreakdown[];
  byTelegramThread: UsageTelegramThreadBreakdown[];
  byCodexThread: UsageCodexThreadBreakdown[];
  byDay: UsageDayBreakdown[];
};

export type JobSummary = {
  id: number;
  chatId: number;
  chatType: ChatType;
  messageId: number;
  prompt: string;
  state: JobState;
  createdAt: number;
  completedAt: number | null;
  answerMessageId: number | null;
  canResume: boolean;
};

export type JobRow = {
  id: number;
  update_id: number;
  event_seq: number;
  chat_id: number;
  chat_type: ChatType;
  message_id: number;
  message_thread_id: number | null;
  user_id: number | null;
  prompt: string;
  resume_thread_id: string | null;
  context_mode: AgentContextMode;
  attachments_json: string;
  bot_exchanges: number;
  economy_quality: number | null;
  economy_delta: number;
  economy_balance_after: number | null;
  catgirl_mode: number;
  catgirl_messages_left: number;
  guest_query_id: string | null;
};

export type LeylobucksAccountRow = {
  user_id: number;
  balance: number;
  catgirl_messages: number;
  next_quiz_size: number;
  quiz_attempt: number;
  enabled: number;
};

export type LeylobucksQuizSessionRow = {
  user_id: number;
  question_count: number;
  questions_json: string;
  answers_json: string;
  question_index: number;
  correct_count: number;
  attempt: number;
};

export type LeylobucksQuizQuestionView = Omit<LeylobucksQuizQuestion, "id" | "difficulty">;

export type LeylobucksQuizReview = {
  question: LeylobucksQuizQuestionView;
  answerIndex: number | null;
  correct: boolean;
};

export type LeylobucksStatus = {
  userId: number;
  balance: number;
  catgirlMessages: number;
  nextQuizSize: number;
  quiz: {
    questionCount: number;
    questionIndex: number;
    correctCount: number;
    question: LeylobucksQuizQuestionView;
  } | null;
};

export type LeylobucksPurchaseResult = {
  status: "purchased" | "invalid_package" | "in_debt" | "insufficient";
  package: LeylobucksPackage | null;
  statusView: LeylobucksStatus;
};

export type LeylobucksTestBumpResult = {
  amount: number;
  statusView: LeylobucksStatus;
};

export type LeylobucksQuizAction = {
  kind: "started" | "in_progress" | "next" | "invalid_answer" | "passed" | "failed";
  status: LeylobucksStatus;
  question: LeylobucksQuizQuestionView | null;
  review: LeylobucksQuizReview[] | null;
  correct: boolean | null;
  questionCount: number | null;
  correctCount: number | null;
  nextQuizSize: number | null;
};

export type LeylobucksJobEconomy = AgentJobLeylobucks;

export type EnqueueResult =
  | { kind: "queued"; jobId: number; economy: LeylobucksJobEconomy | null }
  | { kind: "duplicate" }
  | { kind: "blocked"; statusView: LeylobucksStatus };

export type MessageContextRow = {
  seq: number;
  date: number;
  edit_date: number | null;
  from_user_id: number | null;
  from_display_name: string | null;
  from_username: string | null;
  text: string;
  media_json: string;
  message_id: number;
  message_thread_id: number | null;
  reply_to_message_id: number | null;
  raw_json: string;
};

export type JobContext = {
  mode: AgentContextMode;
  rows: MessageContextRow[];
};

export type ThreadContextRow = {
  first_seq: number;
  last_seq: number;
};

export type JobSummaryRow = {
  id: number;
  chat_id: number;
  chat_type: ChatType;
  message_id: number;
  prompt: string;
  state: JobState;
  created_at: number;
  completed_at: number | null;
  codex_thread_id: string | null;
  resume_thread_id: string | null;
  answer_message_id: number | null;
};

export type UsageAggregateRow = {
  jobs: number;
  metered_jobs: number;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  cache_write_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  total_tokens: number | null;
};

export type UsageUserRow = UsageAggregateRow & {
  user_id: number | null;
  username: string | null;
  display_name: string | null;
};

export type UsageTelegramThreadRow = UsageAggregateRow & {
  chat_id: number;
  chat_type: ChatType;
  chat_title: string | null;
  message_thread_id: number | null;
};

export type UsageCodexThreadRow = UsageAggregateRow & {
  thread_id: string;
  chat_id: number;
  chat_title: string | null;
};

export type UsageThreadUserRow = UsageUserRow & { thread_id: string };

export type UsageDayRow = UsageAggregateRow & { day: string };

export type FeedbackSourceRow = {
  id: number;
  chat_type: ChatType;
  message_id: number;
  message_thread_id: number | null;
  user_id: number | null;
  prompt: string;
  resume_thread_id: string | null;
  codex_thread_id: string | null;
  attachments_json: string;
  answer: string | null;
  status_log: string;
};

export type UnknownRecord = Record<string, unknown>;
