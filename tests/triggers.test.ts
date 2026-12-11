import { describe, expect, test } from "bun:test";
import {
  blindTrigger,
  detectTrigger,
  isNewChatCommand,
  isSlashCommand,
  isStopCommand,
  isTasksCommand,
  newChatPrompt,
  parseLeylobucksCommand,
  parseQuizCallbackData,
  parseQuizCommand,
  parseTestBumpCommand,
  promptWithQuote,
  steerCommandText,
} from "../src/agent/router/triggers.ts";
import { defaultTriggerNames } from "../src/agent/state/schema.ts";
import type { TelegramMessage } from "../src/shared/types.ts";

const bot = { id: 42, username: "LoylexBot" };

function message(
  text: string,
  chatType: TelegramMessage["chat"]["type"] = "supergroup",
): TelegramMessage {
  return {
    message_id: 1,
    date: 1,
    chat: { id: chatType === "private" ? 42 : -100, type: chatType },
    from: { id: 7, is_bot: false, first_name: "Andrii" },
    text,
  };
}

describe("detectTrigger", () => {
  test.each([
    "loylex status",
    "LOYLEX: status",
    "Лойлекс — проверь сервер",
    "Лойликс — проверь сервер",
    "  лОйЛеКс, привет",
    "Чмох, проверь сервер",
    "ЧИПА: привет",
    "Сипа — продолжай",
    "  ЛИЛС статус",
    "Лейлоекс найди это",
    "Лейлодекс найди это",
    "Лойдекс найди это",
    "Лейдекс найди это",
  ])("accepts case-insensitive prefix %s and keeps it in the prompt", (input) => {
    expect(detectTrigger(message(input), bot, defaultTriggerNames)).toEqual({
      kind: "prefix",
      prompt: input.trim(),
    });
  });

  test.each([
    "лейло?",
    "Лейло!",
    "лойлекс...",
    "лайдряу?!",
    "лейло)",
  ])("accepts %s ending in punctuation", (input) =>
    expect(detectTrigger(message(input), bot, [...defaultTriggerNames, "лейло"])).toEqual({
      kind: "prefix",
      prompt: input,
    }));

  test("does not match a longer word", () => {
    expect(detectTrigger(message("loylexical"), bot, defaultTriggerNames)).toBeNull();
    expect(detectTrigger(message("чмохов"), bot, defaultTriggerNames)).toBeNull();
  });

  test("ignores Лейло, which belongs to the other bot", () => {
    expect(detectTrigger(message("Лейло это правда?"), bot, defaultTriggerNames)).toBeNull();
    expect(detectTrigger(message("лейло"), bot, defaultTriggerNames)).toBeNull();
    expect(detectTrigger(message("ЛЕЙЛО: привет"), bot, defaultTriggerNames)).toBeNull();
    expect(detectTrigger(message("Лейлон это правда?"), bot, defaultTriggerNames)).toBeNull();
  });

  test.each([
    "лейло",
    "лойдекс",
    "лойлекс",
    "лярдряю",
    "лоидекс",
    "луйло",
    "дуйло",
    "лойда",
    "лойля",
    "лейдо",
    "лайдряу",
    "лойло",
    "лейля",
    "лейла",
    "лайдрина",
    "лейлочка",
    "лайдрюшка",
    "лайли",
    "линдряу",
    "лайдрюпикс",
    "линдрюпикс",
    "ландрюпий",
    "лайдрюпий",
    "линдра",
    "лайло",
    "лайла",
    "лийло",
    "лыйла",
    "лайдикс",
    "лайдрикс",
    "лайдрукс",
    "лайликс",
    "лайдряга",
    "лейлик",
    "лойдес",
    "лойдикс",
    "лойлек",
    "лейлогей",
    "лейлосось",
    "лейлоконь",
    "лайдроконь",
  ])("recognizes %s when лейло is enabled", (name) => {
    expect(detectTrigger(message(`  ${name.toUpperCase()}, привет`), bot, ["лейло"])).toEqual({
      kind: "prefix",
      prompt: `${name.toUpperCase()}, привет`,
    });
  });

  test.each([
    "Лейлон привет",
    "лейлобаксы",
    "лейлобаксов привет",
    "лойдексом привет",
    "привет лейло",
    "люди привет",
    "лайк привет",
    "лидер привет",
    "лол привет",
    "ладно привет",
    "лейка привет",
    "лайдзакс привет",
    "ландшафт привет",
    "ландыш привет",
  ])("does not recognize %s as a лейло variant", (input) =>
    expect(detectTrigger(message(input), bot, ["лейло"])).toBeNull());

  test("recognizes лейло variants only while лейло is a trigger", () => {
    expect(detectTrigger(message("лойда, привет"), bot, ["loylex"])).toBeNull();
  });

  test("takes trigger names as data and matches them literally", () => {
    expect(detectTrigger(message("Лейло, привет"), bot, ["лейло"])).toEqual({
      kind: "prefix",
      prompt: "Лейло, привет",
    });
    expect(detectTrigger(message("c++: собери"), bot, ["c++"])).toEqual({
      kind: "prefix",
      prompt: "c++: собери",
    });
    expect(detectTrigger(message("cxx: собери"), bot, ["c.."])).toBeNull();
    expect(detectTrigger(message("loylex status"), bot, ["чипа"])).toBeNull();
    expect(detectTrigger(message(""), bot, [])).toBeNull();
    expect(detectTrigger(message(", привет"), bot, [])).toBeNull();
  });

  test("starts on a mention of the bot anywhere in the text", () => {
    expect(detectTrigger(message("глянь, @loylexbot, что тут"), bot, [])).toEqual({
      kind: "mention",
      prompt: "глянь, @loylexbot, что тут",
    });
    expect(detectTrigger(message("@LoylexBot"), bot, [])).toEqual({
      kind: "mention",
      prompt: "@LoylexBot",
    });
    expect(detectTrigger(message("@LoylexBot2 привет"), bot, [])).toBeNull();
    expect(detectTrigger(message("mail@LoylexBot привет"), bot, [])).toBeNull();
    expect(detectTrigger(message("/help@LoylexBot"), bot, [])).toBeNull();
    expect(detectTrigger(message("лойлекс спроси @LoylexBot"), bot, defaultTriggerNames)).toEqual({
      kind: "prefix",
      prompt: "лойлекс спроси @LoylexBot",
    });
  });

  test("accepts plain messages in private chats", () => {
    expect(detectTrigger(message("проверь сервер", "private"), bot, defaultTriggerNames)).toEqual({
      kind: "private",
      prompt: "проверь сервер",
    });
  });

  test("resumes on a reply to the bot", () => {
    const input = message("продолжай");
    input.reply_to_message = {
      message_id: 10,
      date: 1,
      chat: input.chat,
      from: { id: 42, is_bot: true, first_name: "Loylex" },
    };
    expect(detectTrigger(input, bot, defaultTriggerNames)).toEqual({
      kind: "reply",
      prompt: "продолжай",
    });
  });

  test("recognizes /stop as a reply to Loylex", () => {
    const input = message("/stop@LoylexBot");
    input.reply_to_message = {
      message_id: 10,
      date: 1,
      chat: input.chat,
      from: { id: 42, is_bot: true, first_name: "Loylex", username: "LoylexBot" },
    };

    expect(isStopCommand(input, 42, "LoylexBot")).toBe(true);
    expect(isStopCommand(input, 42, "AnotherBot")).toBe(false);
    expect(detectTrigger(input, bot, defaultTriggerNames)).toBeNull();

    input.reply_to_message.from = { id: 8, is_bot: true, first_name: "Other bot" };
    expect(isStopCommand(input, 42, "LoylexBot")).toBe(false);

    input.reply_to_message.from = { id: 7, is_bot: false, first_name: "Human" };
    expect(isStopCommand(input, 42, "LoylexBot")).toBe(true);
  });

  test("recognizes standalone /stop and rejects arguments or another bot", () => {
    expect(isStopCommand(message("/stop"), 42, "LoylexBot")).toBe(true);
    expect(isStopCommand(message("/stop@loylexbot"), 42, "LoylexBot")).toBe(true);
    expect(isStopCommand(message("/stop@otherbot"), 42, "LoylexBot")).toBe(false);
    expect(isStopCommand(message("/stop now"), 42, "LoylexBot")).toBe(false);
  });

  test("ignores slash-prefixed requests", () => {
    const input = message(" /покажи это", "private");
    input.reply_to_message = {
      message_id: 10,
      date: 1,
      chat: input.chat,
      from: { id: 42, is_bot: true, first_name: "Loylex" },
    };

    expect(isSlashCommand(input)).toBe(true);
    expect(detectTrigger(input, bot, defaultTriggerNames)).toBeNull();
  });

  test("recognizes /tasks with an optional Loylex mention", () => {
    expect(isTasksCommand(message("/tasks"), "LoylexBot")).toBe(true);
    expect(isTasksCommand(message("/tasks@loylexbot"), "LoylexBot")).toBe(true);
    expect(isTasksCommand(message("/tasks@AnotherBot"), "LoylexBot")).toBe(false);
    expect(isTasksCommand(message("/tasks now"), "LoylexBot")).toBe(false);
  });

  test("recognizes /newchat and extracts its prompt", () => {
    const input = message("/newchat проверь сервер", "private");
    expect(isNewChatCommand(input)).toBe(true);
    expect(newChatPrompt(input, "LoylexBot")).toBe("проверь сервер");
    expect(newChatPrompt(message("/newchat@loylexbot новая задача", "private"), "LoylexBot")).toBe(
      "новая задача",
    );
    expect(newChatPrompt(message("/newchat", "private"), "LoylexBot")).toBe(
      "Ответь на это сообщение.",
    );
    expect(newChatPrompt(message("/newchat@OtherBot не трогай", "private"), "LoylexBot")).toBe(
      null,
    );
  });

  test("recognizes Loylebucks status and purchases", () => {
    expect(parseLeylobucksCommand(message("/bucks"), "LoylexBot")).toEqual({ kind: "status" });
    expect(parseLeylobucksCommand(message("/bucks@loylexbot buy 250"), "LoylexBot")).toEqual({
      kind: "buy",
      cost: 250,
    });
    expect(parseLeylobucksCommand(message("лейлобаксы"), "LoylexBot")).toEqual({ kind: "status" });
    expect(parseLeylobucksCommand(message("/bucks buy 50"), "LoylexBot")).toEqual({
      kind: "invalid",
    });
    expect(parseLeylobucksCommand(message("/bucks off"), "LoylexBot")).toEqual({
      kind: "toggle",
      enabled: false,
    });
    expect(parseLeylobucksCommand(message("лейлобаксы включить"), "LoylexBot")).toEqual({
      kind: "toggle",
      enabled: true,
    });
    expect(parseLeylobucksCommand(message("/bucks@OtherBot"), "LoylexBot")).toBeNull();
  });

  test("recognizes quiz starts and answers", () => {
    expect(parseQuizCommand(message("/quiz"), "LoylexBot")).toEqual({ answer: null });
    expect(parseQuizCommand(message("/quiz@loylexbot ответ B"), "LoylexBot")).toEqual({
      answer: "ответ B",
    });
    expect(parseQuizCommand(message("/quiz@OtherBot A"), "LoylexBot")).toBeNull();
  });

  test("recognizes only supported quiz callback answers", () => {
    expect(parseQuizCallbackData("quiz:A")).toBe("A");
    expect(parseQuizCallbackData("QUIZ:d")).toBe("D");
    expect(parseQuizCallbackData("quiz:E")).toBeNull();
    expect(parseQuizCallbackData("bucks:100")).toBeNull();
    expect(parseQuizCallbackData(undefined)).toBeNull();
  });

  test("recognizes hidden test balance bumps with common number separators", () => {
    expect(parseTestBumpCommand(message("/test_bump 1,000,000"), "LoylexBot")).toEqual({
      amount: 1_000_000,
    });
    expect(parseTestBumpCommand(message("/test_bump@loylexbot 250"), "LoylexBot")).toEqual({
      amount: 250,
    });
    expect(parseTestBumpCommand(message("/test_bump"), "LoylexBot")).toEqual({ amount: null });
    expect(parseTestBumpCommand(message("/test_bump -1"), "LoylexBot")).toEqual({ amount: null });
    expect(parseTestBumpCommand(message("/test_bump 1.5"), "LoylexBot")).toEqual({ amount: null });
    expect(parseTestBumpCommand(message("/test_bump@OtherBot 1"), "LoylexBot")).toBeNull();
  });
});

