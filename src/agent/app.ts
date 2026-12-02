import type { AgentProvider } from "./agent-run.ts";
import { BridgeClient } from "./bridge.ts";
import type { AgentConfig } from "./config.ts";
import { EventStream, type EventStreamEnd } from "./events.ts";
import type { ProviderRunner } from "./provider-runner.ts";
import { Router } from "./router/router.ts";
import { JobRunner } from "./session/runner.ts";
import { startSessionSocket } from "./session/socket.ts";
import { StateDatabase } from "./state/database.ts";
import { Telegram } from "./telegram.ts";

export type AgentApp = {
  stop(): void;
  finished: Promise<EventStreamEnd>;
};

async function importLegacyState(state: StateDatabase, bridge: BridgeClient): Promise<void> {
  if (state.legacyImportDone()) return;
  const exported = await bridge.legacyExport();
  if (exported === null) state.markLegacyImported();
  else state.importLegacy(exported);
}

export async function startAgent(
  config: AgentConfig,
  runners: Record<AgentProvider, ProviderRunner>,
  generation: number,
): Promise<AgentApp> {
  const bridge = new BridgeClient(config.bridgeUrl, config.bridgeToken);
  const state = new StateDatabase(config.stateDatabasePath);
  await importLegacyState(state, bridge);
  const telegram = new Telegram(bridge, null);
  const bot = await telegram.getMe();
  await telegram.setCommands();
  const router = new Router(state, telegram, bot);
  const runner = new JobRunner({
    config,
    state,
    bridge,
    telegram,
    runners,
    generation,
    isLeylobucksEnabled: (userId) => router.isLeylobucksEnabled(userId),
  });
  router.onEnqueued = () => runner.wake();
  const socket = startSessionSocket({
    path: config.routerSocketPath,
    bridge,
    sessions: runner,
    stateDatabasePath: config.stateDatabasePath,
  });
  const events = new EventStream({
    bridgeUrl: config.bridgeUrl,
    token: config.bridgeToken,
    generation,
    handle: (event) => router.handle(event),
  });
  const jobs = runner.run();
  const stopRequested = Promise.withResolvers<void>();
  const finished = events.run().then(async (end) => {
    console.log(JSON.stringify({ level: "info", event: "event_stream_ended", end, generation }));
    runner.stopClaiming();
    await jobs;
    socket.stop();
    state.close();
    await stopRequested.promise;
    return end;
  });
  return {
    stop: () => {
      events.stop();
      stopRequested.resolve();
    },
    finished,
  };
}
