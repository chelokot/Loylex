import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { missingReplyNotice } from "../src/agent/session/runner.ts";
import type { TelegramChat, TelegramMessage, TelegramUser } from "../src/shared/types.ts";
import { AgentHarness, finalAssistantText, until } from "./support/agent-harness.ts";
import { FakeBridge } from "./support/fake-bridge.ts";
import { richDetails, workAction } from "./support/rich-markdown.ts";

const group: TelegramChat = { id: -100777, type: "supergroup", title: "Group" };
const alice: TelegramUser = { id: 11, is_bot: false, first_name: "Alice" };
let harness: AgentHarness;

afterEach(async () => {
  await harness.stop();
});

function sendsTo(chatId: number) {
  return harness.bridge.calls.filter(
    (call) => call.method === "sendRichMessage" && call.params.chat_id === chatId,
  );
}

test("a session replies through the CLI and a reply to that message continues its thread", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.script = async (_run, session) => {
    const sent = await session.cli("send", String(group.id), `answer ${harness.runs.length}`);
    expect(sent.code).toBe(0);
  };
  await harness.start();
  harness.bridge.message(group, alice, "loylex hello");
  await until(() => sendsTo(group.id).length === 1);
  const answer = harness.bridge.sent[0];
  if (!answer) throw new Error("no answer sent");
  expect(
    harness.bridge.calls.some((call) => JSON.stringify(call.params).includes(finalAssistantText)),
  ).toBe(false);
  await until(() => (harness.bridge.statuses.get("1")?.finished ?? null) !== null);

  harness.bridge.message(group, alice, "and more", {
    reply_to_message: answer,
  });
  await until(() => harness.runs.length === 2);
  expect(harness.runs[1]?.resumeThreadId).toBe("thread-1");
});

test("a turn without a reply or silent gets an automatic failure notice", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.script = async () => {};
  await harness.start();
  harness.bridge.message(group, alice, "loylex do it");
  await until(() => sendsTo(group.id).length === 1);
  expect(JSON.stringify(sendsTo(group.id)[0]?.params)).toContain(missingReplyNotice);
});

test("loylex silent ends a turn without any message", async () => {
  harness = new AgentHarness(new FakeBridge());
  await harness.start();
  harness.bridge.message(group, alice, "loylex nothing to say");
  await until(() => (harness.bridge.statuses.get("1")?.finished ?? null) !== null);
  await Bun.sleep(100);
  expect(sendsTo(group.id)).toHaveLength(0);
});

test("the live status is created with a lease, streamed and removed at the end", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.script = async (run, session) => {
    await run.onEvent({ kind: "command", text: "ls -la" });
    await session.cli("silent");
  };
  await harness.start();
  const request = harness.bridge.message(group, alice, "loylex list files");
  await until(() => (harness.bridge.statuses.get("1")?.finished ?? null) !== null);
  const status = harness.bridge.statuses.get("1");
  expect(status?.leaseSeconds).toBe(120);
  expect(status?.replyTo).toBe(request.message_id);
  expect(richDetails(String(status?.markdown), true).blocks).toEqual([
    workAction("Listed files", "."),
  ]);
  expect(status?.finished?.keep).toBe(false);
});

test("a hanging status renew neither holds back the job lease heartbeat nor piles up", async () => {
  harness = new AgentHarness(new FakeBridge());
  const renewHangs = Promise.withResolvers<void>();
  harness.bridge.statusRenewGate = renewHangs.promise;
  let finish: () => void = () => {};
  harness.script = (_run, session) =>
    new Promise((resolve) => {
      finish = () => resolve(session.cli("silent"));
    });
  await harness.start({ heartbeatIntervalMs: 100 });
  harness.bridge.message(group, alice, "loylex long work");
  await until(() => harness.bridge.statusRenewals === 1);
  const state = new Database(harness.config.stateDatabasePath, { readonly: true });
  const lease = () => state.query("SELECT lease_expires_at FROM jobs").all();
  const leaseWhileRenewHangs = lease();
  await Bun.sleep(1_200);
  expect(lease()).not.toEqual(leaseWhileRenewHangs);
  expect(harness.bridge.statusRenewals).toBe(1);
  state.close();
  renewHangs.resolve();
  finish();
  await until(() => (harness.bridge.statuses.get("1")?.finished ?? null) !== null);
});

