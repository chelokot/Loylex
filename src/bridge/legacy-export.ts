import { Database } from "bun:sqlite";
import type { LegacyExport, LegacyTable } from "../shared/protocol.ts";

const legacyTables: LegacyTable[] = [
  "jobs",
  "job_steers",
  "outbound_messages",
  "leylobucks_accounts",
  "leylobucks_activity",
  "leylobucks_quiz_sessions",
  "leylobucks_transactions",
  "mines_players",
  "user_progress",
];

export function legacyExport(path: string): LegacyExport {
  const database = new Database(path, { readonly: true, strict: true });
  try {
    const existing = new Set(
      database
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((table) => table.name),
    );
    return Object.fromEntries(
      legacyTables.map((table) => [
        table,
        existing.has(table)
          ? database.query<Record<string, unknown>, []>(`SELECT * FROM ${table}`).all()
          : [],
      ]),
    ) as LegacyExport;
  } finally {
    database.close();
  }
}
