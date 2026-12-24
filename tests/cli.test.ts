import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "../src/agent/bridge.ts";
import { type SessionSocket, startSessionSocket } from "../src/agent/session/socket.ts";
import { FakeBridge } from "./support/fake-bridge.ts";
import { FakeDreamdb, fakeDreamdbReadKey } from "./support/fake-dreamdb.ts";

let bridge: FakeBridge;
let socket: SessionSocket;
let directory: string;
let recorded: Array<{ jobId: number; messageId: number; text: string }>;
let silenced: number[];
let dreamdbSync: FakeDreamdb;
let dreamdbSearch: FakeDreamdb;

const ffmpegEncodesH264 =
  Bun.which("ffmpeg") !== null &&
  Bun.spawnSync(
    "ffmpeg -f lavfi -i color=size=16x16:duration=0.1 -c:v libopenh264 -f null -".split(" "),
    {
      stderr: "ignore",
    },
  ).exitCode === 0;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "loylex-cli-"));
  await writeFile(join(directory, "read.key"), `${fakeDreamdbReadKey}\n`);
  dreamdbSync = new FakeDreamdb().withCollections();
  dreamdbSearch = new FakeDreamdb().withCollections();
  dreamdbSearch.documents("messages").set("-100:1", { id: "-100:1", chat_id: -100, text: "hi" });
});

afterAll(async () => {
  dreamdbSync.stop();
  dreamdbSearch.stop();
  await rm(directory, { force: true, recursive: true });
});

afterEach(() => {
  socket.stop();
  bridge.stop();
});

beforeEach(() => {
  bridge = new FakeBridge();
  recorded = [];
  silenced = [];
  dreamdbSync.requests.length = 0;
  dreamdbSearch.requests.length = 0;
  socket = startSessionSocket({
    path: join(directory, "router.sock"),
    stateDatabasePath: "",
    bridge: new BridgeClient(bridge.url, bridge.token),
    sessions: {
      jobForToken: (token) => (token === "session-7" ? 7 : null),
      approvalTarget: (jobId) => ({ chatId: -100, replyTo: jobId * 10, messageThreadId: 3 }),
      recordSent: (jobId, message, text) =>
        recorded.push({ jobId, messageId: message.message_id, text }),
      markSilent: (jobId) => silenced.push(jobId),
      guestChat: () => null,
      replyAsGuest: async () => {},
    },
  });
});

