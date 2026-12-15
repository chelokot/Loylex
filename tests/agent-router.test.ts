import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type { LegacyExport } from "../src/shared/protocol.ts";
import type { TelegramChat, TelegramMessage, TelegramUser } from "../src/shared/types.ts";
import { AgentHarness, until } from "./support/agent-harness.ts";
import { FakeBridge } from "./support/fake-bridge.ts";

const group: TelegramChat = { id: -100555, type: "supergroup", title: "Group" };
const alice: TelegramUser = { id: 11, is_bot: false, first_name: "Alice" };
const bob: TelegramUser = { id: 12, is_bot: false, first_name: "Bob" };
const otherBot: TelegramUser = { id: 50, is_bot: true, first_name: "Other", username: "other_bot" };
let harness: AgentHarness;

afterEach(async () => {
  await harness.stop();
});

test("prompts are append-only: each turn carries only context the thread has not seen", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.script = (_run, session) =>
    session.cli("send", String(group.id), `reply ${harness.runs.length}`);
  await harness.start();
  harness.bridge.message(group, bob, "first background");
  harness.bridge.message(group, bob, "second background");
  harness.bridge.message(group, alice, "loylex summarize");
  await until(() => harness.bridge.sent.length === 1);
  const answer = harness.bridge.sent[0] as TelegramMessage;
  harness.bridge.message(group, bob, "third background");
  harness.bridge.message(group, alice, "and now?", { reply_to_message: answer });
  await until(() => harness.bridge.sent.length === 2);

  const [first, second] = harness.runs.map((run) => run.prompt);
  expect(first).toContain("first background");
  expect(first).toContain("second background");
  expect(second).toContain("third background");
  for (const seen of ["first background", "second background", "loylex summarize", "reply 1"]) {
    expect(second).not.toContain(seen);
  }
  expect(harness.runs[1]?.resumeThreadId).toBe("thread-1");
});

test("a resumed turn that fails before the provider sees it leaves its context to the next turn", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.script = (_run, session) =>
    session.cli("send", String(group.id), `reply ${harness.runs.length}`);
  await harness.start();
  harness.bridge.message(group, alice, "loylex summarize");
  await until(() => harness.bridge.sent.length === 1);
  const answer = harness.bridge.sent[0] as TelegramMessage;
  harness.bridge.message(group, bob, "background the thread missed");
  harness.bridge.failStatusCreates = 1;
  harness.bridge.message(group, alice, "follow-up that failed", { reply_to_message: answer });
  await until(() => harness.bridge.sent.length === 2);
  await Bun.sleep(100);
  harness.bridge.message(group, alice, "follow-up that runs", { reply_to_message: answer });
  await until(() => harness.bridge.sent.length === 3);
  harness.bridge.message(group, alice, "last follow-up", {
    reply_to_message: harness.bridge.sent[1] as TelegramMessage,
  });
  await until(() => harness.runs.length === 3);

  const [, second, third] = harness.runs;
  expect(second?.resumeThreadId).toBe("thread-1");
  expect(second?.prompt).toContain("background the thread missed");
  expect(second?.prompt).toContain("follow-up that failed");
  expect(third?.resumeThreadId).toBe("thread-1");
  expect(third?.prompt).not.toContain("background the thread missed");
  expect(third?.prompt).not.toContain("follow-up that failed");
});

test("a reply routed before the session's send returns still continues the thread with only the delta", async () => {
  harness = new AgentHarness(new FakeBridge());
  const sendReturned = Promise.withResolvers<void>();
  harness.bridge.sentResponseGate = sendReturned.promise;
  harness.script = (_run, session) =>
    session.cli("send", String(group.id), `reply ${harness.runs.length}`);
  await harness.start();
  harness.bridge.message(group, bob, "first background");
  harness.bridge.message(group, alice, "loylex summarize");
  await until(() => harness.bridge.sent.length === 1);
  harness.bridge.message(group, bob, "second background");
  harness.bridge.message(group, alice, "and now?", {
    reply_to_message: harness.bridge.sent[0] as TelegramMessage,
  });
  const replySeq = harness.bridge.events.length;
  await until(() => harness.bridge.cursor === replySeq);
  sendReturned.resolve();
  await until(() => harness.runs.length === 2);

  const second = harness.runs[1];
  expect(second?.resumeThreadId).toBe("thread-1");
  expect(second?.prompt).toContain("second background");
  for (const seen of ["first background", "loylex summarize", "reply 1"]) {
    expect(second?.prompt).not.toContain(seen);
  }
});

test("a private thread resumes only for the user who owns it", async () => {
  harness = new AgentHarness(new FakeBridge());
  const privateChat: TelegramChat = { id: alice.id, type: "private" };
  harness.script = (_run, session) => session.cli("send", String(privateChat.id), "private answer");
  await harness.start();
  harness.bridge.message(privateChat, alice, "remember 42");
  await until(() => harness.bridge.sent.length === 1);
  const answer = harness.bridge.sent[0] as TelegramMessage;
  harness.bridge.message(privateChat, bob, "what did she say?", { reply_to_message: answer });
  await until(() => harness.runs.length === 2);
  expect(harness.runs[1]?.resumeThreadId).toBeNull();
  harness.bridge.message(privateChat, alice, "and?", { reply_to_message: answer });
  await until(() => harness.runs.length === 3);
  expect(harness.runs[2]?.resumeThreadId).toBe("thread-1");
});

