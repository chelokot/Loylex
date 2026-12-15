import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stopResultMessage } from "../src/agent/economy/economy-presentation.ts";
import { missingReplyNotice } from "../src/agent/session/runner.ts";
import type {
  AgentEvent,
  TelegramChat,
  TelegramMessage,
  TelegramUser,
} from "../src/shared/types.ts";
import { until } from "./support/agent-harness.ts";
import { eventually } from "./support/bridge.ts";
import { richDetails, workAction } from "./support/rich-markdown.ts";
import { archived, archivedMessage, richTexts, type Stack, startStack } from "./support/stack.ts";

const group: TelegramChat = { id: -100900, type: "supergroup", title: "Group" };
const alice: TelegramUser = { id: 11, is_bot: false, first_name: "Alice" };
const bob: TelegramUser = { id: 12, is_bot: false, first_name: "Bob" };
let stack: Stack;

afterEach(async () => {
  await stack.stop();
});

function groupMessage(from: TelegramUser, text: string, extra = {}) {
  return stack.bridge.telegram.message(group.id, text, { chat: group, from, ...extra });
}

function trigger(text: string): TelegramMessage {
  const message = groupMessage(alice, text);
  stack.bridge.telegram.push({ message });
  return message;
}

test("a group trigger runs a session whose reply is archived, and a reply continues its thread with only the delta", async () => {
  stack = await startStack();
  stack.script = (_run, session) =>
    session.cli("send", String(group.id), `ответ ${stack.runs.length}`);
  await stack.start();
  const request = trigger("loylex привет");

  const answer = await archivedMessage(
    stack,
    (document) => document.text === "ответ 1" && document.source === "sent",
  );
  expect(answer.chat.id).toBe(group.id);
  await eventually(() =>
    expect(
      archived(stack, "events").filter(
        (event) => event.kind === "sent" && event.text === "ответ 1",
      ),
    ).toHaveLength(1),
  );
  expect(
    archived(stack, "events").some(
      (event) => event.kind === "update" && event.message_id === request.message_id,
    ),
  ).toBe(true);

  stack.bridge.telegram.push({ message: groupMessage(bob, "фоновое сообщение") });
  stack.bridge.telegram.push({
    message: groupMessage(alice, "а дальше?", { reply_to_message: answer }),
  });
  await eventually(() => expect(richTexts(stack, group.id)).toContain("ответ 2"), 10_000);
  const [first, second] = stack.runs;
  expect(first?.prompt).toContain("привет");
  expect(second?.resumeThreadId).toBe("thread-1");
  expect(second?.prompt).toContain("фоновое сообщение");
  expect(second?.prompt).toContain("а дальше?");
  for (const seen of ["привет", "ответ 1"]) expect(second?.prompt).not.toContain(seen);

  const state = new Database(stack.config.stateDatabasePath, { readonly: true });
  try {
    await eventually(() =>
      expect(
        state.query("SELECT count(*) AS count FROM outbound_messages WHERE job_id = 1").get(),
      ).toEqual({ count: 2 }),
    );
    expect(
      state.query("SELECT text FROM session_log WHERE job_id = 1 AND kind = 'sent'").all(),
    ).toEqual([{ text: "ответ 1" }]);
  } finally {
    state.close();
  }
});

test("an edit of the trigger steers the turn and a /stop reply to its group status cancels it", async () => {
  stack = await startStack();
  const steered: string[] = [];
  let aborted = false;
  stack.script = (run, session) =>
    new Promise((_resolve, reject) => {
      run.onReady({ threadId: session.threadId, send: async (text) => void steered.push(text) });
      run.signal.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("cancelled"));
      });
    });
  await stack.start();
  const request = trigger("loylex долгая работа");
  await until(() => stack.runs.length === 1);

  stack.bridge.telegram.push({
    edited_message: { ...request, text: "loylex начни заново", edit_date: request.date + 1 },
  });
  await until(() => steered.length === 1);
  expect(steered[0]).toContain("начни заново");

  const status = await archivedMessage(
    stack,
    (document) => document.chat_id === group.id && document.source === "sent",
  );
  stack.bridge.telegram.push({
    message: groupMessage(alice, "/stop", { reply_to_message: status }),
  });
  await until(() => aborted);
  await eventually(() => expect(richTexts(stack, group.id)).toContain(stopResultMessage(1)));
  expect(stack.runs).toHaveLength(1);
  expect(richTexts(stack, group.id).some((text) => text.includes(missingReplyNotice))).toBe(false);
});

