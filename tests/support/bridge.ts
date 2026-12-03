import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeConfig, BridgeTimings } from "../../src/bridge/config.ts";
import { type RunningBridge, startBridge } from "../../src/bridge/server.ts";
import type { DeploymentStatus, Supervisor } from "../../src/bridge/supervisor.ts";
import type {
  ApprovalStatus,
  ApprovalSubmission,
  ApprovalSubmitted,
  BridgeEvent,
  EventClientMessage,
} from "../../src/shared/protocol.ts";
import type { TelegramCallbackQuery } from "../../src/shared/types.ts";
import { FakeDreamdb, fakeDreamdbWriteKey } from "./fake-dreamdb.ts";
import { FakeTelegram, fakeBotToken } from "./fake-telegram.ts";

export const bridgeToken = "bridge-test-token";

export const githubKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

export class FakeSupervisor implements Supervisor {
  readonly submitted: ApprovalSubmission[] = [];
  readonly callbacks: TelegramCallbackQuery[] = [];
  rollbacks = 0;
  deployment: DeploymentStatus = {
    deployedSha: "0123abc",
    activeSlot: "blue",
    components: { bridge: "active", "agent-blue": "active", "agent-green": "inactive" },
  };

  async submit(submission: ApprovalSubmission): Promise<ApprovalSubmitted> {
    this.submitted.push(submission);
    const { request } = submission;
    switch (request.kind) {
      case "t3-status":
        return {
          machine: request.machine,
          threadId: request.threadId,
          runId: null,
          status: "idle",
        };
      case "t3-connection":
        return { machine: request.machine, state: "disconnected" };
      default:
        return { id: "a".repeat(32), state: "pending", result: null };
    }
  }

  async status(identifier: string): Promise<ApprovalStatus> {
    return { id: identifier, state: "done", result: { exitCode: 0, output: "ok" } };
  }

  async callback(callback: TelegramCallbackQuery): Promise<{ accepted: boolean }> {
    this.callbacks.push(callback);
    return { accepted: true };
  }

  async rollbackAgent(): Promise<{ ok: true; slot: "green" }> {
    this.rollbacks += 1;
    return { ok: true, slot: "green" };
  }

  async deploymentStatus(): Promise<DeploymentStatus> {
    return this.deployment;
  }
}

export type TestBridgeOptions = {
  timings: Partial<BridgeTimings>;
  github: Partial<Pick<BridgeConfig["github"], "apiUrl" | "gitUrl">>;
  legacyDatabasePath: string;
};

export class TestBridge {
  readonly token = bridgeToken;
  readonly directory = mkdtempSync(join(tmpdir(), "loylex-bridge-"));
  readonly telegram = new FakeTelegram();
  readonly dreamdb = new FakeDreamdb().withCollections();
  readonly supervisor = new FakeSupervisor();
  readonly config: BridgeConfig;
  running: RunningBridge | null = null;

  constructor(options: Partial<TestBridgeOptions> = {}) {
    this.config = {
      botToken: fakeBotToken,
      bridgeToken,
      telegramApiUrl: this.telegram.url,
      databasePath: join(this.directory, "bridge.sqlite"),
      legacyDatabasePath: options.legacyDatabasePath ?? join(this.directory, "legacy.sqlite"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      pollTimeoutSeconds: 1,
      dreamdb: { syncUrl: this.dreamdb.url, key: fakeDreamdbWriteKey },
      github: {
        appId: "4242",
        privateKeyPem: githubKeys.privateKey,
        installationId: "77",
        apiUrl: options.github?.apiUrl ?? "http://127.0.0.1:1",
        gitUrl: options.github?.gitUrl ?? "http://127.0.0.1:1",
      },
      timings: {
        routerOfflineMs: 60_000,
        replayedAfterMs: 60_000,
        statusEditIntervalMs: 100,
        archiveWindowMs: 50,
        archiveAlertMs: 600_000,
        ...options.timings,
      },
    };
  }

  async start(): Promise<this> {
    this.running = await startBridge(this.config, this.supervisor);
    return this;
  }

  get url(): string {
    if (this.running === null) throw new Error("bridge is not running");
    return this.running.url.origin;
  }

  fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${bridgeToken}`);
    return fetch(`${this.url}${path}`, { ...init, headers });
  }

  async restart(): Promise<void> {
    this.config.listenPort = Number(new URL(this.url).port);
    await this.running?.stop();
    await this.start();
  }

  async stop(): Promise<void> {
    await this.running?.stop();
    this.running = null;
    this.telegram.stop();
    this.dreamdb.stop();
    rmSync(this.directory, { recursive: true, force: true });
  }

  router(hello: { generation: number; after: number | null }): Promise<RouterClient> {
    return RouterClient.connect(`${this.url.replace("http", "ws")}/v1/events`, hello);
  }
}

export class RouterClient {
  readonly events: BridgeEvent[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  #waiters: Array<() => void> = [];

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (message) => {
      this.events.push(JSON.parse(String(message.data)) as BridgeEvent);
      for (const wake of this.#waiters.splice(0)) wake();
    });
    this.closed = new Promise((resolve) =>
      socket.addEventListener("close", (event) =>
        resolve({ code: event.code, reason: event.reason }),
      ),
    );
  }

  static async connect(
    url: string,
    hello: { generation: number; after: number | null },
  ): Promise<RouterClient> {
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${bridgeToken}` } });
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    const client = new RouterClient(socket);
    client.send({ hello });
    return client;
  }

  send(message: EventClientMessage): void {
    this.socket.send(JSON.stringify(message));
  }

  ack(seq: number): void {
    this.send({ ack: seq });
  }

  close(): void {
    this.socket.close();
  }

  async waitFor(
    predicate: (event: BridgeEvent) => boolean,
    timeoutMs = 3_000,
  ): Promise<BridgeEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.events.find(predicate);
      if (found) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`no matching event among ${JSON.stringify(this.events)}`);
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
        setTimeout(resolve, remaining);
      });
    }
  }
}

export async function eventually<T>(probe: () => T | Promise<T>, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await probe();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(20);
    }
  }
}
