import type { JsonValue } from "../../shared/types.ts";
import { StateJobClaims } from "./job-claims.ts";
import type { ChatType, PendingSteer } from "./types.ts";

const stoppedByUser = "Остановлено пользователем";

export abstract class StateJobProgress extends StateJobClaims {
  setStatusId(jobId: number, statusId: string): void {
    this.connection.query("UPDATE jobs SET status_id = ? WHERE id = ?").run(statusId, jobId);
  }

  statusId(jobId: number): string | null {
    const row = this.connection
      .query<{ status_id: string | null }, [number]>("SELECT status_id FROM jobs WHERE id = ?")
      .get(jobId);
    if (!row) throw new Error(`Unknown job ${jobId}`);
    return row.status_id;
  }

  appendStatus(jobId: number, line: string, threadId: string | null): string | null {
    const result = this.connection
      .query<{ status_log: string }, [string, string | null, number]>(`
        UPDATE jobs SET
          status_log = status_log || CASE WHEN status_log = '' THEN '' ELSE '\n\n' END || ?1,
          codex_thread_id = COALESCE(?2, codex_thread_id)
        WHERE id = ?3 AND state = 'running'
          AND instr('\n\n' || status_log || '\n\n', '\n\n' || ?1 || '\n\n') = 0
        RETURNING status_log
      `)
      .get(line, threadId, jobId);
    if (result && threadId !== null) {
      this.connection
        .query(
          "UPDATE outbound_messages SET codex_thread_id = ? WHERE job_id = ? AND codex_thread_id IS NULL",
        )
        .run(threadId, jobId);
    }
    return result?.status_log ?? null;
  }

  statusLog(jobId: number): string {
    const row = this.connection
      .query<{ status_log: string }, [number]>("SELECT status_log FROM jobs WHERE id = ?")
      .get(jobId);
    if (!row) throw new Error(`Unknown job ${jobId}`);
    return row.status_log;
  }

  queueSteer(
    chatId: number,
    replyId: number,
    messageId: number,
    userId: number,
    prompt: string,
    ownReply?: { topicId: number | null },
  ): number[] {
    return this.connection
      .transaction(() => {
        const jobs = ownReply
          ? this.ownSteerTargets(chatId, ownReply.topicId, replyId, userId)
          : [
              ...this.activeJobsForMessage(chatId, replyId, ["running"]),
              ...this.activeJobsForMessage(chatId, replyId, ["pending"]),
            ].slice(0, 1);
        for (const job of jobs) {
          this.connection
            .query(
              "INSERT OR IGNORE INTO job_steers (job_id, message_id, reply_message_id, user_id, prompt) VALUES (?, ?, ?, ?, ?)",
            )
            .run(job, messageId, replyId, userId, prompt);
        }
        return jobs;
      })
      .immediate();
  }

  // An edit of the original request reaches a still-running turn as steering input. Returns the
  // steered job ids; empty means no turn is running, so the caller restarts from the edit instead.
  queueEditSteer(chatId: number, messageId: number, userId: number, prompt: string): number[] {
    return this.connection
      .transaction(() => {
        const running = this.activeJobsForMessage(chatId, messageId, ["running"]);
        for (const job of running) {
          // A message can be edited repeatedly; each edit replaces its settled predecessor.
          this.connection
            .query(
              "DELETE FROM job_steers WHERE job_id = ? AND message_id = ? AND state <> 'pending'",
            )
            .run(job, messageId);
          this.connection
            .query(
              "INSERT OR REPLACE INTO job_steers (job_id, message_id, reply_message_id, user_id, prompt) VALUES (?, ?, ?, ?, ?)",
            )
            .run(job, messageId, messageId, userId, prompt);
        }
        return running;
      })
      .immediate();
  }

  // A follow-up steer carries the attachments of the request it stands in for; a /steer command
  // or an edit has none of its own.
  pendingSteers(jobId: number): PendingSteer[] {
    return this.connection
      .query<Omit<PendingSteer, "attachments"> & { attachmentsJson: string }, [number]>(`
        SELECT s.id, s.message_id AS messageId, s.reply_message_id AS replyToMessageId,
               s.user_id AS userId, s.prompt,
               COALESCE((
                 SELECT followUp.attachments_json FROM jobs AS followUp
                 WHERE followUp.chat_id = j.chat_id AND followUp.message_id = s.message_id
                   AND followUp.id <> j.id
                 ORDER BY followUp.id DESC
                 LIMIT 1
               ), '[]') AS attachmentsJson
        FROM job_steers AS s
        JOIN jobs AS j ON j.id = s.job_id
        WHERE s.job_id = ? AND s.state = 'pending' AND j.state = 'running'
        ORDER BY s.id
        LIMIT 20
      `)
      .all(jobId)
      .map(({ attachmentsJson, ...steer }) => ({
        ...steer,
        attachments: JSON.parse(attachmentsJson) as JsonValue[],
      }));
  }

