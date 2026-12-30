import { basename } from "../shell-syntax.ts";
import { archiveQueryActivity } from "./archive-query.ts";
import { displayUrl, listed, optionValue, positional, preview } from "./arguments.ts";
import {
  type Candidate,
  candidate,
  cloning,
  committing,
  delivery,
  execution,
  inspection,
  installation,
  mutation,
  network,
  publishing,
  reading,
  rewriting,
  testing,
  unknown,
} from "./weights.ts";

export const installers: Record<string, Set<string>> = {
  pip: new Set(["install"]),
  pip3: new Set(["install"]),
  uv: new Set(["add", "pip"]),
  npm: new Set(["install", "i", "ci", "add"]),
  pnpm: new Set(["install", "i", "add"]),
  yarn: new Set(["add", "install"]),
  bun: new Set(["add", "install", "i"]),
  apt: new Set(["install"]),
  "apt-get": new Set(["install"]),
  dnf: new Set(["install"]),
  yum: new Set(["install"]),
  apk: new Set(["add"]),
  cargo: new Set(["install", "add"]),
  gem: new Set(["install"]),
  go: new Set(["install", "get"]),
  brew: new Set(["install"]),
};

export function loylexActivity(args: string[]): Candidate {
  const values = positional(args, new Set(["--reply-to", "--thread", "--limit", "--max-rows"]));
  const [subcommand, ...rest] = values;
  switch (subcommand) {
    case "t3": {
      const action = positional(args.slice(1), new Set(["--purpose"]))[0];
      const label = new Map([
        ["run", "Запускаю задачу T3"],
        ["send", "Продолжаю тред T3"],
        ["read", "Читаю ответ T3"],
        ["result", "Получаю результат T3"],
        ["status", "Проверяю статус T3"],
        ["projects", "Ищу проект T3"],
        ["sessions", "Ищу тред T3"],
        ["stop", "Останавливаю задачу T3"],
      ]).get(action ?? "");
      return candidate(
        label ?? "T3",
        preview(optionValue(args, ["--purpose"]) ?? undefined),
        execution,
      );
    }
    case "send":
      return candidate("Sent message", preview(rest[1]), delivery);
    case "upload":
    case "upload-album":
    case "upload-animation":
    case "upload-voice":
      return candidate("Uploaded", listed(rest.slice(1).map(basename)), delivery);
    case "telegram":
      return candidate("Called Telegram", rest[0] ?? null, delivery);
    case "forward":
      return candidate("Forwarded message", null, delivery);
    case "delete":
      return candidate("Deleted message", null, delivery);
    case "silent":
      return candidate("Stayed silent", null, delivery);
    case "approve":
      return rest[0] === "status"
        ? candidate("Checked approval", rest[1] ?? null, inspection)
        : candidate(
            "Requested approval",
            /"kind"\s*:\s*"(\w+)"/.exec(rest[0] ?? "")?.[1] ?? null,
            publishing,
          );
    case "query":
      return archiveQueryActivity(rest[0], rest[1], rest[2]);
    case "memory":
      return rest[0] === "search"
        ? candidate("Searched memory for", rest[1] ?? null, inspection)
        : candidate("Queried memory", rest[1] ?? null, inspection);
    case "media":
      return candidate("Downloaded media", null, mutation);
    default:
      return candidate("Used loylex", subcommand ?? null, unknown);
  }
}

export function requestActivity(program: string, args: string[]): Candidate {
  const url = args.find((argument) => /^[a-z][a-z0-9+.-]*:\/\//i.test(argument));
  const explicitMethod = optionValue(args, ["-X", "--request"]);
  const sendsBody = args.some((argument) =>
    /^(?:-d|-F|--data.*|--form|--json|--upload-file|-T)$/.test(argument),
  );
  const forcedGet = args.some((argument) => /^-[a-zA-Z]*G[a-zA-Z]*$|^--get$/.test(argument));
  const method = (explicitMethod ?? (sendsBody && !forcedGet ? "POST" : "GET")).toUpperCase();
  const target = url ? displayUrl(url) : (positional(args)[0] ?? program);
  const github = /^loylex-bridge(?::\d+)?\/v1\/github\/(.+)$/.exec(target);
  if (github) {
    return candidate("Called GitHub API", `${method} ${github[1] ?? ""}`, network);
  }
  if (method === "GET") return candidate("Fetched", target, network);
  return candidate(method === "POST" ? "Posted to" : `Sent ${method} to`, target, network);
}

function commitMessage(args: string[], heredoc: string | null): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (/^-[a-zA-Z]*m$/.test(argument)) return args[index + 1] ?? null;
    if (argument.startsWith("--message=")) return argument.slice("--message=".length);
    if (/^-[a-zA-Z]*F$/.test(argument) && args[index + 1] === "-") return heredoc;
  }
  return null;
}

