import { readFileSync } from "node:fs";
import type { TelegramCallbackQuery } from "../shared/types.ts";
import type { AgentSlot, DeploymentStatus } from "./supervisor.ts";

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
      "https://host.containers.internal:8791",
      readFileSync(certificatePath, "utf8"),
    );
  }

  private async request(path: string, payload?: unknown): Promise<unknown> {
    const response = await fetch(`${this.baseUrl}/v1/${path}`, {
      method: payload === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(120_000),
      tls: { ca: this.certificate },
    });
    if (!response.ok)
      throw new Error(`Approval broker ${response.status}: ${await response.text()}`);
    return response.json();
  }

  submit(
    address: { chatId: number; messageId: number; threadId: number | null },
    operation: unknown,
  ): Promise<unknown> {
    return this.request("approvals/submit", {
      chatId: address.chatId,
      replyId: address.messageId,
      threadId: address.threadId,
      operation,
    });
  }

  status(identifier: string): Promise<unknown> {
    return this.request(`approvals/${identifier}`);
  }

  async callback(callback: TelegramCallbackQuery): Promise<{ accepted: boolean; state?: string }> {
    return (await this.request("approvals/callback", callback)) as {
      accepted: boolean;
      state?: string;
    };
  }

  async rollbackAgent(): Promise<{ ok: true; slot: AgentSlot }> {
    return (await this.request("bridge/rollback-agent", {})) as { ok: true; slot: AgentSlot };
  }

  async deploymentStatus(): Promise<DeploymentStatus> {
    return (await this.request("bridge/status")) as DeploymentStatus;
  }
}
