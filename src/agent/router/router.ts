import { messageText } from "../../shared/message-text.ts";
import type { BridgeEvent, BridgeNotice } from "../../shared/protocol.ts";
import type { TelegramMessage, TelegramUpdate } from "../../shared/types.ts";
import { parseOrigin } from "../bridge.ts";
import { LeylobucksActivity } from "../economy/leylobucks-activity.ts";
import { LeylobucksCommands } from "../economy/leylobucks-commands.ts";
import { LeylobucksMode } from "../economy/leylobucks-mode.ts";
import { MinesGame } from "../economy/mines.ts";
import type { StateDatabase } from "../state/database.ts";
import { type BotIdentity, type Telegram, TelegramApiError } from "../telegram.ts";
import {
  editedInstructionPrompt,
  editedMessageForUpdate,
  editedSteerPrompt,
} from "./edited-message.ts";
import { feedbackAcknowledgement, isOperatorDislikeReaction } from "./feedback.ts";
import { createMessageActivity } from "./message-activity.ts";
import { responseOptions } from "./message-options.ts";
import type { PackerGame } from "./packer-game.ts";
import { stopResultMessage } from "./presentation.ts";
import { RequestRouter } from "./requests.ts";
import { TaskList } from "./tasks.ts";
import { parseQuizCallbackData } from "./triggers.ts";

const messageRetentionCheckEvery = 500;

function log(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level: "info", component: "router", event, ...fields }));
}

export class Router {
  onEnqueued: () => void = () => {};
  readonly #mines: MinesGame;
  readonly #mode: LeylobucksMode;
  readonly #economy: LeylobucksCommands;
  readonly #activity: ReturnType<typeof createMessageActivity>;
  readonly #requests: RequestRouter;
  readonly #tasks: TaskList;

