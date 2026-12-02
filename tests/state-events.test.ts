import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { StateDatabase } from "../src/agent/state/database.ts";
import { defaultTriggerNames } from "../src/agent/state/schema.ts";
import { botChainLimit } from "../src/agent/state/types.ts";
import {
  botMessage,
  claim,
  generation,
  message,
  queued,
  removeStateDirectories,
  request,
  setup,
  stateDirectory,
} from "./fixtures/state.ts";

afterEach(removeStateDirectories);

function cachedText(database: StateDatabase, messageId: number): unknown {
  return database.connection
    .query<{ seq: number; text: string; edit_date: number | null }, [number]>(
      "SELECT seq, text, edit_date FROM messages WHERE message_id = ?",
    )
    .get(messageId);
}

test("an event commit stores its decision and seq atomically and never moves back", () => {
  const database = setup();
  expect(database.handledSeq()).toBe(0);
  const update = {
    updateId: 500,
    eventSeq: 5,
    message: message(1, "Лойлекс, привет"),
    prompt: "привет",
    resumeThreadId: null,
    contextMode: null,
    botExchanges: 0,
  };
  expect(database.commitEvent(5, () => database.enqueue(update, false).kind)).toBe("queued");
  expect(database.handledSeq()).toBe(5);
  expect(database.commitEvent(5, () => database.enqueue(update, false).kind)).toBe("duplicate");
  database.commitEvent(3, () => null);
  expect(database.handledSeq()).toBe(5);
  expect(() =>
    database.commitEvent(6, () => {
      database.cacheMessage(message(2, "lost"), 6);
      throw new Error("decision failed");
    }),
  ).toThrow("decision failed");
  expect(database.handledSeq()).toBe(5);
  expect(cachedText(database, 2)).toBeNull();
  expect(database.listRecentJobs(-10042)).toHaveLength(1);
  database.close();
});

test("the message cache keeps the first seq on edits and prunes after 14 days", () => {
  const database = setup();
  database.cacheMessage(message(1, "первый"), 10);
  database.cacheMessage({ ...message(1, "исправленный"), edit_date: 1_700_000_500 }, 20);
  expect(cachedText(database, 1)).toEqual({
    seq: 10,
    text: "исправленный",
    edit_date: 1_700_000_500,
  });
  database.cacheMessage(message(100_000, "свежее"), 21);
  const day = 24 * 60 * 60 * 1000;
  database.pruneMessages((1_700_000_001 + 1) * 1000 + 14 * day);
  expect(cachedText(database, 1)).toBeNull();
  expect(cachedText(database, 100_000)).not.toBeNull();
  database.close();
});

test("trigger names are seeded once and stay user-editable across restarts", () => {
  const path = join(stateDirectory(), "state.sqlite");
  const first = new StateDatabase(path);
  expect(first.triggerNames()).toEqual([...defaultTriggerNames].sort());
  expect(first.addTriggerName(" Лойлик ")).toBe(true);
  expect(first.addTriggerName("лойлик")).toBe(false);
  expect(first.removeTriggerName("чмох")).toBe(true);
  first.close();
  const restarted = new StateDatabase(path);
  expect(restarted.triggerNames()).toContain("лойлик");
  expect(restarted.triggerNames()).not.toContain("чмох");
  restarted.close();
});

test("bot chains count exchanges from the job that sent the replied message", () => {
  const database = setup();
  const jobId = queued(request(database, message(1, "Лойлекс, позови бота"), "позови бота"));
  claim(database);
  database.recordSessionMessage(jobId, botMessage(2, "@otherbot привет"), "@otherbot привет");
  expect(database.botExchangesForReply(-10042, 2)).toBe(0);
  expect(database.botExchangesForReply(-10042, 1)).toBeNull();

  const otherBot = {
    ...message(3, "привет от бота"),
    from: { id: 500, is_bot: true, first_name: "Other" },
  };
  queued(request(database, otherBot, "привет от бота", null, { botExchanges: 4 }));
  expect(claim(database).botExchangesLeft).toBe(botChainLimit - 4);
  database.close();
});

test("session messages mark the reply, collect the answer, and learn the thread id", () => {
  const database = setup();
  const jobId = queued(request(database, message(1, "Лойлекс, ответь"), "ответь"));
  claim(database);
  expect(database.jobReplied(jobId)).toBe(false);
  database.recordSessionMessage(
    jobId,
    { ...botMessage(5, "в личку"), chat: { id: 42, type: "private" } },
    "в личку",
  );
  expect(database.jobReplied(jobId)).toBe(false);
  database.recordSessionMessage(jobId, botMessage(2, "первая часть"), "первая часть");
  database.recordSessionMessage(jobId, botMessage(3, ""), "");
  database.recordSessionMessage(jobId, botMessage(4, "вторая часть"), "вторая часть");
  expect(database.jobReplied(jobId)).toBe(true);
  database.complete(jobId, generation, "thread-answer", null);
  expect(database.resumeThread(-10042, 4)).toBe("thread-answer");
  expect(database.resumeThread(42, 5)).toBe("thread-answer");
  expect(
    database.connection
      .query<{ answer: string }, [number]>("SELECT answer FROM jobs WHERE id = ?")
      .get(jobId),
  ).toEqual({ answer: "в личку\n\nпервая часть\n\nвторая часть" });

  const silent = queued(request(database, message(6, "Лойлекс, молчи"), "молчи"));
  claim(database);
  database.markSilent(silent);
  expect(database.jobReplied(silent)).toBe(true);
  database.close();
});
