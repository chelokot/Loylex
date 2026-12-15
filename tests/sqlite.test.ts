import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { addMissingTextColumns } from "../src/shared/sqlite.ts";

test("missing text columns are added once to a table that already holds rows", () => {
  const database = new Database(":memory:");
  database.exec("CREATE TABLE jobs (id INTEGER PRIMARY KEY, prompt TEXT NOT NULL)");
  database.exec("INSERT INTO jobs (prompt) VALUES ('old')");

  addMissingTextColumns(database, "jobs", ["prompt", "guest_query_id"]);
  addMissingTextColumns(database, "jobs", ["guest_query_id"]);

  expect(database.query("SELECT * FROM jobs").all()).toEqual([
    { id: 1, prompt: "old", guest_query_id: null },
  ]);
});
