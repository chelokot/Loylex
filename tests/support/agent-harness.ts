import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRun } from "../../src/agent/agent-run.ts";
import { type AgentApp, startAgent } from "../../src/agent/app.ts";
import type { AgentConfig } from "../../src/agent/config.ts";
import type { ProviderRunner } from "../../src/agent/provider-runner.ts";
import { testAgentConfig } from "../fixtures/agent-config.ts";
import type { FakeBridge } from "./fake-bridge.ts";

export type SessionScript = (run: AgentRun, session: Session) => Promise<unknown>;

export const finalAssistantText = "final assistant text is never delivered";

export class Session {
  constructor(
    readonly run: AgentRun,
    readonly threadId: string,
  ) {}

  async cli(...arguments_: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const child = Bun.spawn(["bun", "src/agent/cli.ts", ...arguments_], {
      env: { ...process.env, ...this.run.environment },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  }
}

export async function until(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await Bun.sleep(20);
  }
}

export type HarnessBridge = { readonly url: string; readonly token: string; stop(): unknown };

export class AgentHarness<Bridge extends HarnessBridge = FakeBridge> {
  allow: Parameters<typeof startAgent>[3] = () => true;
  guestAnswer = "guest answer";
  readonly runs: AgentRun[] = [];
  readonly apps: AgentApp[] = [];
  script: SessionScript = (_run, session) => session.cli("silent");
  config!: AgentConfig;
  home = "";

  constructor(readonly bridge: Bridge) {}

  async start(overrides: Partial<AgentConfig> = {}, generation = Date.now()): Promise<AgentApp> {
    if (!this.home) this.home = await mkdtemp(join(tmpdir(), "loylex-agent-"));
    this.config = testAgentConfig(this.home, {
      bridgeUrl: this.bridge.url,
      bridgeToken: this.bridge.token,
      pollIntervalMs: 20,
      maxConcurrentJobs: 4,
      contextMessages: 20,
      routerSocketPath: join(this.home, `router-${generation}.sock`),
      ...overrides,
    });
    const runner: ProviderRunner = async (_config, run) => {
      this.runs.push(run);
      const threadId = run.resumeThreadId ?? `thread-${this.runs.length}`;
      await run.onEvent({ kind: "status", text: "Начинаю работу", threadId });
      await this.script(run, new Session(run, threadId));
      return { answer: run.guest ? this.guestAnswer : finalAssistantText, threadId };
    };
    const app = await startAgent(
      this.config,
      {
        codex: runner,
        "codex-fallback": runner,
        claude: runner,
        antigravity: runner,
        "antigravity-fallback": runner,
      },
      generation,
      this.allow,
    );
    this.apps.push(app);
    return app;
  }

  async stop(): Promise<void> {
    for (const app of this.apps) app.stop();
    await Promise.allSettled(this.apps.map((app) => app.finished));
    await this.bridge.stop();
    if (this.home) await rm(this.home, { recursive: true, force: true });
  }
}
