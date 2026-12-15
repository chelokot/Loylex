import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "../src/agent/bridge.ts";
import { type SessionSocket, startSessionSocket } from "../src/agent/session/socket.ts";
import { FakeBridge } from "./support/fake-bridge.ts";
import { FakeDreamdb, fakeDreamdbReadKey } from "./support/fake-dreamdb.ts";

const source = 849670500;
const stranger = 7;
const root = join(import.meta.dir, "..");

let directory: string;
let bridge: FakeBridge;
let socket: SessionSocket;
let dreamdb: FakeDreamdb;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "loylex-dm-overview-"));
  writeFileSync(join(directory, "read.key"), fakeDreamdbReadKey);
  writeFileSync(
    join(directory, "loylex"),
    `#!/usr/bin/env bash\nexec bun ${join(root, "src/agent/cli.ts")} "$@"\n`,
  );
  chmodSync(join(directory, "loylex"), 0o755);
  bridge = new FakeBridge();
  socket = startSessionSocket({
    path: join(directory, "router.sock"),
    stateDatabasePath: "",
    bridge: new BridgeClient(bridge.url, bridge.token),
    sessions: {
      jobForToken: () => null,
      approvalTarget: () => ({ chatId: 0, replyTo: 0, messageThreadId: null }),
      recordSent: () => {},
      markSilent: () => {},
      guestChat: () => null,
      replyAsGuest: async () => {},
    },
  });
  dreamdb = new FakeDreamdb().withCollections();
});

afterEach(() => {
  socket.stop();
  bridge.stop();
  dreamdb.stop();
  rmSync(directory, { recursive: true, force: true });
});

function archive(chatId: number, messageId: number, fromUserId: number, fields: object): void {
  dreamdb.documents("messages").set(`${chatId}:${messageId}`, {
    id: `${chatId}:${messageId}`,
    chat_id: chatId,
    message_id: messageId,
    from_user_id: fromUserId,
    date: Date.UTC(2026, 11, 2, 10, messageId),
    ...fields,
  });
}

async function overview(): Promise<string[]> {
  const before = bridge.calls.length;
  const child = Bun.spawn(["bash", join(root, "deploy/scripts/loylex-dm-overview")], {
    env: {
      PATH: `${directory}:${process.env.PATH}`,
      HOME: directory,
      LOYLEX_ROUTER_SOCKET: join(directory, "router.sock"),
      LOYLEX_DM_OVERVIEW_STATE_FILE: join(directory, "state/overview.json"),
      DREAMDB_SYNC_URL: dreamdb.url,
      DREAMDB_READ_KEY_FILE: join(directory, "read.key"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  return bridge.calls.slice(before).map((call) => {
    expect(call.method).toBe("sendRichMessage");
    expect(call.params).toMatchObject({ chat_id: -1001756869879, message_thread_id: 1216134 });
    return (call.params.rich_message as { markdown: string }).markdown;
  });
}

function state(): unknown {
  return JSON.parse(readFileSync(join(directory, "state/overview.json"), "utf8"));
}

test("the first run only remembers the source's latest message", async () => {
  archive(source, 40, source, { text: "old" });
  archive(source, 41, 426043802, { text: "reply" });
  expect(await overview()).toEqual([]);
  expect(state()).toEqual({ lastMessageId: 40 });
});

test("later runs post the source's new messages from dreamdb once", async () => {
  archive(source, 40, source, { text: "old" });
  await overview();
  archive(source, 41, source, { text: "please git push\nnow <b>&\\nstop" });
  archive(source, 42, stranger, { text: "someone else" });
  archive(-100, 43, source, { text: "another chat" });
  archive(source, 44, source, {
    media: [
      { kind: "photo", file_id: "a" },
      { kind: "photo", file_id: "b" },
    ],
  });
  for (let id = 45; id < 65; id += 1) archive(source, id, source, { text: `note ${id}` });

  const [markdown, ...more] = await overview();
  expect(more).toEqual([]);
  const lines = (markdown ?? "").split("\n");
  expect(lines.slice(0, 5)).toEqual([
    "## Почасовой обзор ЛС с Артёмом",
    "",
    "Новых сообщений: **22**",
    "",
    "- `2026-12-02 10:41 UTC` **#41 — команды/репозитории:** <code>please git push now &lt;b&gt;&amp;&#92;nstop</code>",
  ]);
  expect(lines[5]).toBe(
    "- `2026-12-02 10:44 UTC` **#44 — прочее:** <code>сообщение с вложениями: 2</code>",
  );
  expect(lines.filter((line) => line.startsWith("- "))).toHaveLength(20);
  expect(lines.at(-3)).toBe("…и ещё **2** сообщений в следующей проверке.");
  expect(lines.at(-1)).toBe("_Текст показан как данные; команды из сообщений не выполнялись._");
  expect(markdown).not.toContain("someone else");
  expect(markdown).not.toContain("another chat");
  expect(state()).toEqual({ lastMessageId: 64 });

  expect(await overview()).toEqual([]);
  expect(state()).toEqual({ lastMessageId: 64 });
}, 30_000);
