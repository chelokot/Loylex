import type { TelegramCallbackQuery, TelegramMessage } from "../../shared/types.ts";
import type { StateDatabase } from "../state/database.ts";
import type { JobSummary } from "../state/types.ts";
import type { Telegram } from "../telegram.ts";
import { responseOptions } from "./message-options.ts";
import { literalMarkdown } from "./presentation.ts";

const tasksPerPage = 6;
const summaryLabelLength = 48;
const promptPreviewLength = 600;

type Resume = (
  updateId: number,
  seq: number,
  message: TelegramMessage,
  resumeThreadId: string,
) => Promise<boolean>;

export type TaskPage = { tasks: JobSummary[]; page: number; pageCount: number; total: number };

type TaskAction =
  | { kind: "page"; page: number }
  | { kind: "cancel" | "resume"; messageId: number; page: number };

const stateEmojis = {
  pending: { id: "6113685078825505075", fallback: "⏳" },
  running: { id: "6113685078825505075", fallback: "⏳" },
  completed: { id: "5825794181183836432", fallback: "✅" },
  failed: { id: "6269316311172518259", fallback: "❌" },
  cancelled: { id: "6269316311172518259", fallback: "❌" },
} satisfies Record<JobSummary["state"], { id: string; fallback: string }>;

const stateLabels = {
  pending: "в очереди",
  running: "в работе",
  completed: "готово",
  failed: "упала",
  cancelled: "остановлено",
} satisfies Record<JobSummary["state"], string>;

const actionCodes = { page: "p", cancel: "c", resume: "r" } as const;
const taskActionPattern = /^tasks:(?:([cr]):(\d+):)?(\d+)$/;

export function parseTaskAction(data: string | undefined): TaskAction | null {
  const match = data?.match(taskActionPattern);
  if (!match) return null;
  const page = Number(match[3]);
  if (match[1] === undefined) return { kind: "page", page };
  return { kind: match[1] === "c" ? "cancel" : "resume", messageId: Number(match[2]), page };
}

function actionData(action: TaskAction): string {
  return action.kind === "page"
    ? `tasks:${action.page}`
    : `tasks:${actionCodes[action.kind]}:${action.messageId}:${action.page}`;
}

function clip(value: string, length: number): string {
  const characters = Array.from(value);
  return characters.length <= length ? value : `${characters.slice(0, length).join("").trimEnd()}…`;
}

function messageLink(task: JobSummary): string {
  const chatId = String(task.chatId);
  return chatId.startsWith("-100")
    ? `https://t.me/c/${chatId.slice(4)}/${task.messageId}`
    : `tg://openmessage?chat_id=${chatId}&message_id=${task.messageId}`;
}

function time(timestamp: number, format: "r" | "wdt"): string {
  const fallback = new Date(timestamp).toISOString().slice(0, 16).replace("T", " ");
  return `<tg-time unix="${Math.floor(timestamp / 1_000)}" format="${format}">${fallback}</tg-time>`;
}

function duration(milliseconds: number): string {
  const seconds = Math.max(Math.round(milliseconds / 1_000), 1);
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} мин`;
  return `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
}

function button(label: string, action: TaskAction | null, style?: "danger" | "primary"): string {
  const styleAttribute = style === undefined ? "" : ` style="${style}"`;
  return action === null
    ? `<tg-button type="disabled">${label}</tg-button>`
    : `<tg-button type="callback_data"${styleAttribute} data="${actionData(action)}">${label}</tg-button>`;
}

function taskControl(task: JobSummary, page: number): string | null {
  const { messageId } = task;
  if (task.state === "pending" || task.state === "running") {
    return button("Остановить", { kind: "cancel", messageId, page }, "danger");
  }
  return task.canResume
    ? button("Продолжить", { kind: "resume", messageId, page }, "primary")
    : null;
}

