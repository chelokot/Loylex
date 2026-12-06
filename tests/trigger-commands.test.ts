import { expect, test } from "bun:test";
import { parseTriggerCommand } from "../src/agent/router/trigger-commands.ts";
import type { TelegramMessage } from "../src/shared/types.ts";

const parse = (text: string) => parseTriggerCommand({ text } as TelegramMessage, "loylexbot");

test("trigger commands take one line, are addressed to this bot, and lower-case the name", () => {
  expect(parse("/triggers")).toEqual({ kind: "list" });
  expect(parse("/triggers@LoylexBot")).toEqual({ kind: "list" });
  expect(parse("/triggers extra")).toBeNull();
  expect(parse("/add_trigger  Лейло ")).toEqual({ kind: "add", name: "лейло" });
  expect(parse("/remove_trigger@loylexbot чипа")).toEqual({ kind: "remove", name: "чипа" });
  expect(parse("/add_trigger")).toEqual({ kind: "add", name: "" });
  expect(parse("/add_trigger@other лейло")).toBeNull();
  expect(parse("/add_trigger a\nb")).toBeNull();
  expect(parse("/add_triggers лейло")).toBeNull();
});
