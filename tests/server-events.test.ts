import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { supersededCloseCode } from "../src/shared/protocol.ts";
import { eventually, TestBridge } from "./support/bridge.ts";

let bridge: TestBridge;

afterEach(async () => {
  await bridge.stop();
});

test("ingested updates stream in order, and a reconnect resumes after the last ack", async () => {
  bridge = await new TestBridge().start();
  const first = bridge.telegram.push({ message: bridge.telegram.message(-100, "first") });
  const router = await bridge.router({ generation: 1, after: null });
  const delivered = await router.waitFor((event) => event.kind === "update");
  expect(delivered).toMatchObject({ seq: 1, kind: "update", replayed: false, payload: first });
  router.ack(delivered.seq);

  const second = bridge.telegram.push({ message: bridge.telegram.message(-100, "second") });
  await router.waitFor((event) => event.seq === 2);
  router.close();
  await router.closed;

  const resumed = await bridge.router({ generation: 1, after: null });
  const replay = await resumed.waitFor((event) => event.kind === "update");
  expect(replay).toMatchObject({ seq: 2, payload: second });
  expect(resumed.events.map((event) => event.seq)).toEqual([2]);

  const explicit = await bridge.router({ generation: 1, after: 0 });
  await explicit.waitFor((event) => event.seq === 2);
  expect(explicit.events.map((event) => event.seq)).toEqual([1, 2]);
});

test("only the highest generation receives events and older ones are closed with 4001", async () => {
  bridge = await new TestBridge().start();
  const blue = await bridge.router({ generation: 2, after: null });
  const stale = await bridge.router({ generation: 1, after: null });
  expect((await stale.closed).code).toBe(supersededCloseCode);

  const green = await bridge.router({ generation: 3, after: null });
  expect((await blue.closed).code).toBe(supersededCloseCode);
  bridge.telegram.push({ message: bridge.telegram.message(-100, "after rollover") });
  await green.waitFor((event) => event.kind === "update");

  const reconnected = await bridge.router({ generation: 3, after: null });
  expect((await green.closed).code).toBe(supersededCloseCode);
  await reconnected.waitFor((event) => event.kind === "update");
});

test("events older than the replay threshold at delivery are flagged as replayed", async () => {
  bridge = await new TestBridge({ timings: { replayedAfterMs: 50 } }).start();
  bridge.telegram.push({ message: bridge.telegram.message(-100, "old") });
  await eventually(() => expect(bridge.telegram.offsets).toContain(2));
  await Bun.sleep(80);
  const router = await bridge.router({ generation: 1, after: null });
  expect(await router.waitFor((event) => event.seq === 1)).toMatchObject({ replayed: true });
  bridge.telegram.push({ message: bridge.telegram.message(-100, "fresh") });
  expect(await router.waitFor((event) => event.seq === 2)).toMatchObject({ replayed: false });
});

test("the Telegram offset never advances before the batch is committed", async () => {
  bridge = await new TestBridge().start();
  const external = new Database(bridge.config.databasePath);
  external.exec(
    "CREATE TRIGGER fail_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const update = bridge.telegram.push({ message: bridge.telegram.message(-100, "durable") });
  await eventually(() => expect(bridge.telegram.offsets.length).toBeGreaterThanOrEqual(3), 5_000);
  expect(new Set(bridge.telegram.offsets)).toEqual(new Set([0]));

  external.exec("DROP TRIGGER fail_events");
  external.close();
  const router = await bridge.router({ generation: 1, after: null });
  expect(await router.waitFor((event) => event.kind === "update", 5_000)).toMatchObject({
    payload: update,
  });
  await eventually(() => expect(bridge.telegram.offsets.at(-1)).toBe(update.update_id + 1));

  await bridge.restart();
  const before = bridge.telegram.offsets.length;
  await eventually(() => expect(bridge.telegram.offsets.length).toBeGreaterThan(before));
  expect(bridge.telegram.offsets[before]).toBe(update.update_id + 1);
  const afterRestart = await bridge.router({ generation: 2, after: 0 });
  await afterRestart.waitFor((event) => event.seq === 1);
  await Bun.sleep(50);
  expect(afterRestart.events.filter((event) => event.kind === "update")).toHaveLength(1);
});
