import { afterEach, expect, test } from "bun:test";
import type { ArchiveLag } from "../src/bridge/archive-writer.ts";
import { routerOperatorId } from "../src/shared/protocol.ts";
import { eventually, TestBridge } from "./support/bridge.ts";

let bridge: TestBridge;

afterEach(async () => {
  await bridge.stop();
});

function post(method: string, body: unknown): Promise<Response> {
  return bridge.fetch(`/v1/telegram/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function archiveLag(): Promise<ArchiveLag> {
  return ((await (await bridge.fetch("/v1/metrics")).json()) as { archive: ArchiveLag }).archive;
}

function operatorAlerts(): string[] {
  return bridge.telegram
    .callsOf("sendRichMessage")
    .filter((call) => call.params.chat_id === routerOperatorId)
    .map((call) => JSON.stringify(call.params.rich_message));
}

test("deleted messages keep their archived history and gain the deletion time", async () => {
  bridge = await new TestBridge({ timings: { archiveWindowMs: 300 } }).start();
  const messages = bridge.dreamdb.documents("messages");
  const kept = bridge.telegram.message(-100, "said before the deletion");
  bridge.telegram.push({ message: kept });
  await eventually(() => expect(messages.get(`-100:${kept.message_id}`)).toBeDefined());

  const sent = (await (
    await post("sendMessage", { chat_id: -100, text: "short-lived" })
  ).json()) as {
    result: { message_id: number };
  };
  const startedAt = Date.now();
  await post("deleteMessages", {
    chat_id: -100,
    message_ids: [kept.message_id, sent.result.message_id, 77],
  });

  await eventually(
    async () =>
      expect(await archiveLag()).toEqual({ pendingEvents: 0, lagMs: 0, failingSince: null }),
    3_000,
  );
  const deletedAt = messages.get("-100:77")?.deleted_at;
  expect(Number(deletedAt)).toBeGreaterThanOrEqual(startedAt);
  expect(messages.get("-100:77")).toEqual({
    id: "-100:77",
    chat_id: -100,
    message_id: 77,
    deleted_at: deletedAt,
  });
  for (const [id, text] of [
    [kept.message_id, "said before the deletion"],
    [sent.result.message_id, "short-lived"],
  ] as const)
    expect(messages.get(`-100:${id}`)).toMatchObject({
      text,
      message_id: id,
      deleted_at: deletedAt,
    });
  expect(
    [...bridge.dreamdb.documents("events").values()].find((event) => event.kind === "bridge"),
  ).toMatchObject({ chat_id: -100 });
});

test("a copy is archived with its source as a JSON string", async () => {
  bridge = await new TestBridge().start();
  bridge.telegram.respond("getChat", () => ({
    status: 200,
    body: { ok: true, result: { id: -200, type: "supergroup", title: "Target" } },
  }));
  bridge.telegram.respond("copyMessage", () => ({
    status: 200,
    body: { ok: true, result: { message_id: 2001 } },
  }));
  await post("copyMessage", { chat_id: -200, from_chat_id: -100, message_id: 5 });

  await eventually(() =>
    expect(bridge.dreamdb.documents("messages").get("-200:2001")).toMatchObject({
      source: "sent",
      copy_of: JSON.stringify({ chat_id: -100, message_ids: [5] }),
    }),
  );
});

test("an archive that keeps failing tells the operator once and shows its lag in metrics", async () => {
  bridge = await new TestBridge({ timings: { archiveAlertMs: 300 } }).start();
  expect(await archiveLag()).toEqual({ pendingEvents: 0, lagMs: 0, failingSince: null });
  bridge.dreamdb.rejections.set("messages", 1_000);
  bridge.telegram.push({ message: bridge.telegram.message(-100, "stuck") });

  await eventually(() => expect(operatorAlerts()).toHaveLength(1), 5_000);
  expect(operatorAlerts()[0]).toContain("rejected by the test");
  const failing = await archiveLag();
  expect(failing).toEqual({
    pendingEvents: expect.any(Number),
    lagMs: expect.any(Number),
    failingSince: expect.any(String),
  });
  expect(failing.pendingEvents).toBeGreaterThanOrEqual(1);
  expect(failing.lagMs).toBeGreaterThanOrEqual(300);
  const attempts = bridge.dreamdb.rejections.get("messages") ?? 0;
  await eventually(
    () => expect(bridge.dreamdb.rejections.get("messages")).toBeLessThan(attempts),
    5_000,
  );
  expect(operatorAlerts()).toHaveLength(1);

  bridge.dreamdb.rejections.set("messages", 0);
  await eventually(
    async () =>
      expect(await archiveLag()).toEqual({ pendingEvents: 0, lagMs: 0, failingSince: null }),
    10_000,
  );
  expect(operatorAlerts()).toHaveLength(1);
}, 20_000);
