import { visibleTerminalCommand } from "../../shared/terminal-command.ts";
import { type Activity, commandActivity } from "../command-activity.ts";

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function literalMarkdown(value: string): string {
  return escapeHtml(value).replaceAll(/[!#$()*+\-.=>[\\\]_`{|}~]/g, "\\$&");
}

const maxActivityDetailCharacters = 160;
const maxWorkTitleCharacters = 80;
const workTitle = "Ход работы";
const noActivityYet = "&#160;";

function compactActivityText(value: string, limit = 600): string {
  const compact = value.replaceAll(/\s+/g, " ").trim();
  if (compact.length <= limit) {
    return compact;
  }
  const characters = Array.from(compact);
  return characters.length <= limit
    ? compact
    : `${characters
        .slice(0, limit - 1)
        .join("")
        .trimEnd()}…`;
}

function stripToolCallMarker(text: string): string {
  const marker = " [tool-call:";
  const markerStart = text.lastIndexOf(marker);
  return markerStart >= 0 && text.endsWith("]") ? text.slice(0, markerStart).trim() : text.trim();
}

const labeledTool = /^([A-Z][a-z]+(?: [a-z]+)*) '([\s\S]*)'$/;

function toolEntry(text: string): Activity {
  const visible = stripToolCallMarker(text);
  const match = visible.match(labeledTool);
  if (match) {
    return { verb: match[1] ?? "Used", detail: match[2]?.replaceAll("\\'", "'") ?? null };
  }
  return { verb: "Used", detail: visible || "unknown" };
}

function commandEntry(text: string): Activity {
  const command = visibleTerminalCommand(text);
  return commandActivity(command) ?? { verb: "Run", detail: command || "terminal command" };
}

function compactEntry({ verb, detail }: Activity): Activity {
  const compact = detail === null ? "" : compactActivityText(detail, maxActivityDetailCharacters);
  return { verb, detail: compact || null };
}

function activityEntries(status: string): Activity[] {
  const entries: { kind: string; text: string }[] = [];
  for (const entry of status.split("\n\n")) {
    const separator = entry.indexOf(":");
    const kind = separator === -1 ? "status" : entry.slice(0, separator);
    if (kind === "command" || kind === "tool") {
      entries.push({ kind, text: entry.slice(separator + 1).trim() });
    }
  }
  return entries
    .slice(-8)
    .map(({ kind, text }) =>
      compactEntry(kind === "command" ? commandEntry(text) : toolEntry(text)),
    );
}

function activityText({ verb, detail }: Activity): string {
  return detail === null ? verb : `${verb} '${detail}'`;
}

function inlineCode(value: string): string {
  return `<code>${literalMarkdown(value)}</code>`;
}

function formattedActivityLine({ verb, detail }: Activity): string {
  const action = `- **${literalMarkdown(verb)}**`;
  return detail === null ? action : `${action} ${inlineCode(detail)}`;
}

export function workDocument(status: string, live = false): string {
  const activity = activityEntries(status);
  const latest = activity.at(-1);
  if (!latest && !live) {
    return "";
  }
  const title =
    live && latest ? compactActivityText(activityText(latest), maxWorkTitleCharacters) : workTitle;
  const history = activity.map(formattedActivityLine).join("\n") || noActivityYet;
  return `<details><summary>${literalMarkdown(title)}</summary>\n\n${history}\n\n</details>`;
}

export function activityLines(status: string): string[] {
  return activityEntries(status).map(activityText);
}

export function failureMessage(error: string): string {
  if (
    /\bthread(?:-store conflict\b[\s\S]*\bactive writer\b|\s+\S+\s+already has an active writer\b)/i.test(
      error,
    )
  ) {
    return "Не получилось продолжить задачу: этот Codex-тред уже занят другим запросом.\n\nДождись завершения текущей задачи и отправь запрос ещё раз — одновременно выполнять два запроса в одном треде нельзя.";
  }
  return `Не получилось завершить задачу.\n\n\`\`\`text\n${error.slice(0, 2_000)}\n\`\`\``;
}

export function failedDocument(status: string, error: string): string {
  const work = workDocument(status);
  return work ? `${work}\n\n${failureMessage(error)}` : failureMessage(error);
}

export function helpMessage(): string {
  return [
    "# 🤖 Loylex — универсальный Linux-агент",
    "",
    "## Как общаться",
    "",
    "- В личке обычное сообщение продолжает последний Codex-тред без reply.",
    "- Ответ на старое сообщение переключает запрос в тред этого сообщения.",
    "- `лойлекс сообщение /blind` или `/blind сообщение` — новый тред без истории чата.",
    "- `/newchat сообщение` начинает новый чистый тред.",
    "- В группах используй `Лойлекс, ...`, упоминание бота или reply на сообщение Loylex.",
    "",
    "## Команды",
    "",
    "| Команда | Что делает |",
    "| --- | --- |",
    "| `/mines` | Сапёр: новый забег; `/mines КОД` — то же поле, `/mines top КОД` — результаты. |",
    "| `/packer` | Присылает карточку игры Productive Packer; очки попадают в рекорды чата. |",
    "| `/progress` | Оставлять ли ход работы после ответа на твои запросы во всех чатах; по умолчанию он удаляется. |",
    "| `/triggers` | Показывает слова, с которых можно начать сообщение, чтобы я ответил. |",
    "| `/add_trigger слово`, `/remove_trigger слово` | Добавляет или убирает такое слово для всех чатов. |",
    "| `/tasks` | Задачи чата: раскрываются, листаются, останавливаются и продолжаются кнопками. |",
    "| `/steer текст` | Передаёт уточнение в активную задачу ответом на сообщение бота или на свой запрос. |",
    "| `/stop` | Без reply останавливает вашу последнюю активную задачу в этом чате; с reply — задачу рабочего ответа. |",
    "| `/cancel_ID` | Останавливает задачу по ID сообщения. |",
    "| `/resume_ID` | Продолжает прерванную задачу, если сохранился Codex-тред. |",
    "",
    "## Ввод",
    "",
    "Текст, изображения и файлы текущего сообщения передаются агенту через защищённый bridge.",
    "Для напоминаний и периодических действий можно попросить настроить cron/systemd timer на Linux-машине.",
  ].join("\n");
}

export function resumeUnavailableMessage(): string {
  return "Эту задачу пока нельзя продолжить: для неё не сохранился Codex-тред. Запусти её заново новым запросом.";
}

function taskCountLabel(count: number): string {
  const moduloTen = count % 10;
  const moduloHundred = count % 100;
  if (moduloTen === 1 && moduloHundred !== 11) {
    return "задача";
  }
  if (moduloTen >= 2 && moduloTen <= 4 && (moduloHundred < 10 || moduloHundred >= 20)) {
    return "задачи";
  }
  return "задач";
}

export function stopResultMessage(cancelledCount: number): string {
  return cancelledCount > 0
    ? `**Работа остановлена**\n\nОтменено: ${cancelledCount} ${taskCountLabel(cancelledCount)}.`
    : "Сейчас ничего не выполняется.";
}
