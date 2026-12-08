import { optionValue, stripWrappers } from "./command-activity/arguments.ts";
import { programActivity } from "./command-activity/programs.ts";
import {
  type Activity,
  type Candidate,
  candidate,
  execution,
  inspection,
} from "./command-activity/weights.ts";
import { basename, parseShell, type ShellCommand, shellNames } from "./shell-syntax.ts";

export type { Activity } from "./command-activity/weights.ts";

const pipedPenalty = 30;
const nestedPenalty = 30;

type Loop = { variable: RegExp; values: string; count: number } | null;

const keywords = new Set(["do", "then", "else", "elif", "if", "!", "{", "time"]);
const closers = new Set(["done", "fi", "esac", "}"]);

function withoutKeywords(words: string[]): string[] {
  const start = words.findIndex((word) => !keywords.has(word));
  return start === -1 ? [] : words.slice(start);
}

class Classifier {
  readonly candidates: Candidate[] = [];
  #loops: Loop[] = [];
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
      const variable = words[1] ?? "";
      const values = words.slice(items + 1);
      this.#loops.push(
        items === -1 || !/^[A-Za-z_]\w*$/.test(variable)
          ? null
          : {
              variable: new RegExp(`\\$(?:${variable}\\b|\\{${variable}\\})`, "g"),
              values: values.length === 1 ? values.join("") : `{${values.join(",")}}`,
              count: values.length,
            },
      );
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
    const loops = this.#loops.filter((loop) => loop !== null);
    const expanded = loops.filter((loop) =>
      words.some((word) => word.search(loop.variable) !== -1),
    );
    const classified = this.#classify(
      command,
      words.map((word) =>
        expanded.reduce(
          (text, { variable, values }) => text.replaceAll(variable, () => values),
          word,
        ),
      ),
    );
    const repeated = loops.find((loop) => !expanded.includes(loop) && loop.count > 1);
    if (classified) this.candidates.push(this.#repeated(classified, repeated?.count));
  }

  #closeLoop(): void {
    this.#loops.pop();
    if (this.#waiting && this.#loops.length === 0) {
      this.candidates.push(this.#waiting);
      this.#waiting = null;
    }
  }

  #repeated(classified: Candidate, count: number | undefined): Candidate {
    if (count === undefined) return classified;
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