test("/tasks buttons stop a running task and resume it from the same list", async () => {
  stack = await startStack();
  let aborted = false;
  stack.script = (run, session) =>
    stack.runs.length === 1
      ? new Promise((_resolve, reject) => {
          run.onReady({ threadId: session.threadId, send: async () => {} });
          run.signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("cancelled"));
          });
        })
      : session.cli("send", String(group.id), "продолжил");
  await stack.start();
  const request = trigger("loylex долгая работа");
  await until(() => stack.runs.length === 1);

  stack.bridge.telegram.push({ message: groupMessage(alice, "/tasks") });
  const list = await archivedMessage(
    stack,
    (document) => document.source === "sent" && String(document.text).startsWith("**Задачи**"),
  );
  const press = (label: string) => {
    const markdown = [
      ...stack.bridge.telegram.callsOf("sendRichMessage"),
      ...stack.bridge.telegram.callsOf("editMessageText"),
    ]
      .map((call) => (call.params.rich_message as { markdown: string }).markdown)
      .findLast((text) => text.startsWith("**Задачи**"));
    const data = markdown?.match(new RegExp(`data="([^"]+)">${label}<`))?.[1];
    expect(data).toBeDefined();
    stack.bridge.telegram.push({
      callback_query: { id: label, chat_instance: "group", from: bob, message: list, data },
    });
  };

  press("Остановить");
  await until(() => aborted);
  await eventually(() =>
    expect(
      stack.bridge.telegram
        .callsOf("editMessageText")
        .map((call) => (call.params.rich_message as { markdown: string }).markdown)
        .at(-1),
    ).toContain('data="tasks:r:'),
  );

  press("Продолжить");
  await eventually(() => expect(richTexts(stack, group.id)).toContain("продолжил"), 10_000);
  expect(stack.runs[1]?.resumeThreadId).toBe("thread-1");
  const state = new Database(stack.config.stateDatabasePath, { readonly: true });
  try {
    expect(state.query("SELECT message_id, user_id FROM jobs WHERE id = 2").get()).toEqual({
      message_id: request.message_id,
      user_id: bob.id,
    });
  } finally {
    state.close();
  }
  expect(
    stack.bridge.telegram.callsOf("answerCallbackQuery").map((call) => call.params.text),
  ).toEqual(["Остановил", "Продолжаю"]);
});

test("trigger commands change which names start a session in every chat", async () => {
  stack = await startStack();
  stack.script = (_run, session) => session.cli("send", String(group.id), "ответ");
  await stack.start();
  const command = (text: string) =>
    stack.bridge.telegram.push({ message: groupMessage(bob, text) });

  command("/add_trigger Лейло");
  await eventually(() => expect(richTexts(stack, group.id).at(-1)).toStartWith("Добавил `лейло`."));
  expect(richTexts(stack, group.id).at(-1)).toContain("`лейло`, `лейлодекс`");
  trigger("Лейло, привет");
  await eventually(() => expect(richTexts(stack, group.id).at(-1)).toBe("ответ"));
  expect(stack.runs).toHaveLength(1);

  command("/remove_trigger лейло");
  await eventually(() => expect(richTexts(stack, group.id).at(-1)).toStartWith("Убрал `лейло`."));
  command("/triggers");
  await eventually(() => expect(richTexts(stack, group.id).at(-1)).toStartWith("Триггеры: "));
  expect(richTexts(stack, group.id).at(-1)).not.toContain("`лейло`");
  trigger("лейло, ещё раз");
  command("/remove_trigger лейло");
  await eventually(() =>
    expect(richTexts(stack, group.id).at(-1)).toStartWith("`лейло` нет среди триггеров."),
  );
  expect(stack.runs).toHaveLength(1);
});

