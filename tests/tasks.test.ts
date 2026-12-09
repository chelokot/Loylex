import { expect, test } from "bun:test";
import { formatTasksDocument, parseTaskAction } from "../src/agent/router/tasks.ts";
import type { JobSummary } from "../src/agent/state/types.ts";

const createdAt = Date.parse("2026-08-30T00:00:00Z");

function task(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    id: 1,
    chatId: -100123,
    chatType: "supergroup",
    messageId: 10,
    prompt: "проверь сервер",
    state: "running",
    createdAt,
    completedAt: null,
    answerMessageId: null,
    canResume: false,
    ...overrides,
  };
}

function page(tasks: JobSummary[], index = 0, pageCount = 1) {
  return formatTasksDocument({ tasks, page: index, pageCount, total: tasks.length * pageCount });
}

function buttons(document: string) {
  return [...document.matchAll(/<tg-button type="(\w+)"[^>]*?(?: data="([^"]+)")?>([^<]+)</g)].map(
    ([, type, data, label]) => ({
      label,
      action: type === "disabled" ? null : parseTaskAction(data),
    }),
  );
}

test("a collapsed task shows its title and keeps the request text, age, request and answer links inside", () => {
  const document = page([
    task({ prompt: "проверь *сервер*\nи <логи>", state: "completed", answerMessageId: 15 }),
  ]);

  expect(document).toContain(
    '<details><summary><tg-emoji emoji-id="5825794181183836432">✅</tg-emoji> проверь \\*сервер\\* и &lt;логи&gt;</summary>\n\n' +
      "> проверь \\*сервер\\*\n> и &lt;логи&gt;\n\n" +
      `<tg-time unix="${createdAt / 1_000}" format="r">2026-08-30 00:00</tg-time> · [Запрос](https://t.me/c/123/10) · [Ответ](https://t.me/c/123/15)\n\n</details>`,
  );
  expect(page([task({ state: "completed" })])).not.toContain("[Ответ]");
});

test("every task starts collapsed; active ones offer stop and interrupted ones resume", () => {
  const document = page(
    [
      task(),
      task({ messageId: 11, state: "cancelled", canResume: true }),
      task({ messageId: 12, state: "failed" }),
    ],
    1,
    2,
  );

  expect(document).not.toContain("<details open>");
  expect(buttons(document).slice(0, 2)).toEqual([
    { label: "Остановить", action: { kind: "cancel", messageId: 10, page: 1 } },
    { label: "Продолжить", action: { kind: "resume", messageId: 11, page: 1 } },
  ]);
});

test("pagination disables the missing direction and the counter refreshes the page", () => {
  expect(buttons(page([task({ state: "completed" })], 0, 3))).toEqual([
    { label: "‹", action: null },
    { label: "1 / 3", action: { kind: "page", page: 0 } },
    { label: "›", action: { kind: "page", page: 1 } },
  ]);
  expect(buttons(page([task({ state: "completed" })], 2, 3)).at(-1)).toEqual({
    label: "›",
    action: null,
  });
  expect(page([task({ state: "completed" })])).not.toContain("tg-button-row");
});

test("only task callbacks are claimed", () => {
  expect(parseTaskAction("quiz:A")).toBeNull();
  expect(parseTaskAction("cancel:10")).toBeNull();
  expect(parseTaskAction(undefined)).toBeNull();
});

test("reports an empty task list", () => {
  expect(formatTasksDocument({ tasks: [], page: 0, pageCount: 1, total: 0 })).toBe(
    "Задач пока нет.",
  );
});
