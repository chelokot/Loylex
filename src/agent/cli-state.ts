import { chatIdArgument, positiveIdArgument } from "./cli-router.ts";
import { stateDatabasePath } from "./config.ts";
import { StateDatabase } from "./state/database.ts";

export type StateCommand = "usage" | "bucks-mode" | "trigger";

function usageReport(database: StateDatabase, arguments_: string[]): unknown {
  const usage = "Usage: loylex usage [CHAT_ID] [LIMIT]";
  const [rawChatId, rawLimit = "100"] = arguments_;
  const limit = positiveIdArgument(rawLimit, usage);
  if (arguments_.length > 2 || limit > 1_000) throw new Error(usage);
  return database.usageReport(
    rawChatId === undefined ? null : chatIdArgument(rawChatId, usage),
    limit,
  );
}

function bucksMode(database: StateDatabase, arguments_: string[]): unknown {
  const usage = "Usage: loylex bucks-mode USER_ID on|off";
  const [rawUserId, mode] = arguments_;
  const userId = positiveIdArgument(rawUserId, usage);
  if ((mode !== "on" && mode !== "off") || arguments_.length !== 2) throw new Error(usage);
  database.setLeylobucksEnabled(userId, mode === "on");
  return { userId, enabled: mode === "on" };
}

function trigger(database: StateDatabase, arguments_: string[]): unknown {
  const usage = "Usage: loylex trigger list | add NAME | remove NAME";
  const [operation, name] = arguments_;
  if (operation === "list" && arguments_.length === 1) return database.triggerNames();
  if (name === undefined || name.trim() === "" || arguments_.length !== 2) throw new Error(usage);
  if (operation === "add") database.addTriggerName(name);
  else if (operation === "remove") database.removeTriggerName(name);
  else throw new Error(usage);
  return database.triggerNames();
}

const stateCommands = { usage: usageReport, "bucks-mode": bucksMode, trigger };

export function runStateCommand(command: StateCommand, arguments_: string[]): unknown {
  const database = new StateDatabase(stateDatabasePath());
  try {
    return stateCommands[command](database, arguments_);
  } finally {
    database.close();
  }
}