test("with progress turned on, a group status lists only concrete actions, literally and in one shape, from its first render to its final one", async () => {
  stack = await startStack();
  const steps = [
    [
      "sed -n 1,200p /workspace/Loylex/skills/telegram/SKILL.md | head -40",
      "Команда завершена",
      "Read",
      "/workspace/Loylex/skills/telegram/SKILL.md",
    ],
    [
      "cd ~; C=-1001756869879; grep -rn '*27* #tag [$C] /start' ~/laylo && echo ok",
      "Команда завершилась с ошибкой",
      "Searched files for",
      "*27* #tag [$C] /start",
    ],
    [
      "cat > ~/laylo_reply.md <<'EOF'\nЛейло *27* #tag /start\nEOF",
      "Команда завершена с кодом 0",
      "Wrote",
      "~/laylo_reply.md",
    ],
  ] as const;
  const events: AgentEvent[] = steps.flatMap(([command, outcome]) => [
    { kind: "commentary", text: "Сначала проверю **архив** группы." },
    { kind: "command", text: command },
    { kind: "reasoning", text: "Посмотрю, что вернула команда." },
    { kind: "status", text: outcome },
  ]);
  await stack.start();
  stack.bridge.telegram.push({ message: groupMessage(alice, "/progress") });
  await eventually(() =>
    expect(richTexts(stack, group.id)).toEqual([
      "Ход работы включён для твоих запросов: он останется после ответа.",
    ]),
  );
  const firstStatusCall = stack.bridge.telegram.calls.length;
  const renders = () =>
    stack.bridge.telegram.calls
      .slice(firstStatusCall)
      .filter(
        (call) =>
          ["sendRichMessage", "editMessageText"].includes(call.method) &&
          call.params.chat_id === group.id,
      );
  stack.script = async (run, session) => {
    await until(() => renders().length === 1);
    for (const event of events) {
      const rendered = renders().length;
      await run.onEvent({ ...event, threadId: session.threadId });
      if (event.kind === "command") await until(() => renders().length === rendered + 1);
    }
    await session.cli("silent");
  };
  const request = trigger("loylex когда впервые сказали лейло?");

  const states = () =>
    renders().map((call) => {
      const rich = call.params.rich_message as { markdown: string; skip_entity_detection: boolean };
      return richDetails(rich.markdown, rich.skip_entity_detection);
    });
  const history = steps.map(([, , verb, detail]) => workAction(verb, detail));
  await eventually(
    () => expect(states().at(-1)).toEqual({ summary: "Ход работы", blocks: history }),
    10_000,
  );

  expect(renders()[0]?.params.reply_parameters).toMatchObject({
    message_id: request.message_id,
  });
  expect(states()).toEqual([
    { summary: "Ход работы", blocks: [" "] },
    ...steps.map(([, , verb, detail], index) => ({
      summary: `${verb} '${detail}'`,
      blocks: history.slice(0, index + 1),
    })),
    { summary: "Ход работы", blocks: history },
  ]);
});

test("by default, a group status shows the work while it runs and is removed after the answer", async () => {
  stack = await startStack();
  const statusEdits = () =>
    stack.bridge.telegram
      .callsOf("editMessageText")
      .map((call) => (call.params.rich_message as { markdown: string }).markdown);
  stack.script = async (run, session) => {
    await run.onEvent({ kind: "command", text: "uptime", threadId: session.threadId });
    await until(() => statusEdits().length === 1);
    await session.cli("send", String(group.id), "только ответ");
  };
  await stack.start();
  trigger("loylex сделай тихо");

  await eventually(
    () => expect(stack.bridge.telegram.callsOf("deleteMessage")).toHaveLength(1),
    10_000,
  );
  expect(richTexts(stack, group.id)).toEqual([
    expect.stringContaining("Ход работы"),
    "только ответ",
  ]);
  expect(statusEdits()).toHaveLength(1);
  expect(statusEdits()[0]).toContain("<code>uptime</code>");
}, 15_000);

test("after /bucks on, a group status keeps only the Loylebucks footer after the answer", async () => {
  stack = await startStack();
  const statusEdits = () =>
    stack.bridge.telegram
      .callsOf("editMessageText")
      .map((call) => (call.params.rich_message as { markdown: string }).markdown);
  stack.script = async (run, session) => {
    await run.onEvent({ kind: "command", text: "uptime", threadId: session.threadId });
    await until(() => statusEdits().length === 1);
    await session.cli("send", String(group.id), "только ответ");
  };
  await stack.start();
  trigger("/bucks on");
  await eventually(() =>
    expect(richTexts(stack, group.id)).toEqual([expect.stringContaining("лейлобаксов включён")]),
  );
  trigger("loylex сделай тихо");

  await eventually(() => expect(statusEdits()).toHaveLength(2), 10_000);
  expect(statusEdits()[1]).toContain("Лейлобаксы");
  expect(statusEdits()[1]).not.toContain("<code>uptime</code>");
}, 15_000);

