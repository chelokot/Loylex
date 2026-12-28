import { loadAccess } from "../shared/access.ts";
import type { AgentProvider } from "./agent-run.ts";
import { BridgeClient } from "./bridge.ts";
import type { AgentConfig } from "./config.ts";
import { EventStream, type EventStreamEnd } from "./events.ts";
import type { ProviderRunner } from "./provider-runner.ts";
import { loadOrCreateSigningKey, PackerGame } from "./router/packer-game.ts";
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
  allow = loadAccess(config.memoryPath),
): Promise<AgentApp> {
  const bridge = new BridgeClient(config.bridgeUrl, config.bridgeToken);
  const state = new StateDatabase(config.stateDatabasePath);
  await importLegacyState(state, bridge);
  const telegram = new Telegram(bridge, null);
  const bot = await telegram.getMe();
  await telegram.setCommands();
  const packer = new PackerGame(
    telegram,
    config.packerGameUrl,
    await loadOrCreateSigningKey(config.packerGameKeyPath),
  );
  const router = new Router(state, telegram, bot, packer, allow);
  const runner = new JobRunner({ config, state, bridge, telegram, runners });
  router.onEnqueued = () => runner.wake();
  const tickets = new Map<string, string>();
  const socket = startSessionSocket({
    ticketFor: ({ chatId, replyTo }) => tickets.get(`${chatId}:${replyTo}`),
    path: config.routerSocketPath,
    bridge,
    sessions: runner,
    stateDatabasePath: config.stateDatabasePath,
  });
  const events = new EventStream({
    bridgeUrl: config.bridgeUrl,
    token: config.bridgeToken,
    generation,
    handle: (event) => {
      if (event.kind === "update" && event.accessTicket && allow(event.payload)) {
        const message = event.payload.message ?? event.payload.channel_post;
        if (message) {
          tickets.set(`${message.chat.id}:${message.message_id}`, event.accessTicket);
          if (tickets.size > 4096) tickets.delete(tickets.keys().next().value as string);
        }
      }
      return router.handle(event);
    },
  });
  const jobs = runner.run();
  const stopScoreSync = packer.start();
  const stopRequested = Promise.withResolvers<void>();
  const finished = events.run().then(async (end) => {
    console.log(JSON.stringify({ level: "info", event: "event_stream_ended", end, generation }));
    stopScoreSync();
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
