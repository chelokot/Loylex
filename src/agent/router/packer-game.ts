import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { TelegramCallbackQuery, TelegramMessage } from "../../shared/types.ts";
import { type Telegram, TelegramApiError } from "../telegram.ts";

export const packerGameShortName = "packer";
const activityWindowMs = 2 * 3_600_000;
const syncIntervalMs = 10_000;

export type PackerScore = {
  user: number;
  chat: number;
  message: number;
  score: number;
};

function log(level: "info" | "error", event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level, component: "packer-game", event, ...fields }));
}

function parseScores(value: unknown): PackerScore[] {
  if (!Array.isArray(value)) throw new Error("game scores: expected an array");
  return value.map(({ user, chat, message, score }) => {
    if (![user, chat, message, score].every(Number.isSafeInteger)) {
      throw new Error("game scores: malformed row");
    }
    return { user, chat, message, score };
  });
}

export async function loadOrCreateSigningKey(path: string): Promise<CryptoKey> {
  if (!existsSync(path)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(path, privateKey.export({ type: "pkcs8", format: "der" }), {
      mode: 0o600,
      flag: "wx",
    });
  }
  return crypto.subtle.importKey("pkcs8", readFileSync(path), "Ed25519", false, ["sign"]);
}

export class PackerGame {
  #activeUntil = Date.now() + activityWindowMs;
  #published: PackerScore[] = [];

  constructor(
    private readonly telegram: Telegram,
    private readonly url: string,
    private readonly signingKey: CryptoKey,
  ) {}

  async #sign(payload: object): Promise<string> {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature = await crypto.subtle.sign("Ed25519", this.signingKey, Buffer.from(body));
    return `${body}.${Buffer.from(signature).toString("base64url")}`;
  }

  async command(message: TelegramMessage, username: string): Promise<boolean> {
    const match = message.text?.match(/^\/packer(?:@(\w+))?\s*$/i);
    if (!match || (match[1] && match[1].toLowerCase() !== username.toLowerCase())) return false;
    await this.telegram.call("sendGame", {
      chat_id: message.chat.id,
      game_short_name: packerGameShortName,
      reply_parameters: { message_id: message.message_id },
      ...(message.message_thread_id ? { message_thread_id: message.message_thread_id } : {}),
    });
    return true;
  }

  async callback(callback: TelegramCallbackQuery): Promise<boolean> {
    if (callback.game_short_name !== packerGameShortName) return false;
    const message = callback.message;
    if (message === undefined) {
      await this.telegram.answerCallbackQuery(callback.id, "Открой игру из сообщения в чате");
      return true;
    }
    const launch = await this.#sign({
      kind: "launch",
      user: callback.from.id,
      name: callback.from.first_name,
      chat: message.chat.id,
      message: message.message_id,
      at: Date.now(),
    });
    await this.telegram.call<boolean>("answerCallbackQuery", {
      callback_query_id: callback.id,
      url: `${this.url}#game=${launch}`,
    });
    this.#activeUntil = Date.now() + activityWindowMs;
    return true;
  }

  async sync(): Promise<void> {
    if (Date.now() > this.#activeUntil) return;
    const proof = await this.#sign({ kind: "sync", at: Date.now(), published: this.#published });
    const response = await fetch(`${this.url}/api/game-scores`, {
      headers: { authorization: `Loylex ${proof}` },
      signal: AbortSignal.timeout(syncIntervalMs),
    });
    if (!response.ok) throw new Error(`game scores: HTTP ${response.status}`);
    this.#published = [];
    for (const score of parseScores(await response.json())) {
      await this.#publish(score);
      this.#published.push(score);
    }
  }

  async #publish(score: PackerScore): Promise<void> {
    try {
      await this.telegram.call("setGameScore", {
        user_id: score.user,
        score: score.score,
        chat_id: score.chat,
        message_id: score.message,
      });
      log("info", "score_published", { ...score });
    } catch (error) {
      if (!(error instanceof TelegramApiError) || error.errorCode !== 400) throw error;
      if (!error.message.includes("BOT_SCORE_NOT_MODIFIED")) {
        log("error", "score_rejected", { ...score, error: error.message });
      }
    }
  }

  start(): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await this.sync().catch((error: unknown) =>
        log("error", "score_sync_failed", { message: String(error) }),
      );
      if (!stopped) timer = setTimeout(tick, syncIntervalMs);
    };
    timer = setTimeout(tick, syncIntervalMs);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }
}