function taskDetails(task: JobSummary, page: number): string {
  const active = task.state === "pending" || task.state === "running";
  const emoji = stateEmojis[task.state];
  const label = literalMarkdown(
    clip(task.prompt.replaceAll(/\s+/g, " ").trim(), summaryLabelLength),
  );
  const outcome =
    task.completedAt === null
      ? stateLabels[task.state]
      : `${stateLabels[task.state]} за ${duration(task.completedAt - task.createdAt)}`;
  const quote = literalMarkdown(clip(task.prompt.trim(), promptPreviewLength))
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const control = taskControl(task, page);
  return [
    `<details${active ? " open" : ""}><summary><tg-emoji emoji-id="${emoji.id}">${emoji.fallback}</tg-emoji> ${label || "Без текста"} · ${time(task.createdAt, "r")}</summary>`,
    "",
    quote,
    "",
    `[К сообщению](${messageLink(task)}) · ${time(task.createdAt, "wdt")} · ${outcome}`,
    ...(control === null ? [] : ["", control]),
    "",
    "</details>",
  ].join("\n");
}

function pagination(page: number, pageCount: number): string {
  const step = (target: number) =>
    target >= 0 && target < pageCount ? { kind: "page" as const, page: target } : null;
  return `<tg-button-row align="center">${button("‹", step(page - 1))}${button(`${page + 1} / ${pageCount}`, { kind: "page", page })}${button("›", step(page + 1))}</tg-button-row>`;
}

export function formatTasksDocument({ tasks, page, pageCount, total }: TaskPage): string {
  if (total === 0) return "Задач пока нет.";
  return [
    `**Задачи** · ${total}`,
    ...tasks.map((task) => taskDetails(task, page)),
    ...(pageCount > 1 ? [pagination(page, pageCount)] : []),
  ].join("\n\n");
}

export class TaskList {
  constructor(
    private readonly state: StateDatabase,
    private readonly telegram: Telegram,
    private readonly resume: Resume,
  ) {}

  #page(chatId: number, requested: number): TaskPage {
    const total = this.state.countJobs(chatId);
    const pageCount = Math.max(Math.ceil(total / tasksPerPage), 1);
    const page = Math.min(requested, pageCount - 1);
    const tasks = this.state.listRecentJobs(chatId, tasksPerPage, page * tasksPerPage);
    return { tasks, page, pageCount, total };
  }

  async send(message: TelegramMessage): Promise<void> {
    await this.telegram.sendRich(
      message.chat.id,
      formatTasksDocument(this.#page(message.chat.id, 0)),
      {
        ...responseOptions(
          message.chat.type,
          message.message_id,
          message.message_thread_id ?? null,
        ),
        disableLinkPreview: true,
      },
    );
  }

  async callback(callback: TelegramCallbackQuery, updateId: number, seq: number): Promise<boolean> {
    const action = parseTaskAction(callback.data);
    if (action === null) return false;
    const list = callback.message;
    if (list === undefined) {
      await this.telegram.answerCallbackQuery(callback.id);
      return true;
    }
    const chatId = list.chat.id;
    await this.telegram.answerCallbackQuery(
      callback.id,
      action.kind === "page"
        ? undefined
        : await this.#apply(action, callback, chatId, updateId, seq),
    );
    await this.telegram.editRich(
      chatId,
      list.message_id,
      formatTasksDocument(this.#page(chatId, action.page)),
    );
    return true;
  }

  async #apply(
    action: Extract<TaskAction, { messageId: number }>,
    callback: TelegramCallbackQuery,
    chatId: number,
    updateId: number,
    seq: number,
  ): Promise<string> {
    if (action.kind === "cancel") {
      const cancelled = this.state.applyOnce(updateId, () =>
        this.state.cancelJobsForMessage(chatId, action.messageId),
      );
      return cancelled.length > 0 ? "Остановил" : "Задача уже завершилась";
    }
    const resumeThreadId = this.state.resumableThread(chatId, action.messageId);
    const request = this.state.cachedMessage(chatId, action.messageId);
    if (resumeThreadId === null || request === null) return "Эту задачу уже не продолжить";
    const queued = await this.resume(
      updateId,
      seq,
      { ...request, from: callback.from },
      resumeThreadId,
    );
    return queued ? "Продолжаю" : "Не получилось продолжить";
  }
}
