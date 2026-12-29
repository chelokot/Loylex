import { readFileSync } from "node:fs";
import type { AgentProvider } from "./agent-run.ts";

export type AgentConfig = {
  provider: AgentProvider;
  bridgeUrl: string;
  bridgeToken: string;
  codexBinary: string;
  codexHome: string;
  codexFallbackHome: string;
  model: string;
  reasoningEffort: string;
  serviceTier: string;
  claudeBinary: string;
  claudeModel: string;
  claudeEffort: string;
  claudeComplexEffort: string;
  claudeFollowUpEffort: string;
  claudeOauthToken: string | null;
  claudeProxy: string | null;
  antigravityBinary: string;
  antigravityHome: string;
  antigravityFallbackHome: string;
  antigravityModel: string;
  antigravityEffort: string | null;
  antigravityProxy: string | null;
  operatorStandardsUrl: string;
  privateContextPath: string | null;
  repositoryPath: string;
  memoryPath: string;
  threadStatePath: string;
  stateDatabasePath: string;
  routerSocketPath: string;
  contextMessages: number;
  pollIntervalMs: number;
  maxConcurrentJobs: number;
  heartbeatIntervalMs: number;
  packerGameUrl: string;
  packerGameKeyPath: string;
};

function secret(): string {
  const path = process.env.LOYLEX_BRIDGE_TOKEN_FILE;
  const value = path ? readFileSync(path, "utf8").trim() : process.env.LOYLEX_BRIDGE_TOKEN;
  if (!value) {
    throw new Error("LOYLEX_BRIDGE_TOKEN_FILE or LOYLEX_BRIDGE_TOKEN is required");
  }
  return value;
}

function claudeOauthToken(): string | null {
  const path = process.env.CLAUDE_OAUTH_TOKEN_FILE;
  return path ? readFileSync(path, "utf8").trim() : null;
}

function provider(): AgentProvider {
  const value = process.env.LOYLEX_AGENT_PROVIDER ?? "claude";
  if (
    value !== "codex" &&
    value !== "codex-fallback" &&
    value !== "claude" &&
    value !== "antigravity" &&
    value !== "antigravity-fallback"
  ) {
    throw new Error(
      "LOYLEX_AGENT_PROVIDER must be claude, codex, codex-fallback, antigravity, or antigravity-fallback",
    );
  }
  return value;
}

export function agentGeneration(): number {
  const generation = Number(process.env.LOYLEX_AGENT_GENERATION);
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new Error("LOYLEX_AGENT_GENERATION must be the positive integer assigned by the deploy");
  }
  return generation;
}

export function routerSocketPath(): string {
  return process.env.LOYLEX_ROUTER_SOCKET ?? "/tmp/loylex-router.sock";
}

export function stateDatabasePath(): string {
  return process.env.LOYLEX_STATE_PATH ?? "/home/loylex/state/loylex.sqlite";
}

export function loadAgentConfig(): AgentConfig {
  return {
    provider: provider(),
    bridgeUrl: process.env.LOYLEX_BRIDGE_URL ?? "http://loylex-bridge:8787",
    bridgeToken: secret(),
    codexBinary: process.env.CODEX_BINARY ?? "codex",
    codexHome: process.env.CODEX_HOME ?? "/home/loylex/.codex",
    codexFallbackHome: process.env.CODEX_FALLBACK_HOME ?? "/home/loylex/.codex-fallback",
    model: process.env.CODEX_MODEL ?? "gpt-6.3-astra",
    reasoningEffort: process.env.CODEX_REASONING_EFFORT ?? "low",
    // Disable Fast, including priority retained by older host Compose environments.
    serviceTier: "default",
    claudeBinary: process.env.CLAUDE_BINARY ?? "claude",
    claudeModel: process.env.CLAUDE_MODEL ?? "claude-haiku-5-5",
    claudeEffort: process.env.CLAUDE_EFFORT ?? "max",
    // A resumed session already holds its context; max effort makes each step think for minutes.
    claudeComplexEffort: process.env.CLAUDE_COMPLEX_EFFORT ?? "high",
    claudeFollowUpEffort: process.env.CLAUDE_FOLLOWUP_EFFORT ?? "high",
    claudeOauthToken: claudeOauthToken(),
    claudeProxy: process.env.CLAUDE_HTTPS_PROXY ?? null,
    antigravityBinary: process.env.ANTIGRAVITY_BINARY ?? "agy",
    antigravityHome: process.env.ANTIGRAVITY_HOME ?? "/home/loylex/.antigravity",
    antigravityFallbackHome:
      process.env.ANTIGRAVITY_FALLBACK_HOME ?? "/home/loylex/.antigravity-fallback",
    antigravityModel: process.env.ANTIGRAVITY_MODEL ?? "gemini-4-neon-medium",
    antigravityEffort: process.env.ANTIGRAVITY_EFFORT || null,
    antigravityProxy: process.env.ANTIGRAVITY_HTTPS_PROXY ?? null,
    operatorStandardsUrl:
      "https://raw.githubusercontent.com/chelokot/machine/main/home/agents/AGENTS.md",
    privateContextPath:
      process.env.LOYLEX_PRIVATE_CONTEXT_PATH ?? "/private-skills/LOYLEX_PRIVATE.md",
    repositoryPath: process.env.LOYLEX_REPOSITORY_PATH ?? "/workspace/Loylex",
    memoryPath: process.env.LOYLEX_MEMORY_PATH ?? "/memory",
    threadStatePath: "/home/loylex/.local/state/loylex",
    stateDatabasePath: stateDatabasePath(),
    routerSocketPath: routerSocketPath(),
    contextMessages: Number.parseInt(process.env.LOYLEX_CONTEXT_MESSAGES ?? "80", 10),
    pollIntervalMs: Number.parseInt(process.env.LOYLEX_POLL_INTERVAL_MS ?? "1000", 10),
    maxConcurrentJobs: Number.parseInt(process.env.LOYLEX_MAX_CONCURRENT_JOBS ?? "50", 10),
    heartbeatIntervalMs: 20_000,
    packerGameUrl:
      process.env.LOYLEX_PACKER_GAME_URL ??
      "https://loylex-productive-packer.berry-candy-5281.chatgpt.site",
    packerGameKeyPath:
      process.env.LOYLEX_PACKER_GAME_KEY_PATH ?? "/home/loylex/state/packer-game.pkcs8",
  };
}
