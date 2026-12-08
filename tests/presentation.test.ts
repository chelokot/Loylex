import { describe, expect, test } from "bun:test";
import { commandActivity } from "../src/agent/command-activity.ts";
import {
  activityLines,
  failedDocument,
  failureMessage,
  helpMessage,
  leylobucksBlockedMessage,
  leylobucksFooter,
  leylobucksModeMessage,
  leylobucksPurchaseMessage,
  leylobucksQuizMessage,
  leylobucksStatusMessage,
  leylobucksTestBumpMessage,
  stopResultMessage,
  workDocument,
} from "../src/agent/router/presentation.ts";
import { eventStatusLine } from "../src/agent/session/event-status.ts";
import { visibleTerminalCommand } from "../src/shared/terminal-command.ts";
import { richDetails, workAction } from "./support/rich-markdown.ts";

function normalizeWorkSummary(value: string): string {
  return value.replace(/<summary>.*<\/summary>/, "<summary>WORK</summary>");
}

const rendered = (markdown: string) => richDetails(markdown, true);

const hostileFragments = [
  ..."<>&`*_~=|$#@!()[]{}+-.\\/:;?'\"%^,",
  " ",
  "\n",
  "\t",
  "a",
  "7",
  "ж",
  "Ё",
  "😀",
  "&amp;",
  "&lt;",
  "&#64;",
  "</details>",
  "</summary>",
  "<code>",
  "</code>",
  "@1709060091",
  "#tag",
  "/start",
  "https://t.me/x",
  "www.example.com",
  "**bold**",
  "__under__",
  "||spoiler||",
  "$x^2$",
  "[link](https://t.me)",
];

function hostileCommands(count: number): string[] {
  let seed = 2794;
  const random = (limit: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((seed / 2_147_483_648) * limit);
  };
  return Array.from({ length: count }, () =>
    Array.from(
      Array.from(
        { length: 1 + random(12) },
        () => hostileFragments[random(hostileFragments.length)],
      ).join(""),
    )
      .slice(0, 70)
      .join(""),
  );
}

const job2794 = [
  "status: Начинаю работу",
  "commentary: Сначала проверю заметки про архив.",
  "reasoning: Нужен самый ранний матч по дате.",
  "command: cat /home/loylex/.claude/projects/-workspace-Loylex/memory/telegram-archive-query-gotchas.md; sed -n 1,200p /workspace/Loylex/skills/telegram/SKILL.md | head -40",
  "status: Команда завершена",
  `command: cd ~; C=-1001756869879; date -u -d @1709060091 loylex query messages query '{"filter": {"terms": {"field": "chat_id", "values": ['$C']}}}'`,
  "status: Команда завершилась с ошибкой",
  "status: Команда завершена с кодом 1",
  "command: cat > ~/laylo_reply.md <<'EOF' Лейло, моё самое раннее «лейло»",
  "status: Claude Code недоступен — переключаюсь на Codex",
];

describe("activityLines", () => {
  test("turns shell events into concise user-facing activity", () => {
    const status = [
      "command: /bin/bash -lc 'find skills -maxdepth 2 -name SKILL.md -print'",
      "status: Команда завершена с кодом 0",
      "command: /bin/bash -lc 'free -h; df -h /; uptime'",
    ].join("\n\n");

    expect(activityLines(status)).toEqual([
      "Found files 'skills/**/SKILL.md'",
      "Checked system 'free'",
    ]);
  });

  test("lists only concrete commands and tools, in order, without narrative", () => {
    const status = [
      "commentary: Сначала проверю окружение, затем сопоставлю результаты.",
      "command: uname -a",
      "reasoning: Нужно посмотреть изображение.",
      "tool: Used 'view_image' [tool-call:one]",
      "command: git status --short",
    ].join("\n\n");

    expect(activityLines(status)).toEqual([
      "Checked system 'uname'",
      "Used 'view_image'",
      "Checked git 'status'",
    ]);
  });

  test("keeps each concrete command instead of generic command placeholders", () => {
    const status = [
      "command: uname -a",
      "command: git status --short",
      "command: whoami",
      "command: git diff --stat",
    ].join("\n\n");

    expect(activityLines(status)).toEqual([
      "Checked system 'uname'",
      "Checked git 'status'",
      "Checked system 'whoami'",
      "Checked git 'diff'",
    ]);
  });

  test("shortens long commands with a visible ellipsis", () => {
    const command = `/bin/bash -lc '${"printf very-long-command ".repeat(30)}'`;
    const [line] = activityLines(`command: ${command}`);

    expect(line).toEndWith("…'");
    expect(line?.length).toBeLessThanOrEqual(170);
  });

  test("describes the result of a stop command", () => {
    expect(stopResultMessage(1)).toBe("**Работа остановлена**\n\nОтменено: 1 задача.");
    expect(stopResultMessage(2)).toBe("**Работа остановлена**\n\nОтменено: 2 задачи.");
    expect(stopResultMessage(5)).toBe("**Работа остановлена**\n\nОтменено: 5 задач.");
    expect(stopResultMessage(0)).toBe("Сейчас ничего не выполняется.");
  });
});

