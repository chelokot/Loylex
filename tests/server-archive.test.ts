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

  await eventually(() => expect(bridge.dreamdb.upserts).toHaveLength(4), 3_000);
  await Bun.sleep(450);
  expect(bridge.dreamdb.upserts).toHaveLength(4);
  expect(
    Object.fromEntries(
      bridge.dreamdb.upserts.map(({ collection, ids }) => [collection, ids.sort()]),
    ),
  ).toEqual({
    events: ["1", "2", "3"],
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
  bridge.dreamdb.failures = 8;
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

test("a document dreamdb rejects fails the flush, so the cursor waits and the batch is retried", async () => {
  bridge = await new TestBridge({ timings: { archiveWindowMs: 100 } }).start();
  bridge.dreamdb.rejections.set("messages", 2);
  const message = bridge.telegram.message(-100, "rejected twice");
  bridge.telegram.push({ message });
  await eventually(() => expect(bridge.dreamdb.rejections.get("messages")).toBe(0), 5_000);
  expect(archiveCursor()).toBe(0);

  await eventually(() => expect(archiveCursor()).toBe(1), 5_000);
  expect(bridge.dreamdb.documents("messages").get(`-100:${message.message_id}`)).toMatchObject({
    text: "rejected twice",
  });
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

function events(): Array<Record<string, unknown>> {
  return [...bridge.dreamdb.documents("events").values()].map(({ at, raw, ...fields }) => {
    expect(at).toBeNumber();
    expect(raw).toBeString();
    return fields;
  });
}

async function telegramCall(method: string, params: unknown): Promise<{ message_id: number }> {
  const response = await bridge.fetch(`/v1/telegram/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  return ((await response.json()) as { result: { message_id: number } }).result;
}

const user = { id: 7, is_bot: false, first_name: "User" };

test("every edit is its own event while the message keeps its latest text and counts edits across flushes", async () => {
  bridge = await new TestBridge().start();
  const question = bridge.telegram.message(-100, "question");
  const original = bridge.telegram.message(-100, "first draft", { reply_to_message: question });
  const id = `-100:${original.message_id}`;
  const edited = (text: string) => ({
    edited_message: { ...original, text, edit_date: original.date + 1 },
  });
  bridge.telegram.push({ message: original });
  bridge.telegram.push(edited("second draft"));
  await eventually(() => expect(archiveCursor()).toBe(2));
  expect(bridge.dreamdb.documents("messages").get(id)).toMatchObject({
    text: "second draft",
    edit_count: 1,
  });
  const subject = {
    kind: "update",
    chat_id: -100,
    message_id: original.message_id,
    from_user_id: 7,
    reply_to_message_id: question.message_id,
  };
  expect(events()).toEqual([
    { id: "1", seq: 1, update_type: "message", text: "first draft", ...subject },
    { id: "2", seq: 2, update_type: "edited_message", text: "second draft", ...subject },
  ]);
  expect(JSON.parse(String(bridge.dreamdb.documents("events").get("1")?.raw))).toEqual({
    update_id: 1,
    message: original,
  });

  bridge.telegram.push(edited("third draft"));
  await eventually(() =>
    expect(bridge.dreamdb.documents("messages").get(id)).toMatchObject({
      text: "third draft",
      edit_count: 2,
    }),
  );

  const sent = await telegramCall("sendMessage", { chat_id: -100, text: "pick one" });
  await telegramCall("editMessageText", {
    chat_id: -100,
    message_id: sent.message_id,
    text: "picked",
  });
  const sentId = `-100:${sent.message_id}`;
  await eventually(() =>
    expect(bridge.dreamdb.documents("messages").get(sentId)).toMatchObject({
      text: "picked",
      source: "sent",
      edit_count: 1,
    }),
  );
  bridge.telegram.push({
    callback_query: {
      id: "button",
      from: user,
      chat_instance: "instance",
      data: "pick:1",
      message: {
        ...bridge.telegram.message(-100, "picked", { edit_date: 1 }),
        message_id: sent.message_id,
        from: fakeBot,
      },
    },
  });
  await eventually(() => expect(bridge.dreamdb.documents("events").size).toBe(6));
  await eventually(() => expect(archiveCursor()).toBe(6));
  expect(bridge.dreamdb.documents("messages").get(sentId)).toMatchObject({ edit_count: 1 });
  expect(bridge.dreamdb.documents("messages").get(id)).toMatchObject({ edit_count: 2 });
});

test("reactions, member changes, callbacks on inaccessible messages and bridge notices land only in events", async () => {
  bridge = await new TestBridge().start();
  const group = { id: -100, type: "supergroup" as const, title: "Group" };
  bridge.telegram.push({
    message_reaction: {
      chat: group,
      message_id: 41,
      user,
      date: 1,
      old_reaction: [],
      new_reaction: [{ type: "emoji", emoji: "👍" }],
    },
  });
  bridge.telegram.push({
    my_chat_member: {
      chat: group,
      from: user,
      date: 1,
      old_chat_member: { status: "left", user: fakeBot },
      new_chat_member: { status: "member", user: fakeBot },
    },
  });
  bridge.telegram.push({
    callback_query: {
      id: "old",
      from: user,
      chat_instance: "instance",
      data: "pick:3",
      message: { message_id: 42, date: 0, chat: group },
    },
  });
  await eventually(() => expect(archiveCursor()).toBe(3));
  const status = await bridge.fetch("/v1/status", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chatId: -100,
      replyTo: null,
      messageThreadId: null,
      markdown: "working",
      leaseSeconds: 0.2,
      origin: null,
    }),
  });
  expect(status.status).toBe(201);
  const notices = () => events().filter((event) => event.kind === "bridge");
  await eventually(() => {
    expect(notices()).toHaveLength(1);
    expect([...bridge.dreamdb.documents("messages").values()]).toMatchObject([
      { source: "sent", edit_count: 1 },
    ]);
  });
  const [statusMessage] = [...bridge.dreamdb.documents("messages").values()];
  const subject = (event: Record<string, unknown>) => ({
    kind: event.kind,
    update_type: event.update_type,
    chat_id: event.chat_id,
    message_id: event.message_id,
    from_user_id: event.from_user_id,
    text: event.text,
  });
  expect(events().map(subject)).toEqual([
    {
      kind: "update",
      update_type: "message_reaction",
      chat_id: -100,
      message_id: 41,
      from_user_id: 7,
      text: undefined,
    },
    {
      kind: "update",
      update_type: "my_chat_member",
      chat_id: -100,
      message_id: undefined,
      from_user_id: 7,
      text: undefined,
    },
    {
      kind: "update",
      update_type: "callback_query",
      chat_id: -100,
      message_id: 42,
      from_user_id: 7,
      text: "pick:3",
    },
    {
      kind: "sent",
      update_type: undefined,
      chat_id: -100,
      message_id: statusMessage?.message_id,
      from_user_id: fakeBot.id,
      text: "working",
    },
    {
      kind: "sent",
      update_type: undefined,
      chat_id: -100,
      message_id: statusMessage?.message_id,
      from_user_id: fakeBot.id,
      text: expect.stringContaining("Работа прервалась"),
    },
    {
      kind: "bridge",
      update_type: undefined,
      chat_id: -100,
      message_id: statusMessage?.message_id,
      from_user_id: undefined,
      text: undefined,
    },
  ]);
});

test("a retried flush neither duplicates nor rewrites events, and counts each edit once", async () => {
  bridge = await new TestBridge({ timings: { archiveWindowMs: 200 } }).start();
  bridge.dreamdb.failuresAfterWrite.set("messages", 1);
  const original = bridge.telegram.message(-100, "draft");
  bridge.telegram.push({ message: original });
  bridge.telegram.push({ edited_message: { ...original, text: "final", edit_date: 2 } });
  await eventually(() => expect(bridge.dreamdb.documents("events").size).toBe(2));
  const firstEvent = bridge.dreamdb.documents("events").get("1");
  if (firstEvent === undefined) throw new Error("event 1 is missing");
  firstEvent.text = "marked after the first write";

  await eventually(() => expect(archiveCursor()).toBe(2));
  const eventUpserts = bridge.dreamdb.upserts.filter(({ collection }) => collection === "events");
  expect(eventUpserts).toEqual([
    { collection: "events", ids: ["1", "2"], ifAbsent: true },
    { collection: "events", ids: ["1", "2"], ifAbsent: true },
  ]);
  expect(bridge.dreamdb.documents("events").size).toBe(2);
  expect(bridge.dreamdb.documents("events").get("1")).toMatchObject({
    text: "marked after the first write",
  });
  expect(bridge.dreamdb.documents("messages").get(`-100:${original.message_id}`)).toMatchObject({
    text: "final",
    edit_count: 1,
  });
});