for (const [name, interrupt] of [
  ["an expired status", (statusId: string) => harness.bridge.expireStatus(statusId)],
  [
    "a stop press on the draft",
    (statusId: string) =>
      harness.bridge.update({
        stopped_message_generation: { chat: group, draft_id: Number(statusId) },
      }),
  ],
] as const) {
  test(`${name} cancels the running job`, async () => {
    harness = new AgentHarness(new FakeBridge());
    let aborted = false;
    harness.script = (run) =>
      new Promise((_resolve, reject) => {
        run.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("cancelled"));
        });
      });
    await harness.start();
    harness.bridge.message(group, alice, "loylex long work");
    await until(() => harness.runs.length === 1);
    interrupt("1");
    await until(() => aborted);
    await until(() => (harness.bridge.statuses.get("1")?.finished ?? null) !== null);
    expect(
      sendsTo(group.id).every((call) => !JSON.stringify(call.params).includes(missingReplyNotice)),
    ).toBe(true);
  });
}

test("a /steer in reply to the bot reaches only the running turn, not a follow-up queued behind it", async () => {
  harness = new AgentHarness(new FakeBridge());
  const steered: string[][] = [];
  const finishes: Array<() => void> = [];
  harness.script = (run, session) =>
    new Promise((resolve) => {
      const received: string[] = [];
      steered.push(received);
      run.onReady({
        threadId: session.threadId,
        send: async (text) => {
          if (text.includes("and look at this")) throw new Error("not read");
          received.push(text);
        },
      });
      finishes.push(() => resolve(session.cli("silent")));
      if (steered.length === 1) void session.cli("send", String(group.id), "working on it");
    });
  await harness.start();
  harness.bridge.message(group, alice, "loylex start");
  await until(() => harness.bridge.sent.length === 1);
  const working = harness.bridge.sent[0] as TelegramMessage;
  harness.bridge.message(group, alice, "and look at this", { reply_to_message: working });
  harness.bridge.message(group, alice, "/steer use tabs", { reply_to_message: working });
  await until(() => steered[0]?.length === 1);
  finishes[0]?.();
  await until(() => harness.runs.length === 2);
  await Bun.sleep(700);
  expect(steered[1]).toEqual([]);
  finishes[1]?.();
  await until(() => (harness.bridge.statuses.get("2")?.finished ?? null) !== null);
});

test("a photo sent while the turn runs steers it with the downloaded file", async () => {
  harness = new AgentHarness(new FakeBridge());
  const steered: string[] = [];
  let finish: () => void = () => {};
  harness.script = (run, session) =>
    new Promise((resolve) => {
      run.onReady({
        threadId: session.threadId,
        send: async (text) => {
          const path = text.match(/- photo: (\S+)/)?.[1];
          steered.push(path ? `${text}\n${await Bun.file(path).text()}` : text);
        },
      });
      void session.cli("send", String(group.id), "working on it");
      finish = () => resolve(session.cli("silent"));
    });
  await harness.start();
  harness.bridge.message(group, alice, "loylex start");
  await until(() => harness.bridge.sent.length === 1);
  harness.bridge.message(group, alice, "continue from the picture", {
    reply_to_message: harness.bridge.sent[0] as TelegramMessage,
    photo: [{ file_id: "photo-1", file_unique_id: "photo-1", width: 1, height: 1 }],
  });
  await until(() => steered.length === 1);
  expect(steered[0]).toContain("continue from the picture");
  expect(steered[0]).toEndWith("media:photo-1");
  finish();
  await until(() => (harness.bridge.statuses.get("1")?.finished ?? null) !== null);
  expect(harness.runs).toHaveLength(1);
});