test("a reply chain with another bot stops after 10 exchanges and sessions see the budget", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.script = (_run, session) => session.cli("send", String(group.id), "bot reply");
  await harness.start();
  harness.bridge.message(group, otherBot, "loylex ping");
  for (let exchange = 1; exchange <= 10; exchange += 1) {
    await until(() => harness.bridge.sent.length === exchange);
    harness.bridge.message(group, otherBot, "pong", {
      reply_to_message: harness.bridge.sent[exchange - 1] as TelegramMessage,
    });
  }
  await Bun.sleep(300);
  expect(harness.runs).toHaveLength(10);
  expect(harness.runs[0]?.prompt).toContain('"bot_exchanges_left": 9');
  expect(harness.runs[9]?.prompt).toContain('"bot_exchanges_left": 0');
});

test("an album runs as one request with every photo, whichever item triggers it", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.script = (_run, session) => session.cli("send", String(group.id), "answer");
  await harness.start();
  harness.bridge.message(group, alice, "loylex look");
  await until(() => harness.bridge.sent.length === 1);
  const answer = harness.bridge.sent[0] as TelegramMessage;
  let messageId = 500;
  const album = (
    mediaGroupId: string,
    first: Partial<TelegramMessage>,
    rest: Partial<TelegramMessage>,
  ) => {
    for (const [index, photo] of ["a", "b", "c"].entries()) {
      harness.bridge.update({
        message: {
          message_id: messageId++,
          date: Math.floor(Date.now() / 1000),
          chat: group,
          from: alice,
          media_group_id: mediaGroupId,
          photo: [
            { file_id: `${mediaGroupId}-${photo}`, file_unique_id: photo, width: 1, height: 1 },
          ],
          ...(index === 0 ? first : rest),
        },
      });
    }
  };
  album("replied", { reply_to_message: answer }, { reply_to_message: answer });
  album("named", { caption: "loylex what are these" }, {});
  await until(() => harness.runs.length === 3);
  await Bun.sleep(300);

  expect(harness.runs).toHaveLength(3);
  for (const run of harness.runs.slice(1)) {
    expect(run.prompt.match(/^- photo: /gm)).toHaveLength(3);
  }
  expect(harness.runs.filter((run) => run.prompt.includes("loylex what are these"))).toHaveLength(
    1,
  );
});

test("a Telegram error while answering a command does not stall the event stream", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.bridge.telegramResponder = (call) =>
    call.method === "sendRichMessage"
      ? { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }
      : null;
  await harness.start();
  harness.bridge.message(group, alice, "/help");
  await until(() => harness.bridge.cursor === 1);
  harness.bridge.message(group, alice, "loylex still there?");
  await until(() => harness.runs.length === 1);
  expect(harness.bridge.hellos).toHaveLength(1);
});

test("a state error while routing a request fails the event, and the request runs once it comes back", async () => {
  harness = new AgentHarness(new FakeBridge());
  await harness.start();
  const state = new Database(harness.config.stateDatabasePath);
  state.exec(
    "CREATE TRIGGER fail_enqueue BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'database is locked'); END",
  );
  harness.bridge.message(group, alice, "loylex are you there?");
  await until(() => harness.bridge.hellos.length === 2);
  state.exec("DROP TRIGGER fail_enqueue");
  state.close();
  await until(() => harness.runs.length === 1);
});

test("a purchase is charged once when its decision is replayed after the event failed to commit", async () => {
  harness = new AgentHarness(new FakeBridge());
  await harness.start();
  const chat: TelegramChat = { id: alice.id, type: "private" };
  harness.bridge.message(chat, alice, "/bucks on");
  harness.bridge.message(chat, alice, "/test_bump 1000");
  await until(() => harness.bridge.cursor === harness.bridge.events.length);
  const state = new Database(harness.config.stateDatabasePath);
  state.exec(
    "CREATE TRIGGER fail_commit BEFORE UPDATE ON router_state BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END",
  );
  harness.bridge.message(chat, alice, "/bucks buy 100");
  await until(() => harness.bridge.hellos.length === 3);
  state.exec("DROP TRIGGER fail_commit");
  await until(() => harness.bridge.cursor === harness.bridge.events.length);
  expect(
    state.query("SELECT balance FROM leylobucks_accounts WHERE user_id = ?").get(alice.id),
  ).toEqual({ balance: 900 });
  state.close();
});

test("v1 state is imported once on first start", async () => {
  harness = new AgentHarness(new FakeBridge());
  const legacy = Object.fromEntries(
    [
      "jobs",
      "job_steers",
      "outbound_messages",
      "leylobucks_accounts",
      "leylobucks_activity",
      "leylobucks_quiz_sessions",
      "leylobucks_transactions",
      "mines_players",
      "user_progress",
    ].map((table) => [table, []]),
  ) as unknown as LegacyExport;
  legacy.jobs.push({
    id: 7,
    update_id: 70,
    chat_id: group.id,
    chat_type: "supergroup",
    message_id: 700,
    user_id: alice.id,
    prompt: "old request",
    attachments_json: "[]",
    state: "completed",
    codex_thread_id: "legacy-thread",
    worker_id: "v1-only-column",
    thinking_message_id: 701,
    created_at: 1,
  });
  legacy.outbound_messages.push({
    chat_id: group.id,
    message_id: 702,
    job_id: 7,
    codex_thread_id: "legacy-thread",
    sent_at: 1,
  });
  harness.bridge.legacyExport = legacy;
  await harness.start();
  harness.bridge.message(group, alice, "continue", {
    reply_to_message: {
      message_id: 702,
      date: 1,
      chat: group,
      from: { id: 999, is_bot: true, first_name: "Loylex" },
    },
  });
  await until(() => harness.runs.length === 1);
  expect(harness.runs[0]?.resumeThreadId).toBe("legacy-thread");
});
