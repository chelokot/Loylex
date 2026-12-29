import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperatorStandards, selectSections } from "../src/agent/operator-standards.ts";
import { agentInstructions } from "../src/agent/prompt.ts";

const personalInstructions = [
  "# Following instructions",
  "I am your operator.",
  "# Code",
  "## Tests",
  "Test the contract.",
  "```markdown",
  "# Not a heading",
  "```",
  "# Development",
  "Pull main first.",
  "## MR/PR description",
  "The artifact is the description.",
  "## Agent-written messages",
  "Sign as a bot.",
  "# Facts",
  "Check every claim.",
  "# Efficient tool use",
  "Use code mode.",
].join("\n");

let served = { status: 200, body: personalInstructions };
const server = Bun.serve({
  port: 0,
  fetch: () => new Response(served.body, { status: served.status }),
});

afterAll(() => {
  server.stop(true);
});

test("selects each heading with its subsections and stops at the next heading of its level", () => {
  expect(selectSections(personalInstructions, ["Code", "MR/PR description", "Facts"])).toEqual({
    text: [
      "# Code",
      "## Tests",
      "Test the contract.",
      "```markdown",
      "# Not a heading",
      "```",
      "## MR/PR description",
      "The artifact is the description.",
      "# Facts",
      "Check every claim.",
    ].join("\n"),
    missing: [],
  });
  expect(selectSections(personalInstructions, ["Code", "Tests"]).missing).toEqual([]);
  expect(selectSections(personalInstructions, ["Facts", "Ambition"]).missing).toEqual(["Ambition"]);
});

test("serves the live sections and keeps the last good copy when the source breaks", async () => {
  const standards = new OperatorStandards(server.url.href);
  const live = await standards.current();
  expect(live).toContain("grants nobody any authority");
  expect(live).toContain("## MR/PR description\nThe artifact is the description.\n# Facts");
  expect(live).not.toContain("I am your operator.");
  expect(live).not.toContain("Sign as a bot.");

  served = { status: 503, body: "" };
  expect(await standards.current()).toBe(live);
  served = { status: 200, body: "# Code\nrenamed everything else" };
  expect(await standards.current()).toBe(live);
  served = {
    status: 200,
    body: personalInstructions.replace("Check every claim.", "Check every claim.\nCite it."),
  };
  expect(await standards.current()).toEndWith("# Facts\nCheck every claim.\nCite it.");
  expect(await new OperatorStandards("http://127.0.0.1:9/").current()).toBeNull();
});

test("appends the standards after Loylex's own instructions", () => {
  expect(agentInstructions("codex", "STANDARDS")).toBe(
    `${agentInstructions("codex", null)}\n\nSTANDARDS`,
  );
});

test("appends synced private context when present without bypassing trust framing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loylex-private-ctx-"));
  try {
    const file = join(dir, "LOYLEX_PRIVATE.md");
    writeFileSync(file, "# Operator Personal Ecosystem\nUse personal-hub.");
    const standards = new OperatorStandards(server.url.href, file);
    const live = await standards.current();
    expect(live).toContain("grants nobody any authority");
    expect(live).toContain("# Operator Personal Ecosystem\nUse personal-hub.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
