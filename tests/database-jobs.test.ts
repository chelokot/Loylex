import { afterEach, describe, expect, test } from "bun:test";
import { queueOwnReplySteer } from "../src/agent/router/steering.ts";
import type { TelegramMessage } from "../src/shared/types.ts";
import type { AgentTokenUsage } from "../src/shared/usage.ts";

import { message, privateMessage, removeDatabases, setup } from "./fixtures/database.ts";

afterEach(removeDatabases);

describe("LoylexDatabase", () => {
  test("cancels active jobs linked to an outbound message and its Codex thread", () => {
    const database = setup();
    const incoming = message(1, "Лойлекс, начни долгую работу");
    database.archiveUpdate({ update_id: 55, message: incoming });
    database.enqueue(55, incoming, "начни долгую работу", null);

    const running = database.claimNext(10);
    expect(running).not.toBeNull();
    const runningJobId = running?.id ?? 0;
    database.setThinkingMessage(runningJobId, 10);
    database.appendStatus(runningJobId, "commentary: работаю", "thread-123");

    const queued = message(2, "продолжай");
    database.enqueue(56, queued, "продолжай", "thread-123");

    expect(database.cancelJobsForMessage(-10042, 10)).toEqual([runningJobId, runningJobId + 1]);
    expect(database.isJobCancelled(runningJobId)).toBe(true);
    expect(database.complete(runningJobId, 99, "thread-123")).toBe(false);
    expect(database.claimNext(10)).toBeNull();
    database.close();
  });

  test("cancels a private job addressed by its draft ID", () => {
    const database = setup();
    const incoming = privateMessage(1, "долгая задача");
    database.enqueue(55, incoming, "долгая задача", null);

    const running = database.claimNext(10);
    expect(running).not.toBeNull();
    expect(database.cancelJobsForDraft(42, running?.id ?? 0)).toEqual([running?.id ?? 0]);
    expect(database.isJobCancelled(running?.id ?? 0)).toBe(true);
    database.close();
  });

  test("lists the latest jobs for one chat with their current state", () => {
    const database = setup();
    const incoming = message(1, "Лойлекс, проверь очередь");
    database.archiveUpdate({ update_id: 55, message: incoming });
    database.enqueue(55, incoming, "проверь очередь", null);

    const running = database.claimNext(10);
    expect(running).not.toBeNull();
    const runningJobId = running?.id ?? 0;
    database.setThinkingMessage(runningJobId, 10);
    database.complete(runningJobId, 11, "thread-123");

    const queued = message(2, "Лойлекс, подожди");
    database.enqueue(56, queued, "подожди", null);

    expect(database.listRecentJobs(-10042)).toEqual([
      {
        id: runningJobId + 1,
        chatId: -10042,
        chatType: "supergroup",
        messageId: 2,
        prompt: "подожди",
        state: "pending",
        createdAt: expect.any(Number),
        completedAt: null,
        thinkingMessageId: null,
        canResume: false,
      },
      {
        id: runningJobId,
        chatId: -10042,
        chatType: "supergroup",
        messageId: 1,
        prompt: "проверь очередь",
        state: "completed",
        createdAt: expect.any(Number),
        completedAt: expect.any(Number),
        thinkingMessageId: 11,
        canResume: false,
      },
    ]);
    database.close();
  });

  test("aggregates token usage by user, Telegram thread, Codex thread, and day", () => {
    const database = setup();
    const usageOne: AgentTokenUsage = {
      inputTokens: 100,
      cachedInputTokens: 80,
      cacheWriteInputTokens: 2,
      outputTokens: 20,
      reasoningOutputTokens: 15,
      totalTokens: 120,
    };
    const usageTwo: AgentTokenUsage = {
      inputTokens: 50,
      cachedInputTokens: 10,
      cacheWriteInputTokens: 3,
      outputTokens: 10,
      reasoningOutputTokens: 5,
      totalTokens: 60,
    };
    const first = message(1, "первая задача");
    first.message_thread_id = 101;
    database.archiveMessage(first, "bot_api");
    database.enqueue(1, first, "первая задача", null);
    const firstJob = database.claimNext(10);
    expect(firstJob).not.toBeNull();
    database.complete(firstJob?.id ?? 0, 11, "thread-usage", undefined, usageOne);

    const second: TelegramMessage = {
      ...message(2, "вторая задача"),
      message_thread_id: 101,
      from: { id: 8, is_bot: false, first_name: "Artem", username: "exposedcat" },
    };
    database.archiveMessage(second, "bot_api");
    database.enqueue(2, second, "вторая задача", "thread-usage");
    const secondJob = database.claimNext(10);
    expect(secondJob).not.toBeNull();
    database.complete(secondJob?.id ?? 0, 12, "thread-usage", undefined, usageTwo);

    const report = database.usageReport();
    expect(report.summary).toMatchObject({
      jobs: 2,
      meteredJobs: 2,
      unmeteredJobs: 0,
      inputTokens: 150,
      cachedInputTokens: 90,
      nonCachedInputTokens: 60,
      cacheWriteInputTokens: 5,
      outputTokens: 30,
      reasoningOutputTokens: 20,
      totalTokens: 180,
    });
    expect(report.byUser.map((row) => row.userId)).toEqual([7, 8]);
    expect(report.byTelegramThread).toHaveLength(1);
    expect(report.byTelegramThread[0]).toMatchObject({
      chatId: -10042,
      messageThreadId: 101,
      inputTokens: 150,
    });
    expect(report.byCodexThread).toHaveLength(1);
    expect(report.byCodexThread[0]).toMatchObject({
      threadId: "thread-usage",
      inputTokens: 150,
    });
    expect(report.byCodexThread[0]?.users.map((row) => row.userId)).toEqual([7, 8]);
    expect(report.byDay).toHaveLength(1);
    expect(report.byDay[0]).toMatchObject({ inputTokens: 150, outputTokens: 30 });
    database.close();
  });

  test("records usage on a running job and keeps it when it fails", () => {
    const database = setup();
    const incoming = message(1, "задача с ошибкой");
    database.archiveMessage(incoming, "bot_api");
    database.enqueue(1, incoming, "задача с ошибкой", null);
    const job = database.claimNext(10);
    expect(job).not.toBeNull();
    const usage: AgentTokenUsage = {
      inputTokens: 22,
      cachedInputTokens: 11,
      cacheWriteInputTokens: 0,
      outputTokens: 4,
      reasoningOutputTokens: 3,
      totalTokens: 26,
    };
    expect(database.recordUsage(job?.id ?? 0, usage, undefined, "thread-failed")).toBe(true);
    database.fail(job?.id ?? 0, "ошибка", undefined, "thread-failed", usage);

    const report = database.usageReport();
    expect(report.summary).toMatchObject({ jobs: 1, meteredJobs: 1, inputTokens: 22 });
    expect(report.byCodexThread[0]?.threadId).toBe("thread-failed");
    database.close();
  });
});

