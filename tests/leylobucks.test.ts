import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { leylobucksQuizQuestions } from "../src/agent/economy/leylobucks.ts";
import { StateDatabase } from "../src/agent/state/database.ts";
import type { TelegramMessage } from "../src/shared/types.ts";
import {
  botMessage,
  claim,
  generation,
  removeStateDirectories,
  request,
  send,
  setup,
  stateDirectory,
} from "./fixtures/state.ts";

afterEach(removeStateDirectories);

function message(id: number, text: string): TelegramMessage {
  return {
    message_id: id,
    date: 1_700_000_000 + id,
    chat: { id: -10042, type: "supergroup", title: "Test" },
    from: { id: 7, is_bot: false, first_name: "Daniel" },
    text,
  };
}

function setBalance(database: StateDatabase, balance: number): void {
  database.connection
    .query(`
      INSERT INTO leylobucks_accounts (
        user_id, balance, catgirl_messages, next_quiz_size, quiz_attempt, updated_at
      ) VALUES (7, ?, 0, 5, 0, ?)
      ON CONFLICT(user_id) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at
    `)
    .run(balance, Date.now());
}

function correctAnswer(database: StateDatabase): string {
  const row = database.connection
    .query<{ questions_json: string; question_index: number }, [number]>(`
      SELECT questions_json, question_index
      FROM leylobucks_quiz_sessions
      WHERE user_id = ?
    `)
    .get(7);
  if (!row) {
    throw new Error("quiz session is missing");
  }
  const questions = JSON.parse(row.questions_json) as Array<{ correctIndex: number }>;
  return String((questions[row.question_index]?.correctIndex ?? 0) + 1);
}

describe("Loylebucks quiz question bank", () => {
  test("contains 60 general and 60 technical questions with balanced technical difficulty", () => {
    const difficultyCounts = { easy: 0, medium: 0, hard: 0 };
    const technicalDifficultyCounts = { easy: 0, medium: 0, hard: 0 };
    const categoryCounts = new Map<string, number>();
    const ids = new Set<string>();

    for (const question of leylobucksQuizQuestions) {
      difficultyCounts[question.difficulty] += 1;
      if (question.category === "технологии") {
        technicalDifficultyCounts[question.difficulty] += 1;
      }
      categoryCounts.set(question.category, (categoryCounts.get(question.category) ?? 0) + 1);
      ids.add(question.id);
      expect(question.options).toHaveLength(4);
      expect(question.correctIndex).toBeGreaterThanOrEqual(0);
      expect(question.correctIndex).toBeLessThan(question.options.length);
    }

    expect(leylobucksQuizQuestions).toHaveLength(120);
    expect(ids).toHaveLength(120);
    expect(difficultyCounts).toEqual({ easy: 40, medium: 40, hard: 40 });
    expect(technicalDifficultyCounts).toEqual({ easy: 20, medium: 20, hard: 20 });
    expect(categoryCounts.get("технологии")).toBe(60);
    expect(categoryCounts.size).toBe(9);
    expect([...categoryCounts.values()].sort((left, right) => left - right)).toEqual([
      7, 7, 7, 7, 8, 8, 8, 8, 60,
    ]);
  });
});

