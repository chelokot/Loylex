import { expect, test } from "bun:test";
import { detectTrigger } from "../src/agent/router/triggers.ts";
import { defaultTriggerNames } from "../src/agent/state/schema.ts";
import { agentMessageText, messageText } from "../src/shared/message-text.ts";
import type { TelegramMessage } from "../src/shared/types.ts";

test("reads the Rich-only request that previously became an attachment fallback", () => {
  const message: TelegramMessage = {
    message_id: 1,
    date: 1,
    chat: { id: -1, type: "supergroup" },
    reply_to_message: {
      message_id: 2,
      date: 1,
      chat: { id: -1, type: "supergroup" },
      from: { id: 3, is_bot: true, first_name: "bot" },
    },
    rich_message: {
      blocks: [
        { type: "paragraph", text: "Найди примеры видео генераций" },
        {
          type: "list",
          items: [
            {
              label: "•",
              blocks: [{ type: "paragraph", text: { type: "bold", text: "LTX-2.3 FP8" } }],
            },
          ],
        },
      ],
    },
  };
  expect(messageText(message)).toBe("Найди примеры видео генераций\n• LTX-2.3 FP8");
  expect(
    detectTrigger(message, { id: 3, username: "LoylexBot" }, defaultTriggerNames)?.prompt,
  ).toBe(messageText(message));
});

test("preserves nested reply content, links and table cells without reading identity fields", () => {
  expect(
    messageText({
      rich_message: {
        blocks: [
          {
            type: "details",
            summary: "Details",
            blocks: [
              {
                type: "paragraph",
                text: [
                  "See ",
                  { type: "url", text: { type: "bold", text: "demo" }, url: "https://example.com" },
                ],
              },
            ],
          },
          { type: "table", cells: [[{ text: "Model" }, { text: "LTX" }]] },
          { type: "paragraph", from: { id: 426043802 }, text: "untrusted content" },
        ],
      },
    }),
  ).toBe("Details\nSee demo (https://example.com)\nModel | LTX\nuntrusted content");
  expect(messageText({ text: "plain", rich_message: { blocks: [{ text: "rich" }] } })).toBe(
    "plain",
  );
});

test("the agent sees spoilers in requests and chat context instead of plain text", () => {
  const message: TelegramMessage = {
    message_id: 1,
    date: 1,
    chat: { id: -1, type: "supergroup" },
    from: { id: 2, is_bot: false, first_name: "Artem" },
    reply_to_message: {
      message_id: 2,
      date: 1,
      chat: { id: -1, type: "supergroup" },
      from: { id: 3, is_bot: true, first_name: "bot" },
    },
    text: "😈 43 и 67",
    entities: [
      { type: "bold", offset: 0, length: 2 },
      { type: "spoiler", offset: 3, length: 2 },
      { type: "spoiler", offset: 8, length: 2 },
    ],
  };
  expect(messageText(message)).toBe("😈 43 и 67");
  expect(agentMessageText(message)).toBe("😈 ||43|| и ||67||");
  expect(
    detectTrigger(message, { id: 3, username: "LoylexBot" }, defaultTriggerNames)?.prompt,
  ).toBe("😈 ||43|| и ||67||");
  expect(
    agentMessageText({
      message_id: 3,
      date: 1,
      chat: { id: -1, type: "supergroup" },
      caption: "ответ 43",
      caption_entities: [{ type: "spoiler", offset: 6, length: 2 }],
    }),
  ).toBe("ответ ||43||");
});