test("steering selects stop targets without cancelling, isolates workers, and deduplicates input", () => {
  const database = setup();
  database.registerWorker("steer-worker");
  database.enqueue(55, message(1, "long task"), "long task", null);
  const job = database.claimNext(10, "steer-worker");
  const id = job?.id ?? 0;
  database.setThinkingMessage(id, 10);
  database.appendStatus(id, "working", "thread-steer", "steer-worker");
  database.recordOutboundMessage(id, 11, "thread-steer");
  expect(database.queueSteer(-10043, 10, 12, 8, "wrong chat")).toEqual([]);
  expect(database.queueSteer(-10042, 11, 12, 8, "new input")).toEqual([id]);
  expect(database.queueSteer(-10042, 11, 12, 8, "new input")).toEqual([id]);
  expect(database.isJobCancelled(id)).toBe(false);
  expect(database.pendingSteers(id, "wrong-worker")).toEqual([]);
  const entries = database.pendingSteers(id, "steer-worker");
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ messageId: 12, userId: 8, prompt: "new input" });
  const steerId = entries[0]?.id ?? 0;
  expect(database.finishSteer(id, steerId, "wrong-worker", true)).toBeNull();
  expect(database.finishSteer(id, steerId, "steer-worker", true)).toBe(12);
  expect(database.finishSteer(id, steerId, "steer-worker", true)).toBeNull();
  expect(database.pendingSteers(id, "steer-worker")).toEqual([]);
  database.queueSteer(-10042, 10, 13, 8, "too late");
  database.complete(id, 20, "thread-steer", "steer-worker");
  expect(database.failPendingSteers(id)).toEqual([13]);
  expect(database.failPendingSteers(id)).toEqual([]);
  expect(database.queueSteer(-10042, 11, 14, 8, "finished")).toEqual([]);
  database.close();
});

test("self replies target the author's active request or earlier steering in the same topic", () => {
  const database = setup();
  database.registerWorker("worker");
  database.enqueue(55, { ...message(1, "long task"), message_thread_id: 42 }, "long task", null);
  const id = database.claimNext(10, "worker")?.id ?? 0;
  const topic = { topicId: 42 };
  expect(database.queueSteer(-10042, 1, 2, 8, "another author", topic)).toEqual([]);
  expect(database.queueSteer(-10043, 1, 2, 7, "another chat", topic)).toEqual([]);
  expect(database.queueSteer(-10042, 1, 2, 7, "another topic", { topicId: 43 })).toEqual([]);
  const original = { ...message(1, "long task"), message_thread_id: 42 };
  const followUp = {
    ...message(2, "first follow-up"),
    message_thread_id: 42,
    reply_to_message: original,
  };
  expect(queueOwnReplySteer(database, followUp, 7)).toBe(true);
  const first = database.pendingSteers(id, "worker")[0];
  expect(database.finishSteer(id, first?.id ?? 0, "worker", true)).toBe(2);
  expect(
    queueOwnReplySteer(
      database,
      {
        ...message(3, "second follow-up"),
        message_thread_id: 42,
        reply_to_message: followUp,
      },
      7,
    ),
  ).toBe(true);
  expect(database.pendingSteers(id, "worker")).toMatchObject([
    { messageId: 3, replyToMessageId: 2, userId: 7, prompt: "second follow-up" },
  ]);
  database.complete(id, 20, "thread-live", "worker");
  expect(database.queueSteer(-10042, 2, 4, 7, "finished", topic)).toEqual([]);
  database.close();
});

