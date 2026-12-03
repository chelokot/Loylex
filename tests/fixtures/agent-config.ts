import type { AgentConfig } from "../../src/agent/config.ts";

export function testAgentConfig(home: string, overrides: Partial<AgentConfig>): AgentConfig {
  return {
    provider: "claude",
    bridgeUrl: "",
    bridgeToken: "",
    codexBinary: "codex",
    codexHome: home,
    model: "test-model",
    reasoningEffort: "low",
    serviceTier: "priority",
    claudeBinary: "claude",
    claudeModel: "test-claude-model",
    claudeEffort: "medium",
    claudeComplexEffort: "high",
    claudeFollowUpEffort: "high",
    claudeProxy: null,
    antigravityBinary: "agy",
    antigravityModel: "test-agy-model",
    antigravityEffort: null,
    antigravityProxy: null,
    repositoryPath: home,
    memoryPath: home,
    threadStatePath: home,
    stateDatabasePath: `${home}/loylex.sqlite`,
    routerSocketPath: `${home}/router.sock`,
    contextMessages: 80,
    pollIntervalMs: 1000,
    maxConcurrentJobs: 1,
    heartbeatIntervalMs: 20_000,
    ...overrides,
  };
}
