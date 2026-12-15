import type { AgentContextMode, TelegramMessage } from "../../shared/types.ts";
import type { StateDatabase } from "../state/database.ts";
import { botChainLimit } from "../state/types.ts";
import type { BotIdentity } from "../telegram.ts";
import type { createMessageActivity } from "./message-activity.ts";
import {
  helpMessage,
  leylobucksBlockedMessage,
  resumeUnavailableMessage,
  stopResultMessage,
} from "./presentation.ts";
import { handleProgressCommand } from "./progress-command.ts";
import type { Router } from "./router.ts";
import { handleSteerCommand, queueOwnReplySteer } from "./steering.ts";
import { handleTriggerCommand } from "./trigger-commands.ts";
import {
  blindTrigger,
  cancelTaskMessageId,
  detectTrigger,
  guestPrompt,
  isHelpCommand,
  isNewChatCommand,
  isSlashCommand,
  isStopCommand,
  isTasksCommand,
  newChatPrompt,
  promptWithQuote,
  resumeTaskMessageId,
} from "./triggers.ts";

type Request = {
  updateId: number;
  seq: number;
  message: TelegramMessage;
  prompt: string;
  resumeThreadId: string | null;
  contextMode: AgentContextMode | null;
  botExchanges: number;
};

export class RequestRouter {
  constructor(
    private readonly router: Router,
    private readonly state: StateDatabase,
    private readonly bot: BotIdentity,
    private readonly activity: ReturnType<typeof createMessageActivity>,
  ) {}

