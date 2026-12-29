import { createHmac } from "node:crypto";

export const accessLifetimeMs = 3_600_000;

export function liveTicket(key: string, nonce: string): string {
  return createHmac("sha256", key).update("loylex/live-ticket/v1:").update(nonce).digest("hex");
}