async function loylex(
  ...arguments_: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(["bun", "src/agent/cli.ts", ...arguments_], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: directory,
      LOYLEX_ROUTER_SOCKET: join(directory, "router.sock"),
      LOYLEX_SESSION_TOKEN: "session-7",
      LOYLEX_STATE_PATH: join(directory, "state.sqlite"),
      DREAMDB_SYNC_URL: dreamdbSync.url,
      DREAMDB_SEARCH_URL: dreamdbSearch.url,
      DREAMDB_READ_KEY_FILE: join(directory, "read.key"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function succeeds(...arguments_: string[]): Promise<string> {
  const result = await loylex(...arguments_);
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout;
}

async function file(name: string, content: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, content);
  return path;
}

test("send posts sendRichMessage with reply and thread through the session socket", async () => {
  const output = await succeeds(
    "send",
    "-100",
    "first\\nsecond\\n$$G_{\\mu\\nu} \\neq 0$$",
    "--thread",
    "--reply-to",
    "--reply-to",
    "42",
    "--thread",
    "5",
  );
  expect(bridge.calls).toEqual([
    {
      method: "sendRichMessage",
      params: {
        chat_id: -100,
        rich_message: { markdown: "first\nsecond\n$$G_{\\mu\\nu} \\neq 0$$ --thread --reply-to" },
        reply_parameters: { message_id: 42, allow_sending_without_reply: true },
        message_thread_id: 5,
      },
      files: [],
    },
  ]);
  expect(JSON.parse(output).message_id).toBe(recorded[0]?.messageId);
  expect(recorded).toHaveLength(1);
});

test("send takes the reply and thread between the chat and the text", async () => {
  await succeeds("send", "-100", "--reply-to", "42", "--thread", "5", "first\nsecond");
  expect(bridge.calls).toEqual([
    {
      method: "sendRichMessage",
      params: {
        chat_id: -100,
        rich_message: { markdown: "first\nsecond" },
        reply_parameters: { message_id: 42, allow_sending_without_reply: true },
        message_thread_id: 5,
      },
      files: [],
    },
  ]);
});

test("send uploads local media blocks with the rich message and leaves links alone", async () => {
  const shot = await file("shot.jpg", "jpeg");
  const trailer = await file("trailer.mp4", "mp4");
  const loop = await file("loop.gif", "gif");
  const notes = await file("notes.pdf", "pdf");
  await succeeds(
    "send",
    "-100",
    [
      `<tg-slideshow>\\n![](${shot})\\n![](https://example.com/a.jpg)\\n</tg-slideshow>`,
      `![ ](tg://emoji?id=5368324170671202286) ![](${trailer} "Trailer")`,
      `![](${loop}) ![](${notes})`,
    ].join("\\n"),
  );
  expect(bridge.calls).toEqual([
    {
      method: "sendRichMessage",
      params: {
        chat_id: -100,
        rich_message: {
          markdown: [
            "<tg-slideshow>\n![](tg://photo?id=media0)\n![](https://example.com/a.jpg)\n</tg-slideshow>",
            '![ ](tg://emoji?id=5368324170671202286) ![](tg://video?id=media1 "Trailer")',
            "![](tg://video?id=media2) ![](tg://document?id=media3)",
          ].join("\n"),
          media: [
            { id: "media0", media: { type: "photo", media: "attach://media0" } },
            { id: "media1", media: { type: "video", media: "attach://media1" } },
            { id: "media2", media: { type: "animation", media: "attach://media2" } },
            { id: "media3", media: { type: "document", media: "attach://media3" } },
          ],
        },
      },
      files: ["media0", "media1", "media2", "media3"],
    },
  ]);
});

test("telegram passes any method with params and named files", async () => {
  const photo = await file("photo.png", "png");
  await succeeds("telegram", "sendPhoto", '{"chat_id":-100}', "--file", "photo", photo);
  await succeeds("telegram", "getMe");
  expect(bridge.calls).toEqual([
    { method: "sendPhoto", params: { chat_id: -100 }, files: ["photo"] },
    { method: "getMe", params: {}, files: [] },
  ]);
  expect(bridge.uploads.map((upload) => upload.name)).toEqual(["photo.png"]);
});

test("telegram refuses a duplicate file field before calling the bridge", async () => {
  const photo = await file("photo.png", "png");
  const result = await loylex(
    "telegram",
    "sendPhoto",
    '{"chat_id":-100}',
    "--file",
    "photo",
    photo,
    "--file",
    "photo",
    photo,
  );
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("duplicate file field: photo");
  expect(bridge.calls).toEqual([]);
});

test("t3 submits its approval through the socket", async () => {
  await succeeds("t3", "connection", "home");
  expect(bridge.approvals).toEqual([
    {
      chatId: -100,
      replyTo: 70,
      messageThreadId: 3,
      request: { kind: "t3-connection", machine: "home" },
    },
  ]);
});

test("a Telegram error exits non-zero with the error body", async () => {
  bridge.telegramResponder = () => ({
    ok: false,
    error_code: 400,
    description: "Bad Request: chat not found",
  });
  const result = await loylex("send", "-100", "hello");
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("chat not found");
  expect(recorded).toEqual([]);
});

test("uploads use the v1 Bot API methods and fields", async () => {
  const report = await file("report.txt", "report");
  const voice = await file("voice.ogg", "ogg");
  const first = await file("first.jpg", "jpg");
  const second = await file("second.mp4", "mp4");
  const third = await file("third.gif", "gif");
  await succeeds("upload", "-100", report, "the", "report", "--reply-to", "9");
  await succeeds("upload-voice", "-100", voice, "--thread", "3");
  await succeeds(
    "upload-album",
    "-100",
    first,
    second,
    third,
    "--caption",
    "album",
    "--reply-to",
    "9",
  );
  expect(bridge.calls).toEqual([
    {
      method: "sendDocument",
      params: {
        chat_id: -100,
        caption: "the report",
        reply_parameters: { message_id: 9, allow_sending_without_reply: true },
      },
      files: ["document"],
    },
    { method: "sendVoice", params: { chat_id: -100, message_thread_id: 3 }, files: ["voice"] },
    {
      method: "sendMediaGroup",
      params: {
        chat_id: -100,
        media: [
          { type: "photo", media: "attach://file0", caption: "album" },
          { type: "video", media: "attach://file1" },
          { type: "video", media: "attach://file2" },
        ],
        reply_parameters: { message_id: 9, allow_sending_without_reply: true },
      },
      files: ["file0", "file1", "file2"],
    },
  ]);
  expect(bridge.uploads.map((upload) => upload.name)).toEqual([
    "report.txt",
    "voice.ogg",
    "first.jpg",
    "second.mp4",
    "third.gif",
  ]);
});

test("upload picks the Bot API method from the file type", async () => {
  const files = [
    await file("photo.JPG", "jpg"),
    await file("drawing.png", "png"),
    await file("poster.png", "p".repeat(10_000_001)),
    await file("clip.mov", "mov"),
    await file("vector.svg", "<svg/>"),
    await file("archive.zip", "zip"),
  ];
  for (const path of files) await succeeds("upload", "-100", path);
  expect(bridge.calls.map((call) => [call.method, call.files])).toEqual([
    ["sendPhoto", ["photo"]],
    ["sendPhoto", ["photo"]],
    ["sendDocument", ["document"]],
    ["sendVideo", ["video"]],
    ["sendDocument", ["document"]],
    ["sendDocument", ["document"]],
  ]);
});

test.skipIf(!ffmpegEncodesH264)("GIF uploads are normalized to MP4 animations", async () => {
  const gif = join(directory, "dance.gif");
  const generated = Bun.spawnSync(
    ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=32x32:d=0.2", gif],
    { stderr: "pipe" },
  );
  expect(generated.exitCode).toBe(0);
  await succeeds("upload-animation", "-100", gif, "dance");
  await succeeds("upload", "-100", gif);
  expect(bridge.calls.map((call) => [call.method, call.params, call.files])).toEqual([
    ["sendAnimation", { chat_id: -100, caption: "dance" }, ["animation"]],
    ["sendAnimation", { chat_id: -100 }, ["animation"]],
  ]);
  for (const upload of bridge.uploads) {
    expect(upload.name).toBe("dance.mp4");
    expect(new TextDecoder().decode(upload.bytes.subarray(4, 8))).toBe("ftyp");
  }
});

test("forward and delete build their Bot API calls", async () => {
  await succeeds("forward", "-200", "17", "-100", "--thread", "4");
  await succeeds("delete", "-100", "18");
  expect(bridge.calls).toEqual([
    {
      method: "forwardMessage",
      params: { chat_id: -100, from_chat_id: -200, message_id: 17, message_thread_id: 4 },
      files: [],
    },
    { method: "deleteMessage", params: { chat_id: -100, message_id: 18 }, files: [] },
  ]);
});

test("media downloads atomically through the socket", async () => {
  const output = join(directory, "media.bin");
  expect((await succeeds("media", "AgAD", output)).trim()).toBe(output);
  expect(await readFile(output, "utf8")).toBe("media:AgAD");
  expect(existsSync(`${output}.loylex-part`)).toBe(false);
});

test("silent, approve and metrics go through the socket", async () => {
  await succeeds("silent");
  expect(silenced).toEqual([7]);
  const request = await file("approval.json", '{"kind":"merge","pr":12}');
  const inline = JSON.parse(
    await succeeds("approve", '{"kind":"github","method":"POST","path":"/x","body":null}'),
  );
  await succeeds("approve", `@${request}`);
  expect(bridge.approvals.map((approval) => approval.request)).toEqual([
    { kind: "github", method: "POST", path: "/x", body: null },
    { kind: "merge", pr: 12 },
  ]);
  const status = JSON.parse(await succeeds("approve", "status", inline.id));
  expect(status).toEqual({ id: inline.id, state: "pending", result: null });
  expect(JSON.parse(await succeeds("metrics"))).toEqual({ routes: {} });
});

test("query routes search to the search server and reads to the sync server", async () => {
  const filter = { text: { field: "text", query: "hi" } };
  const risk = { confidence: 0.99, aggregate_rel_error: 0.1 };
  const search = await succeeds("query", "messages", "search", JSON.stringify({ filter, risk }));
  const query = await succeeds("query", "users", "query", '{"limit":2}');
  expect(JSON.parse(search)).toEqual({
    revision: 0,
    total: 1,
    offset: 0,
    hits: [{ id: "-100:1" }],
  });
  expect(JSON.parse(query)).toEqual({ revision: 0, total: 0, hits: [] });
  expect(dreamdbSearch.requests).toEqual([
    { path: "/api/collections/messages/search", body: { filter, risk } },
  ]);
  expect(dreamdbSync.requests).toEqual([
    { path: "/api/collections/users/query", body: { limit: 2 } },
  ]);
});

test("query passes dreamdb refusals of misshaped requests through", async () => {
  const exists = '{"exists":{"field":"text"}}';
  for (const [collection, endpoint, body, message] of [
    ["messages", "search", '{"risk":{"confidence":0.99}}', "missing field filter"],
    [
      "messages",
      "search",
      `{"filter":${exists},"risk":{"confidence":1}}`,
      "invalid risk confidence",
    ],
    ["users", "query", '{"limit":2,"risk":null}', "unknown field risk"],
    ["chats", "aggregate", `{"filter":${exists}}`, "missing field aggs"],
    ["chats", "documents", '{"ids":["1"],"risk":{}}', "unknown field risk"],
  ] as const) {
    const refused = await loylex("query", collection, endpoint, body);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stderr).error.message).toBe(message);
  }
});

test("query refuses every endpoint except search, query, aggregate and documents", async () => {
  for (const endpoint of ["sync/upsert", "sync/delete", "summarize", "../search", "QUERY"]) {
    const refused = await loylex("query", "messages", endpoint, "{}");
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(
      "Usage: loylex query COLLECTION search|query|aggregate|documents",
    );
  }
  expect([...dreamdbSync.requests, ...dreamdbSearch.requests]).toEqual([]);
});

test("trigger and usage edit the agent state database", async () => {
  await succeeds("trigger", "add", "Лойлекс");
  expect(JSON.parse(await succeeds("trigger", "list"))).toContain("лойлекс");
  expect(JSON.parse(await succeeds("trigger", "remove", "лойлекс"))).not.toContain("лойлекс");
  expect(JSON.parse(await succeeds("usage", "-100", "5"))).toHaveProperty("summary");
});

test("the CLI has no v1 commands and no bridge token requirement", async () => {
  for (const command of ["search", "recent", "message", "import", "copy", "status"]) {
    const result = await loylex(command);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Usage: loylex <telegram|send");
  }
});
