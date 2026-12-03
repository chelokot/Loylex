import { afterEach, expect, test } from "bun:test";
import type { BridgeEvent, StatusCreated } from "../src/shared/protocol.ts";
import { eventually, TestBridge } from "./support/bridge.ts";
import type { RecordedCall } from "./support/fake-telegram.ts";

let bridge: TestBridge;

afterEach(async () => {
  await bridge.stop();
});

function send(method: "POST" | "PATCH" | "DELETE", path: string, body: unknown) {
  return bridge.fetch(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function createStatus(chatId: number, leaseSeconds = 30): Promise<StatusCreated> {
  const response = await send("POST", "/v1/status", {
    chatId,
    replyTo: 5,
    messageThreadId: null,
    markdown: "working",
    leaseSeconds,
    origin: "job:7",
  });
  expect(response.status).toBe(201);
  return (await response.json()) as StatusCreated;
}

const markdownOf = (call: RecordedCall) =>
  (call.params.rich_message as { markdown: string }).markdown;

test("a group status is one message whose edits are coalesced and which keeps a final version", async () => {
  bridge = await new TestBridge().start();
  const router = await bridge.router({ generation: 1, after: null });
  const { statusId } = await createStatus(-100);
  const [sent] = await eventually(() => {
    const calls = bridge.telegram.callsOf("sendRichMessage");
    expect(calls).toHaveLength(1);
    return calls;
  });
  expect(sent?.params).toMatchObject({
    chat_id: -100,
    reply_parameters: { message_id: 5, allow_sending_without_reply: true },
    rich_message: { markdown: "working", skip_entity_detection: true },
  });
  const { payload, origin } = (await router.waitFor((event) => event.kind === "sent")) as Extract<
    BridgeEvent,
    { kind: "sent" }
  >;
  expect(origin).toBe("job:7");

  for (const step of ["step 1", "step 2", "step 3"])
    expect((await send("PATCH", `/v1/status/${statusId}`, { markdown: step })).status).toBe(200);
  await eventually(() =>
    expect(bridge.telegram.callsOf("editMessageText").map(markdownOf).at(-1)).toBe("step 3"),
  );
  expect(bridge.telegram.callsOf("editMessageText").length).toBeLessThan(3);
  expect(
    bridge.telegram
      .callsOf("editMessageText")
      .every((call) => call.params.message_id === payload.message_id),
  ).toBe(true);

  const finished = await send("DELETE", `/v1/status/${statusId}`, { keep: true, markdown: "done" });
  expect(await finished.json()).toEqual({ messageId: payload.message_id });
  expect(markdownOf(bridge.telegram.callsOf("editMessageText").at(-1) as RecordedCall)).toBe(
    "done",
  );
  expect(
    await router.waitFor((event) => event.kind === "sent" && event.payload.text === "done"),
  ).toMatchObject({ origin: "job:7" });
  expect((await send("PATCH", `/v1/status/${statusId}`, { markdown: "late" })).status).toBe(404);
  expect((await send("DELETE", `/v1/status/${statusId}`, { keep: false })).status).toBe(404);
});

test("deleting a group status removes its message and logs the deletion", async () => {
  bridge = await new TestBridge().start();
  const router = await bridge.router({ generation: 1, after: null });
  const { statusId } = await createStatus(-100);
  const sent = await router.waitFor((event) => event.kind === "sent");
  expect(await (await send("DELETE", `/v1/status/${statusId}`, { keep: false })).json()).toEqual({
    messageId: null,
  });
  expect(bridge.telegram.callsOf("deleteMessage")).toHaveLength(1);
  expect((await router.waitFor((event) => event.kind === "bridge")).payload).toEqual({
    notice: "deleted",
    chatId: -100,
    messageIds: [sent.kind === "sent" ? sent.payload.message_id : -1],
  });
});

test("the archive shows the latest status text even when the final edit changes nothing", async () => {
  bridge = await new TestBridge().start();
  const shown = new Map<number, string>();
  bridge.telegram.respond("editMessageText", (call) => {
    const messageId = Number(call.params.message_id);
    if (shown.get(messageId) === markdownOf(call))
      return {
        status: 400,
        body: { ok: false, error_code: 400, description: "Bad Request: message is not modified" },
      };
    shown.set(messageId, markdownOf(call));
    return {
      status: 200,
      body: {
        ok: true,
        result: {
          ...bridge.telegram.message(-100, markdownOf(call)),
          message_id: messageId,
          edit_date: Math.floor(Date.now() / 1_000),
        },
      },
    };
  });
  const { statusId } = await createStatus(-100);
  await eventually(() => expect(bridge.telegram.callsOf("sendRichMessage")).toHaveLength(1));
  await send("PATCH", `/v1/status/${statusId}`, { markdown: "B" });
  await eventually(() => expect(bridge.telegram.callsOf("editMessageText")).toHaveLength(1));
  const finished = await send("DELETE", `/v1/status/${statusId}`, { keep: true, markdown: "B" });
  const { messageId } = (await finished.json()) as { messageId: number };
  expect(bridge.telegram.callsOf("editMessageText")).toHaveLength(2);
  await eventually(() =>
    expect(bridge.dreamdb.documents("messages").get(`-100:${messageId}`)).toMatchObject({
      text: "B",
      edit_count: 1,
    }),
  );
});

test("a finish that Telegram fails stays retryable and is still swept by the lease", async () => {
  bridge = await new TestBridge().start();
  let telegramDown = true;
  const outage = { status: 500, body: { ok: false, error_code: 500, description: "Internal" } };
  bridge.telegram.respond("deleteMessage", () =>
    telegramDown ? outage : { status: 200, body: { ok: true, result: true } },
  );
  bridge.telegram.respond("editMessageText", (call) =>
    telegramDown
      ? outage
      : {
          status: 200,
          body: {
            ok: true,
            result: {
              ...bridge.telegram.message(-100, markdownOf(call)),
              message_id: Number(call.params.message_id),
              edit_date: Math.floor(Date.now() / 1_000),
            },
          },
        },
  );
  const { statusId: kept } = await createStatus(-100);
  const { statusId: dropped } = await createStatus(-100);
  const { statusId: abandoned } = await createStatus(-100, 1);
  await eventually(() => expect(bridge.telegram.callsOf("sendRichMessage")).toHaveLength(3));

  const finishKept = () => send("DELETE", `/v1/status/${kept}`, { keep: true, markdown: "done" });
  const finishDropped = () => send("DELETE", `/v1/status/${dropped}`, { keep: false });
  expect((await finishKept()).status).toBe(502);
  expect((await finishDropped()).status).toBe(502);
  expect((await send("DELETE", `/v1/status/${abandoned}`, { keep: false })).status).toBe(502);

  telegramDown = false;
  expect((await finishKept()).status).toBe(200);
  expect(markdownOf(bridge.telegram.callsOf("editMessageText").at(-1) as RecordedCall)).toBe(
    "done",
  );
  expect((await finishDropped()).status).toBe(200);
  const router = await bridge.router({ generation: 1, after: null });
  expect(
    await router.waitFor(
      (event) => event.kind === "bridge" && event.payload.notice === "status_expired",
    ),
  ).toMatchObject({ payload: { statusId: abandoned, chatId: -100 } });
});

test("a private status streams a stoppable draft and leaves either a final message or nothing", async () => {
  bridge = await new TestBridge().start();
  const { statusId: kept } = await createStatus(5);
  await eventually(() =>
    expect(bridge.telegram.callsOf("sendRichMessageDraft")[0]?.params).toEqual({
      chat_id: 5,
      draft_id: Number(kept),
      rich_message: { markdown: "working", skip_entity_detection: true },
      can_stop: true,
    }),
  );
  const final = await send("DELETE", `/v1/status/${kept}`, { keep: true, markdown: "answer" });
  expect(await final.json()).toMatchObject({ messageId: expect.any(Number) });
  expect(bridge.telegram.callsOf("sendRichMessage").map(markdownOf)).toEqual(["answer"]);

  const { statusId: dropped } = await createStatus(5);
  await eventually(() => expect(bridge.telegram.callsOf("sendRichMessageDraft")).toHaveLength(2));
  await send("DELETE", `/v1/status/${dropped}`, { keep: false });
  expect(bridge.telegram.callsOf("sendRichMessage")).toHaveLength(1);
  expect(bridge.telegram.callsOf("deleteMessage")).toHaveLength(0);
});

test("an expired lease leaves a failure notice and emits status_expired", async () => {
  bridge = await new TestBridge().start();
  const router = await bridge.router({ generation: 1, after: null });
  const { statusId } = await createStatus(-100, 0.4);
  const sent = await router.waitFor((event) => event.kind === "sent");
  const expired = await router.waitFor((event) => event.kind === "bridge");
  expect(expired.payload).toEqual({
    notice: "status_expired",
    statusId,
    chatId: -100,
    messageId: sent.kind === "sent" ? sent.payload.message_id : -1,
  });
  expect(markdownOf(bridge.telegram.callsOf("editMessageText").at(-1) as RecordedCall)).toContain(
    "Работа прервалась",
  );
  expect((await send("PATCH", `/v1/status/${statusId}`, { leaseSeconds: 30 })).status).toBe(404);
});

test("a renewed lease keeps the status alive", async () => {
  bridge = await new TestBridge().start();
  const { statusId } = await createStatus(-100, 0.4);
  for (let renewal = 0; renewal < 4; renewal++) {
    await Bun.sleep(200);
    expect((await send("PATCH", `/v1/status/${statusId}`, { leaseSeconds: 0.4 })).status).toBe(200);
  }
  expect(bridge.telegram.callsOf("editMessageText")).toHaveLength(0);
});

test("statuses survive a bridge restart, including edits not yet shown", async () => {
  bridge = await new TestBridge({ timings: { statusEditIntervalMs: 400 } }).start();
  const { statusId } = await createStatus(-100);
  const first = await eventually(() => {
    const [call] = bridge.telegram.callsOf("sendRichMessage");
    expect(call).toBeDefined();
    return call as RecordedCall;
  });
  await send("PATCH", `/v1/status/${statusId}`, { markdown: "before restart" });
  await bridge.restart();
  await eventually(() =>
    expect(bridge.telegram.callsOf("editMessageText").map(markdownOf)).toEqual(["before restart"]),
  );
  const finished = await send("DELETE", `/v1/status/${statusId}`, { keep: true, markdown: "done" });
  expect(finished.status).toBe(200);
  expect(bridge.telegram.callsOf("sendRichMessage")).toEqual([first]);
});
