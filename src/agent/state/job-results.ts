import type { TelegramMessage } from "../../shared/types.ts";
import type { AgentTokenUsage } from "../../shared/usage.ts";
import { StateJobProgress } from "./job-progress.ts";

export abstract class StateJobResults extends StateJobProgress {
  recordUsage(jobId: number, usage: AgentTokenUsage, threadId: string): void {
    this.connection
      .query(`
        UPDATE jobs SET
          codex_thread_id = ?,
          input_tokens = ?,
          cached_input_tokens = ?,
          cache_write_input_tokens = ?,
          output_tokens = ?,
          reasoning_output_tokens = ?,
          total_tokens = ?
        WHERE id = ?
      `)
      .run(
        threadId,
        usage.inputTokens,
        usage.cachedInputTokens,
        usage.cacheWriteInputTokens,
        usage.outputTokens,
        usage.reasoningOutputTokens,
        usage.totalTokens,
        jobId,
      );
  }

  recordOutboundMessage(jobId: number, chatId: number, messageId: number): void {
    this.connection
      .query(`
        INSERT INTO outbound_messages (chat_id, message_id, job_id, codex_thread_id, sent_at)
        SELECT ?1, ?2, id, codex_thread_id, ?3 FROM jobs WHERE id = ?4
        ON CONFLICT(chat_id, message_id) DO UPDATE SET
          job_id = excluded.job_id,
          codex_thread_id = COALESCE(excluded.codex_thread_id, outbound_messages.codex_thread_id)
      `)
      .run(chatId, messageId, Date.now(), jobId);
  }

  recordSessionMessage(jobId: number, message: TelegramMessage, text: string): void {
    this.connection
      .transaction(() => {
        this.recordOutboundMessage(jobId, message.chat.id, message.message_id);
        this.connection
          .query(`
            UPDATE jobs SET
              replied = replied OR chat_id = ?1,
              answer = CASE
                WHEN ?2 = '' THEN answer
                WHEN answer IS NULL OR answer = '' THEN ?2
                ELSE answer || '\n\n' || ?2
              END
            WHERE id = ?3
          `)
          .run(message.chat.id, text, jobId);
      })
      .immediate();
  }

  markSilent(jobId: number): void {
    this.connection.query("UPDATE jobs SET replied = 1 WHERE id = ?").run(jobId);
  }

  jobReplied(jobId: number): boolean {
    return (
      this.connection
        .query<{ value: number }, [number]>(
          "SELECT 1 AS value FROM jobs WHERE id = ? AND replied = 1",
        )
        .get(jobId) !== null
    );
  }

  complete(
    jobId: number,
    generation: number,
    threadId: string,
    usage: AgentTokenUsage | null,
  ): void {
    this.finish(jobId, generation, "completed", null, threadId, usage);
  }

  fail(
    jobId: number,
    generation: number,
    error: string,
    usage: AgentTokenUsage | null,
    threadId: string | null,
  ): void {
    this.finish(jobId, generation, "failed", error, threadId, usage);
  }

  private finish(
    jobId: number,
    generation: number,
    state: "completed" | "failed",
    error: string | null,
    threadId: string | null,
    usage: AgentTokenUsage | null,
  ): void {
    this.connection
      .transaction(() => {
        const finished = this.connection
          .query(`
            UPDATE jobs SET
              state = ?,
              completed_at = ?,
              error = ?,
              lease_expires_at = NULL,
              codex_thread_id = COALESCE(?, codex_thread_id),
              input_tokens = COALESCE(?, input_tokens),
              cached_input_tokens = COALESCE(?, cached_input_tokens),
              cache_write_input_tokens = COALESCE(?, cache_write_input_tokens),
              output_tokens = COALESCE(?, output_tokens),
              reasoning_output_tokens = COALESCE(?, reasoning_output_tokens),
              total_tokens = COALESCE(?, total_tokens)
            WHERE id = ? AND state = 'running' AND owner_generation = ?
          `)
          .run(
            state,
            Date.now(),
            error,
            threadId,
            usage === null ? null : usage.inputTokens,
            usage === null ? null : usage.cachedInputTokens,
            usage === null ? null : usage.cacheWriteInputTokens,
            usage === null ? null : usage.outputTokens,
            usage === null ? null : usage.reasoningOutputTokens,
            usage === null ? null : usage.totalTokens,
            jobId,
            generation,
          );
        if (finished.changes === 0) {
          return;
        }
        this.connection
          .query(`
            UPDATE outbound_messages
            SET codex_thread_id = (SELECT codex_thread_id FROM jobs WHERE id = ?1)
            WHERE job_id = ?1 AND codex_thread_id IS NULL
          `)
          .run(jobId);
        this.advanceThreadContext(jobId);
      })
      .immediate();
  }
}
