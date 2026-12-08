import { basename, parseShell, type ShellCommand, shellNames } from "../shared/shell-syntax.ts";
import { optionValue, stripWrappers } from "./command-activity/arguments.ts";
import { programActivity } from "./command-activity/programs.ts";
import {
  type Activity,
  type Candidate,
  candidate,
  execution,
  inspection,
} from "./command-activity/weights.ts";

export type { Activity } from "./command-activity/weights.ts";

const pipedPenalty = 30;
const nestedPenalty = 30;

const keywords = new Set(["do", "then", "else", "elif", "if", "!", "{", "time"]);
const closers = new Set(["done", "fi", "esac", "}"]);

function withoutKeywords(words: string[]): string[] {
  const start = words.findIndex((word) => !keywords.has(word));
  return start === -1 ? [] : words.slice(start);
}

class Classifier {
  readonly candidates: Candidate[] = [];
  #loops: (number | null)[] = [];
  #waiting: Candidate | null = null;

  constructor(private readonly penalty: number) {}

  add(command: ShellCommand): void {
    for (const word of command.words) {
      for (const body of word.substitutions) this.#nested(body, nestedPenalty);
    }
    const words = withoutKeywords(command.words.map((word) => word.text));
    const [first] = words;
    if (first === undefined) return;
    if (closers.has(first)) {
      if (first === "done") this.#closeLoop();
      return;
    }
    if (first === "for" || first === "select") {
      const items = words.indexOf("in");
      this.#loops.push(items === -1 ? null : words.length - items - 1);
      return;
    }
    if (first === "while" || first === "until") {
      this.#loops.push(null);
      const condition = this.#classify(command, withoutKeywords(words.slice(1)));
      this.#waiting = candidate(
        "Waited for",
        condition?.detail ?? condition?.verb.toLowerCase() ?? null,
        Math.max(inspection, (condition?.weight ?? 0) - 10),
      );
      return;
    }
    const classified = this.#classify(command, words);
    if (classified) this.candidates.push(this.#repeated(classified));
  }

  #closeLoop(): void {
    this.#loops.pop();
    if (this.#waiting && this.#loops.length === 0) {
      this.candidates.push(this.#waiting);
      this.#waiting = null;
    }
  }

  #repeated(classified: Candidate): Candidate {
    const count = this.#loops.find((loop) => loop !== null && loop > 1);
    if (count === undefined || count === null) return classified;
    return {
      ...classified,
      detail: `${classified.detail ?? classified.verb.toLowerCase()} ×${count}`,
    };
  }

  #classify(command: ShellCommand, words: string[]): Candidate | null {
    const unwrapped = stripWrappers(words);
    const program = basename(unwrapped[0] ?? "");
    if (!program) return null;
    if (shellNames.has(program)) {
      const body = optionValue(unwrapped.slice(1), ["-c", "-lc", "-ec", "-xc"]);
      const script = body ?? command.heredoc;
      if (script !== null && (body !== null || !unwrapped[1] || unwrapped[1] === "-s")) {
        this.#nested(script, 0);
        return null;
      }
      return candidate("Ran script", unwrapped[1] ?? null, execution);
    }
    const classified = programActivity(command, unwrapped);
    if (!classified) return null;
    const weight = classified.weight - this.penalty - (command.piped ? pipedPenalty : 0);
    return { ...classified, weight };
  }

  #nested(source: string, penalty: number): void {
    const nested = new Classifier(this.penalty + penalty);
    for (const command of parseShell(source).commands) nested.add(command);
    this.candidates.push(...nested.finish());
  }

  finish(): Candidate[] {
    if (this.#waiting) this.candidates.push(this.#waiting);
    this.#waiting = null;
    return this.candidates;
  }
}

export function commandActivity(source: string): Activity | null {
  const classifier = new Classifier(0);
  for (const command of parseShell(source).commands) classifier.add(command);
  const best = classifier
    .finish()
    .reduce<Candidate | null>(
      (top, next) => (top === null || next.weight > top.weight ? next : top),
      null,
    );
  return best && { verb: best.verb, detail: best.detail };
}
