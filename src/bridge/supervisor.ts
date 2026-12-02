import type { ApprovalRequest } from "../shared/protocol.ts";
import type { TelegramCallbackQuery } from "../shared/types.ts";

export type AgentSlot = "blue" | "green";

export type DeploymentStatus = {
  deployedSha: string;
  activeSlot: AgentSlot;
  components: Record<"bridge" | "agent-blue" | "agent-green", string>;
};

export type ApprovalAddress = { chatId: number; messageId: number; threadId: number | null };

export type Supervisor = {
  submit(address: ApprovalAddress, request: ApprovalRequest): Promise<unknown>;
  status(identifier: string): Promise<unknown>;
  callback(callback: TelegramCallbackQuery): Promise<{ accepted: boolean; state?: string }>;
  rollbackAgent(): Promise<{ ok: true; slot: AgentSlot }>;
  deploymentStatus(): Promise<DeploymentStatus>;
};
