import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { eventually, TestBridge } from "./support/bridge.ts";
import { fakeBot } from "./support/fake-telegram.ts";

let bridge: TestBridge;

afterEach(async () => {
  await bridge.stop();
});

function archiveCursor(): number {
  const database = new Database(bridge.config.databasePath, { readonly: true });
  try {
    return (
      database
        .query<{ value: number }, []>("SELECT value FROM cursors WHERE name = 'archive'")
        .get()?.value ?? 0
    );
  } finally {
    database.close();
  }
}

test("a flush window writes each collection with one upsert, with nested media and string origins", async () => {
  bridge = await new TestBridge({ timings: { archiveWindowMs: 400 } }).start();
  const { telegram } = bridge;
  const photo = telegram.message(-100, "", {
    photo: [
      { file_id: "small", file_unique_id: "s", width: 90, height: 90 },
      { file_id: "large", file_unique_id: "l", width: 900, height: 900, file_size: 5_000 },
    ],
    caption: "a photo",
    forward_origin: { type: "hidden_user", date: 1_700_000_000, sender_user_name: "Anon" },
    sender_chat: { id: -100, type: "supergroup", title: "Group" },
  });
  telegram.push({ message: photo });
  const edited = telegram.message(-100, "edited", { edit_date: 1_700_000_100 });
  telegram.push({ edited_message: edited });
  const sent = await bridge.fetch("/v1/telegram/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: 5, text: "reply" }),
  });
  const reply = (await sent.json()) as { result: { message_id: number } };

  await eventually(() => expect(bridge.dreamdb.upserts).toHaveLength(3), 3_000);
  await Bun.sleep(450);
  expect(bridge.dreamdb.upserts).toHaveLength(3);
  expect(
    Object.fromEntries(
      bridge.dreamdb.upserts.map(({ collection, ids }) => [collection, ids.sort()]),
    ),
  ).toEqual({
    messages: [
      `-100:${edited.message_id}`,
      `-100:${photo.message_id}`,
      `5:${reply.result.message_id}`,
    ].sort(),
    users: ["123", "7"],
    chats: ["-100", "5"],
  });
  const archived = bridge.dreamdb.documents("messages").get(`-100:${photo.message_id}`);
  expect(archived).toMatchObject({
    text: "a photo",
    sender_chat_id: -100,
    source: "bot_api",
    date: photo.date * 1_000,
    media: [{ kind: "photo", file_id: "large", file_unique_id: "l", file_size: 5_000 }],
  });
  expect(JSON.parse(String(archived?.forward_origin))).toEqual(photo.forward_origin);
  expect(JSON.parse(String(archived?.raw))).toEqual(photo);
  expect(bridge.dreamdb.documents("messages").get(`-100:${edited.message_id}`)).toMatchObject({
    edit_date: 1_700_000_100_000,
  });
});

test("dreamdb failures are retried without advancing the archive cursor or blocking ingest", async () => {
  bridge = await new TestBridge().start();
  bridge.dreamdb.failures = 6;
  const router = await bridge.router({ generation: 1, after: null });
  const first = bridge.telegram.message(-100, "first");
  bridge.telegram.push({ message: first });
  await eventually(() => expect(bridge.dreamdb.failures).toBe(0), 5_000);
  expect(archiveCursor()).toBe(0);
  const second = bridge.telegram.message(-100, "second");
  bridge.telegram.push({ message: second });
  await router.waitFor((event) => event.seq === 2);

  await eventually(() => expect(archiveCursor()).toBe(2), 5_000);
  expect([...bridge.dreamdb.documents("messages").keys()].sort()).toEqual(
    [`-100:${first.message_id}`, `-100:${second.message_id}`].sort(),
  );
});

test("a callback on an inaccessible message does not erase the archived message", async () => {
  bridge = await new TestBridge().start();
  const original = bridge.telegram.message(-100, "with buttons");
  bridge.telegram.push({ message: original });
  const id = `-100:${original.message_id}`;
  await eventually(() => expect(bridge.dreamdb.documents("messages").get(id)).toBeDefined());
  bridge.telegram.push({
    callback_query: {
      id: "old-button",
      from: { id: 7, is_bot: false, first_name: "User" },
      chat_instance: "instance",
      data: "x",
      message: { message_id: original.message_id, date: 0, chat: original.chat },
    },
  });
  const router = await bridge.router({ generation: 1, after: null });
  await router.waitFor((event) => event.seq === 2);
  await eventually(() => expect(archiveCursor()).toBe(2));
  expect(bridge.dreamdb.documents("messages").get(id)).toMatchObject({ text: "with buttons" });

  const button = { ...bridge.telegram.message(-100, "pick one"), from: fakeBot };
  bridge.telegram.push({
    callback_query: {
      id: "fresh-button",
      from: { id: 7, is_bot: false, first_name: "User" },
      chat_instance: "instance",
      data: "x",
      message: button,
    },
  });
  await eventually(() =>
    expect(bridge.dreamdb.documents("messages").get(`-100:${button.message_id}`)).toMatchObject({
      text: "pick one",
      source: "sent",
    }),
  );
});

test("500 pending events flush before the window ends, in chunks of 500", async () => {
  bridge = await new TestBridge({ timings: { archiveWindowMs: 10_000 } }).start();
  for (let index = 0; index < 600; index++)
    bridge.telegram.push({ message: bridge.telegram.message(-100, `burst ${index}`) });
  await eventually(
    () =>
      expect(
        bridge.dreamdb.upserts
          .filter((upsert) => upsert.collection === "messages")
          .map((upsert) => upsert.ids.length),
      ).toEqual([500, 100]),
    3_000,
  );
});

test("stopping during a failing write does not wait for the retry", async () => {
  bridge = await new TestBridge().start();
  bridge.dreamdb.latencyMs = 300;
  bridge.dreamdb.failures = 1_000;
  const router = await bridge.router({ generation: 1, after: null });
  bridge.telegram.push({ message: bridge.telegram.message(-100, "in flight") });
  await router.waitFor((event) => event.kind === "update");
  await Bun.sleep(150);
  expect(bridge.dreamdb.failures).toBe(1_000);
  const started = performance.now();
  await bridge.running?.stop();
  bridge.running = null;
  expect(performance.now() - started).toBeLessThan(450);
});

test("events archive across a restart from the durable cursor", async () => {
  bridge = await new TestBridge().start();
  bridge.dreamdb.failures = 1_000;
  const message = bridge.telegram.message(-100, "kept");
  bridge.telegram.push({ message });
  await eventually(() => expect(bridge.dreamdb.failures).toBeLessThan(1_000));
  await bridge.restart();
  bridge.dreamdb.failures = 0;
  await eventually(() =>
    expect(bridge.dreamdb.documents("messages").get(`-100:${message.message_id}`)).toMatchObject({
      text: "kept",
    }),
  );
});
