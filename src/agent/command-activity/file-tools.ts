import { basename } from "../../shared/shell-syntax.ts";
import { listed, optionValue, positional } from "./arguments.ts";
import {
  type Candidate,
  candidate,
  filtering,
  inspection,
  listing,
  mutation,
  reading,
  transfer,
} from "./weights.ts";

export function searchActivity(program: string, args: string[], piped: boolean): Candidate {
  const valued = new Set([
    "-e",
    "-f",
    "-m",
    "-A",
    "-B",
    "-C",
    "-g",
    "-t",
    "-T",
    "-d",
    "-D",
    "--glob",
    "--type",
    "--max-count",
    "--regexp",
  ]);
  const pattern = optionValue(args, ["-e", "--regexp"]);
  const values = positional(args, valued);
  const term = pattern ?? values[0] ?? null;
  const paths = pattern === null ? values.slice(1) : values;
  const recursive = program !== "grep" || args.some((argument) => /^-[a-zA-Z]*[rR]/.test(argument));
  return candidate(
    piped && paths.length === 0 ? "Filtered for" : "Searched files for",
    term,
    piped && paths.length === 0
      ? filtering
      : recursive || paths.length > 0
        ? inspection
        : filtering,
  );
}

export function streamEditorActivity(program: string, args: string[]): Candidate | null {
  const inPlace = args.some(
    (argument) => /^-[a-zA-Z]*i/.test(argument) || argument === "--in-place",
  );
  const scripted = optionValue(args, ["-e", "-f", "--expression", "--file"]) !== null;
  const values = positional(args, new Set(["-e", "-f", "-F", "-v", "--expression", "--file"]));
  const files = scripted ? values : values.slice(1);
  if (program === "sed" && inPlace) return candidate("Edited", listed(files), mutation);
  if (files.length === 0) return null;
  return candidate("Read", listed(files), reading);
}

export function findActivity(args: string[]): Candidate {
  const path = args.find((argument) => !argument.startsWith("-")) ?? ".";
  const name = optionValue(args, ["-name", "-iname", "-path"]);
  if (args.includes("-delete")) return candidate("Deleted", name ?? path, mutation);
  return name
    ? candidate("Found files", `${path.replace(/\/$/, "")}/**/${name}`, listing)
    : candidate("Listed files", path, listing);
}

export function archiveActivity(program: string, args: string[]): Candidate {
  if (program === "tar") {
    const mode = args[0] ?? "";
    const archive =
      optionValue(args, ["-f", "--file"]) ??
      positional(args).find((value) => /\.(?:t|tar)/.test(value));
    const extracting = /^-?[a-zA-Z]*x/.test(mode) || args.includes("--extract");
    return candidate(
      extracting ? "Extracted" : "Archived",
      archive ? basename(archive) : null,
      transfer,
    );
  }
  const values = positional(args, new Set(["-d", "-x"]));
  if (program === "zip")
    return candidate("Archived", values[0] ? basename(values[0]) : null, transfer);
  if (args.includes("-l"))
    return candidate("Read", values[0] ? basename(values[0]) : null, reading);
  return candidate("Extracted", values[0] ? basename(values[0]) : null, transfer);
}

export function mediaActivity(program: string, args: string[]): Candidate {
  const last = args.at(-1);
  if (program === "ffprobe" || program === "identify" || program === "mediainfo") {
    const input = optionValue(args, ["-i"]) ?? last;
    return candidate("Inspected media", input ? basename(input) : null, reading);
  }
  return candidate("Rendered", last && last !== "-" ? basename(last) : null, mutation);
}
