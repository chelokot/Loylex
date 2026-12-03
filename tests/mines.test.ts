import { afterEach, expect, test } from "bun:test";
import { MinesGame, minefield, neighbors, reveal } from "../src/agent/economy/mines.ts";
import { Telegram } from "../src/agent/telegram.ts";
import type { TelegramMessage } from "../src/shared/types.ts";
import { removeStateDirectories, setup } from "./fixtures/state.ts";

afterEach(removeStateDirectories);

test("shared seeds have six mines and a safe expanding fixed start", () => {
  for (let i = 0; i < 100; i++) {
    const field = minefield(String(i));
    expect(field.size).toBe(6);
    expect([...field]).toEqual([...minefield(String(i))]);
    expect([14, ...neighbors(14)].some((n) => field.has(n))).toBe(false);
    const opened = reveal(field, [], 14);
    expect(opened.length).toBeGreaterThanOrEqual(9);
    expect(opened.some((n) => field.has(n))).toBe(false);
    expect(reveal(field, opened, 14)).toEqual(opened);
    let all = opened;
    for (let n = 0; n < 36; n++) if (!field.has(n)) all = reveal(field, all, n);
    expect(all.length).toBe(30);
  }
});

test("players have separate progress, foreign clicks fail, attempts cannot reset", async () => {
  let id = 100;
  const calls: string[] = [];
  const telegram = new Telegram(
    {
      telegram: async (method) => {
        calls.push(method);
        return method === "editMessageText"
          ? { ok: false, error_code: 400, description: "Bad Request: message is not modified" }
          : { ok: true, result: method === "sendMessage" ? { message_id: id++ } : true };
      },
    },
    null,
  );
  const state = setup();
  const connection = state.connection;
  const game = new MinesGame(connection, telegram);
  const message = (user: number, text: string): TelegramMessage => ({
    message_id: 1,
    date: 0,
    chat: { id: -1, type: "supergroup" },
    from: { id: user, first_name: "Test", is_bot: false },
    text,
  });
  await game.command(message(3, "/mines"));
  expect(connection.query("SELECT seed FROM mines_players WHERE user = 3").get()).toEqual({
    seed: expect.stringMatching(/^[a-f0-9]{12}$/),
  });
  const seed = "000000000000";
  expect(reveal(minefield(seed), [], 14).length).toBeLessThan(30);
  connection
    .query("INSERT INTO mines_players(chat, seed, user, name) VALUES (-1, ?, 3, 'Host')")
    .run(seed);
  await game.command(message(1, `/mines ${seed}`));
  await game.command(message(2, `/mines ${seed}`));
  const click = (user: number, owner: number, cell: number, messageId: number) =>
    game.callback({
      update_id: 1,
      callback_query: {
        id: "q",
        chat_instance: "test",
        from: { id: user, first_name: "Test", is_bot: false },
        data: `mine:${seed}:${owner}:${cell}`,
        message: { ...message(user, ""), message_id: messageId },
      },
    });
  await click(2, 1, 14, 101);
  expect(game.player(-1, seed, 1)?.started).toBeNull();
  await click(1, 1, 14, 101);
  expect(game.player(-1, seed, 1)?.started).not.toBeNull();
  expect(game.player(-1, seed, 2)?.started).toBeNull();
  await click(1, 1, [...minefield(seed)][0] ?? 0, 101);
  expect(game.player(-1, seed, 1)?.lost).toBe(1);
  await game.command(message(1, `/mines ${seed}`));
  expect(game.player(-1, seed, 1)?.lost).toBe(1);
  expect(calls.filter((method) => method === "editMessageText")).toHaveLength(2);
  state.close();
});
