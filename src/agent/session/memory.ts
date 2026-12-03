import { Database } from "bun:sqlite";
import { isJsonObject } from "../../shared/telegram-api.ts";
import type { JsonValue } from "../../shared/types.ts";

type MemoryValue = string | number | boolean | null;

type MemoryParams = MemoryValue[] | Record<string, MemoryValue>;

type MemoryRequest =
  | { operation: "describe" }
  | { operation: "search"; query: string; limit: number }
  | { operation: "query"; sql: string; params: MemoryParams; maxRows: number };

const memoryLimits = { searchHits: 100, queryRows: 1_000 } as const;

const memoryTimeoutMs = 20_000;
const views = ["turns", "jobs", "threads"] as const;

function isMemoryValue(value: JsonValue | undefined): value is MemoryValue {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function boundedCount(value: JsonValue | undefined, name: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer from 1 to ${maximum}`);
  }
  return value;
}

function memoryParams(value: JsonValue | undefined): MemoryParams {
  if (Array.isArray(value) && value.every(isMemoryValue)) return value;
  if (isJsonObject(value) && Object.values(value).every(isMemoryValue)) {
    return value as Record<string, MemoryValue>;
  }
  throw new Error("params must be a JSON array or object of scalars");
}

function parseMemoryRequest(value: unknown): MemoryRequest {
  if (!isJsonObject(value)) throw new Error("the memory request must be a JSON object");
  if (value.operation === "describe") return { operation: "describe" };
  if (value.operation === "search" && typeof value.query === "string" && value.query.trim()) {
    return {
      operation: "search",
      query: value.query,
      limit: boundedCount(value.limit, "limit", memoryLimits.searchHits),
    };
  }
  if (value.operation === "query" && typeof value.sql === "string") {
    if (!/^\s*(select|with)\b/i.test(value.sql)) {
      throw new Error("only SELECT or WITH queries are allowed");
    }
    return {
      operation: "query",
      sql: value.sql,
      params: memoryParams(value.params),
      maxRows: boundedCount(value.maxRows, "maxRows", memoryLimits.queryRows),
    };
  }
  throw new Error("operation must be describe, search with a query, or query with sql");
}

function sessionViews(jobId: number): string {
  const visible = (alias: string) =>
    `(${alias}.chat_type IN ('group', 'supergroup', 'channel') OR ${alias}.chat_id = (SELECT chat_id FROM main.jobs WHERE id = ${jobId}))`;
  const iso = (column: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${column} / 1000.0, 'unixepoch')`;
  return `
    CREATE TEMP VIEW turns AS
      SELECT log.seq, ${iso("log.at")} AS at, log.job_id,
        COALESCE(log.thread_id, job.codex_thread_id, job.resume_thread_id) AS thread_id, log.provider, log.chat_id,
        log.chat_type, log.user_id, log.kind, log.text, log.raw
      FROM main.session_log AS log JOIN main.jobs AS job ON job.id = log.job_id
      WHERE ${visible("log")};
    CREATE TEMP VIEW jobs AS
      SELECT job.id, job.chat_id, job.chat_type, job.message_id, job.message_thread_id,
        job.user_id, COALESCE(job.codex_thread_id, job.resume_thread_id) AS thread_id,
        job.resume_thread_id, job.state, job.prompt, job.error,
        ${iso("job.created_at")} AS created_at, ${iso("job.completed_at")} AS completed_at
      FROM main.jobs AS job
      WHERE ${visible("job")};
    CREATE TEMP VIEW threads AS
      SELECT thread_id, chat_id, chat_type, count(*) AS jobs,
        min(created_at) AS first_at, max(created_at) AS last_at
      FROM temp.jobs WHERE thread_id IS NOT NULL
      GROUP BY thread_id, chat_id, chat_type;
  `;
}

function describe(database: Database): unknown {
  return {
    views: Object.fromEntries(
      views.map((view) => [
        view,
        database
          .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?, 'temp')")
          .all(view)
          .map((column) => column.name),
      ]),
    ),
    kinds: database
      .query<{ kind: string; count: number }, []>(
        "SELECT kind, count(*) AS count FROM turns GROUP BY kind ORDER BY count DESC",
      )
      .all()
      .map(({ kind, count }) => ({
        kind,
        count,
        samples: database
          .query(`
            SELECT seq, at, job_id, thread_id, chat_id, substr(text, 1, 300) AS text
            FROM turns WHERE kind = ? ORDER BY seq DESC LIMIT 3
          `)
          .all(kind),
      })),
  };
}

function search(database: Database, query: string, limit: number): unknown {
  return database
    .query(`
      SELECT turns.seq, turns.job_id, turns.thread_id, turns.kind, turns.at,
        snippet(session_log_fts, 0, '[', ']', '…', 24) AS snippet
      FROM main.session_log_fts JOIN turns ON turns.seq = session_log_fts.rowid
      WHERE session_log_fts MATCH replace(replace(?, 'ё', 'е'), 'Ё', 'Е')
      ORDER BY rank LIMIT ?
    `)
    .all(query, limit);
}

function query(database: Database, sql: string, params: MemoryParams, maxRows: number): unknown {
  const statement = database.query(sql);
  const rows: unknown[] = [];
  let truncated = false;
  for (const row of statement.iterate(...(Array.isArray(params) ? params : [params]))) {
    if (rows.length === maxRows) {
      truncated = true;
      break;
    }
    rows.push(row);
  }
  return { columns: statement.columnNames, rows, truncated };
}

function answerMemory(databasePath: string, jobId: number, request: MemoryRequest): unknown {
  const database = new Database(databasePath, { readonly: true, strict: true });
  try {
    database.exec("PRAGMA busy_timeout = 10000");
    database.exec(sessionViews(jobId));
    database.exec("PRAGMA query_only = ON");
    if (request.operation === "describe") return describe(database);
    if (request.operation === "search") return search(database, request.query, request.limit);
    return query(database, request.sql, request.params, request.maxRows);
  } finally {
    database.close();
  }
}

export async function runMemory(
  databasePath: string,
  jobId: number,
  body: string,
): Promise<Response> {
  const child = Bun.spawn([process.execPath, import.meta.path, databasePath, String(jobId)], {
    stdin: new Blob([body]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: memoryTimeoutMs,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code === 0) return new Response(stdout, { headers: { "content-type": "application/json" } });
  const error =
    child.signalCode === null
      ? stderr.trim()
      : `memory request stopped after ${memoryTimeoutMs / 1000} s`;
  return Response.json({ error }, { status: 400 });
}

if (import.meta.main) {
  const [databasePath, rawJobId] = process.argv.slice(2);
  const jobId = Number(rawJobId);
  try {
    if (databasePath === undefined || !Number.isSafeInteger(jobId)) {
      throw new Error("Usage: memory.ts DATABASE_PATH JOB_ID");
    }
    const request = parseMemoryRequest(JSON.parse(await Bun.stdin.text()));
    console.log(JSON.stringify(answerMemory(databasePath, jobId, request)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
