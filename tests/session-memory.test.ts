import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import type { TelegramChat, TelegramUser } from "../src/shared/types.ts";
import { AgentHarness, finalAssistantText, type Session, until } from "./support/agent-harness.ts";
import { FakeBridge } from "./support/fake-bridge.ts";

const group: TelegramChat = { id: -100777, type: "supergroup", title: "Group" };
const alice: TelegramUser = { id: 11, is_bot: false, first_name: "Alice" };
const alicePrivate: TelegramChat = { id: alice.id, type: "private" };
let harness: AgentHarness;

afterEach(async () => {
  await harness.stop();
});

type Turn = { kind: string; text: string; thread_id: string; provider: string | null; raw: string };

async function memory<T>(session: Session, ...arguments_: string[]): Promise<T> {
  const result = await session.cli("memory", ...arguments_);
  if (result.code !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout) as T;
}

async function ask<T>(chat: TelegramChat, read: (session: Session) => Promise<T>): Promise<T> {
  const answers: T[] = [];
  const runs = harness.runs.length;
  harness.script = async (_run, session) => {
    answers.push(await read(session));
    await session.cli("silent");
  };
  harness.bridge.message(chat, alice, "loylex look back");
  await until(() => harness.runs.length === runs + 1 && answers.length === 1);
  const [answer] = answers;
  if (answer === undefined) throw new Error("no answer");
  return answer;
}

async function finished(statusId: string): Promise<void> {
  await until(() => (harness.bridge.statuses.get(statusId)?.finished ?? null) !== null);
}

test("a full turn is logged verbatim and later sessions read it through loylex memory", async () => {
  harness = new AgentHarness(new FakeBridge());
  const steered: string[] = [];
  let finish: () => Promise<void> = async () => {};
  harness.script = (run, session) =>
    new Promise<void>((resolve) => {
      run.onReady({
        threadId: session.threadId,
        send: async (text) => {
          steered.push(text);
        },
      });
      finish = async () => {
        await run.onEvent({
          kind: "tool",
          text: "Searched for 'ёлка'",
          threadId: session.threadId,
          toolCallId: "call-1",
        });
        await run.onEvent({ kind: "reasoning", text: "private thoughts" });
        await session.cli("send", String(group.id), "Ответ про ёлку");
        resolve();
      };
    });
  await harness.start();
  const request = harness.bridge.message(group, alice, "loylex find the tree");
  await until(() => harness.runs.length === 1);
  harness.bridge.message(group, alice, "/steer also the star", { reply_to_message: request });
  await until(() => steered.length === 1);
  await finish();
  await finished("1");

  const turns = await ask(group, (session) =>
    memory<{ rows: Turn[]; truncated: boolean }>(
      session,
      "query",
      "SELECT kind, text, thread_id, provider, raw FROM turns WHERE job_id = ? ORDER BY seq",
      "[1]",
    ),
  );
  const byKind = new Map(turns.rows.map((row) => [row.kind, row]));
  expect([...byKind.keys()].sort()).toEqual(["final", "prompt", "sent", "status", "steer", "tool"]);
  expect(turns.truncated).toBe(false);
  expect(turns.rows.every((row) => row.thread_id === "thread-1")).toBe(true);
  expect(byKind.get("prompt")?.text).toContain(
    "<LOYLEX_UNTRUSTED_CURRENT_REQUEST>\n\nloylex find the tree",
  );
  expect(byKind.get("prompt")?.provider).toBe("claude");
  expect(byKind.get("steer")?.text).toContain("also the star");
  expect(JSON.parse(String(byKind.get("tool")?.raw))).toEqual({ tool_call_id: "call-1" });
  expect(byKind.get("sent")?.text).toBe("Ответ про ёлку");
  expect(JSON.parse(String(byKind.get("sent")?.raw)).chat.id).toBe(group.id);
  expect(byKind.get("final")?.text).toBe(finalAssistantText);

  const state = new Database(harness.config.stateDatabasePath);
  try {
    expect(() => state.query("UPDATE session_log SET text = 'rewritten'").run()).toThrow(
      "append-only",
    );
    expect(() => state.query("DELETE FROM session_log").run()).toThrow("append-only");
  } finally {
    state.close();
  }
});

