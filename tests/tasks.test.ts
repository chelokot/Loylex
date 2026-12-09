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

test("an active task is expanded with its full request, link, and a stop button", () => {
  const document = page([task({ prompt: "проверь *сервер*\nи <логи>" })], 1, 2);

  expect(document).toContain("<details open><summary>");
  expect(document).toContain("проверь \\*сервер\\* и &lt;логи&gt;");
  expect(document).toContain("> проверь \\*сервер\\*\n> и &lt;логи&gt;");
  expect(document).toContain("[К сообщению](https://t.me/c/123/10)");
  expect(document).toContain(`<tg-time unix="${createdAt / 1_000}" format="r">`);
  expect(buttons(document)[0]).toEqual({
    label: "Остановить",
    action: { kind: "cancel", messageId: 10, page: 1 },
  });
});

test("finished tasks stay collapsed with their duration and offer resume only when possible", () => {
  const finished = page([
    task({ state: "completed", completedAt: createdAt + 5 * 60_000 }),
    task({ messageId: 11, state: "cancelled", completedAt: createdAt + 3_000, canResume: true }),
    task({ messageId: 12, state: "failed", completedAt: createdAt + 2 * 3_600_000 }),
  ]);

  expect(finished).not.toContain("<details open>");
  expect(finished).toContain("готово за 5 мин");
  expect(finished).toContain("остановлено за 3 с");
  expect(finished).toContain("упала за 2 ч 0 мин");
  expect(buttons(finished)).toEqual([
    { label: "Продолжить", action: { kind: "resume", messageId: 11, page: 0 } },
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