  // A reply to a turn that is still running reaches it as steering input. Its own job stays
  // queued as the fallback and is retired by finishSteer once the turn accepts the input.
  queueFollowUpSteer(updateId: number, replyId: number): number | null {
    return (
      this.connection
        .query<{ job_id: number }, [number, number]>(`
          INSERT OR IGNORE INTO job_steers (job_id, message_id, reply_message_id, user_id, prompt)
          SELECT running.id, followUp.message_id, ?, followUp.user_id, followUp.prompt
          FROM jobs AS followUp
          JOIN jobs AS running
            ON running.state = 'running'
            AND running.chat_id = followUp.chat_id
            AND followUp.resume_thread_id IN (running.resume_thread_id, running.codex_thread_id)
          WHERE followUp.update_id = ?
            AND followUp.state = 'pending'
            AND followUp.user_id IS NOT NULL
            AND followUp.context_mode <> 'none'
            AND NOT EXISTS (
              SELECT 1 FROM messages AS album
              WHERE album.chat_id = followUp.chat_id
                AND album.message_id = followUp.message_id
                AND json_extract(album.raw_json, '$.media_group_id') IS NOT NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM jobs AS queued
              WHERE queued.state = 'pending'
                AND queued.id <> followUp.id
                AND followUp.resume_thread_id IN (queued.resume_thread_id, queued.codex_thread_id)
            )
          RETURNING job_id
        `)
        .get(replyId, updateId)?.job_id ?? null
    );
  }

  finishSteer(jobId: number, steerId: number, accepted: boolean): number | null {
    return this.connection
      .transaction(() => {
        const messageId = this.connection
          .query<{ message_id: number }, [string, number, number]>(
            "UPDATE job_steers SET state = ? WHERE id = ? AND job_id = ? AND state = 'pending' RETURNING message_id",
          )
          .get(accepted ? "accepted" : "failed", steerId, jobId)?.message_id;
        if (messageId === undefined) return null;
        if (!accepted) return this.hasFollowUpJob(jobId, messageId) ? null : messageId;
        this.connection
          .query(
            "UPDATE jobs SET state = 'cancelled', completed_at = ?, error = ? WHERE state = 'pending' AND message_id = ? AND chat_id = (SELECT chat_id FROM jobs WHERE id = ?)",
          )
          .run(Date.now(), "Передано уточнением в работающую задачу", messageId, jobId);
        return messageId;
      })
      .immediate();
  }

  failPendingSteers(jobId: number): number[] {
    return this.connection
      .query<{ message_id: number }, [number]>(
        "UPDATE job_steers SET state = 'failed' WHERE job_id = ? AND state = 'pending' AND EXISTS (SELECT 1 FROM jobs WHERE id = job_id AND state NOT IN ('pending', 'running')) RETURNING message_id",
      )
      .all(jobId)
      .map((row) => row.message_id)
      .filter((messageId) => !this.hasFollowUpJob(jobId, messageId));
  }

  cancelJobsForMessage(chatId: number, messageId: number): number[] {
    return this.connection
      .transaction(() => this.cancelJobs(this.activeJobsForMessage(chatId, messageId)))
      .immediate();
  }

  cancelJobsForStatus(chatId: number, statusId: string): number[] {
    return this.connection
      .transaction(() =>
        this.cancelJobs(
          this.connection
            .query<{ id: number }, [number, string]>(
              "SELECT id FROM jobs WHERE chat_id = ? AND status_id = ? AND state IN ('pending', 'running')",
            )
            .all(chatId, statusId)
            .map((job) => job.id),
        ),
      )
      .immediate();
  }

  cancelLatestJobForUser(chatId: number, userId: number): number[] {
    return this.connection
      .transaction(() =>
        this.cancelJobs(
          this.connection
            .query<{ id: number }, [number, number]>(`
              SELECT id FROM jobs WHERE chat_id = ? AND user_id = ?
                AND state IN ('pending', 'running') ORDER BY id DESC LIMIT 1
            `)
            .all(chatId, userId)
            .map((job) => job.id),
        ),
      )
      .immediate();
  }

  resumableThread(chatId: number, messageId: number): string | null {
    return (
      this.connection
        .query<{ thread_id: string | null }, [number, number, number]>(`
          SELECT COALESCE(j.codex_thread_id, j.resume_thread_id) AS thread_id
          FROM jobs AS j
          LEFT JOIN outbound_messages AS o
            ON o.chat_id = j.chat_id AND o.job_id = j.id
          WHERE j.chat_id = ?
            AND j.state IN ('failed', 'cancelled')
            AND (j.message_id = ? OR o.message_id = ?)
            AND COALESCE(j.codex_thread_id, j.resume_thread_id) IS NOT NULL
          ORDER BY j.created_at DESC, j.id DESC
          LIMIT 1
        `)
        .get(chatId, messageId, messageId)?.thread_id ?? null
    );
  }

