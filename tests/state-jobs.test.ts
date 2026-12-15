import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { StateDatabase } from "../src/agent/state/database.ts";
import type { LegacyExport } from "../src/shared/protocol.ts";
import {
  claim,
  generation,
  message,
  queued,
  removeStateDirectories,
  request,
  setup,
  stateDirectory,
} from "./fixtures/state.ts";

afterEach(removeStateDirectories);

const successor = generation + 1;

test("an expired lease of another generation is recovered and resumed on its thread", () => {
  const database = setup();
  const jobId = queued(request(database, message(1, "Лойлекс, долгая задача"), "долгая задача"));
  claim(database);
  database.appendStatus(jobId, "working", "thread-lease");
  expect(database.heartbeat(jobId, generation)).toBe(true);
  expect(database.heartbeat(jobId, successor)).toBe(false);
  database.connection.query("UPDATE jobs SET lease_expires_at = 0 WHERE id = ?").run(jobId);

  expect(database.claimNext(generation, 10)).toBeNull();
  const recovered = claim(database, successor);
  expect(recovered).toMatchObject({ id: jobId, resumeThreadId: "thread-lease", context: "" });
  expect(database.heartbeat(jobId, generation)).toBe(false);
  database.complete(jobId, generation, "thread-lease", null);
  expect(database.listRecentJobs(-10042)[0]?.state).toBe("running");
  database.complete(jobId, successor, "thread-lease", null);
  expect(database.listRecentJobs(-10042)[0]?.state).toBe("completed");
  database.close();
});

test("a stopped live status cancels only the jobs that own it in that chat", () => {
  const database = setup();
  const first = queued(request(database, message(1, "Лойлекс, первая"), "первая"));
  const second = queued(request(database, message(2, "Лойлекс, вторая"), "вторая"));
  claim(database);
  claim(database);
  database.setStatusId(first, "status-1");
  database.setStatusId(second, "status-2");
  expect(database.cancelJobsForStatus(-10043, "status-1")).toEqual([]);
  expect(database.cancelJobsForStatus(-10042, "status-1")).toEqual([first]);
  expect(database.isJobCancelled(first)).toBe(true);
  expect(database.isJobCancelled(second)).toBe(false);
  expect(database.cancelJobsForStatus(-10042, "status-1")).toEqual([]);
  database.close();
});

test("legacy import copies shared columns, fails unfinished jobs, and marks itself done", () => {
  const database = setup();
  const exported: LegacyExport = {
    jobs: [
      {
        id: 40,
        update_id: 9_000,
        chat_id: -10042,
        chat_type: "supergroup",
        message_id: 1,
        user_id: 7,
        prompt: "старая задача",
        context_mode: "full",
        attachments_json: "[]",
        state: "completed",
        codex_thread_id: "thread-v1",
        worker_id: "worker-v1",
        thinking_message_id: 2,
        created_at: 1,
      },
      {
        id: 41,
        update_id: 9_001,
        chat_id: -10042,
        chat_type: "supergroup",
        message_id: 3,
        prompt: "незавершённая",
        attachments_json: "[]",
        state: "running",
        created_at: 2,
      },
    ],
    job_steers: [],
    outbound_messages: [
      { chat_id: -10042, message_id: 2, job_id: 40, codex_thread_id: "thread-v1", sent_at: 1 },
    ],
    mines_players: [{ chat: -10042, seed: "seed", user: 7, name: "Andrii", opened: "[1]" }],
    user_progress: [{ user_id: 7, enabled: 0 }],
  };
  expect(database.legacyImportDone()).toBe(false);
  database.importLegacy(exported);
  expect(database.legacyImportDone()).toBe(true);

  expect(database.resumeThread(-10042, 2)).toBe("thread-v1");
  expect(database.progressEnabled(7)).toBe(false);
  expect(database.listRecentJobs(-10042).map((job) => [job.id, job.state])).toEqual([
    [41, "failed"],
    [40, "completed"],
  ]);
  expect(
    database.connection
      .query<{ count: number }, []>("SELECT count(*) AS count FROM mines_players")
      .get(),
  ).toEqual({ count: 1 });
  expect(database.claimNext(generation, 10)).toBeNull();
  expect(queued(request(database, message(4, "Лойлекс, новая"), "новая"))).toBe(42);
  database.close();
});

test("a missing legacy export is remembered as done", () => {
  const database = setup();
  database.markLegacyImported();
  expect(database.legacyImportDone()).toBe(true);
  database.close();
});

test("reopening a state database from the Loylebucks era removes its tables and job columns", () => {
  const path = join(stateDirectory(), "state.sqlite");
  const before = new StateDatabase(path);
  const jobId = queued(request(before, message(1, "Лойлекс, старая задача"), "старая задача"));
  before.close();
  const old = new Database(path);
  old.exec(`
    ALTER TABLE jobs ADD COLUMN economy_quality INTEGER;
    ALTER TABLE jobs ADD COLUMN catgirl_mode INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE leylobucks_accounts (user_id INTEGER PRIMARY KEY, balance INTEGER NOT NULL);
    CREATE TABLE leylobucks_transactions (id INTEGER PRIMARY KEY);
    INSERT INTO leylobucks_accounts VALUES (7, 250);
  `);
  old.close();

  const database = new StateDatabase(path);
  expect(
    database.connection
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE name LIKE 'leylobucks%' UNION ALL SELECT name FROM pragma_table_info('jobs') WHERE name LIKE 'economy%' OR name LIKE 'catgirl%'",
      )
      .all(),
  ).toEqual([]);
  expect(database.listRecentJobs(-10042).map((job) => job.id)).toEqual([jobId]);
  database.close();
});
