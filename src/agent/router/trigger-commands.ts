import type { TelegramMessage } from "../../shared/types.ts";
import type { StateDatabase } from "../state/database.ts";

type TriggerCommand = { kind: "list" } | { kind: "add" | "remove"; name: string };

export function parseTriggerCommand(
  message: TelegramMessage,
  botUsername?: string,
): TriggerCommand | null {
  const match = (message.text ?? "")
    .trim()
    .match(/^\/(triggers|add_trigger|remove_trigger)(?:@([a-z0-9_]+))?(?:\s+(.*))?$/iu);
  if (!match?.[1]) return null;
  if (match[2] && botUsername && match[2].toLowerCase() !== botUsername.toLowerCase()) return null;
  const command = match[1].toLowerCase();
  const name = (match[3] ?? "").trim().toLocaleLowerCase();
  if (command === "triggers") return name ? null : { kind: "list" };
  return { kind: command === "add_trigger" ? "add" : "remove", name };
}

function triggerList(names: readonly string[]): string {
  return names.length === 0
    ? "Триггеров нет: отвечаю только на упоминания и reply."
    : `Триггеры: ${names.map((name) => `\`${name}\``).join(", ")}`;
}

function changeMessage(command: TriggerCommand & { kind: "add" | "remove" }, changed: boolean) {
  const name = `\`${command.name}\``;
  if (command.kind === "add") return changed ? `Добавил ${name}.` : `${name} уже есть.`;
  return changed ? `Убрал ${name}.` : `${name} нет среди триггеров.`;
}

export async function handleTriggerCommand(
  database: StateDatabase,
  updateId: number,
  message: TelegramMessage,
  botUsername: string | undefined,
  send: (text: string) => Promise<void>,
): Promise<boolean> {
  const command = parseTriggerCommand(message, botUsername);
  if (!command) return false;
  if (command.kind === "list") {
    await send(triggerList(database.triggerNames()));
    return true;
  }
  if (!command.name) {
    await send(`Укажи имя: \`/${command.kind}_trigger имя\``);
    return true;
  }
  const changed = database.applyOnce(updateId, () =>
    command.kind === "add"
      ? database.addTriggerName(command.name)
      : database.removeTriggerName(command.name),
  );
  await send(`${changeMessage(command, changed)}\n${triggerList(database.triggerNames())}`);
  return true;
}
