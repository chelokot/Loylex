import type { Database } from "bun:sqlite";

function columnNames(database: Database, table: string): Set<string> {
  return new Set(
    database
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map(({ name }) => name),
  );
}

export function addMissingTextColumns(database: Database, table: string, columns: string[]): void {
  const existing = columnNames(database, table);
  for (const column of columns)
    if (!existing.has(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
}

export function dropColumns(database: Database, table: string, columns: string[]): void {
  const existing = columnNames(database, table);
  for (const column of columns)
    if (existing.has(column)) database.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}
