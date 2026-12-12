import { agentMessageText } from "../../shared/message-text.ts";
import type { JsonValue, TelegramMessage } from "../../shared/types.ts";
import { displayNameForUser, media } from "./records.ts";
import { StateSchema } from "./schema.ts";
import { messageRetentionMs } from "./types.ts";

type StoredResult =
  | boolean
  | number
  | string
  | null
  | readonly StoredResult[]
  | { readonly [key: string]: StoredResult };

export abstract class StateMessages extends StateSchema {
  handledSeq(): number {
    const state = this.connection
      .query<{ handled_seq: number }, []>("SELECT handled_seq FROM router_state WHERE id = 1")
      .get();
    if (!state) throw new Error("Router state row is missing");
    return state.handled_seq;
  }

  commitEvent<T>(seq: number, decide: () => T): T {
    return this.connection
      .transaction(() => {
        const decision = decide();
        this.connection
          .query("UPDATE router_state SET handled_seq = max(handled_seq, ?) WHERE id = 1")
          .run(seq);
        return decision;
      })
      .immediate();
  }

  applyOnce<T extends StoredResult>(updateId: number, apply: () => T): T {
    return this.connection
      .transaction((): T => {
        const applied = this.connection
          .query<{ result_json: string }, [number]>(
            "SELECT result_json FROM update_effects WHERE update_id = ?",
          )
          .get(updateId);
        if (applied) return JSON.parse(applied.result_json) as T;
        const result = apply();
        this.connection
          .query("INSERT INTO update_effects (update_id, result_json, created_at) VALUES (?, ?, ?)")
          .run(updateId, JSON.stringify(result), Date.now());
        return result;
      })
      .immediate();
  }

  cacheMessage(message: TelegramMessage, seq: number): void {
    this.connection
      .query(`
        INSERT INTO messages (
          chat_id, message_id, seq, date, edit_date, from_user_id, from_is_bot, from_display_name,
          from_username, message_thread_id, reply_to_message_id, text, media_json, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id, message_id) DO UPDATE SET
          edit_date = excluded.edit_date,
          text = excluded.text,
          media_json = excluded.media_json,
          raw_json = excluded.raw_json
      `)
      .run(
        message.chat.id,
        message.message_id,
        seq,
        message.date,
        message.edit_date ?? null,
        message.from?.id ?? null,
        message.from?.is_bot ? 1 : 0,
        message.from ? displayNameForUser(message.from) : null,
        message.from?.username ?? null,
        message.message_thread_id ?? null,
        message.reply_to_message?.message_id ?? null,
        agentMessageText(message),
        JSON.stringify(media(message)),
        JSON.stringify(message),
      );
  }

  cachedMessage(chatId: number, messageId: number): TelegramMessage | null {
    const row = this.connection
      .query<{ raw_json: string }, [number, number]>(
        "SELECT raw_json FROM messages WHERE chat_id = ? AND message_id = ?",
      )
      .get(chatId, messageId);
    return row ? (JSON.parse(row.raw_json) as TelegramMessage) : null;
  }

  albumMedia(chatId: number, mediaGroupId: string): JsonValue[] {
    return this.connection
      .query<{ media_json: string }, [number, string]>(`
        SELECT media_json FROM messages
        WHERE chat_id = ? AND json_extract(raw_json, '$.media_group_id') = ?
        ORDER BY message_id
      `)
      .all(chatId, mediaGroupId)
      .flatMap((row) => JSON.parse(row.media_json) as JsonValue[]);
  }

  prune(now: number): void {
    this.connection
      .query("DELETE FROM messages WHERE date < ?")
      .run(Math.floor((now - messageRetentionMs) / 1000));
    this.connection
      .query("DELETE FROM update_effects WHERE created_at < ?")
      .run(now - messageRetentionMs);
  }

  triggerNames(): string[] {
    return this.connection
      .query<{ name: string }, []>("SELECT name FROM trigger_names ORDER BY name")
      .all()
      .map((row) => row.name);
  }

  addTriggerName(name: string): boolean {
    return (
      this.connection
        .query("INSERT OR IGNORE INTO trigger_names (name) VALUES (?)")
        .run(name.trim().toLocaleLowerCase()).changes > 0
    );
  }

  removeTriggerName(name: string): boolean {
    return (
      this.connection
        .query("DELETE FROM trigger_names WHERE name = ?")
        .run(name.trim().toLocaleLowerCase()).changes > 0
    );
  }
}