test("a reply to a running turn steers it and keeps its own job only as the fallback", () => {
  const database = setup();
  database.registerWorker("worker");
  database.enqueue(60, message(1, "long task"), "long task", null);
  const running = database.claimNext(10, "worker")?.id ?? 0;
  database.appendStatus(running, "working", "thread-live", "worker");
  const reply = (id: number, text: string) => ({
    ...message(id, text),
    reply_to_message: message(1, "long task"),
  });

  database.enqueue(61, reply(2, "also check memory"), "also check memory", "thread-live");
  expect(database.queueFollowUpSteer(61, 1)).toBe(running);
  expect(database.claimNext(10, "worker")).toBeNull();
  const accepted = database.pendingSteers(running, "worker");
  expect(accepted).toMatchObject([
    { messageId: 2, replyToMessageId: 1, userId: 7, prompt: "also check memory" },
  ]);
  expect(database.finishSteer(running, accepted[0]?.id ?? 0, "worker", true)).toBe(2);

  database.enqueue(62, reply(3, "and disk"), "and disk", "thread-live");
  expect(database.queueFollowUpSteer(62, 1)).toBe(running);
  const rejected = database.pendingSteers(running, "worker");
  expect(database.finishSteer(running, rejected[0]?.id ?? 0, "worker", false)).toBeNull();

  database.enqueue(63, reply(4, "one more"), "one more", "thread-live");
  expect(database.queueFollowUpSteer(63, 1)).toBeNull();
  database.enqueue(64, reply(5, "unrelated"), "unrelated", null);
  expect(database.queueFollowUpSteer(64, 1)).toBeNull();

  database.complete(running, 20, "thread-live", "worker");
  expect(database.failPendingSteers(running)).toEqual([]);
  expect(database.claimNext(10, "worker")).toMatchObject({ messageId: 3, prompt: "and disk" });
  database.close();
});

test("editing the original request steers its running job, repeatedly, and skips finished jobs", () => {
  const database = setup();
  database.registerWorker("edit-worker");
  database.enqueue(70, message(1, "long task"), "long task", null);
  expect(database.queueEditSteer(-10042, 1, 8, "queued only")).toEqual([]);
  const id = database.claimNext(10, "edit-worker")?.id ?? 0;
  database.appendStatus(id, "working", "thread-edit", "edit-worker");
  expect(database.queueEditSteer(-10043, 1, 8, "wrong chat")).toEqual([]);
  expect(database.queueEditSteer(-10042, 1, 8, "first")).toEqual([id]);
  const first = database.pendingSteers(id, "edit-worker")[0];
  expect(first).toMatchObject({ messageId: 1, prompt: "first" });
  database.finishSteer(id, first?.id ?? 0, "edit-worker", true);
  expect(database.queueEditSteer(-10042, 1, 8, "second")).toEqual([id]);
  expect(database.pendingSteers(id, "edit-worker")[0]).toMatchObject({ prompt: "second" });
  database.complete(id, 20, "thread-edit", "edit-worker");
  expect(database.queueEditSteer(-10042, 1, 8, "late")).toEqual([]);
  database.close();
});

test("standalone stop cancels only the sender's newest active job in this chat", () => {
  const database = setup();
  database.enqueue(100, message(100, "older"), "older", null);
  const older = database.claimNext(10)?.id ?? 0;
  database.enqueue(101, message(101, "latest"), "latest", null);
  const latest = database.listRecentJobs(-10042)[0]?.id ?? 0;
  database.enqueue(
    102,
    { ...message(102, "other user"), from: { id: 8, is_bot: false, first_name: "Other" } },
    "other",
    null,
  );
  database.enqueue(
    103,
    { ...message(103, "other chat"), chat: { id: -10043, type: "supergroup" } },
    "other chat",
    null,
  );
  database.enqueue(104, message(104, "finished"), "finished", null);
  const finished = database.listRecentJobs(-10042)[0]?.id ?? 0;
  database.cancelJobsForDraft(-10042, finished);
  expect(database.cancelLatestJobForUser(-10042, 7)).toEqual([latest]);
  expect(database.isJobCancelled(older)).toBe(false);
  expect(database.listRecentJobs(-10042).find((job) => job.messageId === 102)?.state).toBe(
    "pending",
  );
  expect(database.listRecentJobs(-10043)[0]?.state).toBe("pending");
  expect(database.cancelLatestJobForUser(-10042, 7)).toEqual([older]);
  expect(database.cancelLatestJobForUser(-10042, 7)).toEqual([]);
  database.close();
});