test("a follow-up the turn never read before it ended runs as its own request", async () => {
  harness = new AgentHarness(new FakeBridge());
  const unread: string[] = [];
  let finish: () => void = () => {};
  harness.script = (run, session) =>
    new Promise((resolve) => {
      if (harness.runs.length > 1) return resolve(session.cli("silent"));
      const ended = Promise.withResolvers<void>();
      run.onReady({
        threadId: session.threadId,
        send: async (text) => {
          unread.push(text);
          await ended.promise;
          throw new Error("ended before reading the input");
        },
      });
      void session.cli("send", String(group.id), "working on it");
      finish = () => {
        ended.resolve();
        resolve(session.cli("silent"));
      };
    });
  await harness.start();
  harness.bridge.message(group, alice, "loylex start");
  await until(() => harness.bridge.sent.length === 1);
  harness.bridge.message(group, alice, "how fast on a GPU?", {
    reply_to_message: harness.bridge.sent[0] as TelegramMessage,
  });
  await until(() => unread.length === 1);
  finish();
  await until(() => harness.runs.length === 2);
  expect(harness.runs[1]?.prompt).toContain("how fast on a GPU?");
  await until(() => (harness.bridge.statuses.get("2")?.finished ?? null) !== null);
});

test("replies sent while an earlier one is still undelivered all steer the turn, and unread ones steer the next", async () => {
  harness = new AgentHarness(new FakeBridge());
  const offered: string[][] = [];
  let finish: () => void = () => {};
  harness.script = (run, session) =>
    new Promise((resolve) => {
      const inputs: string[] = [];
      const first = offered.push(inputs) === 1;
      const ended = Promise.withResolvers<void>();
      run.onReady({
        threadId: session.threadId,
        send: async (text) => {
          inputs.push(text);
          if (!first) return;
          await ended.promise;
          throw new Error("ended before reading the input");
        },
      });
      if (first) void session.cli("send", String(group.id), "working on it");
      finish = () => {
        ended.resolve();
        resolve(session.cli("silent"));
      };
    });
  await harness.start();
  harness.bridge.message(group, alice, "loylex start");
  await until(() => harness.bridge.sent.length === 1);
  const reply = { reply_to_message: harness.bridge.sent[0] as TelegramMessage };
  harness.bridge.message(group, alice, "make it realistic", reply);
  await until(() => offered[0]?.length === 1);
  harness.bridge.message(group, alice, "I mean", reply);
  harness.bridge.message(group, alice, "use my skill", reply);
  await until(() => offered[0]?.length === 3);
  finish();
  await until(() => offered[1]?.length === 2);
  expect(harness.runs[1]?.prompt).toContain("make it realistic");
  expect(offered[1]?.[0]).toContain("I mean");
  expect(offered[1]?.[1]).toContain("use my skill");
  finish();
  await until(() => (harness.bridge.statuses.get("2")?.finished ?? null) !== null);
  await Bun.sleep(700);
  expect(harness.runs).toHaveLength(2);
});

test("a message sent while the turn runs steers it, and so does an edit of the request", async () => {
  harness = new AgentHarness(new FakeBridge());
  const steered: string[] = [];
  let finish: () => void = () => {};
  harness.script = (run, session) =>
    new Promise((resolve) => {
      run.onReady({
        threadId: session.threadId,
        send: async (text) => {
          steered.push(text);
        },
      });
      finish = () => resolve(session.cli("silent"));
    });
  await harness.start();
  const request = harness.bridge.message(group, alice, "loylex start");
  await until(() => harness.runs.length === 1);
  harness.bridge.message(group, alice, "/steer use tabs", {
    reply_to_message: request,
  });
  await until(() => steered.length === 1);
  harness.bridge.update({
    edited_message: { ...request, text: "loylex start over", edit_date: 1 },
  });
  await until(() => steered.length === 2);
  expect(steered[0]).toContain("use tabs");
  expect(steered[1]).toContain("start over");
  finish();
  await until(() => (harness.bridge.statuses.get("1")?.finished ?? null) !== null);
  expect(harness.runs).toHaveLength(1);
  expect(harness.bridge.sent.map((message) => message.text)).toEqual([
    "Передаю уточнение в задачу…",
  ]);
});
