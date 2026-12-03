import { afterEach, describe, expect, test } from "bun:test";
import {
  DISLIKE_REACTION_EMOJI,
  FEEDBACK_OPERATOR_TELEGRAM_USER_ID,
  feedbackAcknowledgement,
  feedbackPrompt,
  isOperatorDislikeReaction,
} from "../src/agent/router/feedback.ts";
import type { StateDatabase } from "../src/agent/state/database.ts";
import type {
  TelegramMessage,
  TelegramMessageReactionUpdated,
  TelegramUpdate,
} from "../src/shared/types.ts";
import {
  botMessage,
  claim,
  generation,
  queued,
  removeStateDirectories,
  request,
  send,
  setup,
} from "./fixtures/state.ts";

afterEach(removeStateDirectories);

function reaction(
  oldReaction: TelegramMessageReactionUpdated["old_reaction"] = [],
  newReaction: TelegramMessageReactionUpdated["new_reaction"] = [
    { type: "emoji", emoji: DISLIKE_REACTION_EMOJI },
  ],
  userId = FEEDBACK_OPERATOR_TELEGRAM_USER_ID,
): TelegramMessageReactionUpdated {
  return {
    chat: { id: -10042, type: "supergroup", title: "Test" },
    message_id: 99,
    user: { id: userId, is_bot: false, first_name: "Operator" },
    date: 1_700_000_099,
    old_reaction: oldReaction,
    new_reaction: newReaction,
  };
}

function sourceMessage(): TelegramMessage {
  return {
    message_id: 1,
    date: 1_700_000_001,
    chat: { id: -10042, type: "supergroup", title: "Test" },
    from: { id: FEEDBACK_OPERATOR_TELEGRAM_USER_ID, is_bot: false, first_name: "Operator" },
    text: "Лойлекс, выполни исходную задачу",
  };
}

test("recognizes only a newly added operator dislike", () => {
  expect(isOperatorDislikeReaction(reaction())).toBe(true);
  expect(
    isOperatorDislikeReaction(reaction([{ type: "emoji", emoji: DISLIKE_REACTION_EMOJI }])),
  ).toBe(false);
  expect(isOperatorDislikeReaction(reaction([], [{ type: "emoji", emoji: "👍" }]))).toBe(false);
  expect(isOperatorDislikeReaction(reaction([], [{ type: "emoji", emoji: "👎" }], 7))).toBe(false);
});

test("builds a postmortem prompt with the previous request and answer", () => {
  const prompt = feedbackPrompt({
    jobId: 12,
    prompt: "найди причину сбоя",
    answer: "Сбой не найден",
    statusLog: "commentary: проверил логи",
    targetMessageId: 99,
  });

  expect(prompt).toContain("глубокий постмортем");
  expect(prompt).toContain("фундаментальную корневую причину");
  expect(prompt).toContain("найди причину сбоя");
  expect(prompt).toContain("Сбой не найден");
  expect(prompt).toContain("исправленно");
  expect(prompt).toContain("`loylex send`");
  expect(feedbackAcknowledgement()).toContain("повторяю задачу");
});

function react(database: StateDatabase, update: TelegramUpdate): number | null {
  const seq = database.handledSeq() + 1;
  return database.commitEvent(seq, () => database.enqueueDislikeRecovery(update, seq));
}

describe("dislike recovery jobs", () => {
  test("queues one recovery on the answered thread and prevents recursion", () => {
    const database = setup();
    const sourceJob = queued(request(database, sourceMessage(), "выполни исходную задачу"));
    claim(database);
    send(database, sourceJob, botMessage(99, "Первый ответ с ошибкой"));
    database.complete(sourceJob, generation, "thread-source", null);

    const firstUpdate: TelegramUpdate = { update_id: 700, message_reaction: reaction() };
    const recoveryJobId = react(database, firstUpdate);
    if (recoveryJobId === null) {
      throw new Error("feedback job was not queued");
    }
    expect(react(database, firstUpdate)).toBeNull();

    const recoveryJob = claim(database);
    expect(recoveryJob.id).toBe(recoveryJobId);
    expect(recoveryJob.messageId).toBe(99);
    expect(recoveryJob.resumeThreadId).toBe("thread-source");
    expect(recoveryJob.prompt).toContain("Первый ответ с ошибкой");
    expect(recoveryJob.prompt).toContain("выполни исходную задачу");

    send(database, recoveryJobId, botMessage(100, "Исправленный ответ"));
    database.complete(recoveryJobId, generation, "thread-recovery", null);
    const recursiveUpdate: TelegramUpdate = {
      update_id: 701,
      message_reaction: { ...reaction(), message_id: 100 },
    };
    expect(react(database, recursiveUpdate)).toBeNull();
    database.close();
  });

  test("rejects a nonoperator reaction and keeps private ownership closed", () => {
    const database = setup();
    const source: TelegramMessage = {
      ...sourceMessage(),
      chat: { id: 42, type: "private" },
      from: { id: 7, is_bot: false, first_name: "Private owner" },
    };
    const sourceJob = queued(request(database, source, "приватная задача"));
    claim(database);
    send(database, sourceJob, { ...botMessage(99, "Ответ"), chat: source.chat });
    database.complete(sourceJob, generation, "thread-private", null);

    const nonoperator: TelegramUpdate = {
      update_id: 702,
      message_reaction: { ...reaction([], undefined, 7), chat: source.chat },
    };
    expect(react(database, nonoperator)).toBeNull();
    const wrongOwner: TelegramUpdate = {
      update_id: 703,
      message_reaction: { ...reaction(), chat: source.chat },
    };
    expect(react(database, wrongOwner)).toBeNull();
    database.close();
  });
});
