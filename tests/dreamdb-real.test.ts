import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveWriter } from "../src/bridge/archive-writer.ts";
import { Dreamdb } from "../src/bridge/dreamdb.ts";
import { EventLog } from "../src/bridge/event-log.ts";
import { Metrics } from "../src/bridge/metrics.ts";
import type { TelegramMessage, TelegramUpdate } from "../src/shared/types.ts";
import { eventually } from "./support/bridge.ts";
import { type LegacyMessage, writeLegacyArchive } from "./support/legacy-archive.ts";

const bin = process.env.DREAMDB_BIN || "";
const root = join(import.meta.dir, "..");
const collections = ["events", "messages", "users", "chats"] as const;
const group = { id: -1001000000001, type: "supergroup" as const, title: "Ёлочный чат" };
const channel = { id: -1001000000002, type: "channel" as const, title: "Канал всё" };
const alyona = { id: 1001, is_bot: false, first_name: "Алёна", username: "alyona" };
const bot = { id: 8000000001, is_bot: true, first_name: "Лейло" };

function legacyData(): { messages: LegacyMessage[]; updates: TelegramUpdate[] } {
  const messages: LegacyMessage[] = [];
  const updates: TelegramUpdate[] = [];
  for (let id = 1; id <= 300; id += 1) {
    const original: TelegramMessage = {
      message_id: id,
      date: 1_700_000_000 + id,
      chat: group,
      from: id % 7 === 0 ? bot : { ...alyona, id: 1000 + (id % 5) },
      ...(id % 9 === 0
        ? {
            photo: [{ file_id: `photo-${id}`, file_unique_id: `u-${id}`, width: 9, height: 9 }],
            caption: `фото ёжика ${id}`,
          }
        : { text: id % 10 === 0 ? `ещё одна ёлочка ${id}` : `сообщение всё ${id}` }),
      ...(id % 13 === 0
        ? { forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Пётр" } }
        : {}),
    };
    const edited = id % 10 === 0 && id % 7 !== 0 && original.text !== undefined;
    const latest = edited
      ? { ...original, text: `${original.text} правка`, edit_date: 1 }
      : original;
    messages.push({ message: latest, source: "bot_api" });
    if (id % 7 !== 0) updates.push({ update_id: id, message: original });
    if (edited) updates.push({ update_id: 10_000 + id, edited_message: latest });
  }
  for (let id = 1; id <= 20; id += 1)
    messages.push({
      message: { message_id: id, date: 1_700_000_000 + id, chat: channel, sender_chat: channel },
      source: "telegram_export",
    });
  return { messages, updates };
}

describe.skipIf(bin === "")("real dreamdb", () => {
  let directory = "";
  const path = (name: string) => join(directory, name);
  const servers: Array<ReturnType<typeof Bun.spawn>> = [];
  const urls = { sync: "", search: "" };

  async function run(command: string[], env: Record<string, string> = {}): Promise<string> {
    const child = Bun.spawn(command, {
      cwd: root,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}\n${stdout}\n${stderr}`);
    return stdout;
  }

  async function serve(name: string): Promise<string> {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const url = `http://127.0.0.1:${probe.port}`;
    probe.stop(true);
    servers.push(
      Bun.spawn([join(bin, name)], {
        env: {
          ...process.env,
          RAYON_NUM_THREADS: "8",
          DREAMDB_CATALOG: path("catalog"),
          DREAMDB_AUTH: path("auth.json"),
          DREAMDB_LISTEN: url.replace("http://", ""),
        },
        stdout: Bun.file(path(`${name}.log`)),
        stderr: Bun.file(path(`${name}.log`)),
      }),
    );
    await eventually(() => fetch(url), 30_000);
    return url;
  }

  function cli(endpoint: string, collection: string, body: unknown): Promise<string> {
    return run(["bun", "src/agent/cli.ts", "query", collection, endpoint, JSON.stringify(body)], {
      DREAMDB_SYNC_URL: urls.sync,
      DREAMDB_SEARCH_URL: urls.search,
      DREAMDB_READ_KEY_FILE: path("read.key"),
    });
  }

  async function read<T>(endpoint: string, collection: string, body: unknown): Promise<T> {
    return JSON.parse(await cli(endpoint, collection, body)) as T;
  }

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "loylex-dreamdb-real-"));
    const { messages, updates } = legacyData();
    writeLegacyArchive(path("legacy.sqlite"), messages, updates);
    const sources = path("sources");
    await run([
      "bun",
      "src/bridge/migrate-archive.ts",
      "sources",
      sources,
      "--legacy",
      path("legacy.sqlite"),
      "--database",
      path("bridge.sqlite"),
    ]);
    for (const collection of collections)
      await run([
        join(bin, "dreamdb"),
        "collection",
        "--catalog",
        path("catalog"),
        "--name",
        collection,
        "create",
        "--mapping",
        `deploy/dreamdb/${collection}.mapping.json`,
        "--source",
        join(sources, collection),
      ]);
    const scoped = collections.flatMap((collection) => ["--collection", collection]);
    for (const [file, name, scopes] of [
      ["write.key", "loylex-bridge", ["--scope", "sync.write"]],
      ["read.key", "loylex-agent", ["--scope", "sync.read", "--scope", "search"]],
    ] as const) {
      const created = await run([
        join(bin, "dreamdb"),
        ...["key", "create", "--catalog", path("catalog"), "--name", name, ...scopes, ...scoped],
      ]);
      writeFileSync(path(file), (JSON.parse(created) as { key: string }).key);
    }
    const master = createHash("sha256").update(randomBytes(32).toString("hex")).digest("hex");
    writeFileSync(path("auth.json"), JSON.stringify({ master_key: { sha256: master } }));
    urls.sync = await serve("dreamdb-sync");
    urls.search = await serve("dreamdb-search");
  }, 120_000);

  afterAll(async () => {
    for (const server of servers) server.kill();
    await Promise.all(servers.map((server) => server.exited));
    rmSync(directory, { recursive: true, force: true });
  });

  test("the migrated archive compares exactly per chat and keeps every field", async () => {
    const compared = await run(
      ["bun", "src/bridge/migrate-archive.ts", "compare", "--legacy", path("legacy.sqlite")],
      { DREAMDB_SYNC_URL: urls.sync, DREAMDB_READ_KEY_FILE: path("read.key") },
    );
    expect(
      compared
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { chatId: channel.id, legacy: 20, dreamdb: 20 },
      { chatId: group.id, legacy: 300, dreamdb: 300 },
      { exact: true, chats: 2, incomplete: 0, events: { legacy: 281, dreamdb: 281 } },
    ]);
    const { documents } = await read<{ documents: Array<Record<string, unknown>> }>(
      "documents",
      "messages",
      { ids: [`${group.id}:130`, `${group.id}:117`, `${channel.id}:1`] },
    );
    expect(documents).toEqual([
      expect.objectContaining({
        text: "ещё одна ёлочка 130 правка",
        edit_count: 1,
        forward_origin: JSON.stringify({ type: "hidden_user", date: 1, sender_user_name: "Пётр" }),
      }),
      expect.objectContaining({
        text: "фото ёжика 117",
        media: [{ kind: "photo", file_id: "photo-117", file_unique_id: "u-117" }],
        source: "bot_api",
      }),
      expect.objectContaining({ sender_chat_id: channel.id, source: "telegram_export" }),
    ]);
  });

  test("the archive writer streams live events that search finds risk-first and exactly", async () => {
    const log = new EventLog(path("bridge.sqlite"));
    const writer = new ArchiveWriter(
      log,
      new Dreamdb(
        { syncUrl: urls.sync, key: readFileSync(path("write.key"), "utf8") },
        new Metrics(),
      ),
      { archiveWindowMs: 50, archiveAlertMs: 600_000 },
      async () => {},
    );
    const live: TelegramMessage = {
      message_id: 301,
      date: 1_800_000_000,
      chat: group,
      from: alyona,
      text: "свежачок с ёлки",
    };
    const legacyEdited = { ...live, message_id: 130, from: { ...alyona, id: 1000 } };
    const copyOf = { chat_id: channel.id, message_ids: [3] };
    log.appendUpdates([
      { update_id: 20_000, message: live },
      { update_id: 20_001, edited_message: { ...live, text: "свежачок с ёлки!", edit_date: 2 } },
      {
        update_id: 20_002,
        edited_message: { ...legacyEdited, text: "вторая правка", edit_date: 3 },
      },
    ]);
    log.append([
      {
        kind: "sent",
        payload: { ...live, message_id: 302, from: bot, copy_of: copyOf },
        origin: null,
      },
      { kind: "bridge", payload: { notice: "deleted", chatId: group.id, messageIds: [117, 999] } },
      { kind: "bridge", payload: { notice: "router_online" } },
    ]);
    await eventually(() => expect(log.cursor("archive")).toBe(6), 30_000);
    await writer.stop();
    log.close();

    const { documents } = await read<{ documents: Array<Record<string, unknown>> }>(
      "documents",
      "messages",
      { ids: [301, 302, 130, 117, 999].map((id) => `${group.id}:${id}`) },
    );
    const deletedAt = documents[4]?.deleted_at;
    expect(deletedAt).toBeNumber();
    expect(documents).toEqual([
      expect.objectContaining({ text: "свежачок с ёлки!", edit_count: 1, source: "bot_api" }),
      expect.objectContaining({
        from_user_id: bot.id,
        source: "sent",
        copy_of: JSON.stringify(copyOf),
      }),
      expect.objectContaining({ text: "вторая правка", edit_count: 2 }),
      expect.objectContaining({
        text: "фото ёжика 117",
        media: [{ kind: "photo", file_id: "photo-117", file_unique_id: "u-117" }],
        deleted_at: deletedAt,
      }),
      { id: `${group.id}:999`, chat_id: group.id, message_id: 999, deleted_at: deletedAt },
    ]);
    const events = await read<{ doc_count: number }>("aggregate", "events", {
      filter: { exists: { field: "seq" } },
      aggs: {},
    });
    expect(events.doc_count).toBe(6);
    const columns = await read<{ hits: Array<{ values: Record<string, string> }> }>(
      "query",
      "messages",
      {
        filter: { terms: { field: "message_id", values: [301] } },
        columns: ["text", "copy_of"],
        limit: 1,
      },
    );
    expect(columns.hits.map(({ values }) => values)).toEqual([
      { text: "свежачок с ёлки!", copy_of: "" },
    ]);
    const search = {
      filter: {
        and: [
          { terms: { field: "chat_id", values: [group.id] } },
          { text: { field: "text", query: "свежачок" } },
        ],
      },
      sort: [{ field: "_relevance", direction: "desc" }],
      limit: 10,
    };
    for (const risk of [{ confidence: 0.99, aggregate_rel_error: 0.1 }, null])
      await eventually(
        async () =>
          expect(
            (
              await read<{ total: number; hits: Array<{ id: string }> }>("search", "messages", {
                ...search,
                risk,
              })
            ).hits
              .map(({ id }) => id)
              .sort(),
          ).toEqual([`${group.id}:301`, `${group.id}:302`]),
        10_000,
      );
    const totals = await Promise.all(
      ["ЁЛОЧКА", "лочк", "елочка", "ёлочка правка", "правка ёлочка", "ёлочка небывальщина"].map(
        async (query) => {
          const page = { filter: { text: { field: "text", query } }, limit: 1 };
          const [exact, searched] = await Promise.all([
            read<{ total: number }>("query", "messages", page),
            read<{ total: number }>("search", "messages", { ...page, risk: null }),
          ]);
          return [query, exact.total, searched.total];
        },
      ),
    );
    expect(totals).toEqual([
      ["ЁЛОЧКА", 26, 26],
      ["лочк", 26, 26],
      ["елочка", 0, 0],
      ["ёлочка правка", 22, 22],
      ["правка ёлочка", 22, 22],
      ["ёлочка небывальщина", 0, 0],
    ]);
    await expect(
      cli("search", "messages", {
        filter: { terms: { field: "chat_id", values: [group.id] } },
        sort: search.sort,
        limit: 1,
      }),
    ).rejects.toThrow("`_relevance` ranks text filters");
  }, 60_000);
});
