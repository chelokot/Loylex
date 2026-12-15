import type {
  AgentContextMode,
  AgentJob,
  AgentJobFallbackContext,
  JsonValue,
} from "../../shared/types.ts";
import { StateJobs } from "./jobs.ts";
import { replyMedia } from "./records.ts";
import {
  albumSettleMs,
  botChainLimit,
  type JobContext,
  type JobRow,
  jobLeaseDurationMs,
} from "./types.ts";

export abstract class StateJobClaims extends StateJobs {
  claimNext(
    generation: number,
    contextMessages: number,
    isLeylobucksEnabled: (userId: number | null) => boolean,
  ): AgentJob | null {
    const claimed = this.connection
      .transaction((): { job: JobRow; context: JobContext } | null => {
        const now = Date.now();
        this.recoverExpiredJobs(generation, now);
        // A saved Codex thread has one append-only writer. Keep independent threads concurrent,
        // but leave the next turn for this thread pending until every earlier turn is finished.
        // Telegram delivers an album as separate messages, so wait for the rest of it to arrive.
        const job = this.connection
          .query<JobRow, [number]>(`
            SELECT candidate.*
            FROM jobs AS candidate
            WHERE candidate.state = 'pending'
              AND (
                candidate.resume_thread_id IS NULL
                OR NOT EXISTS (
                  SELECT 1
                  FROM jobs AS blocker
                  WHERE blocker.state IN ('pending', 'running')
                    AND (
                      blocker.resume_thread_id = candidate.resume_thread_id
                      OR blocker.codex_thread_id = candidate.resume_thread_id
                    )
                    AND (
                      blocker.created_at < candidate.created_at
                      OR (blocker.created_at = candidate.created_at AND blocker.id < candidate.id)
                    )
                )
              )
              AND (
                candidate.created_at <= ?
                OR NOT EXISTS (
                  SELECT 1
                  FROM messages AS album
                  WHERE album.chat_id = candidate.chat_id
                    AND album.message_id = candidate.message_id
                    AND json_extract(album.raw_json, '$.media_group_id') IS NOT NULL
                )
              )
            ORDER BY candidate.created_at, candidate.id
            LIMIT 1
          `)
          .get(now - albumSettleMs);
        if (!job) {
          return null;
        }
        const message = this.cachedMessage(job.chat_id, job.message_id);
        if (message?.media_group_id !== undefined) {
          job.attachments_json = JSON.stringify([
            ...this.albumMedia(job.chat_id, message.media_group_id),
            ...replyMedia(message),
          ]);
        }
        const context = this.jobContext(job, contextMessages);
        this.connection
          .query(`
            UPDATE jobs SET state = 'running', claimed_at = ?, owner_generation = ?,
              lease_expires_at = ?, context_first_seq = ?, attachments_json = ?
            WHERE id = ?
          `)
          .run(
            now,
            generation,
            now + jobLeaseDurationMs,
            context.rows[0]?.seq ?? job.event_seq,
            job.attachments_json,
            job.id,
          );
        return { job, context };
      })
      .immediate();
    if (!claimed) {
      return null;
    }
    const { job, context } = claimed;
    const leylobucksEnabled = isLeylobucksEnabled(job.user_id);
    const contextIds = context.rows.map((row) => row.message_id);
    return {
      id: job.id,
      updateId: job.update_id,
      chatId: job.chat_id,
      chatType: job.chat_type,
      messageId: job.message_id,
      messageThreadId: job.message_thread_id,
      userId: job.user_id,
      prompt: job.prompt,
      resumeThreadId: job.resume_thread_id,
      context: this.formatContext(context.rows),
      ...(leylobucksEnabled &&
      job.economy_quality === null &&
      job.economy_balance_after !== null &&
      job.context_mode !== "none"
        ? {
            assessmentContext: this.formatContext(
              this.recentRows(job.chat_id, job.event_seq, contextMessages),
            ),
            assessmentReplyContext: this.scoringReplyContext(job.chat_id, job.message_id),
          }
        : {}),
      contextMode: context.mode,
      replyToMessageId: this.replyToMessageId(job.chat_id, job.message_id),
      replyContext:
        context.mode === "none" && job.resume_thread_id === null
          ? null
          : this.replyContext(job.chat_id, job.message_id, job.resume_thread_id, contextIds),
      attachments: JSON.parse(job.attachments_json) as JsonValue[],
      ...(job.bot_exchanges > 0 ? { botExchangesLeft: botChainLimit - job.bot_exchanges } : {}),
      ...(job.guest_query_id === null ? {} : { guestQueryId: job.guest_query_id }),
      ...(!leylobucksEnabled || job.economy_balance_after === null
        ? {}
        : {
            leylobucks: {
              pendingAssessment: job.economy_quality === null,
              qualityScore: job.economy_quality ?? 50,
              delta: job.economy_delta,
              balance: job.economy_balance_after,
              catgirlMode: job.catgirl_mode === 1,
              catgirlMessagesLeft: job.catgirl_messages_left,
            },
          }),
    };
  }

  heartbeat(jobId: number, generation: number): boolean {
    return (
      this.connection
        .query(
          "UPDATE jobs SET lease_expires_at = ? WHERE id = ? AND state = 'running' AND owner_generation = ?",
        )
        .run(Date.now() + jobLeaseDurationMs, jobId, generation).changes > 0
    );
  }

  fallbackContext(jobId: number, contextMessages: number): AgentJobFallbackContext | null {
    const job = this.connection
      .query<
        {
          id: number;
          event_seq: number;
          chat_id: number;
          message_id: number;
          resume_thread_id: string | null;
          context_mode: AgentContextMode;
        },
        [number]
      >(`
        SELECT id, event_seq, chat_id, message_id, resume_thread_id, context_mode
        FROM jobs
        WHERE id = ? AND state = 'running'
      `)
      .get(jobId);
    if (!job) {
      return null;
    }
    const contextMode: AgentContextMode = job.context_mode === "none" ? "none" : "full";
    return {
      contextMode,
      context:
        contextMode === "none"
          ? ""
          : this.formatContext(this.recentRows(job.chat_id, job.event_seq, contextMessages)),
      replyContext:
        contextMode === "none" && job.resume_thread_id === null
          ? null
          : this.replyContext(job.chat_id, job.message_id, null, []),
      priorThread: job.resume_thread_id
        ? this.priorThreadTranscript(job.chat_id, job.resume_thread_id, job.id)
        : "",
    };
  }

  private recoverExpiredJobs(generation: number, now: number): void {
    const expired = this.connection
      .query<{ id: number }, [number, number]>(`
        UPDATE jobs
        SET state = 'pending',
            resume_thread_id = COALESCE(codex_thread_id, resume_thread_id),
            owner_generation = NULL,
            lease_expires_at = NULL,
            claimed_at = NULL
        WHERE state = 'running' AND lease_expires_at < ? AND owner_generation <> ?
        RETURNING id
      `)
      .all(now, generation);
    for (const job of expired) {
      this.advanceThreadContext(job.id);
    }
  }
}
