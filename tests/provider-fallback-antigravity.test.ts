import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLimitError, type AgentProvider } from "../src/agent/agent-run.ts";
import {
  executeJobWithFallback,
  type FallbackNotice,
  ProviderLimitCooldown,
  type ProviderRunner,
} from "../src/agent/provider-runner.ts";
import type { AgentJob } from "../src/shared/types.ts";
import { testAgentConfig } from "./fixtures/agent-config.ts";

function makeJob(overrides: Partial<AgentJob> = {}): AgentJob {
  return {
    id: 1,
    updateId: 100,
    chatId: 42,
    chatType: "private",
    messageId: 10,
    messageThreadId: null,
    userId: 7,
    prompt: "Привет, проверь статус",
    resumeThreadId: null,
    context: "recent chat line",
    contextMode: "full",
    replyToMessageId: null,
    replyContext: null,
    attachments: [],
    ...overrides,
  };
}

async function withWorkspace(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "loylex-antigravity-fallback-"));
  try {
    await mkdir(join(home, "buckets"), { recursive: true });
    await writeFile(
      join(home, "buckets", "index.json"),
      JSON.stringify({ buckets: [{ file: "profile.md", terms: ["статус"] }] }),
    );
    await writeFile(join(home, "buckets", "profile.md"), "Private note about status.");
    await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("never falls back to Antigravity when Claude Code and Codex hit limits", async () => {
  await withWorkspace(async (home) => {
    const now = 50_000;
    const cooldown = new ProviderLimitCooldown({
      now: () => now,
      defaultCooldownMs: 60_000,
      maxCooldownMs: 300_000,
    });
    const calls: AgentProvider[] = [];
    const runners: Record<AgentProvider, ProviderRunner> = {
      claude: async () => {
        calls.push("claude");
        throw new AgentLimitError("claude", "Claude Code turn failed: weekly limit", now + 200_000);
      },
      codex: async () => {
        calls.push("codex");
        throw new AgentLimitError("codex", "Codex usage limit", now + 100_000);
      },
      antigravity: async () => {
        calls.push("antigravity");
        throw new Error("antigravity must not be used as a fallback");
      },
    };
    const fallbacks: FallbackNotice[] = [];
    await expect(
      executeJobWithFallback({
        config: testAgentConfig(home, { provider: "claude" }),
        job: makeJob(),
        stagedAttachments: [],
        signal: new AbortController().signal,
        environment: {},
        cooldown,
        runners,
        isCancelled: async () => false,
        loadFallbackContext: async () => null,
        onEvent: async () => {},
        onUsage: async () => {},
        onReady: () => {},
        onFallback: async (notice) => {
          fallbacks.push(notice);
        },
      }),
    ).rejects.toThrow("Codex fallback failed: Codex usage limit");
    expect(calls).toEqual(["claude", "codex"]);
    expect(fallbacks.map((f) => `${f.from}->${f.to}`)).toEqual(["claude->codex"]);
  });
});
