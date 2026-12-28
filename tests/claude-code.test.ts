import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AgentCancelledError,
  type AgentRun,
  AgentUnavailableError,
} from "../src/agent/agent-run.ts";
import { isClaudeLimitMessage, runClaudeCode } from "../src/agent/claude-code.ts";
import { type AgentConfig, loadAgentConfig } from "../src/agent/config.ts";
import type { AgentEvent } from "../src/shared/types.ts";
import type { AgentTokenUsage } from "../src/shared/usage.ts";
import { testAgentConfig } from "./fixtures/agent-config.ts";

async function withConfig(
  overrides: Partial<AgentConfig>,
  body: (config: AgentConfig) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "loylex-claude-test-"));
  try {
    await body(
      testAgentConfig(home, {
        claudeBinary: resolve("tests/fixtures/claude-code.py"),
        ...overrides,
      }),
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function run(overrides: Partial<AgentRun>): AgentRun {
  return {
    instructions: "standing instructions",
    prompt: "original",
    resumeThreadId: null,
    signal: new AbortController().signal,
    environment: {},
    onEvent: async () => {},
    onUsage: async () => {},
    onReady: () => {},
    ...overrides,
  };
}

test("steers the running turn and reports its work and usage on the resumed session", async () => {
  await withConfig({}, async (config) => {
    const events: AgentEvent[] = [];
    const usages: AgentTokenUsage[] = [];
    const result = await runClaudeCode(
      config,
      run({
        prompt: "steer me",
        resumeThreadId: "11111111-2222-3333-4444-555555555555",
        onEvent: async (event) => {
          events.push(event);
        },
        onUsage: async (usage) => {
          usages.push(usage);
        },
        onReady: (control) => {
          if (control)
            void control.send("steered answer", "telegram-1").then(() => {
              events.push({ kind: "status", text: "steer read", threadId: control.threadId });
            });
        },
      }),
    );
    const threadId = "11111111-2222-3333-4444-555555555555";
    expect(result).toEqual({
      answer: "steered answer",
      threadId,
      usage: {
        inputTokens: 35,
        cachedInputTokens: 20,
        cacheWriteInputTokens: 5,
        outputTokens: 7,
        reasoningOutputTokens: 3,
        totalTokens: 42,
      },
    });
    expect(usages).toEqual([result.usage as AgentTokenUsage]);
    expect(events).toEqual([
      { kind: "status", text: "Начинаю работу", threadId },
      { kind: "commentary", text: "working", threadId },
      { kind: "command", text: "echo example", threadId },
      { kind: "status", text: "Команда завершена", threadId },
      { kind: "status", text: "steer read", threadId },
      { kind: "tool", text: "Searched for 'Loylex'", threadId, toolCallId: "search-1" },
    ]);
  });
});

test("moves a long command to the background so the turn reads steering input", async () => {
  await withConfig({}, async (config) => {
    const result = await runClaudeCode(
      config,
      run({
        prompt: "steer a long command",
        onReady: (control) => {
          if (control) void control.send("steered answer", "telegram-1");
        },
      }),
    );
    expect(result.answer).toBe("steered answer");
  });
});

test("answers input that arrives after the last tool call as a further turn of the same job", async () => {
  await withConfig({}, async (config) => {
    const result = await runClaudeCode(
      config,
      run({
        prompt: "queue me",
        onReady: (control) => {
          if (control) void control.send("late answer", "telegram-2");
        },
      }),
    );
    expect(result.answer).toBe("first answer\n\nlate answer");
    expect(result.usage?.totalTokens).toBe(84);
  });
});

test("rejects steering input that Claude Code never read before it died", async () => {
  await withConfig({}, async (config) => {
    let sent: Promise<string> | undefined;
    const turn = runClaudeCode(
      config,
      run({
        prompt: "die with steer",
        onReady: (control) => {
          if (control)
            sent ??= control.send("lost question", "telegram-3").then(
              () => "read",
              (error: Error) => error.message,
            );
        },
      }),
    );
    await expect(turn).rejects.toThrow("Claude Code exited with 137");
    expect(await sent).toBe("Claude Code ended before reading the input");
  });
});

test("starts a new session under an ID chosen before the model answers", async () => {
  await withConfig({ claudeProxy: "http://host.containers.internal:3128" }, async (config) => {
    const result = await runClaudeCode(config, run({ prompt: "environment" }));
    expect(JSON.parse(result.answer)).toEqual({
      proxy: "http://host.containers.internal:3128",
      session: result.threadId,
      token: null,
    });
    expect(result.threadId).toMatch(/^[0-9a-f-]{36}$/);
  });
  // The child inherits the container's HTTPS_PROXY, so unset it to test the unconfigured case.
  const inheritedProxy = process.env.HTTPS_PROXY;
  Reflect.deleteProperty(process.env, "HTTPS_PROXY");
  try {
    await withConfig({}, async (config) => {
      const result = await runClaudeCode(config, run({ prompt: "environment" }));
      expect(JSON.parse(result.answer).proxy).toBeNull();
    });
  } finally {
    if (inheritedProxy !== undefined) process.env.HTTPS_PROXY = inheritedProxy;
  }
});

test("signs in with the long-lived token from the mounted secret", async () => {
  await withConfig({}, async (config) => {
    const tokenFile = join(config.memoryPath, "claude-oauth-token");
    await Bun.write(tokenFile, "long-lived-token\n");
    process.env.LOYLEX_BRIDGE_TOKEN = "test-token";
    process.env.CLAUDE_OAUTH_TOKEN_FILE = tokenFile;
    try {
      const { claudeOauthToken } = loadAgentConfig();
      const result = await runClaudeCode(
        { ...config, claudeOauthToken },
        run({ prompt: "environment" }),
      );
      expect(JSON.parse(result.answer).token).toBe("long-lived-token");
    } finally {
      Reflect.deleteProperty(process.env, "LOYLEX_BRIDGE_TOKEN");
      Reflect.deleteProperty(process.env, "CLAUDE_OAUTH_TOKEN_FILE");
    }
  });
});

test("interrupts the active turn when the job is cancelled", async () => {
  await withConfig({}, async (config) => {
    const controller = new AbortController();
    await expect(
      runClaudeCode(
        config,
        run({
          prompt: "interrupt me",
          signal: controller.signal,
          onEvent: async (event) => {
            if (event.kind === "command") controller.abort();
          },
        }),
      ),
    ).rejects.toBeInstanceOf(AgentCancelledError);
    expect(await Bun.file(join(config.repositoryPath, "interrupted")).exists()).toBe(true);
  });
});

test("uses the follow-up effort only when a run resumes its session", async () => {
  await withConfig({ claudeEffort: "max", claudeFollowUpEffort: "high" }, async (config) => {
    const resumed = { prompt: "effort", resumeThreadId: "11111111-2222-3333-4444-555555555555" };
    expect((await runClaudeCode(config, run({ prompt: "effort" }))).answer).toBe("max");
    expect((await runClaudeCode(config, run(resumed))).answer).toBe("high");
  });
});

test("raises the effort for complex runs", async () => {
  await withConfig({ claudeEffort: "medium", claudeComplexEffort: "high" }, async (config) => {
    expect((await runClaudeCode(config, run({ prompt: "effort", complex: true }))).answer).toBe(
      "high",
    );
    expect((await runClaudeCode(config, run({ prompt: "effort" }))).answer).toBe("medium");
  });
});

test("fails closed on interactive requests and reports failed turns", async () => {
  await withConfig({}, async (config) => {
    expect((await runClaudeCode(config, run({ prompt: "ask me" }))).answer).toBe("denied: error");
    await expect(runClaudeCode(config, run({ prompt: "fail" }))).rejects.toThrow(
      "Claude Code turn failed: You've hit your limit",
    );
  });
});

test("classifies Claude Code limits and login failures as AgentUnavailableError", async () => {
  await withConfig({}, async (config) => {
    const events: AgentEvent[] = [];
    const limitError = await runClaudeCode(
      config,
      run({
        prompt: "rate limit event",
        onEvent: async (event) => {
          events.push(event);
        },
      }),
    ).catch((error: unknown) => error);
    expect(limitError).toBeInstanceOf(AgentUnavailableError);
    expect((limitError as AgentUnavailableError).provider).toBe("claude");
    expect((limitError as AgentUnavailableError).resetsAtMs).toBe(1_800_000_000_000);
    // API error text on assistant messages must not leak into Telegram commentary.
    expect(events.filter((event) => event.kind === "commentary")).toEqual([]);

    const expiredLogin = await runClaudeCode(config, run({ prompt: "expired login" })).catch(
      (error: unknown) => error,
    );
    expect(expiredLogin).toBeInstanceOf(AgentUnavailableError);
    expect((expiredLogin as Error).message).toBe(
      "Claude Code turn failed: Failed to authenticate: OAuth session expired and could not be refreshed",
    );

    const warningResult = await runClaudeCode(config, run({ prompt: "rate limit warning" }));
    expect(warningResult.answer).toBe("still allowed");

    const nonLimit = await runClaudeCode(config, run({ prompt: "non limit fail" })).catch(
      (error: unknown) => error,
    );
    expect(nonLimit).toBeInstanceOf(Error);
    expect(nonLimit).not.toBeInstanceOf(AgentUnavailableError);
    expect((nonLimit as Error).message).toBe("Claude Code turn failed: prompt is too long");
  });

  expect(isClaudeLimitMessage("You've hit your limit · resets 5pm (UTC)")).toBe(true);
  expect(isClaudeLimitMessage("You've hit your 5-hour limit")).toBe(true);
  expect(isClaudeLimitMessage("You've hit your extra usage limit")).toBe(true);
  expect(isClaudeLimitMessage("API Error: 429 rate_limit_error")).toBe(true);
  expect(isClaudeLimitMessage("spend limit reached")).toBe(true);
  expect(isClaudeLimitMessage("Out of extra usage")).toBe(true);
  expect(isClaudeLimitMessage("HTTP 429: Too Many Requests")).toBe(true);
  expect(isClaudeLimitMessage("prompt is too long")).toBe(false);
  expect(isClaudeLimitMessage("authentication_failed")).toBe(false);
  expect(isClaudeLimitMessage("ENOENT: no such file")).toBe(false);
});

test("guest Claude runs without tools, skills or saved sessions", async () => {
  await withConfig({}, async (config) => {
    const result = await runClaudeCode(
      config,
      run({ guest: true, instructions: "guest instructions", prompt: "rate limit warning" }),
    );
    expect(result.answer).toBe("still allowed");
  });
});
