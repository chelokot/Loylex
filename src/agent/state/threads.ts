import type { TelegramUpdate } from "../../shared/types.ts";
import { feedbackPrompt, isOperatorDislikeReaction } from "../router/feedback.ts";
import { StateContext } from "./context.ts";
import type { FeedbackSourceRow } from "./types.ts";

export abstract class StateThreads extends StateContext {
  resumeThread(chatId: number, repliedMessageId: number | undefined): string | null {
    if (repliedMessageId === undefined) {
      return null;
    }
    const outbound = this.connection
      .query<{ thread_id: string | null }, [number, number]>(
        `
          SELECT COALESCE(o.codex_thread_id, j.codex_thread_id, j.resume_thread_id) AS thread_id
          FROM outbound_messages AS o
          LEFT JOIN jobs AS j ON j.id = o.job_id
          WHERE o.chat_id = ? AND o.message_id = ?
        `,
      )
      .get(chatId, repliedMessageId);
    if (outbound?.thread_id) {
      return outbound.thread_id;
    }
    return (
      this.connection
        .query<{ thread_id: string | null }, [number, number]>(`
          SELECT COALESCE(codex_thread_id, resume_thread_id) AS thread_id
          FROM jobs
          WHERE chat_id = ? AND message_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `)
        .get(chatId, repliedMessageId)?.thread_id ?? null
    );
  }

  activeThreadForMessage(chatId: number, messageId: number, userId?: number): string | null {
    return (
      this.connection
        .query<{ thread_id: string }, [number, number, number | null]>(`
          SELECT COALESCE(codex_thread_id, resume_thread_id) AS thread_id
          FROM jobs
          WHERE chat_id = ?1
            AND message_id = ?2
            AND (?3 IS NULL OR user_id = ?3)
            AND state IN ('pending', 'running')
            AND COALESCE(codex_thread_id, resume_thread_id) IS NOT NULL
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `)
        .get(chatId, messageId, userId ?? null)?.thread_id ?? null
    );
  }

  latestThread(chatId: number): string | null {
    return (
      this.connection
        .query<{ thread_id: string | null }, [number]>(`
          SELECT COALESCE(codex_thread_id, resume_thread_id) AS thread_id
          FROM jobs
          WHERE chat_id = ?
            AND COALESCE(codex_thread_id, resume_thread_id) IS NOT NULL
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `)
        .get(chatId)?.thread_id ?? null
    );
  }

  latestContinuableThread(chatId: number): string | null {
    const threadId = this.latestThread(chatId);
    if (threadId === null) {
      return null;
    }
    const activeJob = this.connection
      .query<{ value: number }, [number, string, string]>(`
        SELECT 1 AS value
        FROM jobs
        WHERE chat_id = ?
          AND state IN ('pending', 'running')
          AND (resume_thread_id = ? OR codex_thread_id = ?)
        LIMIT 1
      `)
      .get(chatId, threadId, threadId);
    return activeJob ? null : threadId;
  }

  botExchangesForReply(chatId: number, messageId: number): number | null {
    return (
      this.connection
        .query<{ bot_exchanges: number }, [number, number]>(`
          SELECT j.bot_exchanges
          FROM outbound_messages AS o
          JOIN jobs AS j ON j.id = o.job_id
          WHERE o.chat_id = ? AND o.message_id = ?
        `)
        .get(chatId, messageId)?.bot_exchanges ?? null
    );
  }

  enqueueDislikeRecovery(update: TelegramUpdate, eventSeq: number): number | null {
    const reaction = update.message_reaction;
    if (!reaction || !isOperatorDislikeReaction(reaction)) {
      return null;
    }

    const transaction = this.connection.transaction(() => {
      const source = this.connection
        .query<FeedbackSourceRow, [number, number]>(`
          SELECT j.id, j.chat_type, j.message_id, j.message_thread_id, j.user_id,
                 j.prompt, j.resume_thread_id, j.codex_thread_id, j.attachments_json,
                 j.answer, j.status_log
          FROM outbound_messages AS o
          JOIN jobs AS j ON j.id = o.job_id
          WHERE o.chat_id = ?
            AND o.message_id = ?
            AND j.state = 'completed'
            AND j.feedback_for_job_id IS NULL
          ORDER BY j.id DESC
          LIMIT 1
        `)
        .get(reaction.chat.id, reaction.message_id);
      if (!source) {
        return null;
      }

      // Private Codex threads are owned by the user who started them. Group threads are public
      // and may be repaired by the operator after reviewing another participant's answer.
      if (source.chat_type === "private" && source.user_id !== reaction.user?.id) {
        return null;
      }

      const resumeThreadId = source.codex_thread_id ?? source.resume_thread_id;
      return (
        this.connection
          .query<{ id: number }, (string | number | null)[]>(`
            INSERT OR IGNORE INTO jobs (
              update_id, event_seq, chat_id, chat_type, message_id, message_thread_id, user_id,
              prompt, resume_thread_id, context_mode, attachments_json, feedback_for_job_id,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
          `)
          .get(
            update.update_id,
            eventSeq,
            reaction.chat.id,
            source.chat_type,
            reaction.message_id,
            source.message_thread_id,
            reaction.user?.id ?? null,
            feedbackPrompt({
              jobId: source.id,
              prompt: source.prompt,
              answer: source.answer,
              statusLog: source.status_log,
              targetMessageId: reaction.message_id,
            }),
            resumeThreadId,
            resumeThreadId === null ? "none" : "delta",
            source.attachments_json,
            source.id,
            Date.now(),
          )?.id ?? null
      );
    });
    return transaction.immediate();
  }

  protected authorizedResumeThreadId(
    chatId: number,
    userId: number | null,
    resumeThreadId: string | null,
  ): string | null {
    if (userId === null || resumeThreadId === null) {
      return null;
    }
    const owner = this.connection
      .query<{ user_id: number }, [number, string, string]>(`
        SELECT user_id
        FROM jobs
        WHERE chat_id = ?
          AND user_id IS NOT NULL
          AND (codex_thread_id = ? OR resume_thread_id = ?)
        ORDER BY created_at ASC, id ASC
        LIMIT 1
      `)
      .get(chatId, resumeThreadId, resumeThreadId)?.user_id;
    return owner === userId ? resumeThreadId : null;
  }
}
