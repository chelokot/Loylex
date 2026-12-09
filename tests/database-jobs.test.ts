import { afterEach, describe, expect, test } from "bun:test";
import { queueOwnReplySteer } from "../src/agent/router/steering.ts";
import type { TelegramMessage } from "../src/shared/types.ts";
import type { AgentTokenUsage } from "../src/shared/usage.ts";
import {
  botMessage,
  claim,
  generation,
  message,
  queued,
  removeStateDirectories,
  request,
  send,
  setup,
} from "./fixtures/state.ts";

afterEach(removeStateDirectories);

describe("StateDatabase jobs", () => {
  test("cancels active jobs linked to an outbound message and its Codex thread", () => {
    const database = setup();
    const runningJobId = queued(request(database, message(1, "Лойлекс, начни"), "начни"));
    claim(database);
    database.appendStatus(runningJobId, "commentary: работаю", "thread-123");
    send(database, runningJobId, botMessage(10, "работаю"));
    const queuedJobId = queued(
      request(database, message(2, "продолжай"), "продолжай", "thread-123"),
    );

    expect(database.cancelJobsForMessage(-10042, 10)).toEqual([runningJobId, queuedJobId]);
    expect(database.isJobCancelled(runningJobId)).toBe(true);
    database.complete(runningJobId, generation, "thread-123", null);
    expect(database.listRecentJobs(-10042)[1]?.state).toBe("cancelled");
    expect(database.claimNext(generation, 10, () => true)).toBeNull();
    database.close();
  });

  test("lists the latest jobs for one chat with their current state", () => {
    const database = setup();
    const done = queued(
      request(database, message(1, "Лойлекс, проверь очередь"), "проверь очередь"),
    );
    claim(database);
    database.complete(done, generation, "thread-123", null);
    const pending = queued(request(database, message(2, "Лойлекс, подожди"), "подожди"));
    for (const [messageId, chatId] of [
      [70, -10042],
      [71, -10042],
      [72, 426],
    ]) {
      database.appendSessionLog({
        jobId: done,
        threadId: null,
        provider: null,
        kind: "sent",
        text: "ответ",
        raw: { message_id: messageId, date: 0, chat: { id: chatId, type: "supergroup" } },
      });
    }

    expect(database.listRecentJobs(-10042)).toEqual([
      {
        id: pending,
        chatId: -10042,
        chatType: "supergroup",
        messageId: 2,
        prompt: "подожди",
        state: "pending",
        createdAt: expect.any(Number),
        completedAt: null,
        answerMessageId: null,
        canResume: false,
      },
      {
        id: done,
        chatId: -10042,
        chatType: "supergroup",
        messageId: 1,
        prompt: "проверь очередь",
        state: "completed",
        createdAt: expect.any(Number),
        completedAt: expect.any(Number),
        answerMessageId: 71,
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
    const first = { ...message(1, "первая задача"), message_thread_id: 101 };
    const firstJob = queued(request(database, first, "первая задача"));
    claim(database);
    database.complete(firstJob, generation, "thread-usage", usageOne);

    const second: TelegramMessage = {
      ...message(2, "вторая задача"),
      message_thread_id: 101,
      from: { id: 8, is_bot: false, first_name: "Artem", username: "exposedcat" },
    };
    const secondJob = queued(request(database, second, "вторая задача", "thread-usage"));
    claim(database);
    database.complete(secondJob, generation, "thread-usage", usageTwo);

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
    expect(report.byUser.map((row) => [row.userId, row.username])).toEqual([
      [7, "chelokot"],
      [8, "exposedcat"],
    ]);
    expect(report.byTelegramThread).toEqual([
      expect.objectContaining({
        chatId: -10042,
        chatType: "supergroup",
        chatTitle: "Test",
        messageThreadId: 101,
        inputTokens: 150,
      }),
    ]);
    expect(report.byCodexThread).toHaveLength(1);
    expect(report.byCodexThread[0]).toMatchObject({ threadId: "thread-usage", inputTokens: 150 });
    expect(report.byCodexThread[0]?.users.map((row) => row.userId)).toEqual([7, 8]);
    expect(report.byDay).toHaveLength(1);
    expect(report.byDay[0]).toMatchObject({ inputTokens: 150, outputTokens: 30 });
    database.close();
  });

  test("records usage on a running job and keeps it when it fails", () => {
    const database = setup();
    const jobId = queued(request(database, message(1, "задача с ошибкой"), "задача с ошибкой"));
    claim(database);
    const usage: AgentTokenUsage = {
      inputTokens: 22,
      cachedInputTokens: 11,
      cacheWriteInputTokens: 0,
      outputTokens: 4,
      reasoningOutputTokens: 3,
      totalTokens: 26,
    };
    database.recordUsage(jobId, usage, "thread-failed");
    database.fail(jobId, generation, "ошибка", null, null);

    const report = database.usageReport();
    expect(report.summary).toMatchObject({ jobs: 1, meteredJobs: 1, inputTokens: 22 });
    expect(report.byCodexThread[0]?.threadId).toBe("thread-failed");
    database.close();
  });
});

test("steering selects targets without cancelling and deduplicates input", () => {
  const database = setup();
  const id = queued(request(database, message(1, "long task"), "long task"));
  claim(database);
  database.appendStatus(id, "working", "thread-steer");
  send(database, id, botMessage(11, "progress"));
  expect(database.queueSteer(-10043, 11, 12, 8, "wrong chat")).toEqual([]);
  expect(database.queueSteer(-10042, 11, 12, 8, "new input")).toEqual([id]);
  expect(database.queueSteer(-10042, 11, 12, 8, "new input")).toEqual([id]);
  expect(database.isJobCancelled(id)).toBe(false);
  const entries = database.pendingSteers(id);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ messageId: 12, userId: 8, prompt: "new input" });
  const steerId = entries[0]?.id ?? 0;
  expect(database.finishSteer(id, steerId, true)).toBe(12);
  expect(database.finishSteer(id, steerId, true)).toBeNull();
  expect(database.pendingSteers(id)).toEqual([]);
  database.queueSteer(-10042, 1, 13, 8, "too late");
  database.complete(id, generation, "thread-steer", null);
  expect(database.pendingSteers(id)).toEqual([]);
  expect(database.failPendingSteers(id)).toEqual([13]);
  expect(database.failPendingSteers(id)).toEqual([]);
  expect(database.queueSteer(-10042, 11, 14, 8, "finished")).toEqual([]);
  database.close();
});

test("self replies target the author's active request or earlier steering in the same topic", () => {
  const database = setup();
  const original = { ...message(1, "long task"), message_thread_id: 42 };
  const id = queued(request(database, original, "long task"));
  claim(database);
  const topic = { topicId: 42 };
  expect(database.queueSteer(-10042, 1, 2, 8, "another author", topic)).toEqual([]);
  expect(database.queueSteer(-10043, 1, 2, 7, "another chat", topic)).toEqual([]);
  expect(database.queueSteer(-10042, 1, 2, 7, "another topic", { topicId: 43 })).toEqual([]);
  const followUp = {
    ...message(2, "first follow-up"),
    message_thread_id: 42,
    reply_to_message: original,
  };
  expect(queueOwnReplySteer(database, followUp, 7)).toBe(true);
  const first = database.pendingSteers(id)[0];
  expect(database.finishSteer(id, first?.id ?? 0, true)).toBe(2);
  const secondFollowUp = {
    ...message(3, "second follow-up"),
    message_thread_id: 42,
    reply_to_message: followUp,
  };
  expect(queueOwnReplySteer(database, secondFollowUp, 7)).toBe(true);
  expect(database.pendingSteers(id)).toMatchObject([
    { messageId: 3, replyToMessageId: 2, userId: 7, prompt: "second follow-up" },
  ]);
  database.complete(id, generation, "thread-live", null);
  expect(database.queueSteer(-10042, 2, 4, 7, "finished", topic)).toEqual([]);
  database.close();
});

test("a reply to a running turn steers it and keeps its own job only as the fallback", () => {
  const database = setup();
  const running = queued(request(database, message(1, "long task"), "long task"));
  claim(database);
  database.appendStatus(running, "working", "thread-live");
  const reply = (id: number, text: string, thread: string | null): number => {
    const followUp = { ...message(id, text), reply_to_message: message(1, "long task") };
    queued(request(database, followUp, text, thread));
    return database.handledSeq();
  };

  expect(database.queueFollowUpSteer(reply(2, "also check memory", "thread-live"), 1)).toBe(
    running,
  );
  expect(database.claimNext(generation, 10, () => true)).toBeNull();
  const acceptedSteers = database.pendingSteers(running);
  expect(acceptedSteers).toMatchObject([
    { messageId: 2, replyToMessageId: 1, userId: 7, prompt: "also check memory" },
  ]);
  expect(database.finishSteer(running, acceptedSteers[0]?.id ?? 0, true)).toBe(2);

  expect(database.queueFollowUpSteer(reply(3, "and disk", "thread-live"), 1)).toBe(running);
  const rejected = database.pendingSteers(running);
  expect(database.finishSteer(running, rejected[0]?.id ?? 0, false)).toBeNull();

  expect(database.queueFollowUpSteer(reply(4, "one more", "thread-live"), 1)).toBeNull();
  expect(database.queueFollowUpSteer(reply(5, "unrelated", null), 1)).toBeNull();

  database.complete(running, generation, "thread-live", null);
  expect(database.failPendingSteers(running)).toEqual([]);
  expect(claim(database)).toMatchObject({ messageId: 3, prompt: "and disk" });
  database.close();
});

test("editing the original request steers its running job, repeatedly, and skips finished jobs", () => {
  const database = setup();
  const id = queued(request(database, message(1, "long task"), "long task"));
  expect(database.queueEditSteer(-10042, 1, 8, "queued only")).toEqual([]);
  claim(database);
  database.appendStatus(id, "working", "thread-edit");
  expect(database.queueEditSteer(-10043, 1, 8, "wrong chat")).toEqual([]);
  expect(database.queueEditSteer(-10042, 1, 8, "first")).toEqual([id]);
  const first = database.pendingSteers(id)[0];
  expect(first).toMatchObject({ messageId: 1, prompt: "first" });
  database.finishSteer(id, first?.id ?? 0, true);
  expect(database.queueEditSteer(-10042, 1, 8, "second")).toEqual([id]);
  expect(database.pendingSteers(id)[0]).toMatchObject({ prompt: "second" });
  database.complete(id, generation, "thread-edit", null);
  expect(database.queueEditSteer(-10042, 1, 8, "late")).toEqual([]);
  database.close();
});

test("standalone stop cancels only the sender's newest active job in this chat", () => {
  const database = setup();
  const older = queued(request(database, message(100, "older"), "older"));
  claim(database);
  const latest = queued(request(database, message(101, "latest"), "latest"));
  request(
    database,
    { ...message(102, "other user"), from: { id: 8, is_bot: false, first_name: "Other" } },
    "other",
  );
  request(
    database,
    { ...message(103, "other chat"), chat: { id: -10043, type: "supergroup" } },
    "other chat",
  );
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
