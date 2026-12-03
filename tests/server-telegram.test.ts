import { afterEach, beforeEach, expect, test } from "bun:test";
import { BotApi } from "../src/bridge/bot-api.ts";
import { Metrics } from "../src/bridge/metrics.ts";
import { type BridgeEvent, originHeader } from "../src/shared/protocol.ts";
import { eventually, type RouterClient, TestBridge } from "./support/bridge.ts";
import { fakeBot, fakeBotToken } from "./support/fake-telegram.ts";

let bridge: TestBridge;
let router: RouterClient;

beforeEach(async () => {
  bridge = await new TestBridge().start();
  router = await bridge.router({ generation: 1, after: null });
});

afterEach(async () => {
  await bridge.stop();
});

function post(method: string, body: unknown, headers: Record<string, string> = {}) {
  return bridge.fetch(`/v1/telegram/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const sent = (event: BridgeEvent) => event.kind === "sent";

test("bridge-only methods are refused in any letter case without reaching Telegram", async () => {
  for (const method of [
    "getUpdates",
    "GETUPDATES",
    "setWebhook",
    "deleteWebhook",
    "logOut",
    "close",
  ]) {
    const response = await post(method, {});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ ok: false, error_code: 403 });
  }
  expect(bridge.telegram.calls.map((call) => call.method)).toEqual(["deleteWebhook"]);
  expect((await fetch(`${bridge.url}/v1/telegram/sendMessage`, { method: "POST" })).status).toBe(
    401,
  );
});

test("a JSON call returns Telegram's body unchanged and archives the sent message", async () => {
  const response = await post("sendMessage", { chat_id: -100, text: "hello" });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { ok: true; result: { message_id: number } };
  expect(body).toMatchObject({ ok: true, result: { chat: { id: -100 }, text: "hello" } });
  expect(bridge.telegram.callsOf("sendMessage")[0]?.params).toEqual({
    chat_id: -100,
    text: "hello",
  });

  expect(await router.waitFor(sent)).toMatchObject({
    kind: "sent",
    payload: body.result,
    origin: null,
  });
  await eventually(() =>
    expect(
      bridge.dreamdb.documents("messages").get(`-100:${body.result.message_id}`),
    ).toMatchObject({
      source: "sent",
      text: "hello",
      from_user_id: 123,
    }),
  );
});

test("the sent event carries the origin the caller named", async () => {
  const response = await post(
    "sendMessage",
    { chat_id: -100, text: "attributed" },
    { [originHeader]: "job:42" },
  );
  const body = (await response.json()) as { result: { message_id: number } };
  expect(
    await router.waitFor(
      (event) => event.kind === "sent" && event.payload.message_id === body.result.message_id,
    ),
  ).toMatchObject({ origin: "job:42" });
});

test("Telegram errors pass through with their status and emit nothing", async () => {
  bridge.telegram.respond("sendMessage", () => ({
    status: 400,
    body: { ok: false, error_code: 400, description: "Bad Request: chat not found" },
  }));
  const response = await post("sendMessage", { chat_id: 5, text: "x" });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    ok: false,
    error_code: 400,
    description: "Bad Request: chat not found",
  });
  const edit = await post("editMessageText", { inline_message_id: "inline", text: "x" });
  expect(await edit.json()).toEqual({ ok: true, result: true });
  await Bun.sleep(50);
  expect(router.events.filter(sent)).toHaveLength(0);
});

test("deletions through the passthrough are logged with the numeric chat id", async () => {
  bridge.telegram.respond("getChat", () => ({
    status: 200,
    body: { ok: true, result: { id: -100, type: "supergroup", title: "Group" } },
  }));
  await post("deleteMessage", { chat_id: -100, message_id: 5 });
  await post("deleteMessages", { chat_id: "@group", message_ids: [6, 7] });
  await eventually(() =>
    expect(
      router.events.flatMap((event) => (event.kind === "bridge" ? [event.payload] : [])),
    ).toEqual([
      { notice: "deleted", chatId: -100, messageIds: [5] },
      { notice: "deleted", chatId: -100, messageIds: [6, 7] },
    ]),
  );
});

test("copies and forwards are logged as the messages Telegram created, sourced from the log", async () => {
  const ok = (result: unknown) => () => ({ status: 200, body: { ok: true, result } });
  bridge.telegram.respond(
    "getChat",
    ok({ id: -200, type: "supergroup", title: "Target", description: "not a Chat field" }),
  );
  bridge.telegram.respond("copyMessage", ok({ message_id: 2001 }));
  bridge.telegram.respond("forwardMessages", ok([{ message_id: 2002 }, { message_id: 2003 }]));
  bridge.telegram.respond("copyMessages", ok([{ message_id: 2004 }]));
  const sizes = [{ file_id: "photo-file", file_unique_id: "photo-unique", width: 1, height: 1 }];
  const { text: _, ...photo } = bridge.telegram.message(-100, "", {
    photo: sizes,
    caption: "old caption",
    caption_entities: [{ type: "bold", offset: 0, length: 3 }],
  });
  const text = bridge.telegram.message(-100, "hello");
  bridge.telegram.push({ message: photo });
  bridge.telegram.push({ message: text });
  bridge.telegram.push({
    edited_message: { ...text, text: "hello, edited", edit_date: text.date },
  });
  await router.waitFor(
    (event) => event.kind === "update" && event.payload.edited_message !== undefined,
  );
  const target = { id: -200, type: "supergroup" as const, title: "Target" };
  const keyboard = { inline_keyboard: [[{ text: "open", url: "https://example.com" }]] };

  await post(
    "copyMessage",
    {
      chat_id: -200,
      from_chat_id: -100,
      message_id: photo.message_id,
      caption: "new caption",
      reply_markup: keyboard,
    },
    { [originHeader]: "job:9" },
  );
  await post("forwardMessages", {
    chat_id: -200,
    message_thread_id: 9,
    from_chat_id: -100,
    message_ids: [text.message_id, 999],
  });
  await post("copyMessages", {
    chat_id: -200,
    from_chat_id: -100,
    message_ids: [photo.message_id, text.message_id],
  });

  await eventually(() => expect(router.events.filter(sent)).toHaveLength(4));
  const [copy, forward, unknown, unpaired] = router.events.flatMap((event) =>
    event.kind === "sent" ? [event] : [],
  );
  expect(copy).toMatchObject({ origin: "job:9" });
  expect(copy?.payload).toEqual({
    message_id: 2001,
    date: expect.any(Number),
    chat: target,
    from: fakeBot,
    photo: sizes,
    caption: "new caption",
    reply_markup: keyboard,
    copy_of: { chat_id: -100, message_ids: [photo.message_id] },
  });
  expect(forward?.payload).toEqual({
    message_id: 2002,
    message_thread_id: 9,
    date: expect.any(Number),
    chat: target,
    from: fakeBot,
    text: "hello, edited",
    forward_origin: {
      type: "user",
      date: text.date,
      sender_user: { id: 7, is_bot: false, first_name: "User" },
    },
    copy_of: { chat_id: -100, message_ids: [text.message_id] },
  });
  expect(unknown?.payload).toEqual({
    message_id: 2003,
    message_thread_id: 9,
    date: expect.any(Number),
    chat: target,
    from: fakeBot,
    copy_of: { chat_id: -100, message_ids: [999] },
  });
  expect(unpaired?.payload).toEqual({
    message_id: 2004,
    date: expect.any(Number),
    chat: target,
    from: fakeBot,
    copy_of: { chat_id: -100, message_ids: [photo.message_id, text.message_id] },
  });
  await eventually(() =>
    expect(bridge.dreamdb.documents("messages").get("-200:2002")).toMatchObject({
      source: "sent",
      text: "hello, edited",
      from_user_id: fakeBot.id,
    }),
  );
});

test("a copy to a chat Telegram does not know fails with Telegram's own error", async () => {
  const notFound = { ok: false, error_code: 400, description: "Bad Request: chat not found" };
  bridge.telegram.respond("getChat", () => ({ status: 400, body: notFound }));
  const response = await post("copyMessage", {
    chat_id: "@missing",
    from_chat_id: -100,
    message_id: 1,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual(notFound);
  expect(bridge.telegram.callsOf("copyMessage")).toHaveLength(0);
});

test("429 is retried after retry_after up to three times", async () => {
  bridge.telegram.rateLimit("sendMessage", 3, 0);
  expect((await post("sendMessage", { chat_id: -100, text: "eventually" })).status).toBe(200);
  expect(bridge.telegram.callsOf("sendMessage")).toHaveLength(4);

  bridge.telegram.rateLimit("sendMessage", 4, 0);
  const limited = await post("sendMessage", { chat_id: -100, text: "never" });
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ parameters: { retry_after: 0 } });
  expect(bridge.telegram.callsOf("sendMessage")).toHaveLength(8);
});

test("a 429 whose waits would pass the cap returns to the caller at once with retry_after", async () => {
  bridge.telegram.rateLimit("sendMessage", 1, 31);
  const started = performance.now();
  const limited = await post("sendMessage", { chat_id: -100, text: "later" });
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ parameters: { retry_after: 31 } });
  expect(performance.now() - started).toBeLessThan(5_000);

  const telegram = new BotApi(fakeBotToken, bridge.telegram.url, new Metrics(), 1_500);
  bridge.telegram.rateLimit("sendMessage", 3, 1);
  const reply = await telegram.forward("sendMessage", { chat_id: -100, text: "capped" });
  expect(reply.status).toBe(429);
  expect(bridge.telegram.callsOf("sendMessage")).toHaveLength(3);
});

test("a Telegram answer that arrives after the caller gave up is still logged", async () => {
  bridge.telegram.respond("sendMessage", async (call) => {
    await Bun.sleep(300);
    return {
      status: 200,
      body: { ok: true, result: bridge.telegram.message(-100, String(call.params.text)) },
    };
  });
  const abandoned = bridge.fetch("/v1/telegram/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: -100, text: "slow" }),
    signal: AbortSignal.timeout(50),
  });
  await expect(abandoned).rejects.toThrow();
  expect(
    await router.waitFor((event) => event.kind === "sent" && event.payload.text === "slow"),
  ).toBeDefined();
});

test("multipart calls forward params and named files, and every returned message is archived", async () => {
  const document = new FormData();
  document.set(
    "params",
    JSON.stringify({ chat_id: -100, caption: "report", reply_parameters: { message_id: 3 } }),
  );
  document.set("document", new File(["pdf bytes"], "report.pdf"));
  const response = await bridge.fetch("/v1/telegram/sendDocument", {
    method: "POST",
    body: document,
  });
  expect(response.status).toBe(200);
  expect(bridge.telegram.callsOf("sendDocument")[0]).toEqual({
    method: "sendDocument",
    params: { chat_id: "-100", caption: "report", reply_parameters: '{"message_id":3}' },
    files: { document: { name: "report.pdf", size: 9 } },
  });

  const album = new FormData();
  album.set("params", JSON.stringify({ chat_id: -100, media: [] }));
  album.set("file0", new File(["a"], "a.png"));
  album.set("file1", new File(["b"], "b.png"));
  await bridge.fetch("/v1/telegram/sendMediaGroup", { method: "POST", body: album });
  await eventually(() => expect(router.events.filter(sent)).toHaveLength(3));
  await eventually(() =>
    expect(
      [...bridge.dreamdb.documents("messages").values()].find(
        (message) => message.text === "report",
      ),
    ).toMatchObject({
      media: [{ kind: "document", file_id: "document-file", file_name: "report.pdf" }],
    }),
  );

  const invalid = new FormData();
  invalid.set("document", new File(["x"], "x.txt"));
  expect(
    (await bridge.fetch("/v1/telegram/sendDocument", { method: "POST", body: invalid })).status,
  ).toBe(400);
  const duplicate = new FormData();
  duplicate.set("params", JSON.stringify({ chat_id: -100, document: "x" }));
  duplicate.set("document", new File(["x"], "x.txt"));
  expect(
    (await bridge.fetch("/v1/telegram/sendDocument", { method: "POST", body: duplicate })).status,
  ).toBe(400);
});

test("media downloads go through getFile with the bot token", async () => {
  bridge.telegram.files.set("files/photo-1", "image bytes");
  const response = await bridge.fetch("/v1/media?file_id=photo-1");
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("image bytes");
  expect(bridge.telegram.callsOf("getFile")[0]?.params).toEqual({ file_id: "photo-1" });
});

test("metrics summarize routes, Bot API calls, event lag and dreamdb writes since start", async () => {
  bridge.telegram.respond("sendMessage", () => ({
    status: 400,
    body: { ok: false, error_code: 400, description: "Bad Request" },
  }));
  await post("sendMessage", { chat_id: -100, text: "refused" });
  await post("sendPoll", { chat_id: -100, question: "?" });
  bridge.telegram.push({ message: bridge.telegram.message(-100, "lag") });
  await router.waitFor((event) => event.kind === "update");
  await eventually(() => expect(bridge.dreamdb.upserts.length).toBeGreaterThan(0));

  const metrics = (await (await bridge.fetch("/v1/metrics")).json()) as {
    since: string;
    groups: Record<string, Record<string, { count: number; errors: number; p99: number }>>;
    slowest: Array<{ group: string; name: string }>;
  };
  expect(metrics.groups.route?.["POST /v1/telegram/:method"]).toMatchObject({
    count: 2,
    errors: 0,
  });
  expect(metrics.groups.telegram?.sendMessage).toMatchObject({ count: 1 });
  expect(metrics.groups.telegram?.sendPoll).toMatchObject({ count: 1 });
  expect(metrics.groups.ingest?.getUpdates?.count).toBeGreaterThan(0);
  expect(metrics.groups.event_lag?.update).toMatchObject({ count: 1 });
  expect(metrics.groups.dreamdb?.["upsert messages"]).toMatchObject({ errors: 0 });
  expect(metrics.slowest.map((slow) => slow.group)).not.toContain("ingest");
  expect(Date.parse(metrics.since)).toBeLessThanOrEqual(Date.now());
});
