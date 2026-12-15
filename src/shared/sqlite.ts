import type { Database } from "bun:sqlite";

export function addMissingTextColumns(database: Database, table: string, columns: string[]): void {
  const existing = new Set(
    database
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map(({ name }) => name),
  );
  for (const column of columns)
    if (!existing.has(column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
}