describe("workDocument", () => {
  test("omits the work summary when there are no visible activity items", () => {
    expect(workDocument("status: Готово")).toBe("");
  });

  test("omits the work summary when the job only talked", () => {
    expect(workDocument("commentary: Проверяю код\n\nreasoning: Думаю\n\nstatus: Готово")).toBe("");
  });

  test("keeps a work summary when it contains one visible item", () => {
    expect(normalizeWorkSummary(workDocument("command: ls\n\nstatus: Готово"))).toBe(
      "<details><summary>WORK</summary>\n\n- **Listed files** <code>\\.</code>\n\n</details>",
    );
  });
});

describe("live work status", () => {
  const prefixes = job2794.map((_, index) => job2794.slice(0, index + 1).join("\n\n"));

  test("provider service lines and narrative never appear, live or final", () => {
    for (const log of prefixes)
      for (const markdown of [workDocument(log, true), workDocument(log)])
        for (const service of ["Начинаю работу", "Команда заверш", "Лимит", "Сначала", "Нужен"])
          expect(markdown).not.toContain(service);
  });

  test("the first render already is the details block that later renders only fill in", () => {
    const first = workDocument("", true);
    expect(rendered(first)).toEqual({ summary: "Ход работы", blocks: [" "] });
    expect(workDocument("status: Начинаю работу", true)).toBe(first);
    for (const log of prefixes.slice(1))
      expect(() => rendered(workDocument(log, true))).not.toThrow();
  });

  test("a heredoc redirection shows the file being written, live and final", () => {
    const command =
      "cat > ~/laylo_reply.md <<'EOF'\n  Лейло & <b> | ; `x`\n\nEOF\nwc -c ~/laylo_reply.md";
    const log = eventStatusLine({ kind: "command", text: command });

    expect(rendered(workDocument(log, true))).toEqual({
      summary: "Wrote '~/laylo_reply.md'",
      blocks: [workAction("Wrote", "~/laylo_reply.md")],
    });
    expect(rendered(workDocument(log)).blocks).toEqual([workAction("Wrote", "~/laylo_reply.md")]);
  });

  test("arbitrary commands render their activity literally in live and final states", () => {
    const commands = hostileCommands(400);
    for (const index of commands.keys()) {
      const recent = commands.slice(Math.max(0, index - 7), index + 1);
      const lines = recent.map((text) => eventStatusLine({ kind: "command", text }));
      const activities = lines.map((line) => {
        const text = visibleTerminalCommand(line.slice("command: ".length));
        const { verb, detail } = commandActivity(text) ?? {
          verb: "Run",
          detail: text || "terminal command",
        };
        return { verb, detail: detail?.replaceAll(/\s+/g, " ").trim() || null };
      });
      const expected = activities.map(({ verb, detail }) =>
        detail === null ? [{ type: "bold", text: verb }] : workAction(verb, detail),
      );
      const live = rendered(workDocument(lines.join("\n\n"), true));
      const final = rendered(workDocument(lines.join("\n\n")));
      const latest = activities.at(-1);

      expect(live.blocks).toEqual(expected);
      expect(final).toEqual({ summary: "Ход работы", blocks: expected });
      expect(live.summary).toBe(
        latest?.detail === null ? latest.verb : `${latest?.verb} '${latest?.detail}'`,
      );
    }
  });
});

test("renders concrete tool activity in the work dropdown", () => {
  const status = [
    "tool: Searched for 'latest Codex release' [tool-call:one]",
    "tool: Used 'image_gen' [tool-call:two]",
    "tool: Loaded tools 'WebSearch, WebFetch' [tool-call:three]",
    "command: /bin/bash -lc 'rg -n presentation src tests'",
    "status: Готово",
  ].join("\n\n");

  expect(rendered(workDocument(status))).toEqual({
    summary: "Ход работы",
    blocks: [
      workAction("Searched for", "latest Codex release"),
      workAction("Used", "image_gen"),
      workAction("Loaded tools", "WebSearch, WebFetch"),
      workAction("Searched files for", "presentation"),
    ],
  });
  expect(workDocument(status)).not.toContain("Использованные инструменты");
});