describe("StateDatabase Loylebucks", () => {
  test("recovers the exact Rich bot reply for scoring without borrowing another answer", () => {
    const database = setup();
    const original = message(80, "Не меняй реакцию");
    request(database, original, original.text ?? "");
    const first = claim(database);
    const answer = "Постоянное правило оставлено без изменений.";
    send(database, first.id, botMessage(81, ""), answer);
    database.complete(first.id, generation, "thread", null);
    const incoming = message(82, "Не меняй, всё правильно");
    incoming.reply_to_message = { message_id: 81, date: incoming.date - 1, chat: incoming.chat };
    request(database, incoming, incoming.text ?? "", "thread", { economy: true });
    const followup = claim(database);
    expect(followup.assessmentReplyContext).toContain(answer);
    database.complete(followup.id, generation, "thread", null);
    const unrelated = message(84, "Спасибо");
    unrelated.reply_to_message = {
      message_id: 999,
      date: unrelated.date - 1,
      chat: unrelated.chat,
    };
    request(database, unrelated, unrelated.text ?? "", "thread", { economy: true });
    expect(claim(database).assessmentReplyContext).not.toContain("Постоянное правило");
    database.close();
  });
  test("defers scoring, preserves intervening balance changes, and settles only once", () => {
    const database = setup();
    const incoming = message(91, "Не меняй, всё правильно");
    request(database, incoming, incoming.text ?? "", null, { economy: true });
    expect(database.leylobucksStatus(7).balance).toBe(0);
    const job = database.claimNext(generation, 10, () => true);
    if (!job) throw new Error("job missing");
    expect(job.leylobucks?.pendingAssessment).toBe(true);
    database.testBumpLeylobucks(7, 100);
    database.settleLeylobucksAssessment(job.id, {
      qualityScore: 55,
      reason: "Уместное подтверждение.",
    });
    database.settleLeylobucksAssessment(job.id, { qualityScore: 0, reason: "Повторная попытка" });
    expect(database.leylobucksStatus(7).balance).toBe(110);
    expect(database.jobEconomy(job.id)).toMatchObject({
      delta: 10,
      qualityScore: 55,
      balance: 110,
      assessmentReason: "Уместное подтверждение.",
    });
    expect(
      database.connection
        .query("SELECT id FROM leylobucks_transactions WHERE reason = 'contextual_assessment'")
        .all(),
    ).toHaveLength(1);
    database.close();
  });

  test("a penalty still gates the next request and a cancelled job is not charged", () => {
    const database = setup();
    const incoming = message(92, "спам");
    request(database, incoming, incoming.text ?? "", null, { economy: true });
    const job = database.claimNext(generation, 10, () => true);
    if (!job) throw new Error("job missing");
    database.connection.query("UPDATE jobs SET state = 'cancelled' WHERE id = ?").run(job.id);
    database.settleLeylobucksAssessment(job.id, { qualityScore: 10, reason: "Спам" });
    expect(database.leylobucksStatus(7).balance).toBe(0);
    database.connection.query("UPDATE jobs SET state = 'running' WHERE id = ?").run(job.id);
    database.settleLeylobucksAssessment(job.id, { qualityScore: 10, reason: "Спам" });
    expect(database.leylobucksStatus(7).balance).toBe(-80);
    expect(request(database, message(93, "ещё"), "ещё", null, { economy: true }).kind).toBe(
      "blocked",
    );
    database.close();
  });
  test("persists the per-user mode across database instances", () => {
    const path = join(stateDirectory(), "state.sqlite");
    const first = new StateDatabase(path);

    expect(first.isLeylobucksEnabled(7)).toBe(false);
    first.testBumpLeylobucks(7, 10);
    expect(first.isLeylobucksEnabled(7)).toBe(false);
    first.setLeylobucksEnabled(7, true);
    expect(first.isLeylobucksEnabled(7)).toBe(true);
    first.close();

    const restarted = new StateDatabase(path);
    expect(restarted.isLeylobucksEnabled(7)).toBe(true);
    restarted.setLeylobucksEnabled(7, false);
    expect(restarted.isLeylobucksEnabled(7)).toBe(false);
    restarted.close();
  });

  test("turns off accounts stored with the old opt-out default and keeps their balances", () => {
    const path = join(stateDirectory(), "state.sqlite");
    const legacy = new StateDatabase(path);
    legacy.testBumpLeylobucks(7, 25);
    legacy.connection.exec(`
      DROP TRIGGER leylobucks_manual_mode_activity;
      ALTER TABLE leylobucks_accounts DROP COLUMN opted_in;
      ALTER TABLE leylobucks_accounts
        ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1));
      CREATE TRIGGER leylobucks_manual_mode_activity
      AFTER UPDATE OF enabled ON leylobucks_accounts
      BEGIN
        INSERT INTO leylobucks_activity (user_id, last_interaction_at, auto_hidden)
        VALUES (NEW.user_id, NEW.updated_at, 0)
        ON CONFLICT(user_id) DO UPDATE SET
          last_interaction_at = excluded.last_interaction_at, auto_hidden = 0;
      END;
    `);
    legacy.close();

    const migrated = new StateDatabase(path);
    expect(migrated.isLeylobucksEnabled(7)).toBe(false);
    expect(migrated.leylobucksStatus(7).balance).toBe(25);
    migrated.setLeylobucksEnabled(7, true);
    expect(migrated.isLeylobucksEnabled(7)).toBe(true);
    expect(
      migrated.connection
        .query("SELECT auto_hidden FROM leylobucks_activity WHERE user_id = ?")
        .get(7),
    ).toEqual({ auto_hidden: 0 });
    migrated.close();
  });

  test("charges a request once and exposes its economy to the worker", () => {
    const database = setup();
    const incoming = message(1, "проверь этот баг и предложи конкретный фикс с тестом");

    const jobRequest = {
      updateId: 1,
      eventSeq: 1,
      message: incoming,
      prompt: "проверь запрос",
      resumeThreadId: null,
      contextMode: null,
      botExchanges: 0,
    };
    const first = database.enqueue(jobRequest, true);
    const duplicate = database.enqueue(jobRequest, true);

    expect(first.kind).toBe("queued");
    expect(duplicate).toEqual({ kind: "duplicate" });
    expect(
      database.connection
        .query<{ count: number }, []>("SELECT count(*) AS count FROM leylobucks_transactions")
        .get()?.count,
    ).toBe(1);

    const job = database.claimNext(generation, 10, () => true);
    expect(job?.leylobucks).toMatchObject({
      qualityScore: expect.any(Number),
      delta: expect.any(Number),
      balance: expect.any(Number),
      catgirlMode: false,
    });
    database.close();
  });

  test("plain enqueue leaves the economy untouched for the disabled mode", () => {
    const database = setup();
    const incoming = message(4, "обычный запрос без лейлобаксов");

    request(database, incoming, incoming.text ?? "");
    const job = database.claimNext(generation, 10, () => false);

    expect(job?.leylobucks).toBeUndefined();
    expect(database.leylobucksStatus(7)).toMatchObject({
      balance: 0,
      catgirlMessages: 0,
      quiz: null,
    });
    expect(
      database.connection
        .query<{ count: number }, []>("SELECT count(*) AS count FROM leylobucks_transactions")
        .get()?.count,
    ).toBe(0);
    database.close();
  });

  test("applies the runtime mode independently to users sharing a chat", () => {
    const database = setup();
    const firstMessage = message(5, "запрос первого пользователя");
    const secondMessage = {
      ...message(6, "запрос второго пользователя"),
      from: { id: 8, is_bot: false, first_name: "Sergey" },
    };
    request(database, firstMessage, firstMessage.text ?? "", null, { economy: true });
    request(database, secondMessage, secondMessage.text ?? "", null, { economy: true });

    const seenUserIds: Array<number | null> = [];
    const isEnabled = (userId: number | null): boolean => {
      seenUserIds.push(userId);
      return userId !== 7;
    };
    const firstJob = database.claimNext(generation, 10, isEnabled);
    const secondJob = database.claimNext(generation, 10, isEnabled);

    expect(seenUserIds).toEqual([7, 8]);
    expect(firstJob?.leylobucks).toBeUndefined();
    expect(secondJob?.leylobucks).toMatchObject({ balance: expect.any(Number) });
    database.close();
  });

  test("allows rewards above 500 and sells the three requested packages", () => {
    const database = setup();
    setBalance(database, 490);
    const incoming = message(
      2,
      "Проверь, пожалуйста, почему этот тест падает и предложи исправление с объяснением.",
    );
    const admission = request(database, incoming, incoming.text ?? "", null, { economy: true });

    expect(admission.kind).toBe("queued");
    const rewardJob = database.claimNext(generation, 10, () => true);
    if (!rewardJob) throw new Error("reward job missing");
    database.settleLeylobucksAssessment(rewardJob.id, {
      qualityScore: 75,
      reason: "Полезный вопрос",
    });
    const balanceAfterReward = database.leylobucksStatus(7).balance;
    expect(balanceAfterReward).toBeGreaterThan(500);

    const purchase = database.purchaseLeylobucks(7, 500);
    expect(purchase.status).toBe("purchased");
    expect(purchase.statusView.balance).toBe(balanceAfterReward - 500);
    expect(purchase.statusView.catgirlMessages).toBe(10);

    const modeMessage = message(
      3,
      "объясни, пожалуйста, почему этот результат важен и что проверить дальше",
    );
    request(database, modeMessage, modeMessage.text ?? "", null, { economy: true });
    const modeJob = database.claimNext(generation, 10, () => true);
    expect(modeJob?.leylobucks).toMatchObject({ catgirlMode: true, catgirlMessagesLeft: 9 });

    expect(database.purchaseLeylobucks(7, 250).status).toBe("insufficient");
    database.close();
  });

  test("allows a large test bump and audits it", () => {
    const database = setup();
    setBalance(database, 86);

    const result = database.testBumpLeylobucks(7, 1_000_000);

    expect(result.statusView.balance).toBe(1_000_086);
    expect(
      database.connection
        .query<
          { delta: number; balance_after: number; reason: string; metadata_json: string },
          []
        >(`
          SELECT delta, balance_after, reason, metadata_json
          FROM leylobucks_transactions
          WHERE reason = 'test_bump'
        `)
        .get(),
    ).toEqual({
      delta: 1_000_000,
      balance_after: 1_000_086,
      reason: "test_bump",
      metadata_json: JSON.stringify({ testOnly: true }),
    });

    expect(() => database.testBumpLeylobucks(7, Number.MAX_SAFE_INTEGER)).toThrow(
      "safe integer range",
    );
    expect(() => database.testBumpLeylobucks(7, 0)).toThrow("positive safe integer");
    database.close();
  });

  test("rejects a reward that would exceed the safe integer range", () => {
    const database = setup();
    const incoming = message(
      5,
      "Проверь, пожалуйста, почему этот тест падает и предложи исправление с объяснением.",
    );
    const balance = Number.MAX_SAFE_INTEGER - 49;
    setBalance(database, balance);

    request(database, incoming, incoming.text ?? "", null, { economy: true });
    const job = database.claimNext(generation, 10, () => true);
    if (!job) throw new Error("job missing");
    expect(() =>
      database.settleLeylobucksAssessment(job.id, {
        qualityScore: 75,
        reason: "Полезный вопрос",
      }),
    ).toThrow("safe integer range");
    expect(database.leylobucksStatus(7).balance).toBe(balance);
    expect(database.jobEconomy(job.id)?.delta).toBe(0);
    database.close();
  });

  test("passes with four of five answers and forgives the debt", () => {
    const database = setup();
    setBalance(database, -40);
    const started = database.quizLeylobucks(7);
    expect(started.kind).toBe("started");
    expect(started.questionCount).toBe(5);

    let finished = false;
    let wrongAnswerIndex: number | null = null;
    for (let index = 0; index < 5; index += 1) {
      const correct = Number(correctAnswer(database));
      const answer = index === 0 ? String((correct % 4) + 1) : String(correct);
      if (index === 0) {
        wrongAnswerIndex = Number(answer) - 1;
      }
      const action = database.quizLeylobucks(7, answer);
      if (index < 4) {
        expect(action.kind).toBe("next");
        expect(action.review).toBeNull();
      } else {
        expect(action.kind).toBe("passed");
        expect(action.correctCount).toBe(4);
        expect(action.review).toHaveLength(5);
        expect(action.review?.[0]).toMatchObject({ answerIndex: wrongAnswerIndex, correct: false });
        expect(action.review?.slice(1).every((item) => item.correct)).toBe(true);
        finished = true;
      }
    }
    expect(finished).toBe(true);
    expect(database.leylobucksStatus(7)).toMatchObject({ balance: 0, nextQuizSize: 5, quiz: null });
    database.close();
  });

  test("can be started with a positive balance and preserves it after passing", () => {
    const database = setup();
    setBalance(database, 120);
    const started = database.quizLeylobucks(7);
    expect(started.kind).toBe("started");
    expect(started.questionCount).toBe(5);

    for (let index = 0; index < 5; index += 1) {
      const correct = correctAnswer(database);
      const action = database.quizLeylobucks(7, correct);
      if (index < 4) {
        expect(action.kind).toBe("next");
      } else {
        expect(action.kind).toBe("passed");
        expect(action.correctCount).toBe(5);
      }
    }

    expect(database.leylobucksStatus(7)).toMatchObject({
      balance: 120,
      nextQuizSize: 5,
      quiz: null,
    });
    expect(
      database.connection
        .query<{ delta: number; balance_after: number }, [number]>(`
          SELECT delta, balance_after
          FROM leylobucks_transactions
          WHERE user_id = ? AND reason = 'quiz_passed'
        `)
        .get(7),
    ).toEqual({ delta: 0, balance_after: 120 });
    database.close();
  });

  test("increases the next quiz after a failed attempt", () => {
    const database = setup();
    setBalance(database, -1);
    expect(database.quizLeylobucks(7).kind).toBe("started");

    for (let index = 0; index < 5; index += 1) {
      const correct = Number(correctAnswer(database));
      const wrong = ((correct + 1) % 4) + 1;
      database.quizLeylobucks(7, String(wrong));
    }

    expect(database.leylobucksStatus(7)).toMatchObject({
      balance: -1,
      nextQuizSize: 6,
      quiz: null,
    });
    expect(database.quizLeylobucks(7).questionCount).toBe(6);
    database.close();
  });
});
