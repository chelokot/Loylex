import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TelegramExport } from "../src/shared/telegram-export.ts";
import type { TelegramUpdate } from "../src/shared/types.ts";
import { eventually, TestBridge } from "./support/bridge.ts";
import { FakeDreamdb, fakeDreamdbReadKey, fakeDreamdbWriteKey } from "./support/fake-dreamdb.ts";
import { type LegacyMessage, writeLegacyArchive } from "./support/legacy-archive.ts";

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
      LOYLEX_DATABASE_PATH: join(directory, "bridge.sqlite"),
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

function legacyArchive(messages: LegacyMessage[], updates: TelegramUpdate[] = []): string {
  return writeLegacyArchive(join(directory, "legacy.sqlite"), messages, updates);
}

const andrii = { id: 7, is_bot: false, first_name: "Andrii" };
const group = { id: -100, type: "supergroup" as const, title: "Group" };

test("the legacy archive becomes dreamdb sources whose per-chat counts are compared", async () => {
  const legacy = legacyArchive(
    [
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
    ],
    [
      { update_id: 10, message: { message_id: 1, date: 1, chat: group, from: andrii, text: "on" } },
      {
        update_id: 11,
        edited_message: {
          message_id: 1,
          date: 1,
          edit_date: 5,
          chat: group,
          from: andrii,
          text: "one",
        },
      },
      {
        update_id: 12,
        message_reaction: {
          chat: group,
          message_id: 1,
          user: andrii,
          date: 6,
          old_reaction: [],
          new_reaction: [{ type: "emoji", emoji: "👍" }],
        },
      },
    ],
  );
  const sources = join(directory, "sources");
  expect(await run("migrate-archive.ts", "sources", sources, "--legacy", legacy)).toEqual({
    code: 0,
    lines: [{ events: 3, messages: 3, users: 1, chats: 2 }],
  });
  for (const collection of ["events", "messages", "users", "chats"])
    dreamdb.create(collection, join(sources, collection));
  expect(dreamdb.documents("users").get("7")).toMatchObject({ username: "andrii" });
  expect(dreamdb.documents("messages").get("-100:2")).toMatchObject({
    source: "telegram_export",
    media: [{ kind: "document", file_id: "file", file_name: "notes.txt" }],
    edit_count: 0,
  });
  expect(dreamdb.documents("messages").get("-100:1")).toMatchObject({
    text: "one",
    edit_count: 1,
  });
  expect(
    [...dreamdb.documents("events").values()].map(
      ({ raw, ...fields }): Record<string, unknown> => ({
        ...fields,
        raw: JSON.parse(String(raw)),
      }),
    ),
  ).toEqual([
    {
      id: "legacy-10",
      at: 10_000,
      kind: "update",
      update_type: "message",
      chat_id: -100,
      message_id: 1,
      from_user_id: 7,
      text: "on",
      raw: { update_id: 10, message: expect.objectContaining({ text: "on" }) },
    },
    {
      id: "legacy-11",
      at: 11_000,
      kind: "update",
      update_type: "edited_message",
      chat_id: -100,
      message_id: 1,
      from_user_id: 7,
      text: "one",
      raw: { update_id: 11, edited_message: expect.objectContaining({ text: "one" }) },
    },
    {
      id: "legacy-12",
      at: 12_000,
      kind: "update",
      update_type: "message_reaction",
      chat_id: -100,
      message_id: 1,
      from_user_id: 7,
      raw: { update_id: 12, message_reaction: expect.objectContaining({ message_id: 1 }) },
    },
  ]);

  const counts = [
    { chatId: -100, legacy: 2, dreamdb: 2 },
    { chatId: 7, legacy: 1, dreamdb: 1 },
  ];
  expect(await run("migrate-archive.ts", "compare", "--legacy", legacy)).toEqual({
    code: 0,
    lines: [...counts, { exact: true, chats: 2, incomplete: 0, events: { legacy: 3, dreamdb: 3 } }],
  });
  legacyArchive(
    [],
    [{ update_id: 13, callback_query: { id: "late", from: andrii, chat_instance: "i" } }],
  );
  expect(await run("migrate-archive.ts", "compare", "--legacy", legacy)).toEqual({
    code: 1,
    lines: [...counts, { exact: true, chats: 2, incomplete: 0, events: { legacy: 4, dreamdb: 3 } }],
  });
  legacyArchive([
    {
      message: { message_id: 3, date: 4, chat: group, from: andrii, text: "late" },
      source: "bot_api",
    },
  ]);
  const late = await run("migrate-archive.ts", "compare", "--legacy", legacy);
  expect(late.code).toBe(1);
  expect(late.lines.at(-1)).toEqual({
    exact: true,
    chats: 2,
    incomplete: 1,
    events: { legacy: 4, dreamdb: 3 },
  });
});

