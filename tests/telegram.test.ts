import { expect, test } from "bun:test";
import type { TelegramResponse } from "../src/agent/bridge.ts";
import { Telegram } from "../src/agent/telegram.ts";
import { AgentHarness } from "./support/agent-harness.ts";
import { FakeBridge } from "./support/fake-bridge.ts";

function answering(response: TelegramResponse): Telegram {
  return new Telegram({ telegram: async () => response }, null);
}

function rejected(description: string): Telegram {
  return answering({ ok: false, error_code: 400, description: `Bad Request: ${description}` });
}

test("an edit Telegram calls redundant or superseded still counts as delivered", async () => {
  for (const description of [
    "message is not modified: specified new message content and reply markup are exactly the same",
    "canceled by new edit message request",
  ]) {
    expect(await rejected(description).editRich(42, 17, "same")).toMatchObject({
      message_id: 17,
      chat: { id: 42 },
    });
  }
});

test("an edit of a deleted message reports it missing and other edit errors still fail", async () => {
  expect(await rejected("message to edit not found").editRich(42, 17, "gone")).toBeNull();
  await expect(rejected("chat not found").editRich(42, 17, "x")).rejects.toThrow("chat not found");
});

test("the agent publishes its command menu through the bridge at startup", async () => {
  const harness = new AgentHarness(new FakeBridge());
  try {
    await harness.start();
    const menu = harness.bridge.calls.find((call) => call.method === "setMyCommands");
    expect(menu?.params).toEqual({
      commands: [
        { command: "start", description: "Как обратиться к Loylex" },
        { command: "help", description: "Возможности и синтаксис" },
        { command: "stop", description: "Остановить работу" },
        { command: "steer", description: "Уточнить активную задачу" },
        { command: "mines", description: "Сапёр: одинаковое поле для друзей" },
        { command: "packer", description: "Productive Packer: игра с рекордами чата" },
        { command: "progress", description: "Оставлять ход работы после ответа или удалять" },
        { command: "triggers", description: "Слова, на которые я отзываюсь" },
        { command: "add_trigger", description: "Добавить слово-триггер" },
        { command: "remove_trigger", description: "Убрать слово-триггер" },
        { command: "tasks", description: "Показать последние задачи" },
        { command: "resume", description: "Продолжить задачу по ID" },
        { command: "blind", description: "Запрос без истории чата" },
        { command: "newchat", description: "Начать новый тред в личке" },
        { command: "bucks", description: "Баланс и магазин лейлобаксов" },
      ],
    });
  } finally {
    await harness.stop();
  }
});
