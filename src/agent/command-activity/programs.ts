import { basename, type ShellCommand } from "../../shared/shell-syntax.ts";
import { listed, optionValue, positional, preview } from "./arguments.ts";
import {
  gitActivity,
  installers,
  interpreterActivity,
  loylexActivity,
  packageActivity,
  requestActivity,
  scriptRunnerActivity,
} from "./developer-tools.ts";
import {
  archiveActivity,
  findActivity,
  mediaActivity,
  searchActivity,
  streamEditorActivity,
} from "./file-tools.ts";
import {
  type Candidate,
  candidate,
  execution,
  filtering,
  inspection,
  listing,
  mutation,
  navigation,
  network,
  printing,
  reading,
  setup,
  system,
  testing,
  transfer,
  unknown,
} from "./weights.ts";

const ignored = new Set([
  "export",
  "set",
  "unset",
  "shopt",
  "trap",
  "local",
  "read",
  "wait",
  "return",
  "exit",
  "break",
  "continue",
  "true",
  "false",
  ":",
  "test",
  "[",
  "[[",
  "pushd",
  "popd",
  "clear",
  "declare",
  "case",
]);
const filterPrograms = new Set(["head", "tail", "sort", "uniq", "wc", "tr", "cut", "column"]);
const systemPrograms = new Set([
  "ps",
  "top",
  "htop",
  "free",
  "uptime",
  "nproc",
  "lscpu",
  "uname",
  "whoami",
  "id",
  "printenv",
  "hostname",
  "date",
  "df",
  "fc-list",
  "lsblk",
  "ulimit",
]);
const readers = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "nl",
  "bat",
  "file",
  "stat",
  "xxd",
  "hexdump",
  "od",
  "strings",
  "md5sum",
  "sha256sum",
  "sha1sum",
  "zcat",
]);
const searchers = new Set(["grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ack"]);