test("a live edit of a migrated message continues the edit count of the legacy archive", async () => {
  const bridge = new TestBridge();
  try {
    const message = { message_id: 1, date: 1, chat: group, from: andrii, text: "one" };
    const legacy = legacyArchive(
      [{ message: { ...message, text: "two", edit_date: 3 }, source: "bot_api" }],
      [
        { update_id: 10, message },
        { update_id: 11, edited_message: { ...message, text: "one!", edit_date: 2 } },
        { update_id: 12, edited_message: { ...message, text: "two", edit_date: 3 } },
      ],
    );
    const sources = join(directory, "sources");
    const migrate = () =>
      run(
        "migrate-archive.ts",
        ...["sources", sources, "--legacy", legacy, "--database", bridge.config.databasePath],
      );
    await migrate();
    for (const collection of ["events", "messages", "users", "chats"])
      bridge.dreamdb.create(collection, join(sources, collection));
    expect(bridge.dreamdb.documents("messages").get("-100:1")).toMatchObject({ edit_count: 2 });
    await bridge.start();

    for (const [text, editCount] of [
      ["three", 3],
      ["four", 4],
    ] as const) {
      bridge.telegram.push({ edited_message: { ...message, text, edit_date: editCount + 1 } });
      await eventually(() =>
        expect(bridge.dreamdb.documents("messages").get("-100:1")).toMatchObject({
          text,
          edit_count: editCount,
        }),
      );
      await migrate();
    }
  } finally {
    await bridge.stop();
  }
});

test("compare counts every chat when there are more chats than one aggregation returns", async () => {
  const chats = 65_537;
  const legacy = legacyArchive(
    Array.from({ length: chats }, (_, index) => ({
      message: { message_id: 1, date: 1, chat: { id: index + 1, type: "private" }, text: "hi" },
      source: "bot_api",
    })),
  );
  const sources = join(directory, "sources");
  await run("migrate-archive.ts", "sources", sources, "--legacy", legacy);
  dreamdb.withCollections().create("messages", join(sources, "messages"));

  const compared = await run("migrate-archive.ts", "compare", "--legacy", legacy);
  expect(compared.lines.at(-1)).toEqual({
    exact: true,
    chats,
    incomplete: 0,
    events: { legacy: 0, dreamdb: 0 },
  });
  expect(compared.code).toBe(0);
}, 60_000);

test("a Telegram export import adds forward origins to messages an earlier import archived without them", async () => {
  dreamdb.withCollections();
  const path = join(directory, "result.json");
  const forward = {
    id: 1,
    date: "2020-04-20T21:26:06Z",
    from: "Костя",
    from_id: "user7",
    text: "репост",
  };
  writeFileSync(
    path,
    JSON.stringify({ id: -100, type: "private_supergroup", messages: [forward] }),
  );
  await run("import.ts", path);
  expect(dreamdb.documents("messages").get("-100:1")?.forward_origin).toBeUndefined();

  writeFileSync(
    path,
    JSON.stringify({
      id: -100,
      type: "private_supergroup",
      messages: [{ ...forward, forwarded_from: "Канал", forwarded_from_id: "channel42" }],
    }),
  );
  expect((await run("import.ts", path)).lines).toEqual([
    { chatId: -100, messages: 1, rejected: 0 },
  ]);
  expect(dreamdb.documents("messages").get("-100:1")).toMatchObject({
    text: "репост",
    source: "telegram_export",
    forward_origin: JSON.stringify({
      type: "telegram_export",
      sender_name: "Канал",
      sender_id: -10042,
    }),
  });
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
    edit_count: 0,
  });
  expect(dreamdb.documents("events").size).toBe(0);
});
