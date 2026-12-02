import { afterEach, describe, expect, test } from "bun:test";
import type { JsonObject, TelegramMessage } from "../src/shared/types.ts";
import {
  botMessage,
  claim,
  generation,
  message,
  privateMessage,
  queued,
  receive,
  removeStateDirectories,
  request,
  send,
  setup,
} from "./fixtures/state.ts";

afterEach(removeStateDirectories);

describe("StateDatabase threads", () => {
  test("claims with earlier chat context and resumes a thread from its reply", () => {
    const database = setup();
    receive(database, message(1, "предыдущий контекст"));
    const jobId = queued(request(database, message(2, "Лойлекс, запомни"), "запомни"));
    receive(database, message(3, "сообщение после запроса"));

    const job = claim(database);
    expect(job.prompt).toBe("запомни");
    expect(job.context).toContain("@chelokot");
    expect(job.context).toContain("user_id=7");
    expect(job.context).toContain("#1");
    expect(job.context).not.toContain("#2");
    expect(job.context).not.toContain("#3");
    expect(job.contextMode).toBe("full");

    send(database, jobId, botMessage(99, "запомнил"));
    database.complete(jobId, generation, "thread-123", null);
    expect(database.resumeThread(-10042, 99)).toBe("thread-123");
    expect(database.resumeThread(-10042, 2)).toBe("thread-123");
    database.close();
  });

  test("does not append an identical progress update twice", () => {
    const database = setup();
    const jobId = queued(request(database, message(1, "Лойлекс, начни"), "начни"));
    expect(database.appendStatus(jobId, "commentary: рано", "thread-123")).toBeNull();
    claim(database);
    expect(database.appendStatus(jobId, "commentary: проверяю", "thread-123")).toBe(
      "commentary: проверяю",
    );
    expect(database.appendStatus(jobId, "commentary: проверяю", "thread-123")).toBeNull();
    expect(database.appendStatus(jobId, "commentary: исправляю", null)).toBe(
      "commentary: проверяю\n\ncommentary: исправляю",
    );
    expect(database.statusLog(jobId)).toBe("commentary: проверяю\n\ncommentary: исправляю");
    database.close();
  });

  test("resumes a public group thread for a different Telegram user", () => {
    const database = setup();
    const ownerJob = queued(request(database, message(1, "Лойлекс, начни"), "начни"));
    claim(database);
    database.complete(ownerJob, generation, "thread-owned", null);
    const otherUser = {
      ...message(3, "продолжай чужую задачу"),
      from: { id: 8, is_bot: false, first_name: "Artem", username: "ExposedCat" },
    } satisfies TelegramMessage;
    queued(request(database, otherUser, "продолжай", "thread-owned"));
    const job = claim(database);
    expect(job.resumeThreadId).toBe("thread-owned");
    expect(job.contextMode).toBe("delta");
    database.close();
  });

  test("keeps private thread ownership bound to the Telegram user", () => {
    const database = setup();
    const ownerJob = queued(request(database, privateMessage(1, "приватная задача"), "задача"));
    claim(database);
    database.complete(ownerJob, generation, "thread-private", null);
    const otherUser = {
      ...privateMessage(3, "продолжай чужую задачу"),
      from: { id: 8, is_bot: false, first_name: "Other" },
    } satisfies TelegramMessage;
    queued(request(database, otherUser, "продолжай", "thread-private"));
    const job = claim(database);
    expect(job.resumeThreadId).toBeNull();
    expect(job.contextMode).toBe("full");
    database.close();
  });

  test("does not include prior chat context for a clean new chat", () => {
    const database = setup();
    const first = privateMessage(1, "старое сообщение из предыдущего чата");
    const firstJob = queued(request(database, first, "первая задача"));
    claim(database);
    database.complete(firstJob, generation, "thread-old", null);
    const fresh = { ...privateMessage(3, "новый чистый чат"), reply_to_message: first };
    queued(request(database, fresh, "новый чистый чат", null, { contextMode: "none" }));
    const job = claim(database);
    expect(job.contextMode).toBe("none");
    expect(job.context).toBe("");
    expect(job.replyContext).toBeNull();
    database.close();
  });

  test("finds the latest private thread and continues it only when idle", () => {
    const database = setup();
    const firstJob = queued(request(database, privateMessage(1, "первая задача"), "первая"));
    claim(database);
    database.appendStatus(firstJob, "commentary: работаю", "thread-one");
    expect(database.latestContinuableThread(42)).toBeNull();

    const parallelJob = queued(
      request(database, privateMessage(3, "параллельная"), "параллельная"),
    );
    expect(claim(database)).toMatchObject({ messageId: 3, resumeThreadId: null });
    database.complete(parallelJob, generation, "thread-two", null);
    expect(database.latestContinuableThread(42)).toBe("thread-two");
    database.complete(firstJob, generation, "thread-one", null);
    expect(database.latestThread(42)).toBe("thread-two");
    expect(database.resumeThread(42, 1)).toBe("thread-one");
    database.close();
  });

  test("serializes jobs for one Codex thread without blocking unrelated threads", () => {
    const database = setup();
    const firstJob = queued(request(database, message(1, "первая задача"), "первая"));
    claim(database);
    database.appendStatus(firstJob, "commentary: работаю", "thread-123");
    queued(request(database, message(2, "вторая задача"), "вторая", "thread-123"));
    const unrelatedJob = queued(request(database, message(3, "другая задача"), "другая"));

    expect(claim(database, generation + 1).messageId).toBe(3);
    expect(database.claimNext(generation + 2, 10, () => true)).toBeNull();
    database.complete(firstJob, generation, "thread-123", null);
    expect(claim(database, generation + 2).messageId).toBe(2);
    database.complete(unrelatedJob, generation + 1, "thread-456", null);
    database.close();
  });

  test("finds only an active Codex thread for an edited source message", () => {
    const database = setup();
    const incoming = message(3, "Лойлекс, начни работу");
    const running = queued(request(database, incoming, "начни работу", "thread-active"));

    expect(database.activeThreadForMessage(-10042, 3)).toBe("thread-active");
    expect(database.activeThreadForMessage(-10042, 3, 7)).toBe("thread-active");
    expect(database.activeThreadForMessage(-10042, 3, 99)).toBeNull();
    expect(claim(database).messageId).toBe(3);
    expect(database.cancelJobsForMessage(-10042, 3)).toEqual([running]);
    expect(database.activeThreadForMessage(-10042, 3)).toBeNull();
    database.close();
  });

  test("passes attachments from a replied-to message into the job", () => {
    const database = setup();
    const document = {
      file_id: "reply-file-id",
      file_name: "app.zip",
      mime_type: "application/zip",
      file_size: 123,
    } satisfies JsonObject;
    const source = { ...message(1, "приложение"), document };
    const current = { ...message(2, "Лойлекс, продолжай"), reply_to_message: source };
    queued(request(database, current, "продолжай по вложению"));

    const job = claim(database);
    expect(job.attachments).toEqual([{ kind: "document", value: document }]);
    expect(job.replyToMessageId).toBe(1);
    expect(job.replyContext).toContain(
      `attachments=${JSON.stringify([{ kind: "document", value: document }])}`,
    );
    database.close();
  });

  test("reads Rich-only reply targets and caches Rich requests as text", () => {
    const database = setup();
    const current = message(2, "");
    delete current.text;
    current.rich_message = { blocks: [{ type: "paragraph", text: "Найди примеры LTX" }] };
    const target = botMessage(1, "");
    delete target.text;
    target.rich_message = {
      blocks: [{ type: "paragraph", text: { type: "bold", text: "LTX-2.3 FP8" } }],
    };
    current.reply_to_message = target;
    queued(request(database, current, "Найди примеры LTX"));
    receive(database, message(3, "позже"));
    expect(claim(database).replyContext).toContain("LTX-2.3 FP8");
    queued(request(database, message(4, "Лойлекс, что было?"), "что было?"));
    expect(claim(database).context).toContain("#2 Andrii (@chelokot) user_id=7: Найди примеры LTX");
    database.close();
  });

  test("builds full fallback context and prior thread turns when switching a resumed thread", () => {
    const database = setup();
    const firstJob = queued(request(database, message(1, "разбери логи nginx"), "разбери логи"));
    claim(database);
    send(database, firstJob, botMessage(2, "Нашел 502 в upstream."));
    database.complete(firstJob, generation, "claude-thread-1", null);

    const followUp = { ...message(3, "почини это"), reply_to_message: botMessage(2, "Нашел 502") };
    const secondJob = queued(
      request(database, followUp, "почини это", database.resumeThread(-10042, 2)),
    );
    const second = claim(database);
    expect(second.contextMode).toBe("delta");
    expect(second.replyContext).toBe(
      "Telegram reply target: #2, an earlier message of this conversation shown above.",
    );

    const fallback = database.fallbackContext(secondJob, 10);
    expect(fallback?.contextMode).toBe("full");
    expect(fallback?.context).toContain("разбери логи nginx");
    expect(fallback?.replyContext).toContain("Нашел 502");
    expect(fallback?.priorThread).toContain("User (#1):\nразбери логи");
    expect(fallback?.priorThread).toContain("Assistant:\nНашел 502 в upstream.");
    database.complete(secondJob, generation, "claude-thread-1", null);
    expect(database.fallbackContext(secondJob, 10)).toBeNull();
    database.close();
  });
});
