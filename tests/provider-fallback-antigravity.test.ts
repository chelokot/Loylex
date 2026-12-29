import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentProvider,
  type AgentRun,
  AgentUnavailableError,
} from "../src/agent/agent-run.ts";
import { agentInstructions } from "../src/agent/prompt.ts";
import {
  executeJobWithFallback,
  type FallbackNotice,
  ProviderLimitCooldown,
  type ProviderRunner,
} from "../src/agent/provider-runner.ts";
import { readThreadState, writeThreadState } from "../src/agent/thread-state.ts";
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
    await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("falls back through Claude, Codex, Codex 2, Antigravity, and Antigravity 2, skips limited tiers, and resumes Antigravity 2", async () => {
  await withWorkspace(async (home) => {
    let now = 50_000;
    const cooldown = new ProviderLimitCooldown({
      now: () => now,
      defaultCooldownMs: 60_000,
      maxCooldownMs: 300_000,
    });
    const calls: { provider: AgentProvider; run: AgentRun }[] = [];
    const fallbacks: FallbackNotice[] = [];
    const runners: Record<AgentProvider, ProviderRunner> = {
      claude: async (_config, run) => {
        calls.push({ provider: "claude", run });
        throw new AgentUnavailableError("claude", "Claude Code weekly limit", now + 200_000);
      },
      codex: async (_config, run) => {
        calls.push({ provider: "codex", run });
        throw new AgentUnavailableError("codex", "Codex usage limit", now + 100_000);
      },
      "codex-fallback": async (_config, run) => {
        calls.push({ provider: "codex-fallback", run });
        throw new AgentUnavailableError("codex-fallback", "Codex 2 usage limit", now + 100_000);
      },
      antigravity: async (_config, run) => {
        calls.push({ provider: "antigravity", run });
        throw new AgentUnavailableError("antigravity", "429 RESOURCE_EXHAUSTED", now + 100_000);
      },
      "antigravity-fallback": async (_config, run) => {
        calls.push({ provider: "antigravity-fallback", run });
        const threadId = run.resumeThreadId ?? "agy2-1";
        return { answer: "antigravity 2 answer", threadId };
      },
    };
    const config = testAgentConfig(home, { provider: "claude" });

    const first = await executeJobWithFallback({
      config,
      job: makeJob(),
      stagedAttachments: [],
      operatorStandards: null,
      signal: new AbortController().signal,
      environment: {},
      cooldown,
      runners,
      isCancelled: async () => false,
      loadFallbackContext: async () => null,
      onEvent: async () => {},
      onUsage: async () => {},
      onReady: () => {},
      onPrompt: () => {},
      onFallback: async (notice) => {
        fallbacks.push(notice);
      },
    });
    expect(first.provider).toBe("antigravity-fallback");
    expect(first.result.threadId).toBe("agy2-1");
    expect(calls.map((c) => c.provider)).toEqual([
      "claude",
      "codex",
      "codex-fallback",
      "antigravity",
      "antigravity-fallback",
    ]);
    expect(calls[4]?.run.instructions).toBe(agentInstructions("antigravity-fallback", null));
    expect(fallbacks.map((f) => `${f.from}->${f.to}`)).toEqual([
      "claude->codex",
      "codex->codex-fallback",
      "codex-fallback->antigravity",
      "antigravity->antigravity-fallback",
    ]);
    expect(await readThreadState(home, "agy2-1")).toEqual({ provider: "antigravity-fallback" });

    calls.length = 0;
    fallbacks.length = 0;
    const second = await executeJobWithFallback({
      config,
      job: makeJob({ id: 2, messageId: 11 }),
      stagedAttachments: [],
      operatorStandards: null,
      signal: new AbortController().signal,
      environment: {},
      cooldown,
      runners,
      isCancelled: async () => false,
      loadFallbackContext: async () => null,
      onEvent: async () => {},
      onUsage: async () => {},
      onReady: () => {},
      onPrompt: () => {},
      onFallback: async (notice) => {
        fallbacks.push(notice);
      },
    });
    expect(second.provider).toBe("antigravity-fallback");
    expect(calls.map((c) => c.provider)).toEqual(["antigravity-fallback"]);
    expect(fallbacks.map((f) => `${f.from}->${f.to}`)).toEqual(["claude->antigravity-fallback"]);
    expect(fallbacks[0]?.skippedPrimary).toBe(true);

    calls.length = 0;
    now += 250_000;
    const resumed = await executeJobWithFallback({
      config,
      job: makeJob({ id: 3, messageId: 12, resumeThreadId: "agy2-1" }),
      stagedAttachments: [],
      operatorStandards: null,
      signal: new AbortController().signal,
      environment: {},
      cooldown,
      runners,
      isCancelled: async () => false,
      loadFallbackContext: async () => null,
      onEvent: async () => {},
      onUsage: async () => {},
      onReady: () => {},
      onPrompt: () => {},
    });
    expect(resumed.provider).toBe("antigravity-fallback");
    expect(calls.map((c) => c.provider)).toEqual(["antigravity-fallback"]);
    expect(calls[0]?.run.resumeThreadId).toBe("agy2-1");
  });
});

