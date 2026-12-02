import type { AgentEvent } from "../shared/types.ts";
import type { BridgeClient } from "./bridge.ts";

// Progress is cosmetic: the final answer or failure is delivered separately. A rejected status
// update, such as a Telegram edit superseded by a newer one, must not fail the turn.
export async function reportProgress(
  bridge: Pick<BridgeClient, "event">,
  jobId: number,
  event: AgentEvent,
): Promise<void> {
  try {
    await bridge.event(jobId, event);
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "warn",
        jobId,
        event: "progress_report_unavailable",
        kind: event.kind,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