export function programActivity(command: ShellCommand, words: string[]): Candidate | null {
  const [path = "", ...args] = words;
  const program = basename(path);
  const files = positional(args);
  const piped = command.piped;

  if (/^python[\d.]*$/.test(program) || program === "pypy3") {
    return interpreterActivity("Python", args);
  }
  if (program === "node" || program === "deno" || program === "tsx" || program === "ts-node") {
    if (program === "deno" && files[0] === "run") return interpreterActivity("Deno", args.slice(1));
    return interpreterActivity("Node", args);
  }
  if (searchers.has(program)) return searchActivity(program, args, piped);
  if (readers.has(program)) {
    if (program === "cat" && files.length === 0) {
      return command.outputs[0] ? candidate("Wrote", command.outputs[0], mutation) : null;
    }
    if (filterPrograms.has(program) && files.length === 0) return null;
    const followed =
      program === "tail" && args.some((argument) => /^-[a-zA-Z]*[fF]/.test(argument));
    const valued = new Set(["-n", "-c"]);
    const targets = positional(args, valued);
    if (targets.length === 0) return null;
    return candidate(followed ? "Watched" : "Read", listed(targets), reading);
  }
  if (filterPrograms.has(program)) {
    if (files.length === 0) return null;
    return program === "wc"
      ? candidate("Counted", listed(files), system)
      : candidate("Read", listed(files), reading);
  }

  switch (program) {
    case "loylex":
      return loylexActivity(args);
    case "curl":
    case "wget":
    case "http":
    case "https":
    case "xh":
      return requestActivity(program, args);
    case "git":
      return gitActivity(args, command.heredoc);
    case "gh":
      return candidate("Ran GitHub CLI", files.slice(0, 2).join(" ") || null, network);
    case "codex":
    case "claude":
      return candidate(
        `Ran ${program === "codex" ? "Codex" : "Claude"}`,
        files[0] === "exec" ? preview(files[1]) : (files[0] ?? null),
        testing,
      );
    case "bun":
    case "npm":
    case "pnpm":
    case "yarn":
      return (
        scriptRunnerActivity(program, args) ??
        (program === "bun" ? interpreterActivity("Bun", args) : candidate("Ran", program, unknown))
      );
    case "npx":
    case "bunx":
    case "pnpx":
      return candidate("Ran", files.slice(0, 2).join(" ") || null, execution);
    case "pytest":
      return candidate("Ran tests", files[0] ?? null, testing);
    case "cargo":
    case "go":
      if (files[0] === "test") return candidate("Ran tests", files[1] ?? null, testing);
      if (installers[program]?.has(files[0] ?? "")) return packageActivity(args);
      return candidate(`Ran ${program}`, files.join(" ") || null, execution);
    case "tsc":
      return candidate("Type-checked", files[0] ?? null, execution);
    case "make":
      return candidate("Built", files[0] ?? null, execution);
    case "sed":
    case "awk":
    case "gawk":
    case "jq":
      return streamEditorActivity(program, args);
    case "find":
    case "fd":
      return findActivity(args);
    case "ls":
    case "tree":
    case "exa":
    case "eza":
      return candidate("Listed files", listed(files) ?? ".", listing);
    case "du":
      return candidate("Checked disk usage", listed(files), system);
    case "rm":
    case "rmdir":
    case "unlink":
    case "shred":
      return candidate("Deleted", listed(files), system);
    case "cp":
    case "mv":
    case "rsync":
    case "scp":
      return candidate(
        program === "mv" ? "Moved" : "Copied",
        files.length > 1 ? `${listed(files.slice(0, -1))} → ${files.at(-1)}` : listed(files),
        transfer,
      );
    case "ln":
      return candidate("Linked", files.at(-1) ?? null, setup);
    case "touch":
      return candidate("Created", listed(files), setup);
    case "mkdir":
      return candidate("Created folder", listed(files), setup);
    case "chmod":
    case "chown":
      return candidate("Changed permissions", listed(files.slice(1)), setup);
    case "tee":
      return candidate("Wrote", listed(files), mutation);
    case "echo":
    case "printf":
      return command.outputs[0]
        ? candidate("Wrote", command.outputs[0], mutation)
        : candidate("Printed", preview(files.join(" ")), printing);
    case "tar":
    case "zip":
    case "unzip":
    case "gunzip":
    case "7z":
      return archiveActivity(program, args);
    case "ffmpeg":
    case "ffprobe":
    case "magick":
    case "convert":
    case "identify":
    case "mediainfo":
      return mediaActivity(program, args);
    case "pdftotext":
    case "pdfinfo":
    case "pdftoppm":
      return candidate("Read PDF", files[0] ? basename(files[0]) : null, reading);
    case "pgrep":
      return candidate("Checked processes", files.at(-1) ?? null, system);
    case "kill":
    case "pkill":
    case "killall":
      return candidate("Stopped process", files.at(-1) ?? null, mutation);
    case "systemctl":
      return candidate("Managed service", files.join(" ") || null, mutation);
    case "journalctl":
      return candidate("Read logs", optionValue(args, ["-u", "--unit"]), reading);
    case "crontab":
      return candidate(
        args.includes("-l") ? "Checked crontab" : "Changed crontab",
        null,
        args.includes("-l") ? system : mutation,
      );
    case "sqlite3":
      return candidate("Queried database", files[0] ? basename(files[0]) : null, inspection);
    case "yt-dlp":
    case "gallery-dl":
    case "aria2c":
      return candidate(
        "Downloaded",
        files.find((value) => value.includes("://")) ?? files[0] ?? null,
        network,
      );
    case "ssh":
      return candidate("Connected to", files[0] ?? null, network);
    case "which":
    case "type":
    case "whereis":
      return candidate("Checked", listed(files), filtering);
    case "sleep":
      return candidate(
        "Waited",
        files[0] ? `${files[0]}${/^\d+$/.test(files[0]) ? "s" : ""}` : null,
        setup,
      );
    case "cd":
      return candidate("Changed directory", files[0] ?? "~", navigation);
    case "source":
    case ".":
      return candidate("Loaded", files[0] ?? null, navigation);
    default:
      if (installers[program]?.has(files[0] ?? "")) return packageActivity(args);
      if (systemPrograms.has(program)) return candidate("Checked system", program, system);
      if (ignored.has(program)) return null;
      return candidate(
        "Ran",
        path.includes("/") || !/^[a-z][\w-]*$/.test(files[0] ?? "")
          ? program
          : `${program} ${files[0]}`,
        unknown,
      );
  }
}
