import { basename } from "../../shared/shell-syntax.ts";

export function positional(args: string[], valued: Set<string> = new Set()): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (argument === "--") return [...values, ...args.slice(index + 1)];
    if (argument.startsWith("-") && argument !== "-" && !/^-\d/.test(argument)) {
      if (valued.has(argument)) index += 1;
    } else {
      values.push(argument);
    }
  }
  return values;
}

export function optionValue(args: string[], names: string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    for (const name of names) {
      if (argument === name) return args[index + 1] ?? null;
      if (name.startsWith("--") && argument.startsWith(`${name}=`)) {
        return argument.slice(name.length + 1);
      }
    }
  }
  return null;
}

export function listed(paths: string[]): string | null {
  const [first] = paths;
  if (first === undefined) return null;
  return paths.length > 1 ? `${first} +${paths.length - 1}` : first;
}

export function preview(text: string | undefined): string | null {
  const line = text
    ?.split("\n")
    .map((value) => value.replaceAll(/[*_`#>]/g, "").trim())
    .find(Boolean);
  return line ?? null;
}

export function displayUrl(url: string): string {
  const withoutScheme = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^www\./, "");
  return withoutScheme.replace(/[?#].*$/, "").replace(/\/$/, "");
}

export function stripWrappers(words: string[]): string[] {
  let rest = words;
  for (;;) {
    while (rest[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(rest[0])) {
      rest = rest.slice(1);
    }
    const program = rest[0];
    if (program === undefined) return rest;
    const args = rest.slice(1);
    const skip = (valued: Set<string>, counts: number) => {
      let index = 0;
      while (index < args.length && (args[index] ?? "").startsWith("-")) {
        index += valued.has(args[index] ?? "") ? 2 : 1;
      }
      return args.slice(index + counts);
    };
    switch (basename(program)) {
      case "timeout":
        rest = skip(new Set(["-s", "-k", "--signal", "--kill-after"]), 1);
        break;
      case "sudo":
        rest = skip(new Set(["-u", "-g", "-C"]), 0);
        break;
      case "env":
        rest = skip(new Set(["-u", "-C", "-S"]), 0);
        break;
      case "time":
        rest = skip(new Set(["-f", "-o", "--format", "--output"]), 0);
        break;
      case "nohup":
      case "setsid":
      case "exec":
      case "stdbuf":
      case "unbuffer":
        rest = skip(new Set(), 0);
        break;
      case "nice":
      case "ionice":
        rest = skip(new Set(["-n", "-c"]), 0);
        break;
      case "xargs":
        rest = skip(new Set(["-I", "-n", "-P", "-L", "-d", "-a", "-E"]), 0);
        break;
      case "watch":
        rest = skip(new Set(["-n"]), 0);
        break;
      case "command":
        if (args[0] === "-v" || args[0] === "-V") return rest;
        rest = args;
        break;
      default:
        return rest;
    }
  }
}
