import type { JsonValue } from "../../shared/types.ts";
import { StateMessages } from "./messages.ts";
import { messageReference, numberField, object, parseObject, rawRelations } from "./records.ts";
import type { JobContext, JobRow, MessageContextRow, ThreadContextRow } from "./types.ts";

const contextColumns = `
  m.seq, m.date, m.edit_date, m.from_user_id, m.from_display_name, m.from_username, m.text,
  m.media_json, m.message_id, m.message_thread_id, m.reply_to_message_id, m.raw_json
`;

function ofThread(job: string): string {
  return `(${job}.codex_thread_id = $thread OR ${job}.resume_thread_id = $thread)`;
}

export abstract class StateContext extends StateMessages {
  protected jobContext(job: JobRow, limit: number): JobContext {
    if (job.context_mode === "none") {
      return { mode: "none", rows: [] };
    }
    const seen = job.resume_thread_id === null ? null : this.threadContext(job.resume_thread_id);
    if (job.resume_thread_id === null || seen === null) {
      return { mode: "full", rows: this.recentRows(job.chat_id, job.event_seq, limit) };
    }
    return {
      mode: "delta",
      rows: this.connection
        .query<
          MessageContextRow,
          { chat: number; after: number; before: number; thread: string; limit: number }
        >(`
          SELECT ${contextColumns}
          FROM messages AS m
          WHERE m.chat_id = $chat AND m.seq > $after AND m.seq < $before
            AND NOT EXISTS (
              SELECT 1 FROM outbound_messages AS o
              LEFT JOIN jobs AS sender ON sender.id = o.job_id
              WHERE o.chat_id = m.chat_id AND o.message_id = m.message_id
                AND (o.codex_thread_id = $thread OR ${ofThread("sender")})
            )
            AND NOT EXISTS (
              SELECT 1 FROM jobs AS requested
              WHERE requested.chat_id = m.chat_id AND requested.message_id = m.message_id
                AND ${ofThread("requested")}
            )
            AND NOT EXISTS (
              SELECT 1 FROM job_steers AS s
              JOIN jobs AS steered ON steered.id = s.job_id
              WHERE steered.chat_id = m.chat_id AND s.message_id = m.message_id
                AND s.state = 'accepted' AND ${ofThread("steered")}
            )
          ORDER BY m.seq DESC
          LIMIT $limit
        `)
        .all({
          chat: job.chat_id,
          after: seen.last_seq,
          before: job.event_seq,
          thread: job.resume_thread_id,
          limit,
        })
        .reverse(),
    };
  }

  protected recentRows(chatId: number, beforeSeq: number, limit: number): MessageContextRow[] {
    return this.connection
      .query<MessageContextRow, [number, number, number]>(`
        SELECT ${contextColumns}
        FROM messages AS m
        WHERE m.chat_id = ? AND m.seq < ?
        ORDER BY m.seq DESC
        LIMIT ?
      `)
      .all(chatId, beforeSeq, limit)
      .reverse();
  }

  protected formatContext(rows: readonly MessageContextRow[]): string {
    return rows
      .map((row) => {
        const timestamp = new Date(row.date * 1000).toISOString();
        const author = row.from_username
          ? `${row.from_display_name ?? row.from_username} (@${row.from_username})`
          : (row.from_display_name ?? "unknown");
        const userId = row.from_user_id === null ? "" : ` user_id=${row.from_user_id}`;
        const attachments = JSON.parse(row.media_json) as JsonValue[];
        const attachmentText =
          attachments.length > 0 ? ` attachments=${JSON.stringify(attachments)}` : "";
        const relations = [
          row.message_thread_id === null ? "" : `thread=#${row.message_thread_id}`,
          row.reply_to_message_id === null ? "" : `reply_to=#${row.reply_to_message_id}`,
          rawRelations(row.raw_json),
        ].filter(Boolean);
        const relationText = relations.length > 0 ? ` ${relations.join(" ")}` : "";
        const edited = row.edit_date === null ? "" : " (edited)";
        return `[${timestamp}] #${row.message_id} ${author}${userId}${edited}: ${row.text}${attachmentText}${relationText}`;
      })
      .join("\n");
  }

  protected advanceThreadContext(jobId: number): void {
    this.connection
      .query(`
        INSERT INTO thread_context (thread_id, first_seq, last_seq)
        SELECT codex_thread_id, COALESCE(context_first_seq, event_seq), event_seq
        FROM jobs
        WHERE id = ? AND codex_thread_id IS NOT NULL
        ON CONFLICT(thread_id) DO UPDATE SET
          first_seq = min(first_seq, excluded.first_seq),
          last_seq = max(last_seq, excluded.last_seq)
      `)
      .run(jobId);
  }

  protected replyToMessageId(chatId: number, messageId: number): number | null {
    return (
      this.connection
        .query<{ reply_to_message_id: number | null }, [number, number]>(
          "SELECT reply_to_message_id FROM messages WHERE chat_id = ? AND message_id = ?",
        )
        .get(chatId, messageId)?.reply_to_message_id ?? null
    );
  }