test("uses the latest visible activity as the live title", () => {
  const status = [
    "commentary: Проверяю код",
    "command: /bin/bash -lc 'ls'",
    "tool: Used 'apply_patch' [tool-call:one]",
  ].join("\n\n");
  const title = (log: string) => rendered(workDocument(log, true)).summary;

  expect(title(status)).toBe("Used 'apply_patch'");
  expect(title(`${status}\n\ncommentary: Проверяю код`)).toBe("Used 'apply_patch'");
  expect(title(`${status}\n\ncommand:   grep -rn  '<код>' src  `)).toBe(
    "Searched files for '<код>'",
  );
  expect(title(`${status}\n\ncommand: ${"🙂".repeat(90)}`)).toBe(`Ran '${"🙂".repeat(74)}…`);
});

test("removes shell quoting from a command with quoted arguments", () => {
  const status = `command: ${String.raw`/bin/bash -lc 'grep -rn '\''a b'\'' src'`}`;

  expect(rendered(workDocument(status)).blocks).toEqual([workAction("Searched files for", "a b")]);
});

test("leaves narrative out of the history next to concrete actions", () => {
  expect(
    workDocument(
      [
        "commentary: Проверяю **код** и `конфигурацию`.",
        "command: git diff -- src/agent/router/presentation.ts",
        "reasoning: Теперь поправлю файл.",
        "tool: Used 'apply_patch' [tool-call:patch-1]",
      ].join("\n\n"),
    ),
  ).toBe(
    "<details><summary>Ход работы</summary>\n\n- **Checked git** <code>diff src/agent/router/presentation\\.ts</code>\n- **Used** <code>apply\\_patch</code>\n\n</details>",
  );
});

test("keeps the work summary stable across repeated renders", () => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    expect(workDocument("status: Готово")).toBe("");
  }
});

test("omits the work summary from failures without visible activity", () => {
  expect(failedDocument("status: Готово", "error")).toBe(failureMessage("error"));
});

test("hides Loylebucks help in the disabled runtime mode", () => {
  expect(helpMessage(false)).not.toContain("/bucks");
  expect(helpMessage(true)).toContain("/bucks");
  expect(leylobucksModeMessage(false)).toContain("Сохранённые балансы и история");
});

test("renders a compact Loylebucks quiz with answer buttons", () => {
  const action = {
    kind: "started",
    status: {
      userId: 7,
      balance: -1,
      catgirlMessages: 0,
      nextQuizSize: 5,
      quiz: null,
    },
    question: {
      category: "тест",
      prompt: "Какой вариант правильный?",
      options: ["Первый", "Второй", "Третий", "Четвёртый"],
      correctIndex: 1,
    },
    review: null,
    correct: null,
    questionCount: 4,
    correctCount: 0,
    nextQuizSize: null,
  } as const;

  const message = leylobucksQuizMessage(action);
  expect(message).toContain("Вопрос 1/4 · тест · Счёт: 0/4");
  expect(message).toContain(
    '<tg-button-row align="center"><tg-button type="callback_data" style="primary" data="quiz:A">Первый</tg-button></tg-button-row>\n<tg-button-row align="center"><tg-button type="callback_data" style="primary" data="quiz:B">Второй</tg-button></tg-button-row>',
  );
  expect(message).toContain(
    '<tg-button-row align="center"><tg-button type="callback_data" style="primary" data="quiz:C">Третий</tg-button></tg-button-row>\n<tg-button-row align="center"><tg-button type="callback_data" style="primary" data="quiz:D">Четвёртый</tg-button></tg-button-row>',
  );
  expect(message).toContain("> Какой вариант правильный?");
  expect(message).not.toContain("# 🧠 Викторина");
  expect(message).not.toContain("Викторина продолжается");
  expect(message).not.toContain("| Вариант | Ответ |");
  expect(message).not.toContain("Порог");
  expect(message).not.toContain("**Ответ:**");
});