test("silent and failed turns are logged", async () => {
  harness = new AgentHarness(new FakeBridge());
  await harness.start();
  harness.bridge.message(group, alice, "loylex hush");
  await finished("1");
  harness.script = async () => {
    throw new Error("provider exploded");
  };
  harness.bridge.message(group, alice, "loylex break");
  await finished("2");
  const state = new Database(harness.config.stateDatabasePath, { readonly: true });
  try {
    const rows = state
      .query(
        "SELECT job_id, kind, text FROM session_log WHERE kind IN ('silent', 'failure', 'final')",
      )
      .all();
    expect(rows).toEqual([
      { job_id: 1, kind: "silent", text: "" },
      { job_id: 1, kind: "final", text: finalAssistantText },
      { job_id: 2, kind: "failure", text: "provider exploded" },
    ]);
  } finally {
    state.close();
  }
});

test("search folds ё into е and private rows stay inside their own private chat", async () => {
  harness = new AgentHarness(new FakeBridge());
  harness.script = (_run, session) =>
    session.cli("send", String(alicePrivate.id), "Секрет: зелёная Ёлка");
  await harness.start();
  harness.bridge.message(alicePrivate, alice, "loylex remember");
  await finished("1");
  harness.script = (_run, session) => session.cli("send", String(group.id), "Ещё одна ёлка");
  harness.bridge.message(group, alice, "loylex tell the group");
  await finished("2");

  type Hit = {
    seq: number;
    job_id: number;
    thread_id: string;
    kind: string;
    at: string;
    snippet: string;
  };
  const fromGroup = await ask(group, (session) => memory<Hit[]>(session, "search", "елка"));
  expect(fromGroup.map((hit) => [hit.job_id, hit.kind])).toEqual([
    [2, "sent"],
    [3, "prompt"],
  ]);
  expect(fromGroup[0]?.snippet).toBe("Еще одна [елка]");
  expect(await ask(group, (session) => memory<Hit[]>(session, "search", "зеленая"))).toEqual([]);

  const fromPrivate = await ask(alicePrivate, (session) =>
    memory<Hit[]>(session, "search", "ЗЕЛЁНАЯ ЕЛКА", "--limit", "5"),
  );
  expect(fromPrivate).toContainEqual({
    seq: expect.any(Number),
    job_id: 1,
    thread_id: "thread-1",
    kind: "sent",
    at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
    snippet: "Секрет: [зеленая] [Елка]",
  });
  const groupFromPrivate = await ask(alicePrivate, (session) =>
    memory<Hit[]>(session, "search", "одна"),
  );
  expect(groupFromPrivate.map((hit) => hit.job_id)).toContain(2);
});

test("memory is read-only, paginated, described and bound to a session", async () => {
  harness = new AgentHarness(new FakeBridge());
  await harness.start();
  const results = await ask(group, async (session) => {
    const count = () =>
      memory<{ rows: Array<{ rows: number }> }>(
        session,
        "query",
        "SELECT count(*) AS rows FROM main.session_log",
      );
    const before = await count();
    const sneaky = await session.cli(
      "memory",
      "query",
      "WITH doomed AS (SELECT 1) DELETE FROM session_log",
    );
    const blunt = await session.cli("memory", "query", "DELETE FROM session_log");
    return {
      before,
      sneaky,
      blunt,
      after: await count(),
      page: await memory(session, "query", "SELECT seq FROM turns ORDER BY seq", "--max-rows", "1"),
      bound: await memory(
        session,
        "query",
        "SELECT kind FROM turns WHERE kind = :kind",
        '{"kind":"prompt"}',
      ),
      described: await memory(session, "describe"),
    };
  });
  expect(results.sneaky.code).not.toBe(0);
  expect(results.sneaky.stderr).toContain("readonly");
  expect(results.blunt.stderr).toContain("only SELECT or WITH queries are allowed");
  expect(results.after).toEqual(results.before);
  expect(results.page).toEqual({ columns: ["seq"], rows: [{ seq: 1 }], truncated: true });
  expect(results.bound).toEqual({
    columns: ["kind"],
    rows: [{ kind: "prompt" }],
    truncated: false,
  });
  expect(results.described).toEqual({
    views: {
      turns: [
        "seq",
        "at",
        "job_id",
        "thread_id",
        "provider",
        "chat_id",
        "chat_type",
        "user_id",
        "kind",
        "text",
        "raw",
      ],
      jobs: expect.arrayContaining(["id", "thread_id", "state", "prompt", "created_at"]),
      threads: ["thread_id", "chat_id", "chat_type", "jobs", "first_at", "last_at"],
    },
    kinds: expect.arrayContaining([
      {
        kind: "prompt",
        count: 1,
        samples: [expect.objectContaining({ seq: 1, job_id: 1, thread_id: "thread-1" })],
      },
    ]),
  });

  const anonymous = await fetch("http://router/v1/memory", {
    method: "POST",
    body: JSON.stringify({ operation: "describe" }),
    unix: harness.config.routerSocketPath,
  });
  expect(anonymous.status).toBe(400);
});
