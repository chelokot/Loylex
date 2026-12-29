import type { TelegramMessage, TelegramUpdate } from "./types.ts";

export const routerOperatorId = 426043802;

export const bridgeOnlyTelegramMethods = [
  "getUpdates",
  "setWebhook",
  "deleteWebhook",
  "logOut",
  "close",
] as const;

export type BridgeNotice =
  | { notice: "router_offline"; since: string }
  | { notice: "router_online" }
  | { notice: "status_expired"; statusId: string; chatId: number; messageId: number | null }
  | { notice: "deleted"; chatId: number; messageIds: number[] };

export const accessHeader = "x-loylex-access";
export const originHeader = "x-loylex-origin";

export type BridgeEvent =
  | {
      seq: number;
      at: string;
      replayed: boolean;
      kind: "update";
      payload: TelegramUpdate;
      accessTicket?: string | undefined;
    }
  | {
      seq: number;
      at: string;
      replayed: boolean;
      kind: "sent";
      payload: TelegramMessage;
      origin: string | null;
    }
  | { seq: number; at: string; replayed: boolean; kind: "bridge"; payload: BridgeNotice };

export type EventClientMessage =
  | { hello: { generation: number; after: number | null } }
  | { ack: number };

export const supersededCloseCode = 4001;

export type StatusCreate = {
  chatId: number;
  replyTo: number | null;
  messageThreadId: number | null;
  guestQueryId: string | null;
  markdown: string;
  leaseSeconds: number;
  origin: string | null;
};

export type StatusCreated = { statusId: string };

export type StatusUpdate = { markdown: string | null; leaseSeconds: number | null };

export type StatusFinish = { keep: false } | { keep: true; markdown: string };

export type LegacyTable =
  | "jobs"
  | "job_steers"
  | "outbound_messages"
  | "mines_players"
  | "user_progress";

export type LegacyExport = Record<LegacyTable, Array<Record<string, unknown>>>;

type T3Query =
  | { kind: "t3-status"; machine: string; threadId: string }
  | { kind: "t3-connection"; machine: string };

type MachineQuery = { kind: "machine-status"; machine: string } | { kind: "machine-key" };

export type ApprovalRequest =
  | { kind: "merge"; pr: number; expectedHead?: string }
  | { kind: "command"; command: string; cwd: string | null; timeoutSeconds: number }
  | {
      kind: "machine";
      machine: string;
      command: string;
      cwd: string | null;
      timeoutSeconds: number;
    }
  | { kind: "machine-session"; machine: string; minutes: number }
  | {
      kind: "machine-session-run";
      session: string;
      command: string;
      cwd: string | null;
      timeoutSeconds: number;
    }
  | { kind: "github"; method: "POST" | "PUT" | "PATCH" | "DELETE"; path: string; body: unknown }
  | {
      kind: "pull-request";
      repository: string;
      base: string;
      title: string;
      body: string;
      patch: string;
    }
  | { kind: "t3"; machine: string; action: string; arguments: unknown }
  | { kind: "telegram"; purpose: string; calls: string }
  | { kind: "telegram-login"; apiId: number; apiHash: string; phone: string }
  | { kind: "telegram-login-answer"; answer: string }
  | T3Query
  | MachineQuery;

export type ApprovalSubmission = {
  chatId: number;
  replyTo: number;
  messageThreadId: number | null;
  request: ApprovalRequest;
  actor?: number;
  purpose?: string;
};

export type ApprovalState = "pending" | "approved" | "rejected" | "executing" | "done" | "failed";

export type ApprovalStatus = {
  id: string;
  state: ApprovalState;
  result: { exitCode: number | null; output: string } | null;
};

export type T3ThreadStatus = {
  machine: string;
  threadId: string;
  runId: string | null;
  status:
    | "idle"
    | "queued"
    | "preparing"
    | "starting"
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted"
    | "rolled_back";
};

export type T3ConnectionStatus =
  | { machine: string; state: "disconnected" | "legacy_credential" | "reconnect_required" }
  | {
      machine: string;
      state:
        | "awaiting_login"
        | "confirmation_required"
        | "enrolling"
        | "connected"
        | "reconnect_required";
      expiresAt: number;
    }
  | { machine: string; state: "failed"; expiresAt: number; error?: string };

export type MachineStatus = { machine: string; status: Record<string, unknown> };

export type TelegramLoginAnswer = { accepted: true };

export type MachineKey = { publicKey: string; port: number };

export type ApprovalSubmitted<Kind extends ApprovalRequest["kind"] = ApprovalRequest["kind"]> =
  Kind extends "t3-status"
    ? T3ThreadStatus
    : Kind extends "t3-connection"
      ? T3ConnectionStatus
      : Kind extends "machine-status"
        ? MachineStatus
        : Kind extends "machine-key"
          ? MachineKey
          : Kind extends "telegram-login-answer"
            ? TelegramLoginAnswer
            : ApprovalStatus;