  isJobCancelled(jobId: number): boolean {
    return (
      this.connection
        .query<{ value: number }, [number]>(
          "SELECT 1 AS value FROM jobs WHERE id = ? AND state = 'cancelled'",
        )
        .get(jobId) !== null
    );
  }

  jobAddress(jobId: number): {
    chatId: number;
    chatType: ChatType;
    messageId: number;
    threadId: number | null;
    userId: number | null;
  } {
    const row = this.connection
      .query<
        {
          chat_id: number;
          chat_type: ChatType;
          message_id: number;
          message_thread_id: number | null;
          user_id: number | null;
        },
        [number]
      >("SELECT chat_id, chat_type, message_id, message_thread_id, user_id FROM jobs WHERE id = ?")
      .get(jobId);
    if (!row) {
      throw new Error(`Unknown job ${jobId}`);
    }
    return {
      chatId: row.chat_id,
      chatType: row.chat_type,
      messageId: row.message_id,
      threadId: row.message_thread_id,
      userId: row.user_id,
    };
  }

  private cancelJobs(jobIds: number[]): number[] {
    const cancelledAt = Date.now();
    for (const jobId of jobIds) {
      this.connection
        .query(
          "UPDATE jobs SET state = 'cancelled', completed_at = ?, error = ?, lease_expires_at = NULL WHERE id = ? AND state IN ('pending', 'running')",
        )
        .run(cancelledAt, stoppedByUser, jobId);
      this.advanceThreadContext(jobId);
    }
    return jobIds;
  }

  private activeJobsForMessage(
    chatId: number,
    messageId: number,
    states: readonly ("pending" | "running")[] = ["pending", "running"],
  ): number[] {
    const outbound = this.connection
      .query<{ job_id: number | null; codex_thread_id: string | null }, [number, number]>(
        "SELECT job_id, codex_thread_id FROM outbound_messages WHERE chat_id = ? AND message_id = ?",
      )
      .get(chatId, messageId);
    const sourceJob = this.connection
      .query<
        { id: number; codex_thread_id: string | null; resume_thread_id: string | null },
        [number, number]
      >(
        "SELECT id, codex_thread_id, resume_thread_id FROM jobs WHERE chat_id = ? AND message_id = ?",
      )
      .get(chatId, messageId);
    return this.connection
      .query<
        { id: number },
        { chat: number; job: number; message: number; thread: string | null; states: string }
      >(`
        SELECT DISTINCT id
        FROM jobs
        WHERE chat_id = $chat
          AND state IN (SELECT value FROM json_each($states))
          AND (
            id = $job
            OR message_id = $message
            OR ($thread IS NOT NULL AND (resume_thread_id = $thread OR codex_thread_id = $thread))
          )
        ORDER BY id
      `)
      .all({
        chat: chatId,
        job: outbound?.job_id ?? sourceJob?.id ?? -1,
        message: messageId,
        thread:
          outbound?.codex_thread_id ??
          sourceJob?.codex_thread_id ??
          sourceJob?.resume_thread_id ??
          null,
        states: JSON.stringify(states),
      })
      .map((job) => job.id);
  }

  private ownSteerTargets(
    chatId: number,
    topicId: number | null,
    replyId: number,
    userId: number,
  ): number[] {
    return this.connection
      .query<{ id: number }, [number, number | null, number, number]>(`
        SELECT j.id FROM jobs AS j
        WHERE j.chat_id = ?1 AND j.message_thread_id IS ?2
          AND j.state IN ('pending', 'running')
          AND (
            (j.message_id = ?3 AND j.user_id = ?4)
            OR EXISTS (
              SELECT 1 FROM job_steers AS s
              WHERE s.job_id = j.id AND s.message_id = ?3
                AND s.user_id = ?4 AND s.state IN ('pending', 'accepted')
            )
          )
        ORDER BY j.id DESC
        LIMIT 1
      `)
      .all(chatId, topicId, replyId, userId)
      .map((job) => job.id);
  }

  private hasFollowUpJob(jobId: number, messageId: number): boolean {
    return (
      this.connection
        .query<{ id: number }, [number, number]>(
          "SELECT followUp.id FROM jobs AS followUp JOIN jobs AS steered ON steered.chat_id = followUp.chat_id WHERE steered.id = ? AND followUp.message_id = ?",
        )
        .get(jobId, messageId) !== null
    );
  }
}
