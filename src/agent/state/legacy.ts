import type { SQLQueryBindings } from "bun:sqlite";
import type { LegacyExport, LegacyTable } from "../../shared/protocol.ts";
import { StateUsage } from "./usage.ts";

const legacyTables: readonly LegacyTable[] = [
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

function legacyValue(table: LegacyTable, column: string, value: unknown): SQLQueryBindings {
  if (value === null || typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  throw new Error(`Legacy ${table}.${column} is not a SQLite scalar`);
}

export abstract class StateLegacy extends StateUsage {
  legacyImportDone(): boolean {
    return (
      this.connection
        .query<{ value: number }, []>(
          "SELECT 1 AS value FROM router_state WHERE id = 1 AND legacy_imported_at IS NOT NULL",
        )
        .get() !== null
    );
  }

  markLegacyImported(): void {
    this.connection
      .query("UPDATE router_state SET legacy_imported_at = ? WHERE id = 1")
      .run(Date.now());
  }

  importLegacy(exported: LegacyExport): void {
    this.connection
      .transaction(() => {
        for (const table of legacyTables) {
          const columns = new Set(
            this.connection
              .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}')`)
              .all()
              .map((column) => column.name),
          );
          for (const row of exported[table]) {
            const names = Object.keys(row).filter((name) => columns.has(name));
            this.connection
              .query<unknown, SQLQueryBindings[]>(
                `INSERT OR IGNORE INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
              )
              .run(...names.map((name) => legacyValue(table, name, row[name])));
          }
        }
        this.connection
          .query(`
            UPDATE jobs SET state = 'failed', error = 'v2 migration', completed_at = ?
            WHERE state IN ('pending', 'running')
          `)
          .run(Date.now());
        this.markLegacyImported();
      })
      .immediate();
  }
}
