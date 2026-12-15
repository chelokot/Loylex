import type { TelegramMessage, TelegramUpdate } from "../../src/shared/types.ts";

export type RecordedCall = {
  method: string;
  params: Record<string, unknown>;
  files: Record<string, { name: string; size: number }>;
};

type Reply = { status: number; body: unknown };

type Responder = (call: RecordedCall) => Reply | Promise<Reply>;

export const fakeBotToken = "123:fake-token";
export const fakeBot = { id: 123, is_bot: true, first_name: "Loylex", username: "loylex_bot" };

function ok(result: unknown): Reply {
  return { status: 200, body: { ok: true, result } };
}

export class FakeTelegram {
  readonly calls: RecordedCall[] = [];
  readonly offsets: number[] = [];
  readonly files = new Map<string, string>();
  readonly #updates: TelegramUpdate[] = [];
  readonly #responders = new Map<string, Responder>();
  readonly #rateLimits = new Map<string, { times: number; retryAfter: number }>();
  readonly #server: ReturnType<typeof Bun.serve>;
  #nextUpdateId = 1;
  #nextMessageId = 1_000;
  #waiters: Array<() => void> = [];

  constructor() {
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.#handle(request),
    });
  }

  get url(): string {
    return this.#server.url.origin;
  }

  stop(): void {
    for (const wake of this.#waiters) wake();
    this.#server.stop(true);
  }

  push(update: Omit<TelegramUpdate, "update_id">): TelegramUpdate {
    const full = { ...update, update_id: this.#nextUpdateId++ } as TelegramUpdate;
    this.#updates.push(full);
    for (const wake of this.#waiters.splice(0)) wake();
    return full;
  }

  respond(method: string, responder: Responder): void {
    this.#responders.set(method, responder);
  }

  rateLimit(method: string, times: number, retryAfter: number): void {
    this.#rateLimits.set(method, { times, retryAfter });
  }

  callsOf(method: string): RecordedCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  message(chatId: number, text: string, extra: Partial<TelegramMessage> = {}): TelegramMessage {
    return {
      message_id: this.#nextMessageId++,
      date: Math.floor(Date.now() / 1_000),
      chat: chatId > 0 ? { id: chatId, type: "private" } : { id: chatId, type: "supergroup" },
      from: { id: chatId > 0 ? chatId : 7, is_bot: false, first_name: "User" },
      text,
      ...extra,
    };
  }

  async #handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const download = url.pathname.match(/^\/file\/bot[^/]+\/(.+)$/);
    if (download?.[1] !== undefined) {
      const content = this.files.get(download[1]);
      return content === undefined
        ? new Response("missing", { status: 404 })
        : new Response(content);
    }
    const match = url.pathname.match(/^\/bot([^/]+)\/([A-Za-z]+)$/);
    if (match?.[1] !== fakeBotToken || match[2] === undefined)
      return Response.json(
        { ok: false, error_code: 401, description: "Unauthorized" },
        { status: 401 },
      );
    const call = await this.#parse(match[2], request);
    if (call.method === "getUpdates") return this.#getUpdates(call);
    this.calls.push(call);
    const limit = this.#rateLimits.get(call.method);
    if (limit !== undefined && limit.times > 0) {
      limit.times -= 1;
      return Response.json(
        {
          ok: false,
          error_code: 429,
          description: `Too Many Requests: retry after ${limit.retryAfter}`,
          parameters: { retry_after: limit.retryAfter },
        },
        { status: 429 },
      );
    }
    const { status, body } = await (
      this.#responders.get(call.method) ?? ((call) => this.#default(call))
    )(call);
    return Response.json(body, { status });
  }

  async #parse(method: string, request: Request): Promise<RecordedCall> {
    if (!request.headers.get("content-type")?.startsWith("multipart/form-data")) {
      const text = await request.text();
      return { method, params: text ? JSON.parse(text) : {}, files: {} };
    }
    const params: Record<string, unknown> = {};
    const files: RecordedCall["files"] = {};
    for (const [key, value] of (await request.formData()).entries()) {
      if (typeof value === "string") params[key] = value;
      else files[key] = { name: value.name, size: value.size };
    }
    return { method, params, files };
  }

  async #getUpdates(call: RecordedCall): Promise<Response> {
    const offset = Number(call.params.offset ?? 0);
    this.offsets.push(offset);
    const pending = () => this.#updates.filter((update) => update.update_id >= offset);
    if (pending().length === 0) {
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
        setTimeout(resolve, Number(call.params.timeout ?? 0) * 1_000);
      });
    }
    return Response.json({ ok: true, result: pending() });
  }

  #default(call: RecordedCall): { status: number; body: unknown } {
    const chatId = Number(call.params.chat_id);
    const markdown = (call.params.rich_message as { markdown?: string } | undefined)?.markdown;
    switch (call.method) {
      case "getMe":
        return ok(fakeBot);
      case "sendMessage":
      case "sendRichMessage":
        return ok({
          ...this.message(chatId, String(call.params.text ?? markdown ?? "")),
          from: fakeBot,
        });
      case "editMessageText":
        if (call.params.inline_message_id !== undefined) return ok(true);
        return ok({
          ...this.message(chatId, String(call.params.text ?? markdown ?? "")),
          message_id: Number(call.params.message_id),
          edit_date: Math.floor(Date.now() / 1_000),
          from: fakeBot,
        });
      case "sendDocument": {
        const file = call.files.document;
        return ok({
          ...this.message(chatId, ""),
          text: undefined,
          from: fakeBot,
          caption: call.params.caption,
          document: {
            file_id: "document-file",
            file_unique_id: "document-unique",
            ...(file && { file_name: file.name, file_size: file.size }),
          },
        });
      }
      case "sendMediaGroup":
        return ok(
          Object.keys(call.files).map(() => ({ ...this.message(chatId, ""), from: fakeBot })),
        );
      case "answerGuestQuery":
        return ok({ inline_message_id: `inline-${call.params.guest_query_id}` });
      case "getFile":
        return ok({ file_id: call.params.file_id, file_path: `files/${call.params.file_id}` });
      default:
        return ok(true);
    }
  }
}
