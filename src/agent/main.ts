import { unlink, writeFile } from "node:fs/promises";
import { runAntigravity, runAntigravityFallback } from "./antigravity.ts";
import { startAgent } from "./app.ts";
import { runClaudeCode } from "./claude-code.ts";
import { runCodexAppServer, runCodexFallbackAppServer } from "./codex-app-server.ts";
import { agentGeneration, loadAgentConfig } from "./config.ts";
import { assertTrustedInstructions } from "./instruction-integrity.ts";

const generation = agentGeneration();
const config = loadAgentConfig();
const workerReadyPath = process.env.LOYLEX_WORKER_READY_PATH ?? "/tmp/loylex-worker-ready";
const trustedInstructionsRoot = process.env.LOYLEX_TRUSTED_INSTRUCTIONS_PATH ?? "/opt/loylex/seed";

await assertTrustedInstructions(config.repositoryPath, trustedInstructionsRoot);
await unlink(workerReadyPath).catch(() => {});
const agent = await startAgent(
  config,
  {
    codex: runCodexAppServer,
    "codex-fallback": runCodexFallbackAppServer,
    claude: runClaudeCode,
    antigravity: runAntigravity,
    "antigravity-fallback": runAntigravityFallback,
  },
  generation,
);
await writeFile(workerReadyPath, `${process.pid}\n`);
process.once("SIGINT", () => agent.stop());
process.once("SIGTERM", () => agent.stop());
await agent.finished;
await unlink(workerReadyPath).catch(() => {});
