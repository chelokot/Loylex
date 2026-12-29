import { accessLifetimeMs } from "../../shared/live-ticket.ts";
import type { TelegramMessage } from "../../shared/types.ts";
import { jobMedia } from "./records.ts";
import { StateThreads } from "./threads.ts";
import type { EnqueueResult, JobRequest, JobSummary, JobSummaryRow } from "./types.ts";

export abstract class StateJobs extends StateThreads {
  saveTicketNonce(seq: number, updateId: number, nonce: string): void {
    const now = Date.now();
    this.connection.query("DELETE FROM live_tickets WHERE expires <= ?").run(now);
    this.connection
      .query("INSERT OR IGNORE INTO live_tickets VALUES (?, ?, ?, ?)")
      .run(seq, updateId, nonce, now + accessLifetimeMs);
  }

  discardUnclaimedTicket(seq: number): void {
    this.connection
      .query(`
      DELETE FROM live_tickets WHERE event_seq = ? AND NOT EXISTS (
        SELECT 1 FROM jobs WHERE jobs.update_id = live_tickets.update_id AND jobs.event_seq = live_tickets.event_seq
      )
    `)
      .run(seq);
  }

  jobTicketNonce(jobId: number): string | undefined {
    return this.connection
      .query<{ nonce: string }, [number, number]>(`
      SELECT nonce FROM live_tickets JOIN jobs USING (event_seq, update_id)
      WHERE jobs.id = ? AND jobs.state = 'running' AND expires > ?
    `)
      .get(jobId, Date.now())?.nonce;
  }

  enqueue(request: JobRequest): EnqueueResult {
    const { message } = request;
    const userId = message.from?.id ?? null;
    const transaction = this.connection.transaction((): EnqueueResult => {
      const duplicate = this.connection
        .query<{ id: number }, [number]>("SELECT id FROM jobs WHERE update_id = ?")
        .get(request.updateId);
      if (duplicate || this.#albumHasJob(message)) {
        return { kind: "duplicate" };
      }
      const now = Date.now();
      // Group and supergroup history is public to the chat, so every participant may continue
      // the shared Codex thread by replying to it. Keep the ownership boundary for private chats.
      const resumeThreadId =
        message.chat.type === "private"
          ? this.authorizedResumeThreadId(message.chat.id, userId, request.resumeThreadId)
          : request.resumeThreadId;
      const contextMode =
        request.contextMode === "none" ? "none" : resumeThreadId === null ? "full" : "delta";
      const job = this.connection
        .query<{ id: number }, (string | number | null)[]>(`
          INSERT INTO jobs (
            update_id, event_seq, chat_id, chat_type, message_id, message_thread_id, user_id,
            prompt, resume_thread_id, context_mode, attachments_json, bot_exchanges,
            created_at, guest_query_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          RETURNING id
        `)
        .get(
          request.updateId,
          request.eventSeq,
          message.chat.id,
          message.chat.type,
          message.message_id,
          message.message_thread_id ?? null,
          userId,
          request.prompt,
          resumeThreadId,
          contextMode,
          JSON.stringify(jobMedia(message)),
          request.botExchanges,
          now,
          message.guest_query_id ?? null,
        );
      if (!job) {
        throw new Error(`Unable to create job for update ${request.updateId}`);
      }
      return { kind: "queued", jobId: job.id };
    });
    return transaction.immediate();
  }

  #albumHasJob(message: TelegramMessage): boolean {
    return (
      message.media_group_id !== undefined &&
      this.connection
        .query<{ id: number }, [number, string]>(`
          SELECT jobs.id FROM jobs
          JOIN messages USING (chat_id, message_id)
          WHERE jobs.chat_id = ? AND json_extract(messages.raw_json, '$.media_group_id') = ?
        `)
        .get(message.chat.id, message.media_group_id) !== null
    );
  }

  countJobs(chatId: number): number {
    const row = this.connection
      .query<{ count: number }, [number]>("SELECT count(*) AS count FROM jobs WHERE chat_id = ?")
      .get(chatId);
    if (!row) throw new Error("count(*) returned no row");
    return row.count;
  }

  listRecentJobs(chatId: number, limit = 5, offset = 0): JobSummary[] {
    return this.connection
      .query<JobSummaryRow, [number, number, number]>(`
        SELECT id, chat_id, chat_type, message_id, prompt, state,
               created_at, completed_at, codex_thread_id, resume_thread_id,
               (
                 SELECT json_extract(log.raw, '$.message_id')
                 FROM session_log AS log
                 WHERE log.job_id = jobs.id
                   AND log.kind = 'sent'
                   AND json_extract(log.raw, '$.chat.id') = jobs.chat_id
                 ORDER BY log.seq DESC
                 LIMIT 1
               ) AS answer_message_id
        FROM jobs
        WHERE chat_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
      `)
      .all(chatId, limit, offset)
      .map((row) => ({
        id: row.id,
        chatId: row.chat_id,
        chatType: row.chat_type,
        messageId: row.message_id,
        prompt: row.prompt,
        state: row.state,
        createdAt: row.created_at,
        completedAt: row.completed_at,
        answerMessageId: row.answer_message_id,
        canResume:
          (row.state === "failed" || row.state === "cancelled") &&
          (row.codex_thread_id !== null || row.resume_thread_id !== null),
      }));
  }
}
