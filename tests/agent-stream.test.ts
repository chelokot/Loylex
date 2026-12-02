import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TelegramChat, TelegramUser } from "../src/shared/types.ts";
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
