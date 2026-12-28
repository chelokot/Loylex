import type {
  ApprovalState,
  ApprovalStatus,
  ApprovalSubmission,
  ApprovalSubmitted,
} from "../shared/protocol.ts";
import type { TelegramCallbackQuery } from "../shared/types.ts";

export type AgentSlot = "blue" | "green";

export type ComponentState = "active" | "activating" | "inactive";

export type DeploymentStatus = {
  deployedSha: string;
  activeSlot: AgentSlot;
  components: Record<"bridge" | "agent-blue" | "agent-green", ComponentState>;
};

export type CallbackVerdict = { accepted: boolean; state?: ApprovalState };

export type Supervisor = {
  submit(submission: ApprovalSubmission): Promise<ApprovalSubmitted>;
  status(identifier: string, actor?: number): Promise<ApprovalStatus>;
  callback(callback: TelegramCallbackQuery): Promise<CallbackVerdict>;
  rollbackAgent(): Promise<{ ok: true; slot: AgentSlot }>;
  deploymentStatus(): Promise<DeploymentStatus>;
};
