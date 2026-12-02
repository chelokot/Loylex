import { ApprovalClient } from "./approvals.ts";
import { loadBridgeConfig } from "./config.ts";
import { startBridge } from "./server.ts";

const bridge = await startBridge(loadBridgeConfig(), ApprovalClient.fromEnvironment());

async function shutdown(): Promise<void> {
  await bridge.stop();
  process.exit(0);
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

console.log(JSON.stringify({ level: "info", component: "bridge", url: bridge.url.href }));
