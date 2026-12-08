import { afterEach, expect, test } from "bun:test";
import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadOrCreateSigningKey,
  PackerGame,
  type PackerScore,
} from "../src/agent/router/packer-game.ts";
import { Telegram } from "../src/agent/telegram.ts";
import type { JsonObject } from "../src/shared/types.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type Call = { method: string; params: JsonObject };

type ScoreOutcome = "ok" | "not modified" | "unreachable";

async function setup(scoreOutcome = (_params: JsonObject): ScoreOutcome => "ok") {
  const home = await mkdtemp(join(tmpdir(), "packer-game-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const keyPath = join(home, "key.pkcs8");
  const signingKey = await loadOrCreateSigningKey(keyPath);
  const publicKey = createPublicKey(
    createPrivateKey({
      key: await Bun.file(keyPath).bytes(),
      format: "der",
      type: "pkcs8",
    }),
  );
  const opened = (token: string) => {
    const [body = "", signature = ""] = token.split(".");
    expect(verify(null, Buffer.from(body), publicKey, Buffer.from(signature, "base64url"))).toBe(
      true,
    );
    return JSON.parse(Buffer.from(body, "base64url").toString());
  };
  const site = {
    totals: [] as PackerScore[],
    published: new Map<string, number>(),
    acks: [] as PackerScore[][],
  };
  const key = (score: PackerScore) => `${score.user}:${score.chat}:${score.message}`;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const proof = opened(request.headers.get("authorization")?.replace(/^Loylex /, "") ?? "");
      expect(proof.kind).toBe("sync");
      site.acks.push(proof.published);
      for (const score of proof.published as PackerScore[]) {
        site.published.set(key(score), Math.max(site.published.get(key(score)) ?? 0, score.score));
      }
      return Response.json(
        site.totals.filter((total) => total.score > (site.published.get(key(total)) ?? 0)),
      );
    },
  });
  cleanups.push(() => server.stop(true));
  const calls: Call[] = [];
  const telegram = new Telegram(
    {
      telegram: async (method, params) => {
        calls.push({ method, params });
        const outcome = method === "setGameScore" ? scoreOutcome(params) : "ok";
        if (outcome === "unreachable") throw new Error("bridge unavailable");
        return outcome === "ok"
          ? { ok: true, result: true }
          : { ok: false, error_code: 400, description: "Bad Request: BOT_SCORE_NOT_MODIFIED" };
      },
    },
    null,
  );
  const game = new PackerGame(telegram, `http://127.0.0.1:${server.port}`, signingKey);
  return { game, calls, site, opened };
}

const player = { id: 426043802, first_name: "Андрей", is_bot: false };

test("the Play button opens the game with a launch signed for that player and game message", async () => {
  const { game, calls, opened } = await setup();
  const handled = await game.callback({
    id: "q1",
    from: player,
    chat_instance: "c",
    game_short_name: "packer",
    message: { message_id: 77, date: 0, chat: { id: -1001756869879, type: "supergroup" } },
  });
  expect(handled).toBe(true);
  const [answer] = calls;
  expect(answer?.method).toBe("answerCallbackQuery");
  expect(answer?.params.callback_query_id).toBe("q1");
  const [page, token = ""] = String(answer?.params.url).split("#game=");
  expect(page).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(opened(token)).toMatchObject({
    kind: "launch",
    user: player.id,
    name: "Андрей",
    chat: -1001756869879,
    message: 77,
  });
  expect(await game.callback({ id: "q2", from: player, chat_instance: "c", data: "mine:x" })).toBe(
    false,
  );
});

test("each new total reaches the game message once and is acknowledged in the next sync", async () => {
  const { game, calls, site } = await setup((params) =>
    params.user_id === 2 ? "not modified" : "ok",
  );
  site.totals = [
    { user: 1, chat: -5, message: 7, score: 1200 },
    { user: 2, chat: -5, message: 7, score: 900 },
  ];
  await game.sync();
  await game.sync();
  site.totals[0] = { user: 1, chat: -5, message: 7, score: 1500 };
  await game.sync();
  await game.sync();
  expect(calls.map((call) => [call.params.user_id, call.params.score])).toEqual([
    [1, 1200],
    [2, 900],
    [1, 1500],
  ]);
  expect(calls[0]?.params).toEqual({ user_id: 1, score: 1200, chat_id: -5, message_id: 7 });
  expect(site.acks.map((acks) => acks.map((ack) => ack.score))).toEqual([
    [],
    [1200, 900],
    [],
    [1500],
  ]);
});

test("a sync that fails midway acknowledges what it published and retries the rest", async () => {
  let reachable = false;
  const { game, calls, site } = await setup((params) =>
    reachable || params.user_id === 1 ? "ok" : "unreachable",
  );
  site.totals = [
    { user: 1, chat: -5, message: 7, score: 10 },
    { user: 2, chat: -5, message: 8, score: 20 },
  ];
  await expect(game.sync()).rejects.toThrow("bridge unavailable");
  reachable = true;
  await game.sync();
  await game.sync();
  expect(calls.map((call) => call.params.user_id)).toEqual([1, 2, 2]);
  expect(site.acks.map((acks) => acks.map((ack) => ack.user))).toEqual([[], [1], [2]]);
});

test("/packer posts the game card into the asker's thread, other commands pass through", async () => {
  const { game, calls } = await setup();
  const chat = { id: -1001756869879, type: "supergroup" } as const;
  const command = (text: string) =>
    game.command({ message_id: 5, message_thread_id: 3, date: 0, chat, text }, "loylex_bot");
  expect(await command("/packer@Loylex_Bot")).toBe(true);
  expect(await command("/packer@other_bot")).toBe(false);
  expect(await command("/packers")).toBe(false);
  expect(await command("/mines")).toBe(false);
  expect(calls).toEqual([
    {
      method: "sendGame",
      params: {
        chat_id: chat.id,
        game_short_name: "packer",
        reply_parameters: { message_id: 5 },
        message_thread_id: 3,
      },
    },
  ]);
});