describe("promptWithQuote", () => {
  test("includes Telegram's selected quote before the current request", () => {
    const input = message("что думаешь?");
    input.quote = { text: "первая строка\nвторая строка" };

    expect(promptWithQuote(input, "что думаешь?")).toBe(
      '> In reply to: "первая строка\\nвторая строка"\nчто думаешь?',
    );
  });

  test("ignores an empty selected quote", () => {
    const input = message("обычный запрос");
    input.quote = { text: "  \n  " };

    expect(promptWithQuote(input, "обычный запрос")).toBe("обычный запрос");
  });
});

describe("blindTrigger", () => {
  test("strips an inline marker from a normal request", () => {
    expect(blindTrigger(message("лойлекс тест /blind"), bot, defaultTriggerNames)).toEqual({
      kind: "prefix",
      prompt: "лойлекс тест",
    });
  });
  test("supports standalone commands and bot mentions", () => {
    expect(blindTrigger(message("/blind@LoylexBot тест"), bot, defaultTriggerNames)?.prompt).toBe(
      "тест",
    );
    expect(blindTrigger(message("/blind@OtherBot тест"), bot, defaultTriggerNames)).toBeNull();
  });
  test("requires a separate token and an invocation", () => {
    expect(blindTrigger(message("лойлекс /blindness"), bot, defaultTriggerNames)).toBeNull();
    expect(blindTrigger(message("тест /blind"), bot, defaultTriggerNames)).toBeNull();
  });
  test("supports private and reply requests", () => {
    expect(blindTrigger(message("тест /blind", "private"), bot, defaultTriggerNames)?.prompt).toBe(
      "тест",
    );
    const reply = message("тест /blind");
    reply.reply_to_message = {
      ...message("спойлер"),
      from: { id: 42, is_bot: true, first_name: "bot" },
    };
    expect(blindTrigger(reply, bot, defaultTriggerNames)?.prompt).toBe("тест");
  });
});

test("steer requires a bot or self reply, respects bot mention and preserves multiline input", () => {
  const input = message("/steer@LoylexBot change this\nthen that");
  expect(steerCommandText(input, 42, "LoylexBot")).toBeNull();
  input.reply_to_message = message("original request");
  expect(steerCommandText(input, 42, "LoylexBot")).toBe("change this\nthen that");
  input.reply_to_message = {
    ...message("someone else's request"),
    from: { id: 8, is_bot: false, first_name: "Other user" },
  };
  expect(steerCommandText(input, 42, "LoylexBot")).toBeNull();
  input.reply_to_message = {
    ...message("working"),
    from: { id: 42, is_bot: true, first_name: "Loylex" },
  };
  expect(steerCommandText(input, 42, "LoylexBot")).toBe("change this\nthen that");
  input.text = "/steer@another_bot hello";
  expect(steerCommandText(input, 42, "LoylexBot")).toBeNull();
  input.text = "/steer";
  expect(steerCommandText(input, 42, "LoylexBot")).toBe("");
  input.text = "/steering hello";
  expect(steerCommandText(input, 42, "LoylexBot")).toBeNull();
});