export function gitActivity(args: string[], heredoc: string | null): Candidate {
  let index = 0;
  while ((args[index] ?? "").startsWith("-")) {
    index += ["-C", "-c", "--git-dir", "--work-tree"].includes(args[index] ?? "") ? 2 : 1;
  }
  const subcommand = args[index] ?? "git";
  const rest = args.slice(index + 1);
  const values = positional(rest, new Set(["-m", "-b", "-c", "-B", "-C", "-u", "--depth", "-n"]));
  switch (subcommand) {
    case "clone":
      return candidate(
        "Cloned",
        values[0] ? displayUrl(values[0]).replace(/\.git$/, "") : null,
        cloning,
      );
    case "push":
      return candidate("Pushed", values[1] ?? values[0] ?? null, publishing);
    case "commit":
      return candidate("Committed", preview(commitMessage(rest, heredoc) ?? undefined), committing);
    case "merge":
    case "rebase":
    case "cherry-pick":
    case "revert":
    case "reset":
    case "restore":
      return candidate(`Ran git ${subcommand}`, values[0] ?? null, rewriting);
    case "pull":
      return candidate("Pulled", values.join(" ") || null, network);
    case "fetch":
      return candidate("Fetched git", values.join(" ") || null, inspection);
    case "switch":
    case "checkout":
      return candidate(
        "Switched to",
        optionValue(rest, ["-c", "-b", "-B", "-C"]) ?? values[0] ?? null,
        mutation,
      );
    case "add":
      return candidate("Staged", listed(values), mutation);
    default:
      return candidate("Checked git", [subcommand, ...values].join(" "), reading);
  }
}

export function interpreterActivity(language: string, args: string[]): Candidate {
  const valued = new Set(["-W", "-X", "-r", "--require", "--import", "--loader"]);
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (argument === "-m") {
      const module = args[index + 1] ?? null;
      if (module === "pip") return packageActivity(args.slice(index + 2));
      if (module === "pytest" || module === "unittest")
        return candidate("Ran tests", module, testing);
      return candidate(`Ran ${language}`, module, execution);
    }
    if (["-c", "-e", "--eval", "-p", "--print"].includes(argument) || argument === "-") {
      return candidate(`Ran ${language}`, null, execution);
    }
    if (valued.has(argument)) {
      index += 1;
    } else if (!argument.startsWith("-")) {
      return candidate(`Ran ${language}`, argument, execution);
    }
  }
  return candidate(`Ran ${language}`, null, execution);
}

export function packageActivity(args: string[]): Candidate {
  const packages = positional(args, new Set(["-r", "-t", "--target", "-c", "--index-url"]));
  const names = packages[0] === "install" || packages[0] === "add" ? packages.slice(1) : packages;
  return candidate("Installed", listed(names), installation);
}

export function scriptRunnerActivity(program: string, args: string[]): Candidate | null {
  const [subcommand, target] = positional(args);
  if (subcommand === undefined) return null;
  if (installers[program]?.has(subcommand)) {
    return candidate("Installed", listed(positional(args).slice(1)), installation);
  }
  if (subcommand === "test" || (subcommand === "run" && /^(?:test|check)/.test(target ?? ""))) {
    return candidate("Ran tests", subcommand === "run" ? (target ?? null) : null, testing);
  }
  if (subcommand === "run") return candidate("Ran script", target ?? null, execution);
  if (subcommand === "x" || subcommand === "exec") {
    return candidate("Ran", positional(args).slice(1, 3).join(" ") || null, execution);
  }
  return null;
}
