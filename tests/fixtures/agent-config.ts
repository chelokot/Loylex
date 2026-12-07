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
    claudeOauthToken: null,
    claudeProxy: null,
    antigravityBinary: "agy",
    antigravityModel: "test-agy-model",
    antigravityEffort: null,
    antigravityProxy: null,
    operatorStandardsUrl:
      "data:text/markdown,%23 Code%0Acode%0A%23%23 MR/PR description%0Apr%0A%23 Facts%0Afacts",
    repositoryPath: home,
    memoryPath: home,
    threadStatePath: home,
    stateDatabasePath: `${home}/loylex.sqlite`,
    routerSocketPath: `${home}/router.sock`,
    contextMessages: 80,
    pollIntervalMs: 1000,
    maxConcurrentJobs: 1,
    heartbeatIntervalMs: 20_000,
    packerGameUrl: "http://127.0.0.1:1",
    packerGameKeyPath: `${home}/packer-game.pkcs8`,
    ...overrides,
  };
}
