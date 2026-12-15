import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient, statusOrigin } from "../src/agent/bridge.ts";
import { EventStream } from "../src/agent/events.ts";
import { StateDatabase } from "../src/agent/state/database.ts";
import type { BridgeEvent } from "../src/shared/protocol.ts";
import type { TelegramChat, TelegramUser } from "../src/shared/types.ts";
import { claim, message, queued, request } from "./fixtures/state.ts";
import { AgentHarness, until } from "./support/agent-harness.ts";
import { FakeBridge } from "./support/fake-bridge.ts";

const group: TelegramChat = { id: -100333, type: "supergroup", title: "Group" };
const alice: TelegramUser = { id: 11, is_bot: false, first_name: "Alice" };
let harness: AgentHarness;

afterEach(async () => {
  await harness.stop();
});

test("a reconnect resumes after the last ack without handling acknowledged events again", async () => {
  harness = new AgentHarness(new FakeBridge());
  await harness.start();
  harness.bridge.message(group, alice, "loylex one");
  await until(() => harness.runs.length === 1 && harness.bridge.cursor === 1);
  harness.bridge.dropConnections();
  harness.bridge.message(group, alice, "loylex two");
  await until(() => harness.runs.length === 2);
  await until(() => harness.bridge.hellos.length === 2);
  await Bun.sleep(200);
  expect(harness.runs).toHaveLength(2);
  expect(harness.bridge.hellos.every((hello) => hello.after === null)).toBe(true);
});

function stream(generation: number, handle: (event: BridgeEvent) => Promise<void>): EventStream {
  return new EventStream({
    bridgeUrl: harness.bridge.url,
    token: harness.bridge.token,
    generation,
    handle,
  });
}

test("after a handler fails, its connection handles nothing more and the events come back in order", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.bridge.message(group, alice, "one");
  harness.bridge.message(group, alice, "two");
  const handled: number[] = [];
  const failure = Promise.withResolvers<void>();
  let failing = true;
  const router = stream(1, async (event) => {
    handled.push(event.seq);
    if (event.seq !== 1 || !failing) return;
    failing = false;
    await failure.promise;
    throw new Error("state database is locked");
  });
  const running = router.run();
  await until(() => handled.length === 1);
  await Bun.sleep(50);
  failure.resolve();
  await until(() => harness.bridge.cursor === 2);
  router.stop();
  expect(await running).toBe("stopped");
  expect(handled).toEqual([1, 1, 2]);
});

test("a superseded connection handles none of the events it had queued", async () => {
  harness = new AgentHarness(new FakeBridge());
  for (const text of ["one", "two", "three"]) harness.bridge.message(group, alice, text);
  const oldHandled: number[] = [];
  const newHandled: number[] = [];
  const firstEvent = Promise.withResolvers<void>();
  const old = stream(1, async (event) => {
    oldHandled.push(event.seq);
    if (event.seq === 1) await firstEvent.promise;
  });
  const oldRunning = old.run();
  await until(() => oldHandled.length === 1);
  await Bun.sleep(50);
  const newer = stream(2, async (event) => {
    newHandled.push(event.seq);
  });
  const newRunning = newer.run();
  await until(() => newHandled.length === 3);
  firstEvent.resolve();
  expect(await oldRunning).toBe("superseded");
  expect(oldHandled).toEqual([1]);
  newer.stop();
  await newRunning;
});

test("a restarted slot keeps its generation and still recovers the jobs its crashed process left running", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.home = await mkdtemp(join(tmpdir(), "loylex-agent-"));
  const crashed = new StateDatabase(join(harness.home, "loylex.sqlite"));
  const jobId = queued(request(crashed, message(1, "loylex left running"), "left running"));
  claim(crashed, 5_000);
  crashed.connection.query("UPDATE jobs SET lease_expires_at = 0 WHERE id = ?").run(jobId);
  crashed.close();
  await harness.start({}, 5_000);
  await until(() => harness.runs.length === 1);
  expect(harness.runs[0]?.prompt).toContain("left running");
});

test("a recovered job keeps the status its crashed process left instead of posting a second one", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.home = await mkdtemp(join(tmpdir(), "loylex-agent-"));
  const crashed = new StateDatabase(join(harness.home, "loylex.sqlite"));
  const incoming = message(1, "loylex left running");
  const jobId = queued(request(crashed, incoming, "left running"));
  claim(crashed, 5_000);
  const { statusId } = await new BridgeClient(
    harness.bridge.url,
    harness.bridge.token,
  ).createStatus({
    chatId: incoming.chat.id,
    replyTo: incoming.message_id,
    messageThreadId: null,
    guestQueryId: null,
    markdown: "before the crash",
    leaseSeconds: 120,
    origin: statusOrigin(jobId),
  });
  crashed.setStatusId(jobId, statusId);
  crashed.connection.query("UPDATE jobs SET lease_expires_at = 0 WHERE id = ?").run(jobId);
  crashed.close();
  await harness.start({}, 6_000);
  await until(() => (harness.bridge.statuses.get(statusId)?.finished ?? null) !== null);
  expect([...harness.bridge.statuses.keys()]).toEqual([statusId]);
});

test("a superseded router finishes its job, then idles until it is stopped", async () => {
  harness = new AgentHarness(new FakeBridge());
  let release: () => void = () => {};
  harness.script = (run, session) =>
    run.prompt.includes("fast")
      ? session.cli("silent")
      : new Promise((resolve) => {
          release = () => resolve(session.cli("silent"));
        });
  const old = await harness.start({}, 1_000);
  harness.bridge.message(group, alice, "loylex slow");
  await until(() => harness.runs.length === 1);
  await harness.start({}, 2_000);
  await until(() => harness.bridge.hellos.some((hello) => hello.generation === 2_000));
  harness.bridge.message(group, alice, "loylex fast");
  await until(() => harness.runs.length === 2);
  let ended = false;
  void old.finished.then(() => {
    ended = true;
  });
  release();
  await until(() => (harness.bridge.statuses.get("1")?.finished ?? null) !== null);
  await until(() => !existsSync(join(harness.home, "router-1000.sock")));
  await Bun.sleep(100);
  expect(ended).toBe(false);
  old.stop();
  expect(await old.finished).toBe("superseded");
});
