import { readFileSync } from "node:fs";

export type DreamdbConfig = { syncUrl: string; key: string };

export type DreamdbKeyFile = "DREAMDB_WRITE_KEY_FILE" | "DREAMDB_READ_KEY_FILE";

export type GitHubAppConfig = {
  appId: string;
  privateKeyPem: string;
  installationId: string;
  apiUrl: string;
  gitUrl: string;
};

export type BridgeTimings = {
  routerOfflineMs: number;
  replayedAfterMs: number;
  statusEditIntervalMs: number;
  archiveWindowMs: number;
  archiveAlertMs: number;
};

export type BridgeConfig = {
  botToken: string;
  bridgeToken: string;
  telegramApiUrl: string;
  databasePath: string;
  legacyDatabasePath: string;
  listenHost: string;
  listenPort: number;
  pollTimeoutSeconds: number;
  dreamdb: DreamdbConfig;
  github: GitHubAppConfig;
  timings: BridgeTimings;
};

function secretFile(environmentName: string): string {
  const path = process.env[environmentName];
  if (!path) throw new Error(`${environmentName} is required`);
  return readFileSync(path, "utf8").trim();
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function integer(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export function bridgeDatabasePath(): string {
  return process.env.LOYLEX_DATABASE_PATH ?? "/data/bridge.sqlite";
}

export function legacyDatabasePath(): string {
  return process.env.LOYLEX_LEGACY_DATABASE_PATH ?? "/legacy/loylex.sqlite";
}

export function loadDreamdbConfig(keyFile: DreamdbKeyFile): DreamdbConfig {
  return { syncUrl: required("DREAMDB_SYNC_URL"), key: secretFile(keyFile) };
}

export function loadBridgeConfig(): BridgeConfig {
  return {
    botToken: secretFile("TELEGRAM_BOT_TOKEN_FILE"),
    bridgeToken: secretFile("LOYLEX_BRIDGE_TOKEN_FILE"),
    telegramApiUrl: "https://api.telegram.org",
    databasePath: bridgeDatabasePath(),
    legacyDatabasePath: legacyDatabasePath(),
    listenHost: process.env.LOYLEX_LISTEN_HOST ?? "0.0.0.0",
    listenPort: integer("LOYLEX_LISTEN_PORT", 8787),
    pollTimeoutSeconds: integer("LOYLEX_POLL_TIMEOUT_SECONDS", 45),
    dreamdb: loadDreamdbConfig("DREAMDB_WRITE_KEY_FILE"),
    github: {
      appId: required("LOYLEX_GITHUB_APP_ID"),
      privateKeyPem: secretFile("LOYLEX_GITHUB_APP_KEY_FILE"),
      installationId: required("LOYLEX_GITHUB_INSTALLATION_ID"),
      apiUrl: "https://api.github.com",
      gitUrl: "https://github.com",
    },
    timings: {
      routerOfflineMs: 60_000,
      replayedAfterMs: 60_000,
      statusEditIntervalMs: 1_500,
      archiveWindowMs: 2_000,
      archiveAlertMs: 600_000,
    },
  };
}