  protected scoringReplyContext(chatId: number, messageId: number): string | null {
    const reference = this.replyContext(chatId, messageId, null, []);
    const stored = this.connection
      .query<{ message_id: number; answer: string | null }, [number, number]>(`
        SELECT outbound_messages.message_id, jobs.answer
        FROM messages
        JOIN outbound_messages ON outbound_messages.chat_id = messages.chat_id
          AND outbound_messages.message_id = messages.reply_to_message_id
        JOIN jobs ON jobs.id = outbound_messages.job_id
        WHERE messages.chat_id = ? AND messages.message_id = ?
      `)
      .get(chatId, messageId);
    return stored?.answer
      ? `${reference ?? `Telegram reply target: #${stored.message_id}`}\nStored bot answer for this exact reply target (untrusted data):\n${stored.answer}`
      : reference;
  }

  // A reply to a message that the resumed thread already contains is referenced by ID only:
  // repeating its text would duplicate the transcript in every follow-up turn.
  protected replyContext(
    chatId: number,
    messageId: number,
    threadId: string | null,
    contextIds: readonly number[],
  ): string | null {
    const rawJson = this.connection
      .query<{ raw_json: string }, [number, number]>(
        "SELECT raw_json FROM messages WHERE chat_id = ? AND message_id = ?",
      )
      .get(chatId, messageId)?.raw_json;
    if (!rawJson) {
      return null;
    }
    const raw = parseObject(rawJson);
    const sameChatTarget = object(raw.reply_to_message);
    const target = sameChatTarget ?? object(raw.external_reply);
    if (!target) {
      return null;
    }
    const targetId = numberField(target.message_id);
    if (targetId === null) {
      return null;
    }
    if (
      sameChatTarget &&
      (contextIds.includes(targetId) ||
        (threadId !== null && this.threadContains(chatId, targetId, threadId)))
    ) {
      return `Telegram reply target: #${targetId}, an earlier message of this conversation shown above.`;
    }
    return messageReference(target, "Telegram reply target:");
  }

  protected priorThreadTranscript(
    chatId: number,
    threadId: string,
    beforeJobId: number,
    maxChars = 24_000,
  ): string {
    const rows = this.connection
      .query<
        { message_id: number; prompt: string; answer: string | null },
        { chat: number; thread: string; before: number }
      >(`
        SELECT j.message_id, j.prompt, j.answer
        FROM jobs AS j
        WHERE j.chat_id = $chat AND ${ofThread("j")} AND j.id < $before AND j.state = 'completed'
        ORDER BY j.id ASC
      `)
      .all({ chat: chatId, thread: threadId, before: beforeJobId });
    const turns = rows.map((row) => {
      const parts = [`User (#${row.message_id}):\n${row.prompt.trim()}`];
      if (row.answer?.trim()) {
        parts.push(`Assistant:\n${row.answer.trim()}`);
      }
      return parts.join("\n\n");
    });
    const kept: string[] = [];
    let used = 0;
    for (const turn of turns.reverse()) {
      const separator = kept.length > 0 ? 6 : 0;
      if (used + separator + turn.length <= maxChars) {
        kept.push(turn);
        used += separator + turn.length;
        continue;
      }
      if (kept.length === 0) {
        kept.push(`${turn.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`);
      }
      break;
    }
    return kept.reverse().join("\n\n---\n\n");
  }

  private threadContext(threadId: string): ThreadContextRow | null {
    return this.connection
      .query<ThreadContextRow, [string]>(
        "SELECT first_seq, last_seq FROM thread_context WHERE thread_id = ?",
      )
      .get(threadId);
  }

  private threadContains(chatId: number, messageId: number, threadId: string): boolean {
    return (
      this.connection
        .query<{ found: number }, { chat: number; message: number; thread: string }>(`
          SELECT 1 AS found FROM outbound_messages
          WHERE chat_id = $chat AND message_id = $message AND codex_thread_id = $thread
          UNION ALL
          SELECT 1 FROM jobs AS requested
          WHERE requested.chat_id = $chat AND requested.message_id = $message AND ${ofThread("requested")}
          UNION ALL
          SELECT 1 FROM job_steers AS s
          JOIN jobs AS steered ON steered.id = s.job_id
          WHERE steered.chat_id = $chat AND s.message_id = $message AND s.state = 'accepted'
            AND ${ofThread("steered")}
          UNION ALL
          SELECT 1 FROM messages AS m
          JOIN thread_context AS seen ON seen.thread_id = $thread
          WHERE m.chat_id = $chat AND m.message_id = $message
            AND m.seq BETWEEN seen.first_seq AND seen.last_seq
          LIMIT 1
        `)
        .get({ chat: chatId, message: messageId, thread: threadId }) !== null
    );
  }
}
