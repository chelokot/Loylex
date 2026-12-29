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
  const home = await mkdtemp(join(tmpdir(), "loylex-codex-fallback-"));
  try {
    await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("falls back from Claude Code through Codex to Codex 2, skips both on cooldown, and resumes Codex 2 threads", async () => {
  await withWorkspace(async (home) => {
    let now = 20_000;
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
        throw new AgentUnavailableError("claude", "Claude Code weekly limit", now + 120_000);
      },
      codex: async (_config, run) => {
        calls.push({ provider: "codex", run });
        throw new AgentUnavailableError("codex", "Codex usage limit", now + 90_000);
      },
      "codex-fallback": async (_config, run) => {
        calls.push({ provider: "codex-fallback", run });
        const threadId = run.resumeThreadId ?? "codex2-1";
        return { answer: "codex 2 answer", threadId };
      },
      antigravity: async () => {
        throw new Error("unexpected antigravity call");
      },
      "antigravity-fallback": async () => {
        throw new Error("unexpected antigravity-fallback call");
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
    expect(first.provider).toBe("codex-fallback");
    expect(first.result.threadId).toBe("codex2-1");
    expect(calls.map((c) => c.provider)).toEqual(["claude", "codex", "codex-fallback"]);
    expect(calls[2]?.run.instructions).toBe(agentInstructions("codex-fallback", null));
    expect(fallbacks.map((f) => `${f.from}->${f.to}`)).toEqual([
      "claude->codex",
      "codex->codex-fallback",
    ]);
    expect(await readThreadState(home, "codex2-1")).toEqual({ provider: "codex-fallback" });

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
    expect(second.provider).toBe("codex-fallback");
    expect(calls.map((c) => c.provider)).toEqual(["codex-fallback"]);
    expect(fallbacks.map((f) => `${f.from}->${f.to}`)).toEqual(["claude->codex-fallback"]);
    expect(fallbacks[0]?.skippedPrimary).toBe(true);

    calls.length = 0;
    now += 150_000;
    const resumed = await executeJobWithFallback({
      config,
      job: makeJob({ id: 3, messageId: 12, resumeThreadId: "codex2-1" }),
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
    expect(resumed.provider).toBe("codex-fallback");
    expect(calls.map((c) => c.provider)).toEqual(["codex-fallback"]);
    expect(calls[0]?.run.resumeThreadId).toBe("codex2-1");
  });
});

test("resumed Codex thread falls back to Codex 2 with prior context when Codex is unavailable", async () => {
  await withWorkspace(async (home) => {
    const config = testAgentConfig(home, { provider: "claude" });
    await writeThreadState(home, "codex-session-1", { provider: "codex" });
    const fallbackRuns: AgentRun[] = [];
    const runners: Record<AgentProvider, ProviderRunner> = {
      claude: async () => {
        throw new Error("unexpected claude call");
      },
      codex: async () => {
        throw new AgentUnavailableError("codex", "Codex 401 Unauthorized");
      },
      "codex-fallback": async (_config, run) => {
        fallbackRuns.push(run);
        return { answer: "continued on codex 2", threadId: "codex2-continued-1" };
      },
      antigravity: async () => {
        throw new Error("unexpected antigravity call");
      },
      "antigravity-fallback": async () => {
        throw new Error("unexpected antigravity-fallback call");
      },
    };
    const result = await executeJobWithFallback({
      config,
      job: makeJob({ resumeThreadId: "codex-session-1", contextMode: "delta", context: "" }),
      stagedAttachments: [],
      operatorStandards: null,
      signal: new AbortController().signal,
      environment: {},
      cooldown: new ProviderLimitCooldown(),
      runners,
      isCancelled: async () => false,
      loadFallbackContext: async () => ({
        contextMode: "full",
        context: "[2026-12-17T12:00:00.000Z] #1 User: first question",
        replyContext: null,
        priorThread: "User (#1):\nfirst question\n\nAssistant:\nfirst codex answer",
      }),
      onEvent: async () => {},
      onUsage: async () => {},
      onReady: () => {},
      onPrompt: () => {},
    });
    expect(result.provider).toBe("codex-fallback");
    expect(result.result.threadId).toBe("codex2-continued-1");
    expect(fallbackRuns[0]?.resumeThreadId).toBeNull();
    expect(fallbackRuns[0]?.prompt).toContain("first codex answer");
    expect(await readThreadState(home, "codex2-continued-1")).toEqual({
      provider: "codex-fallback",
    });
    expect(await readThreadState(home, "codex-session-1")).toEqual({ provider: "codex" });
  });
});
