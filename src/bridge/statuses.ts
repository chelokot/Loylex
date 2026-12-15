import type { Database } from "bun:sqlite";
import type {
  StatusCreate,
  StatusCreated,
  StatusFinish,
  StatusUpdate,
} from "../shared/protocol.ts";
import { addMissingTextColumns } from "../shared/sqlite.ts";
import type { TelegramMessage } from "../shared/types.ts";
import type { BotApi, RichMessage } from "./bot-api.ts";
import type { EventLog } from "./event-log.ts";
import type { Metrics } from "./metrics.ts";

type StatusRow = {
  id: number;
  chat_id: number;
  reply_to: number | null;
  message_thread_id: number | null;
  markdown: string;
  rendered: string | null;
  message_id: number | null;
  guest_query_id: string | null;
  inline_message_id: string | null;
  lease_expires_at: number;
  origin: string | null;
};

const expiredNotice =
  "**Работа прервалась.** Агент перестал обновлять статус, поэтому задача, скорее всего, не завершена. Повторите запрос.";

const sweepIntervalMs = 250;

function statusMessage(markdown: string): RichMessage {
  return { markdown, skip_entity_detection: true };
}

function isPrivate(row: StatusRow): boolean {
  return row.chat_id > 0 && row.guest_query_id === null;
}

export class Statuses {
  readonly #timers = new Map<number, Timer>();
  readonly #queues = new Map<number, Promise<unknown>>();
  readonly #lastEditAt = new Map<number, number>();
  readonly #expiring = new Set<number>();
  readonly #sweeper: Timer;

