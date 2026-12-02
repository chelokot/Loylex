import type { AgentProvider } from "../agent-run.ts";
import { StateLegacy } from "./legacy.ts";

export type SessionLogKind =
  | "prompt"
  | "steer"
  | "command"
  | "tool"
  | "status"
  | "commentary"
  | "sent"
  | "silent"
  | "failure"
  | "final";

export type SessionLogEntry = {
  jobId: number;
  threadId: string | null;
  provider: AgentProvider | null;
  kind: SessionLogKind;
  text: string;
  raw: unknown;
};

export abstract class StateSessionLog extends StateLegacy {
  appendSessionLog(entry: SessionLogEntry): void {
    this.connection
      .query(`
        INSERT INTO session_log
          (at, job_id, thread_id, provider, chat_id, chat_type, user_id, kind, text, raw)
        SELECT ?, id, ?, ?, chat_id, chat_type, user_id, ?, ?, ? FROM jobs WHERE id = ?
      `)
      .run(
        Date.now(),
        entry.threadId,
        entry.provider,
        entry.kind,
        entry.text,
        JSON.stringify(entry.raw),
        entry.jobId,
      );
  }
}