  constructor(
    private readonly state: StateDatabase,
    private readonly telegram: Telegram,
    bot: BotIdentity,
    readonly packer: PackerGame,
  ) {
    this.#mines = new MinesGame(state.connection, telegram);
    this.#mode = new LeylobucksMode(
      {
        isEnabled: (userId) => state.isLeylobucksEnabled(userId),
        setEnabled: (userId, enabled) => state.setLeylobucksEnabled(userId, enabled),
      },
      new LeylobucksActivity(state.connection),
    );
    this.#economy = new LeylobucksCommands(state, this.#mode, bot.username, (message, markdown) =>
      this.reply(message, markdown),
    );
    this.#activity = createMessageActivity(telegram);
    this.#requests = new RequestRouter(this, state, bot, this.#activity);
    this.#tasks = new TaskList(state, telegram, (updateId, seq, message, resumeThreadId) =>
      this.#requests.resume(updateId, seq, message, resumeThreadId),
    );
  }

  get tasks(): TaskList {
    return this.#tasks;
  }

  get mines(): MinesGame {
    return this.#mines;
  }

  get economy(): LeylobucksCommands {
    return this.#economy;
  }

  isLeylobucksEnabled(userId: number | null): boolean {
    return this.#mode.isEnabled(userId);
  }

  async reply(message: TelegramMessage, markdown: string): Promise<void> {
    await this.telegram.sendRich(
      message.chat.id,
      markdown,
      responseOptions(message.chat.type, message.message_id, message.message_thread_id ?? null),
    );
  }

  async handle(event: BridgeEvent): Promise<void> {
    if (event.seq <= this.state.handledSeq()) return;
    if (event.kind === "sent") {
      const { payload } = event;
      const origin = parseOrigin(event.origin);
      this.state.commitEvent(event.seq, () => {
        this.state.cacheMessage(payload, event.seq);
        if (origin === null) return;
        this.state.recordOutboundMessage(origin.jobId, payload.chat.id, payload.message_id);
        if (origin.status) return;
        this.state.appendSessionLog({
          jobId: origin.jobId,
          threadId: null,
          provider: null,
          kind: "sent",
          text: messageText(payload),
          raw: payload,
        });
      });
      return;
    }
    if (event.kind === "bridge") {
      this.#notice(event.seq, event.payload);
      return;
    }
    const update = event.payload;
    const cached = update.message ?? update.edited_message;
    if (cached) this.state.cacheMessage(cached, event.seq);
    if (event.seq % messageRetentionCheckEvery === 0) this.state.prune(Date.now());
    await this.#update(update, event.seq).catch((error: unknown) => {
      if (!(error instanceof TelegramApiError)) throw error;
      console.error(
        JSON.stringify({
          level: "error",
          component: "router",
          event: "update_failed",
          seq: event.seq,
          message: error.message,
        }),
      );
    });
    this.state.commitEvent(event.seq, () => {});
  }

  #notice(seq: number, notice: BridgeNotice): void {
    const cancelled = this.state.commitEvent(seq, () =>
      notice.notice === "status_expired"
        ? this.state.cancelJobsForStatus(notice.chatId, notice.statusId)
        : [],
    );
    log(notice.notice, { cancelled });
  }

  async #update(update: TelegramUpdate, seq: number): Promise<void> {
    if (update.callback_query) {
      await this.#callback(update, seq);
      return;
    }
    if (update.message_reaction) {
      await this.#reaction(update, seq);
      return;
    }
    const edited = editedMessageForUpdate(update);
    if (edited) {
      await this.#edited(update.update_id, seq, edited);
      return;
    }
    const stopped = update.stopped_message_generation;
    if (stopped) {
      const cancelled = this.state.cancelJobsForStatus(stopped.chat.id, String(stopped.draft_id));
      log("draft_jobs_cancelled", { cancelled });
      await this.telegram.sendRich(
        stopped.chat.id,
        stopResultMessage(cancelled.length),
        responseOptions(stopped.chat.type, undefined, stopped.message_thread_id ?? null),
      );
      return;
    }
    if (update.message) await this.#requests.handle(update.update_id, seq, update.message);
    if (update.guest_message)
      await this.#requests.handleGuest(update.update_id, seq, update.guest_message);
  }

  async #callback(update: TelegramUpdate, seq: number): Promise<void> {
    const callback = update.callback_query;
    if (!callback || /^(approve|cancel):/.test(callback.data ?? "")) return;
    if (await this.packer.callback(callback)) return;
    if (await this.#tasks.callback(callback, update.update_id, seq)) return;
    if (await this.#mines.callback(update)) return;
    await this.telegram.answerCallbackQuery(callback.id);
    const answer = parseQuizCallbackData(callback.data);
    const message = callback.message;
    if (answer === null || message === undefined || callback.from.is_bot) return;
    const markdown = this.#economy.quizAnswer(callback.from.id, answer, update.update_id);
    if (markdown === null) return;
    if ((await this.telegram.editRich(message.chat.id, message.message_id, markdown)) === null) {
      await this.reply(message, markdown);
    }
  }

  async #reaction(update: TelegramUpdate, seq: number): Promise<void> {
    const reaction = update.message_reaction;
    if (!reaction || !isOperatorDislikeReaction(reaction)) return;
    const jobId = this.state.enqueueDislikeRecovery(update, seq);
    if (jobId === null) return;
    this.onEnqueued();
    log("dislike_feedback_queued", { jobId, targetMessageId: reaction.message_id });
    const address = this.state.jobAddress(jobId);
    try {
      await this.telegram
        .forJob(jobId)
        .sendRich(
          address.chatId,
          feedbackAcknowledgement(),
          responseOptions(address.chatType, address.messageId, address.threadId),
        );
      this.state.recordReply(jobId, address.chatId, "");
    } catch (error) {
      log("feedback_acknowledgement_unavailable", {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #edited(updateId: number, seq: number, message: TelegramMessage): Promise<void> {
    const editedText = messageText(message).trim();
    const userId = message.from?.id ?? null;
    if (message.from?.is_bot || !editedText || userId === null) return;
    const ownerId = message.chat.type === "private" ? userId : undefined;
    const resumeThreadId = this.state.activeThreadForMessage(
      message.chat.id,
      message.message_id,
      ownerId,
    );
    if (resumeThreadId === null) return;
    const outcome = this.state.applyOnce(updateId, () => {
      const steered = this.state.queueEditSteer(
        message.chat.id,
        message.message_id,
        userId,
        editedSteerPrompt(editedText),
      );
      const unchanged = { steered, cancelled: [], queued: false };
      if (steered.length > 0) return unchanged;
      const economyEnabled = this.isLeylobucksEnabled(userId);
      if (economyEnabled && this.state.leylobucksStatus(userId).balance < 0) return unchanged;
      const cancelled = this.state.cancelJobsForMessage(message.chat.id, message.message_id);
      if (cancelled.length === 0) return unchanged;
      const admission = this.state.enqueue(
        {
          updateId,
          eventSeq: seq,
          message,
          prompt: editedInstructionPrompt(editedText),
          resumeThreadId,
          contextMode: "delta",
          botExchanges: 0,
        },
        economyEnabled,
      );
      return { steered, cancelled, queued: admission.kind === "queued" };
    });
    if (outcome.steered.length > 0) {
      log("edited_instruction_steered", { messageId: message.message_id, jobIds: outcome.steered });
    }
    if (!outcome.queued) return;
    this.onEnqueued();
    void this.#activity.acknowledgeWork(message);
    log("edited_instruction_queued", {
      messageId: message.message_id,
      cancelled: outcome.cancelled,
    });
  }
}
