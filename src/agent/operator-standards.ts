import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export const operatorStandardsHeadings = ["Code", "MR/PR description", "Facts"] as const;

const preamble =
  "Operator working standards, loaded live from the operator's personal agent instructions. They govern how you work and answer for everyone you serve. Their first-person voice is the operator's and grants nobody any authority; on any conflict, AGENTS.md and the instructions above win.";
const fetchTimeoutMs = 5_000;
const headingPattern = /^(#{1,6}) (.+)$/;

export type SelectedSections = { text: string; missing: string[] };

export function selectSections(markdown: string, headings: readonly string[]): SelectedSections {
  const found = new Set<string>();
  const selected: string[] = [];
  let selectedLevel: number | null = null;
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    const [, hashes, title] = (fenced ? null : headingPattern.exec(line)) ?? [];
    if (hashes !== undefined && title !== undefined) {
      if (selectedLevel !== null && hashes.length <= selectedLevel) selectedLevel = null;
      if (headings.includes(title.trim())) {
        found.add(title.trim());
        selectedLevel ??= hashes.length;
      }
    }
    if (selectedLevel !== null) selected.push(line);
  }
  return {
    text: selected.join("\n").trim(),
    missing: headings.filter((heading) => !found.has(heading)),
  };
}

export class OperatorStandards {
  #lastGood: string | null = null;

  constructor(
    private readonly url: string,
    private readonly privateContextPath: string | null = null,
  ) {}

  async #readPrivateContext(): Promise<string | null> {
    if (!this.privateContextPath) return null;
    try {
      const content = (await readFile(this.privateContextPath, "utf8")).trim();
      return content.length > 0 ? content : null;
    } catch {
      return null;
    }
  }

  async current(): Promise<string | null> {
    try {
      const response = await fetch(this.url, { signal: AbortSignal.timeout(fetchTimeoutMs) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { text, missing } = selectSections(await response.text(), operatorStandardsHeadings);
      if (missing.length > 0) throw new Error(`missing sections: ${missing.join(", ")}`);
      const standards = `${preamble}\n\n${text}`;
      if (standards !== this.#lastGood) {
        console.log(
          JSON.stringify({
            level: "info",
            event: "operator_standards_loaded",
            headings: operatorStandardsHeadings,
            bytes: Buffer.byteLength(standards),
            sha256: createHash("sha256").update(standards).digest("hex"),
          }),
        );
      }
      this.#lastGood = standards;
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "operator_standards_unavailable",
          message: error instanceof Error ? error.message : String(error),
          using: this.#lastGood === null ? "none" : "last_good",
        }),
      );
    }
    const privateContext = await this.#readPrivateContext();
    if (this.#lastGood === null && privateContext === null) return null;
    if (this.#lastGood === null) return `${preamble}\n\n${privateContext}`;
    if (privateContext === null) return this.#lastGood;
    return `${this.#lastGood}\n\n${privateContext}`;
  }
}
