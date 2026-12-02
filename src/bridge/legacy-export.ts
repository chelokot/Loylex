import { constants, Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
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

export function openLegacyDatabase(path: string): Database {
  const wal = `${path}-wal`;
  if (existsSync(wal) && statSync(wal).size > 0)
    throw new Error(`${wal} holds uncheckpointed writes; stop the v1 bridge cleanly first`);
  return new Database(
    `${pathToFileURL(path).href}?immutable=1`,
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
}

export function legacyExport(path: string): LegacyExport {
  const database = openLegacyDatabase(path);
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
