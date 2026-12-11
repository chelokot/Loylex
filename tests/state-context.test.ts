import { afterEach, expect, test } from "bun:test";
import type { AgentJob } from "../src/shared/types.ts";
import {
  botMessage,
  claim,
  generation,
  message,
  queued,
  receive,
  removeStateDirectories,
  request,
  send,
  setup,
} from "./fixtures/state.ts";

afterEach(removeStateDirectories);

function contextIds(job: AgentJob): number[] {
  return [...job.context.matchAll(/^\[[^\]]+\] #(\d+) /gm)].map((match) => Number(match[1]));
}

test("consecutive turns of one thread never repeat a chat message in their prompts", () => {
  const database = setup();
  receive(database, message(1, "bystander one"));
  receive(database, message(2, "bystander two"));
  queued(request(database, message(3, "Лойлекс, начни"), "начни"));
  const first = claim(database);
  expect(first.contextMode).toBe("full");
  expect(contextIds(first)).toEqual([1, 2]);

  database.appendStatus(first.id, "working", "thread-1");
  send(database, first.id, botMessage(4, "первый ответ"));
  receive(database, message(5, "said during the first turn"));
  const steerMessage = { ...message(6, "steer"), reply_to_message: botMessage(4, "первый ответ") };
  receive(database, steerMessage);
  expect(database.queueSteer(-10042, 4, 6, 7, "steer")).toEqual([first.id]);
  const steer = database.pendingSteers(first.id)[0];
  expect(database.finishSteer(first.id, steer?.id ?? 0, true)).toBe(6);
  database.complete(first.id, generation, "thread-1", null);

  receive(database, message(7, "between turns"));
  receive(database, { ...message(1, "bystander one, edited"), edit_date: 1_700_000_100 });
  receive(database, message(8, "also between turns"));
  const secondRequest = { ...message(9, "продолжай"), reply_to_message: botMessage(4, "первый") };
  queued(request(database, secondRequest, "продолжай", database.resumeThread(-10042, 4)));
  const second = claim(database);
  expect(second.contextMode).toBe("delta");
  expect(contextIds(second)).toEqual([5, 7, 8]);
  expect(second.replyContext).toBe(
    "Telegram reply target: #4, an earlier message of this conversation shown above.",
  );
  send(database, second.id, botMessage(10, "второй ответ"));
  receive(database, message(11, "said during the second turn"));
  database.complete(second.id, generation, "thread-1", null);

  const thirdRequest = { ...message(12, "вернись к началу"), reply_to_message: message(1, "") };
  queued(request(database, thirdRequest, "вернись", database.resumeThread(-10042, 10)));
  const third = claim(database);
  expect(contextIds(third)).toEqual([11]);
  expect(third.replyContext).toBe(
    "Telegram reply target: #1, an earlier message of this conversation shown above.",
  );

  const shown = [first, second, third].flatMap(contextIds);
  expect(new Set(shown).size).toBe(shown.length);
  expect(shown.sort((left, right) => left - right)).toEqual([1, 2, 5, 7, 8, 11]);
  database.close();
});

test("a resumed thread without a stored cursor gets the full recent window", () => {
  const database = setup();
  receive(database, message(1, "старое"));
  queued(request(database, message(2, "продолжай"), "продолжай", "thread-legacy"));
  const job = claim(database);
  expect(job.resumeThreadId).toBe("thread-legacy");
  expect(job.contextMode).toBe("full");
  expect(contextIds(job)).toEqual([1]);
  database.close();
});

test("a cancelled turn that reached its thread still advances the cursor", () => {
  const database = setup();
  receive(database, message(1, "before"));
  queued(request(database, message(2, "Лойлекс, задача"), "задача"));
  const first = claim(database);
  database.appendStatus(first.id, "working", "thread-stop");
  send(database, first.id, botMessage(3, "частичный ответ"));
  expect(database.cancelJobsForMessage(-10042, 2)).toEqual([first.id]);
  receive(database, message(4, "after stop"));
  queued(request(database, message(5, "продолжай"), "продолжай", database.resumeThread(-10042, 3)));
  const next = claim(database);
  expect(next.contextMode).toBe("delta");
  expect(contextIds(next)).toEqual([4]);
  database.close();
});

test("the recent window reads the chat's seq index without sorting the cache", () => {
  const database = setup();
  const details = database.connection
    .query<{ detail: string }, [number, number, number]>(
      "EXPLAIN QUERY PLAN SELECT * FROM messages AS m WHERE m.chat_id = ? AND m.seq < ? ORDER BY m.seq DESC LIMIT ?",
    )
    .all(-10042, 100, 60)
    .map((row) => row.detail)
    .join("\n");
  expect(details).toContain("messages_chat_seq_idx");
  expect(details).not.toContain("TEMP B-TREE");
  database.close();
});

test("a reply target outside the thread keeps its full text", () => {
  const database = setup();
  const fresh = { ...message(3, "что это?"), reply_to_message: botMessage(2, "чужой ответ") };
  queued(request(database, fresh, "что это?"));
  expect(claim(database).replyContext).toContain("Telegram reply target: #2 Loylex: чужой ответ");
  database.close();
});

test("chat context keeps a bystander's spoiler hidden behind its markup", () => {
  const database = setup();
  receive(database, {
    ...message(1, "мой ответ 43"),
    entities: [{ type: "spoiler", offset: 10, length: 2 }],
  });
  queued(request(database, message(2, "Лойлекс, что ответил?"), "что ответил?"));
  expect(claim(database).context).toContain("#1 Andrii (@chelokot) user_id=7: мой ответ ||43||");
  database.close();
});
