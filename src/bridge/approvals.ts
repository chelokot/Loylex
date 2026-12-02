import { readFileSync } from "node:fs";
import type { ApprovalRequest, ApprovalState, ApprovalStatus } from "../shared/protocol.ts";
import type { TelegramCallbackQuery } from "../shared/types.ts";

export type ApprovalAddress = { chatId: number; messageId: number; threadId: number | null };
export type AgentSlot = "blue" | "green";
export type ComponentState = "active" | "activating" | "inactive";
export type DeploymentStatus = {
  deployedSha: string;
  activeSlot: AgentSlot;
  components: Record<"bridge" | "agent-blue" | "agent-green", ComponentState>;
};

const requestTimeoutMs = 120_000;
const rollbackTimeoutMs = 20 * 60_000;

export class ApprovalClient {
  constructor(
    private readonly token: string,
    private readonly baseUrl: string,
    private readonly certificate: string,
  ) {}

  static fromEnvironment(): ApprovalClient {
    const path = process.env.LOYLEX_BRIDGE_SUPERVISOR_TOKEN_FILE;
    if (!path) throw new Error("LOYLEX_BRIDGE_SUPERVISOR_TOKEN_FILE is required");
    const certificatePath = process.env.LOYLEX_BRIDGE_SUPERVISOR_CA_FILE;
    if (!certificatePath) throw new Error("LOYLEX_BRIDGE_SUPERVISOR_CA_FILE is required");
    return new ApprovalClient(
      readFileSync(path, "utf8").trim(),
      "https://host.containers.internal:8790",
      readFileSync(certificatePath, "utf8"),
    );
  }

  private async request<Result>(
    path: string,
    payload: unknown,
    timeoutMs = requestTimeoutMs,
  ): Promise<Result> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: payload === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(timeoutMs),
      tls: { ca: this.certificate },
    });
    if (!response.ok) throw new Error(`Supervisor ${response.status}: ${await response.text()}`);
    return (await response.json()) as Result;
  }

  submit(address: ApprovalAddress, request: ApprovalRequest): Promise<ApprovalStatus> {
    return this.request("/v1/approvals/submit", {
      chatId: address.chatId,
      replyId: address.messageId,
      threadId: address.threadId,
      operation: request,
    });
  }

  status(identifier: string): Promise<ApprovalStatus> {
    return this.request(`/v1/approvals/${identifier}`, undefined);
  }

  callback(callback: TelegramCallbackQuery): Promise<{ accepted: boolean; state?: ApprovalState }> {
    return this.request("/v1/approvals/callback", callback);
  }

  rollbackAgent(): Promise<{ ok: true; slot: AgentSlot }> {
    return this.request("/v1/bridge/rollback-agent", {}, rollbackTimeoutMs);
  }

  deploymentStatus(): Promise<DeploymentStatus> {
    return this.request("/v1/bridge/status", undefined);
  }
}
