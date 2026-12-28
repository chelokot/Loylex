import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AgentCancelledError,
  type AgentRun,
  AgentUnavailableError,
} from "../src/agent/agent-run.ts";
import { runCodexAppServer, runCodexFallbackAppServer } from "../src/agent/codex-app-server.ts";
import type { AgentConfig } from "../src/agent/config.ts";
import { workDocument } from "../src/agent/router/presentation.ts";
import type { AgentEvent } from "../src/shared/types.ts";
import { testAgentConfig } from "./fixtures/agent-config.ts";
import { richDetails, workAction } from "./support/rich-markdown.ts";

async function config(): Promise<AgentConfig> {
  const home = await mkdtemp(join(tmpdir(), "loylex-app-server-test-"));
  await mkdir(join(home, "sessions"));
  return testAgentConfig(home, { codexBinary: resolve("tests/fixtures/codex-app-server.py") });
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
test("steers the same turn, preserves commentary and reports only current-run usage", async () => {
  const settings = await config();
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  try {
    const result = await runCodexAppServer(
      settings,
      run({
        resumeThreadId: "thread-test",
        signal: controller.signal,
        onEvent: async (event) => {
          events.push(event);
        },
        onReady: (control) => {
          if (control)
            void control.send("steered answer", "telegram-123").catch(() => controller.abort());
        },
      }),
    );
    expect(result.answer).toBe("steered answer");
    expect(result.threadId).toBe("thread-test");
    expect(result.usage?.totalTokens).toBe(30);
    expect(events).toContainEqual({ kind: "commentary", text: "working", threadId: "thread-test" });
    expect(events.some((event) => event.kind === "command")).toBe(true);
  } finally {
    await rm(settings.codexHome, { recursive: true, force: true });
  }
});

test("a rejected steer is explicit and the active run can still be stopped", async () => {
  const settings = await config();
  const controller = new AbortController();
  let rejection = "";
  try {
    await expect(
      runCodexAppServer(
        settings,
        run({
          signal: controller.signal,
          onReady: (control) => {
            if (control)
              void control.send("reject", "telegram-124").catch((error) => {
                rejection = error.message;
                controller.abort();
              });
          },
        }),
      ),
    ).rejects.toBeInstanceOf(AgentCancelledError);
    expect(rejection).toBe("no active turn");
  } finally {
    await rm(settings.codexHome, { recursive: true, force: true });
  }
});

test("passes a journal-only web search into Telegram work history", async () => {
  const settings = await config();
  const events: AgentEvent[] = [];
  try {
    const result = await runCodexAppServer(
      settings,
      run({
        prompt: "journal",
        onEvent: async (event) => {
          events.push(event);
        },
      }),
    );
    expect(result.answer).toBe("Done");
    const tools = events.filter((event) => event.kind === "tool");
    expect(tools).toHaveLength(1);
    expect(richDetails(workDocument(`tool: ${tools[0]?.text}`), true).blocks).toEqual([
      workAction("Searched for", "France M51.3"),
    ]);
  } finally {
    await rm(settings.codexHome, { recursive: true, force: true });
  }
});

test("classifies Codex usage limit turns as AgentUnavailableError", async () => {
  const settings = await config();
  try {
    const error = await runCodexAppServer(settings, run({ prompt: "usage-limit" })).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(AgentUnavailableError);
    expect((error as AgentUnavailableError).provider).toBe("codex");
    expect((error as AgentUnavailableError).message).toContain("usage limit");
  } finally {
    await rm(settings.codexHome, { recursive: true, force: true });
  }
});

test("classifies Codex 401 auth errors as AgentUnavailableError", async () => {
  const settings = await config();
  try {
    const error = await runCodexAppServer(settings, run({ prompt: "auth-error" })).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(AgentUnavailableError);
    expect((error as AgentUnavailableError).provider).toBe("codex");
    expect((error as AgentUnavailableError).message).toContain("401 Unauthorized");
  } finally {
    await rm(settings.codexHome, { recursive: true, force: true });
  }
});

test("runs the second Codex fallback with its own CODEX_HOME and provider tag", async () => {
  const settings = await config();
  await mkdir(join(settings.codexFallbackHome, "sessions"), { recursive: true });
  try {
    const result = await runCodexFallbackAppServer(settings, run({ prompt: "echo-home" }));
    expect(result.answer).toBe(settings.codexFallbackHome);
    const error = await runCodexFallbackAppServer(settings, run({ prompt: "usage-limit" })).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(AgentUnavailableError);
    expect((error as AgentUnavailableError).provider).toBe("codex-fallback");
  } finally {
    await rm(settings.codexHome, { recursive: true, force: true });
  }
});

test("guest fallback starts an ephemeral read-only thread without shell or apps", async () => {
  const settings = await config();
  try {
    const result = await runCodexAppServer(
      settings,
      run({ guest: true, instructions: "guest instructions", prompt: "echo-home" }),
    );
    expect(result.answer).toBe(settings.codexHome);
  } finally {
    await rm(settings.codexHome, { recursive: true, force: true });
  }
});