  async handle(updateId: number, seq: number, message: TelegramMessage): Promise<void> {
    if (message.from?.is_bot) {
      await this.#botMessage(updateId, seq, message);
      return;
    }
    const userId = message.from?.id ?? null;
    if (await this.#command(updateId, message, userId)) return;
    const resumeMessageId = resumeTaskMessageId(message, this.bot.username);
    if (resumeMessageId !== null) {
      const resumeThreadId = this.state.resumableThread(message.chat.id, resumeMessageId);
      if (resumeThreadId === null) {
        await this.router.reply(message, resumeUnavailableMessage());
        return;
      }
      await this.resume(updateId, seq, message, resumeThreadId);
      return;
    }
    if (message.chat.type === "private" && isNewChatCommand(message)) {
      const prompt = newChatPrompt(message, this.bot.username);
      if (prompt === null) return;
      await this.#enqueue({
        updateId,
        seq,
        message,
        prompt: promptWithQuote(message, prompt),
        resumeThreadId: null,
        contextMode: "none",
        botExchanges: 0,
      });
      return;
    }
    const blind = blindTrigger(message, this.bot, this.state.triggerNames());
    if (isSlashCommand(message) && !blind) return;
    const trigger = blind ?? detectTrigger(message, this.bot, this.state.triggerNames());
    if (!blind && queueOwnReplySteer(this.state, message, userId, trigger?.prompt)) return;
    if (!trigger) return;
    const queued = await this.#enqueue({
      updateId,
      seq,
      message,
      prompt: blind ? trigger.prompt : promptWithQuote(message, trigger.prompt),
      resumeThreadId: blind ? null : this.#resumeThread(message),
      contextMode: blind ? "none" : null,
      botExchanges: 0,
    });
    if (queued && message.reply_to_message) {
      this.state.queueFollowUpSteer(updateId, message.reply_to_message.message_id);
    }
  }

  // A guest sees only the message it was summoned under. A private guest chat is skipped: its id is
  // the other user's, which is also that user's own DM with Loylex.
  async handleGuest(updateId: number, seq: number, message: TelegramMessage): Promise<void> {
    if (message.chat.type === "private" || message.from?.is_bot) return;
    await this.#enqueue({
      updateId,
      seq,
      message,
      prompt: guestPrompt(message),
      resumeThreadId: null,
      contextMode: "none",
      botExchanges: 0,
    });
  }

  async #botMessage(updateId: number, seq: number, message: TelegramMessage): Promise<void> {
    const trigger = detectTrigger(message, this.bot, this.state.triggerNames());
    if (!trigger) return;
    const replyTo = message.reply_to_message?.message_id;
    const previous =
      replyTo === undefined ? null : this.state.botExchangesForReply(message.chat.id, replyTo);
    const botExchanges = (previous ?? 0) + 1;
    if (botExchanges > botChainLimit) {
      console.log(
        JSON.stringify({
          level: "info",
          component: "router",
          event: "bot_chain_stopped",
          updateId,
        }),
      );
      return;
    }
    await this.#enqueue({
      updateId,
      seq,
      message,
      prompt: promptWithQuote(message, trigger.prompt),
      resumeThreadId: this.#resumeThread(message),
      contextMode: null,
      botExchanges,
    });
  }

  resume(
    updateId: number,
    seq: number,
    message: TelegramMessage,
    resumeThreadId: string,
  ): Promise<boolean> {
    return this.#enqueue({
      updateId,
      seq,
      message,
      prompt: promptWithQuote(
        message,
        "Продолжи предыдущую задачу с того места, где она остановилась.",
      ),
      resumeThreadId,
      contextMode: null,
      botExchanges: 0,
    });
  }

  #resumeThread(message: TelegramMessage): string | null {
    return (
      this.state.resumeThread(message.chat.id, message.reply_to_message?.message_id) ??
      (message.chat.type === "private" ? this.state.latestContinuableThread(message.chat.id) : null)
    );
  }

  async #enqueue(request: Request): Promise<boolean> {
    const { message } = request;
    const userId = message.from?.id ?? null;
    const guest = message.guest_query_id !== undefined;
    const economyEnabled =
      !guest && !message.from?.is_bot && this.router.isLeylobucksEnabled(userId);
    const admission = this.state.enqueue(
      {
        updateId: request.updateId,
        eventSeq: request.seq,
        message,
        prompt: request.prompt,
        resumeThreadId: request.resumeThreadId,
        contextMode: request.contextMode,
        botExchanges: request.botExchanges,
      },
      economyEnabled,
    );
    if (admission.kind === "blocked") {
      await this.router.reply(message, leylobucksBlockedMessage(admission.statusView));
      return false;
    }
    if (admission.kind === "duplicate") return false;
    this.router.onEnqueued();
    if (!guest) void this.activity.acknowledgeWork(message);
    return true;
  }

  async #command(
    updateId: number,
    message: TelegramMessage,
    userId: number | null,
  ): Promise<boolean> {
    const { bot, state } = this;
    if (await this.router.mines.command(message, bot.username)) return true;
    if (await this.router.packer.command(message, bot.username)) return true;
    this.activity.acknowledgeNameMistake(message);
    const reply = (markdown: string) => this.router.reply(message, markdown);
    if (await handleProgressCommand(state, updateId, message, bot.username, userId, reply)) {
      return true;
    }
    if (await handleTriggerCommand(state, updateId, message, bot.username, reply)) return true;
    if (await this.router.economy.handle(message, userId, updateId)) return true;
    const cancelledMessageId = cancelTaskMessageId(message, bot.username);
    if (cancelledMessageId !== null) {
      await reply(
        stopResultMessage(
          state.applyOnce(updateId, () =>
            state.cancelJobsForMessage(message.chat.id, cancelledMessageId),
          ).length,
        ),
      );
      return true;
    }
    if (await handleSteerCommand(state, message, userId, bot, reply)) return true;
    if (isStopCommand(message, bot.id, bot.username)) {
      const replyTo = message.reply_to_message;
      const cancelled = state.applyOnce(updateId, () =>
        replyTo
          ? state.cancelJobsForMessage(message.chat.id, replyTo.message_id)
          : userId === null
            ? []
            : state.cancelLatestJobForUser(message.chat.id, userId),
      );
      await reply(stopResultMessage(cancelled.length));
      return true;
    }
    if (isTasksCommand(message, bot.username)) {
      await this.router.tasks.send(message);
      return true;
    }
    if (isHelpCommand(message, bot.username)) {
      await reply(helpMessage(this.router.isLeylobucksEnabled(userId)));
      return true;
    }
    return false;
  }
}