  constructor(
    private readonly database: Database,
    private readonly log: EventLog,
    private readonly telegram: BotApi,
    private readonly metrics: Metrics,
    private readonly editIntervalMs: number,
  ) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS statuses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id INTEGER NOT NULL,
        reply_to INTEGER,
        message_thread_id INTEGER,
        markdown TEXT NOT NULL,
        rendered TEXT,
        message_id INTEGER,
        guest_query_id TEXT,
        inline_message_id TEXT,
        lease_expires_at INTEGER NOT NULL,
        origin TEXT
      );
    `);
    addMissingTextColumns(database, "statuses", ["guest_query_id", "inline_message_id"]);
    for (const { id } of database
      .query<{ id: number }, []>("SELECT id FROM statuses WHERE rendered IS NOT markdown")
      .all())
      this.#schedule(id);
    this.#sweeper = setInterval(() => this.#expire(), sweepIntervalMs);
  }

  stop(): void {
    clearInterval(this.#sweeper);
    for (const timer of this.#timers.values()) clearTimeout(timer);
  }

  create(status: StatusCreate): StatusCreated {
    const row = this.database
      .query<
        { id: number },
        [number, number | null, number | null, string | null, string, number, string | null]
      >(`
        INSERT INTO statuses (
          chat_id, reply_to, message_thread_id, guest_query_id, markdown, lease_expires_at, origin
        ) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id
      `)
      .get(
        status.chatId,
        status.replyTo,
        status.messageThreadId,
        status.guestQueryId,
        status.markdown,
        Date.now() + status.leaseSeconds * 1_000,
        status.origin,
      );
    if (row === null) throw new Error("status insert returned no row");
    this.#schedule(row.id);
    return { statusId: String(row.id) };
  }

  update(id: number, update: StatusUpdate): boolean {
    const changed = this.database
      .query(`
        UPDATE statuses SET
          markdown = coalesce(?, markdown),
          lease_expires_at = coalesce(?, lease_expires_at)
        WHERE id = ?
      `)
      .run(
        update.markdown,
        update.leaseSeconds === null ? null : Date.now() + update.leaseSeconds * 1_000,
        id,
      ).changes;
    if (changed === 0) return false;
    this.#schedule(id);
    return true;
  }

  finish(id: number, finish: StatusFinish): Promise<{ messageId: number | null } | null> {
    return this.#enqueue(id, async () => {
      const row = this.#row(id);
      if (row === null) return null;
      const messageId = finish.keep
        ? await this.#publishFinal(row, finish.markdown)
        : await this.#remove(row);
      this.#take(id);
      return { messageId };
    });
  }

  #row(id: number): StatusRow | null {
    return this.database.query<StatusRow, [number]>("SELECT * FROM statuses WHERE id = ?").get(id);
  }

  #enqueue<T>(id: number, task: () => Promise<T>): Promise<T> {
    const result = (this.#queues.get(id) ?? Promise.resolve()).then(task);
    const settled = result.catch((error: unknown) => {
      console.error(
        JSON.stringify({
          level: "error",
          component: "statuses",
          statusId: id,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    });
    this.#queues.set(id, settled);
    void settled.then(() => {
      if (this.#queues.get(id) === settled) this.#queues.delete(id);
    });
    return result;
  }

  #schedule(id: number): void {
    if (this.#timers.has(id)) return;
    const wait = Math.max(0, (this.#lastEditAt.get(id) ?? 0) + this.editIntervalMs - Date.now());
    this.#timers.set(
      id,
      setTimeout(() => {
        this.#timers.delete(id);
        void this.#enqueue(id, () => this.#render(id)).catch(() => {});
      }, wait),
    );
  }

  async #render(id: number): Promise<void> {
    const row = this.#row(id);
    if (row === null || row.rendered === row.markdown) return;
    const started = performance.now();
    this.#lastEditAt.set(id, Date.now());
    let messageId = row.message_id;
    if (isPrivate(row)) {
      await this.telegram.sendDraft(
        row.chat_id,
        row.id,
        statusMessage(row.markdown),
        row.message_thread_id,
      );
    } else if (row.guest_query_id !== null) {
      await this.#publishGuest(row, row.guest_query_id, statusMessage(row.markdown));
    } else {
      messageId = await this.#publish(row, row.markdown);
    }
    this.database
      .query("UPDATE statuses SET rendered = ?, message_id = ? WHERE id = ?")
      .run(row.markdown, messageId, id);
    this.metrics.record(
      "status_edit",
      isPrivate(row) ? "draft" : row.guest_query_id === null ? "message" : "guest",
      performance.now() - started,
    );
  }

  async #publishGuest(row: StatusRow, guestQueryId: string, message: RichMessage): Promise<void> {
    if (row.inline_message_id !== null) {
      await this.telegram.editInlineRich(row.inline_message_id, message);
      return;
    }
    const inlineMessageId = await this.telegram.answerGuestQuery(guestQueryId, message);
    this.database
      .query("UPDATE statuses SET inline_message_id = ? WHERE id = ?")
      .run(inlineMessageId, row.id);
  }

  async #publish(row: StatusRow, markdown: string): Promise<number> {
    if (row.message_id !== null) {
      const edited = await this.telegram.editRich(
        row.chat_id,
        row.message_id,
        statusMessage(markdown),
      );
      if (edited !== "missing") {
        if (edited !== "unchanged") this.#recordSent(edited, row.origin);
        return row.message_id;
      }
    }
    const message = await this.telegram.sendRich(row.chat_id, statusMessage(markdown), {
      replyTo: row.reply_to,
      threadId: row.message_thread_id,
    });
    this.#recordSent(message, row.origin);
    return message.message_id;
  }

  #recordSent(message: TelegramMessage, origin: string | null): void {
    this.log.append([{ kind: "sent", payload: message, origin }]);
  }

  #take(id: number): StatusRow | null {
    clearTimeout(this.#timers.get(id));
    this.#timers.delete(id);
    this.#lastEditAt.delete(id);
    return this.database
      .query<StatusRow, [number]>("DELETE FROM statuses WHERE id = ? RETURNING *")
      .get(id);
  }

  async #publishFinal(row: StatusRow, markdown: string): Promise<number | null> {
    if (row.guest_query_id === null)
      return this.#publish(isPrivate(row) ? { ...row, message_id: null } : row, markdown);
    await this.#publishGuest(row, row.guest_query_id, {
      markdown,
      skip_entity_detection: false,
    });
    return null;
  }

  async #remove(row: StatusRow): Promise<null> {
    if (isPrivate(row) || row.message_id === null) return null;
    await this.telegram.deleteMessage(row.chat_id, row.message_id);
    this.log.append([
      {
        kind: "bridge",
        payload: { notice: "deleted", chatId: row.chat_id, messageIds: [row.message_id] },
      },
    ]);
    return null;
  }

  #expire(): void {
    for (const { id } of this.database
      .query<{ id: number }, [number]>("SELECT id FROM statuses WHERE lease_expires_at <= ?")
      .all(Date.now())) {
      if (this.#expiring.has(id)) continue;
      this.#expiring.add(id);
      void this.#enqueue(id, async () => {
        this.#expiring.delete(id);
        if ((this.#row(id)?.lease_expires_at ?? Number.POSITIVE_INFINITY) > Date.now()) return;
        const row = this.#take(id);
        if (row === null) return;
        const messageId = await this.#publishFinal(row, expiredNotice).catch(() => null);
        this.log.append([
          {
            kind: "bridge",
            payload: {
              notice: "status_expired",
              statusId: String(id),
              chatId: row.chat_id,
              messageId,
            },
          },
        ]);
      }).catch(() => {});
    }
  }
}