test("renders every final quiz answer with a clear correctness marker", () => {
  const message = leylobucksQuizMessage({
    kind: "failed",
    status: {
      userId: 7,
      balance: -1,
      catgirlMessages: 0,
      nextQuizSize: 6,
      quiz: null,
    },
    question: null,
    review: [
      {
        question: {
          category: "тест",
          prompt: "Первый вопрос?",
          options: ["Верный ответ", "Другой ответ"],
          correctIndex: 0,
        },
        answerIndex: 0,
        correct: true,
      },
      {
        question: {
          category: "тест",
          prompt: "Второй вопрос?",
          options: ["Неверный ответ", "Верный ответ"],
          correctIndex: 1,
        },
        answerIndex: 0,
        correct: false,
      },
    ],
    correct: false,
    questionCount: 2,
    correctCount: 1,
    nextQuizSize: 3,
  });

  expect(message).toContain("## Разбор ответов");
  expect(message).toContain("✅ **1.** Первый вопрос?");
  expect(message).toContain("**Твой ответ:** Верный ответ");
  expect(message).toContain("❌ **2.** Второй вопрос?");
  expect(message).toContain("**Твой ответ:** Неверный ответ");
  expect(message).toContain("**Правильный ответ:** Верный ответ");
});

test("renders a test bump together with the resulting large balance", () => {
  const message = leylobucksTestBumpMessage({
    amount: 1_000_000,
    statusView: {
      userId: 7,
      balance: 1_000_000,
      catgirlMessages: 0,
      nextQuizSize: 5,
      quiz: null,
    },
  });

  expect(message).toContain("Начислено: **+1 000 000 лейлобаксов**");
  expect(message).toContain("| Баланс | **1 000 000** |");
});

test("renders the Loylebucks status as compact rich sections", () => {
  const message = leylobucksStatusMessage({
    userId: 7,
    balance: 1_000_000,
    catgirlMessages: 10,
    nextQuizSize: 5,
    quiz: null,
  });

  expect(message).toContain("# 💰 Лейлобаксы");
  expect(message).toContain("| Баланс | **1 000 000** |");
  expect(message).toContain("| `/bucks buy 500` | **500** | 10 сообщений |");
  expect(message).toContain("<details><summary>Команды</summary>");
  expect(message).not.toContain("Магазин:\n- 100");
});

test("keeps purchase, blocked, and earned-bucks messages scannable", () => {
  const status = {
    userId: 7,
    balance: -40,
    catgirlMessages: 0,
    nextQuizSize: 5,
    quiz: null,
  } as const;

  const purchase = leylobucksPurchaseMessage({
    status: "purchased",
    package: { cost: 500, messages: 10 },
    statusView: { ...status, balance: 120, catgirlMessages: 10 },
  });
  expect(purchase).toContain("# ✅ Покупка оформлена");
  expect(purchase).toContain("| Добавлено | **10 сообщений** |");
  expect(purchase).toContain("## После покупки");
  expect(purchase).not.toContain("# 💰 Лейлобаксы");

  const blocked = leylobucksBlockedMessage(status);
  expect(blocked).toContain("# ⛔ Запрос заблокирован");
  expect(blocked).toContain("## Как продолжить");
  expect(blocked).toContain("**4**");

  const footer = leylobucksFooter({
    qualityScore: 82,
    delta: 64,
    balance: 1_000_064,
    catgirlMode: true,
    catgirlMessagesLeft: 9,
    assessmentReason: "Уместная шутка <script> & пояснение.",
  });
  expect(footer).toContain("<details><summary>💰 Лейлобаксы · +64 · баланс 1 000 064</summary>");
  expect(footer).toContain("| Оценка запроса | **82/100** |");
  expect(footer).toContain("| Осталось сообщений | **9** |");
  expect(footer).toContain("Уместная шутка &lt;script&gt; &amp; пояснение.");
});

test("explains a busy Codex thread without exposing CLI diagnostics", () => {
  const message = failureMessage(
    "Codex exited with 1: thread-store conflict: thread abc already has an active writer",
  );

  expect(message).toBe(
    "Не получилось продолжить задачу: этот Codex-тред уже занят другим запросом.\n\nДождись завершения текущей задачи и отправь запрос ещё раз — одновременно выполнять два запроса в одном треде нельзя.",
  );
  expect(message).not.toContain("thread-store conflict");
  expect(message).not.toContain("active writer");
});

test("keeps the work history in a failure document", () => {
  const message = failedDocument(
    "command: loylex archive",
    "TypeError: The socket connection was closed unexpectedly",
  );

  expect(message).toContain("<summary>Ход работы</summary>");
  expect(message).toContain("- **Used loylex** <code>archive</code>");
  expect(message).toContain("Не получилось завершить задачу.");
  expect(message).toContain("The socket connection was closed unexpectedly");
});

test("hides bare Codex writer conflict diagnostics", () => {
  const message = failureMessage(
    "thread 01a1446d-0172-7ea1-8a00-ecf085d5b340 already has an active writer",
  );
  expect(message).toContain("этот Codex-тред уже занят");
  expect(message).not.toContain("active writer");
  expect(message).not.toContain("01a1446d");
});
