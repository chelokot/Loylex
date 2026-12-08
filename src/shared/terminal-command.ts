import { basename, parseShell, shellNames } from "./shell-syntax.ts";

function isCommandOption(value: string): boolean {
  return value === "--command" || /^-[^-]*c$/u.test(value);
}

/**
 * Codex's terminal bridge may report the launcher instead of the command body,
 * for example `/bin/bash -lc 'rg -n foo src'`. Keep only the body for the
 * user-facing progress history. Unknown or malformed forms are preserved.
 */
export function visibleTerminalCommand(command: string): string {
  const original = command.trim();
  const script = parseShell(original);
  const [launcher] = script.commands;
  if (!script.complete || script.commands.length !== 1 || !launcher) {
    return original;
  }
  const words = launcher.words.map((word) => word.text);
  if (words.length < 3 || !shellNames.has(basename(words[0] ?? ""))) {
    return original;
  }

  for (let index = 1; index < words.length; index += 1) {
    const option = words[index];
    if (option === "--") {
      break;
    }
    if (!option || !isCommandOption(option)) {
      continue;
    }
    const body = words[index + 1]?.trim();
    return body || original;
  }
  return original;
}
