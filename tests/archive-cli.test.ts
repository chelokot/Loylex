import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TelegramExport } from "../src/shared/telegram-export.ts";
import type { TelegramMessage } from "../src/shared/types.ts";
import { FakeDreamdb, fakeDreamdbReadKey, fakeDreamdbWriteKey } from "./support/fake-dreamdb.ts";

let directory: string;
let dreamdb: FakeDreamdb;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "loylex-archive-cli-"));
  dreamdb = new FakeDreamdb();
  writeFileSync(join(directory, "read.key"), fakeDreamdbReadKey);
  writeFileSync(join(directory, "write.key"), fakeDreamdbWriteKey);
});

afterEach(() => {
  dreamdb.stop();
  rmSync(directory, { recursive: true, force: true });
});

async function run(script: string, ...args: string[]): Promise<{ code: number; lines: unknown[] }> {
  const child = Bun.spawn(["bun", join(import.meta.dir, "../src/bridge", script), ...args], {
    env: {
      ...process.env,
      DREAMDB_SYNC_URL: dreamdb.url,
      DREAMDB_READ_KEY_FILE: join(directory, "read.key"),
      DREAMDB_WRITE_KEY_FILE: join(directory, "write.key"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0 && code !== 1) throw new Error(stderr);
  return {
    code,
    lines: stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  };
}

function legacyArchive(messages: Array<{ message: TelegramMessage; source: string }>): string {
  const path = join(directory, "legacy.sqlite");
  const legacy = new Database(path, { create: true });
  legacy.exec(`CREATE TABLE IF NOT EXISTS messages (
    chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, date INTEGER NOT NULL,
    raw_json TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (chat_id, message_id))`);
  for (const { message, source } of messages)
    legacy
      .query("INSERT INTO messages VALUES (?, ?, ?, ?, ?)")
      .run(message.chat.id, message.message_id, message.date, JSON.stringify(message), source);
  legacy.close();
  return path;
}

const andrii = { id: 7, is_bot: false, first_name: "Andrii" };
const group = { id: -100, type: "supergroup" as const, title: "Group" };

test("the legacy archive becomes dreamdb sources whose per-chat counts are compared", async () => {
  const legacy = legacyArchive([
    {
      message: { message_id: 1, date: 1, chat: group, from: andrii, text: "one" },
      source: "bot_api",
    },
    {
      message: {
        message_id: 2,
        date: 3,
        chat: group,
        from: { ...andrii, username: "andrii" },
        document: { file_id: "file", file_name: "notes.txt" },
      },
      source: "telegram_export",
    },
    {
      message: {
        message_id: 1,
        date: 2,
        chat: { id: 7, type: "private" },
        from: andrii,
        text: "dm",
      },
      source: "bot_api",
    },
  ]);
  const sources = join(directory, "sources");
  expect(await run("migrate-archive.ts", "sources", sources, "--legacy", legacy)).toEqual({
    code: 0,
    lines: [{ messages: 3, users: 1, chats: 2 }],
  });
  for (const collection of ["messages", "users", "chats"])
    dreamdb.create(collection, join(sources, collection));
  expect(dreamdb.documents("users").get("7")).toMatchObject({ username: "andrii" });
  expect(dreamdb.documents("messages").get("-100:2")).toMatchObject({
    source: "telegram_export",
    media: [{ kind: "document", file_id: "file", file_name: "notes.txt" }],
  });

  expect(await run("migrate-archive.ts", "compare", "--legacy", legacy)).toEqual({
    code: 0,
    lines: [
      { chatId: -100, legacy: 2, dreamdb: 2 },
      { chatId: 7, legacy: 1, dreamdb: 1 },
      { exact: true, chats: 2, incomplete: 0 },
    ],
  });
  legacyArchive([
    {
      message: { message_id: 3, date: 4, chat: group, from: andrii, text: "late" },
      source: "bot_api",
    },
  ]);
  const late = await run("migrate-archive.ts", "compare", "--legacy", legacy);
  expect(late.code).toBe(1);
  expect(late.lines.at(-1)).toEqual({ exact: true, chats: 2, incomplete: 1 });
});

test("a Telegram export import never overwrites messages already archived live", async () => {
  dreamdb.withCollections();
  const exported: TelegramExport = {
    id: -100,
    name: "Group",
    type: "private_supergroup",
    messages: [
      { id: 1, date: "2026-08-30T12:00:00Z", from: "Andrii", from_id: "user7", text: "old" },
      { id: 2, date: "2026-08-30T12:01:00Z", from: "Andrii", from_id: "user7", text: "older" },
    ],
  };
  const path = join(directory, "result.json");
  writeFileSync(path, JSON.stringify(exported));
  expect((await run("import.ts", path)).lines).toEqual([
    { chatId: -100, messages: 2, rejected: 0 },
  ]);
  dreamdb.documents("messages").set("-100:1", { id: "-100:1", text: "live", source: "bot_api" });
  expect((await run("import.ts", path)).lines).toEqual([
    { chatId: -100, messages: 2, rejected: 0 },
  ]);
  expect(dreamdb.documents("messages").get("-100:1")).toMatchObject({ text: "live" });
  expect(dreamdb.documents("messages").get("-100:2")).toMatchObject({
    text: "older",
    source: "telegram_export",
  });
});
