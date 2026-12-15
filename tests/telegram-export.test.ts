import { expect, test } from "bun:test";
import { type TelegramExport, telegramExportMessages } from "../src/shared/telegram-export.ts";

test("converts Telegram Desktop messages and skips service entries", () => {
  const exported: TelegramExport = {
    id: -10042,
    name: "История",
    type: "group",
    messages: [
      {
        id: 7,
        date: "2026-08-30T12:34:56Z",
        from: "Андрей",
        from_id: "user426043802",
        text: ["Привет, ", { type: "bold", text: "мир" }],
        reply_to_message_id: 3,
      },
      { id: 8, type: "service", date: "2026-08-30T12:35:00Z" },
    ],
  };

  const [message] = telegramExportMessages(exported, -10042);
  expect(message?.message_id).toBe(7);
  expect(message?.date).toBe(1_788_093_296);
  expect(message?.chat).toEqual({ id: -10042, type: "supergroup", title: "История" });
  expect(message?.from).toEqual({
    id: 426043802,
    is_bot: false,
    first_name: "Андрей",
  });
  expect(message?.text).toBe("Привет, мир");
  expect(message?.reply_to_message?.message_id).toBe(3);
});

test("keeps who a message was forwarded from", () => {
  const forwarded = (id: number, forwarded_from: string | null, forwarded_from_id?: string) => ({
    id,
    date: "2020-11-17T14:23:18Z",
    from: "Костя",
    from_id: "user474494096",
    forwarded_from,
    ...(forwarded_from_id ? { forwarded_from_id } : {}),
    text: "Я становлюсь сверхчеловеком",
  });
  const messages = telegramExportMessages(
    {
      messages: [
        forwarded(1, "Иван", "user413340263"),
        forwarded(2, "Новости", "channel1234567890"),
        forwarded(3, "Санчендрович"),
        forwarded(4, null, "user5"),
        { id: 5, date: "2020-11-17T14:23:18Z", text: "своё" },
      ],
    },
    -10042,
  );

  expect(messages.map((message) => message.forward_origin)).toEqual([
    { type: "user", date: 0, sender_user: { id: 413340263, is_bot: false, first_name: "Иван" } },
    {
      type: "chat",
      date: 0,
      sender_chat: { id: -1001234567890, type: "channel", title: "Новости" },
    },
    { type: "hidden_user", date: 0, sender_user_name: "Санчендрович" },
    {
      type: "user",
      date: 0,
      sender_user: { id: 5, is_bot: false, first_name: "Deleted Account" },
    },
    undefined,
  ]);
  expect(messages[0]?.from?.id).toBe(474494096);
});