test("a guest mention outside our chats gets one guest message: its status, then the reply that replaces it", async () => {
  stack = await startStack();
  const outsider: TelegramChat = { id: -100777, type: "supergroup", title: "Outside" };
  const guestMessages = () =>
    stack.bridge.telegram.calls
      .filter(
        (call) =>
          call.method === "answerGuestQuery" ||
          (call.method === "editMessageText" && call.params.inline_message_id !== undefined),
      )
      .map((call) =>
        call.method === "answerGuestQuery"
          ? {
              target: call.params.guest_query_id,
              markdown: (
                call.params.result as {
                  input_message_content: { rich_message: { markdown: string } };
                }
              ).input_message_content.rich_message.markdown,
            }
          : {
              target: call.params.inline_message_id,
              markdown: (call.params.rich_message as { markdown: string }).markdown,
            },
      );
  let silent: { code: number } | null = null;
  stack.script = async (_run, session) => {
    await until(() => guestMessages().length === 1);
    silent = await session.cli("silent");
    await session.cli("send", String(outsider.id), "гостевой ответ");
  };
  await stack.start();
  const guest = (chat: TelegramChat, guestQueryId: string) =>
    stack.bridge.telegram.message(chat.id, "@loylex_bot что это?", {
      chat,
      from: alice,
      guest_query_id: guestQueryId,
      reply_to_message: stack.bridge.telegram.message(chat.id, "исходное сообщение", { chat }),
    });
  stack.bridge.telegram.push({ guest_message: guest({ id: alice.id, type: "private" }, "q-dm") });
  stack.bridge.telegram.push({ guest_message: guest(outsider, "q-group") });

  await eventually(() => expect(guestMessages().at(-1)?.markdown).toBe("гостевой ответ"), 10_000);
  expect(guestMessages()[0]).toMatchObject({ target: "q-group" });
  expect(guestMessages()[0]?.markdown).toContain("Ход работы");
  expect(
    guestMessages()
      .slice(1)
      .map((message) => message.target),
  ).toEqual(
    guestMessages()
      .slice(1)
      .map(() => "inline-q-group"),
  );
  expect(silent).toMatchObject({ code: 1 });
  expect(stack.runs).toHaveLength(1);
  expect(stack.runs[0]?.prompt).toContain("исходное сообщение");
  expect(stack.runs[0]?.prompt).toContain("Guest mode");
  expect(stack.bridge.telegram.callsOf("sendRichMessage")).toEqual([]);
  expect(stack.bridge.telegram.callsOf("setMessageReaction")).toEqual([]);
}, 15_000);

test("approval callbacks are answered by the bridge alone, and the formerly excluded private chat is served like any other", async () => {
  stack = await startStack();
  const formerlyExcluded = 849670500;
  stack.script = (_run, session) =>
    session.cli("send", String(formerlyExcluded), "приватный ответ");
  await stack.start();
  stack.bridge.telegram.push({
    callback_query: {
      id: "approval-press",
      from: { id: 426043802, is_bot: false, first_name: "Operator" },
      chat_instance: "instance",
      data: `approve:${"a".repeat(32)}`,
      message: groupMessage(alice, "approval request"),
    },
  });
  await until(() => stack.bridge.supervisor.callbacks.length === 1);

  const secret = stack.bridge.telegram.message(formerlyExcluded, "секрет");
  stack.bridge.telegram.push({ message: secret });
  await archivedMessage(stack, (document) => document.text === "приватный ответ");
  expect(archived(stack, "messages").some((document) => document.text === "секрет")).toBe(true);
  expect(stack.runs).toHaveLength(1);
  expect(stack.runs[0]?.prompt).toContain("секрет");
  expect(stack.bridge.telegram.callsOf("answerCallbackQuery")).toHaveLength(1);
});

test("after a bridge restart mid-run the agent finishes its turn and resumes after its cursor", async () => {
  stack = await startStack();
  let release: () => void = () => {};
  stack.script = (_run, session) =>
    stack.runs.length === 1
      ? new Promise((resolve) => {
          release = () => resolve(session.cli("send", String(group.id), "готово"));
        })
      : session.cli("send", String(group.id), "второй ответ");
  await stack.start();
  trigger("loylex первая задача");
  await until(() => stack.runs.length === 1);

  await stack.bridge.restart();
  release();
  await eventually(() => expect(richTexts(stack, group.id)).toContain("готово"), 10_000);

  trigger("loylex вторая задача");
  await eventually(() => expect(richTexts(stack, group.id)).toContain("второй ответ"), 10_000);
  expect(stack.runs).toHaveLength(2);
  expect(stack.runs[1]?.prompt).toContain("вторая задача");
});

test("a newer agent generation supersedes the old one, routing continues, and the old one idles until stopped", async () => {
  stack = await startStack();
  stack.script = (run, session) =>
    session.cli("send", String(group.id), `ответ от ${run.environment.LOYLEX_ROUTER_SOCKET}`);
  const blue = await stack.start({}, 1_000);
  trigger("loylex до переключения");
  await until(() => stack.runs.length === 1);

  let blueEnded = false;
  void blue.finished.then(() => {
    blueEnded = true;
  });
  await stack.start({}, 2_000);
  await until(() => !existsSync(join(stack.home, "router-1000.sock")));
  trigger("loylex после переключения");
  await until(() => stack.runs.length === 2);
  expect(stack.runs.map((run) => run.environment.LOYLEX_ROUTER_SOCKET)).toEqual([
    expect.stringContaining("router-1000.sock"),
    expect.stringContaining("router-2000.sock"),
  ]);
  await eventually(() =>
    expect(richTexts(stack, group.id).filter((text) => text.startsWith("ответ от"))).toHaveLength(
      2,
    ),
  );
  expect(blueEnded).toBe(false);
  blue.stop();
  expect(await blue.finished).toBe("superseded");
});