test("resumed Antigravity thread falls back to Antigravity 2 with prior context when unavailable", async () => {
  await withWorkspace(async (home) => {
    const config = testAgentConfig(home, { provider: "claude" });
    await writeThreadState(home, "agy-session-1", { provider: "antigravity" });
    const fallbackRuns: AgentRun[] = [];
    const runners: Record<AgentProvider, ProviderRunner> = {
      claude: async () => {
        throw new Error("unexpected claude call");
      },
      codex: async () => {
        throw new Error("unexpected codex call");
      },
      "codex-fallback": async () => {
        throw new Error("unexpected codex-fallback call");
      },
      antigravity: async () => {
        throw new AgentUnavailableError("antigravity", "OAuth session expired or revoked");
      },
      "antigravity-fallback": async (_config, run) => {
        fallbackRuns.push(run);
        return { answer: "continued on antigravity 2", threadId: "agy2-continued-1" };
      },
    };
    const result = await executeJobWithFallback({
      config,
      job: makeJob({ resumeThreadId: "agy-session-1", contextMode: "delta", context: "" }),
      stagedAttachments: [],
      operatorStandards: null,
      signal: new AbortController().signal,
      environment: {},
      cooldown: new ProviderLimitCooldown(),
      runners,
      isCancelled: async () => false,
      loadFallbackContext: async () => ({
        contextMode: "full",
        context: "[2026-12-29T12:00:00.000Z] #1 User: first question",
        replyContext: null,
        priorThread: "User (#1):\nfirst question\n\nAssistant:\nfirst agy answer",
      }),
      onEvent: async () => {},
      onUsage: async () => {},
      onReady: () => {},
      onPrompt: () => {},
    });
    expect(result.provider).toBe("antigravity-fallback");
    expect(result.result.threadId).toBe("agy2-continued-1");
    expect(fallbackRuns[0]?.resumeThreadId).toBeNull();
    expect(fallbackRuns[0]?.prompt).toContain("first agy answer");
    expect(await readThreadState(home, "agy2-continued-1")).toEqual({
      provider: "antigravity-fallback",
    });
    expect(await readThreadState(home, "agy-session-1")).toEqual({ provider: "antigravity" });
  });
});

test("guest jobs never fall back to Antigravity or Antigravity 2", async () => {
  await withWorkspace(async (home) => {
    const calls: AgentProvider[] = [];
    const runners: Record<AgentProvider, ProviderRunner> = {
      claude: async () => {
        calls.push("claude");
        throw new AgentUnavailableError("claude", "Claude Code weekly limit");
      },
      codex: async () => {
        calls.push("codex");
        throw new AgentUnavailableError("codex", "Codex usage limit");
      },
      "codex-fallback": async () => {
        calls.push("codex-fallback");
        throw new AgentUnavailableError("codex-fallback", "Codex 2 usage limit");
      },
      antigravity: async () => {
        calls.push("antigravity");
        throw new Error("guest must not use antigravity");
      },
      "antigravity-fallback": async () => {
        calls.push("antigravity-fallback");
        throw new Error("guest must not use antigravity-fallback");
      },
    };
    await expect(
      executeJobWithFallback({
        config: testAgentConfig(home, { provider: "claude" }),
        job: makeJob({ guestQueryId: "guest-99" }),
        stagedAttachments: [],
        operatorStandards: null,
        signal: new AbortController().signal,
        environment: {},
        cooldown: new ProviderLimitCooldown(),
        runners,
        isCancelled: async () => false,
        loadFallbackContext: async () => null,
        onEvent: async () => {},
        onUsage: async () => {},
        onReady: () => {},
        onPrompt: () => {},
      }),
    ).rejects.toThrow("Codex 2 fallback failed: Codex 2 usage limit");
    expect(calls).toEqual(["claude", "codex", "codex-fallback"]);
  });
});
