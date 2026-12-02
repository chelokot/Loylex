import type { ApprovalRequest, ApprovalState, ApprovalStatus } from "../shared/protocol.ts";
import type { TelegramCallbackQuery } from "../shared/types.ts";

export type AgentSlot = "blue" | "green";

export type ComponentState = "active" | "activating" | "inactive";

export type DeploymentStatus = {
  deployedSha: string;
  activeSlot: AgentSlot;
  components: Record<"bridge" | "agent-blue" | "agent-green", ComponentState>;
};

export type ApprovalAddress = { chatId: number; messageId: number; threadId: number | null };

export type CallbackVerdict = { accepted: boolean; state?: ApprovalState };

export type Supervisor = {
  submit(address: ApprovalAddress, request: ApprovalRequest): Promise<ApprovalStatus>;
  status(identifier: string): Promise<ApprovalStatus>;
  callback(callback: TelegramCallbackQuery): Promise<CallbackVerdict>;
  rollbackAgent(): Promise<{ ok: true; slot: AgentSlot }>;
  deploymentStatus(): Promise<DeploymentStatus>;
};
