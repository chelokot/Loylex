import type { Server, ServerWebSocket } from "bun";
import {
  type BridgeEvent,
  type BridgeNotice,
  type EventClientMessage,
  type LegacyExport,
  originHeader,
  type StatusCreate,
  type StatusCreated,
  type StatusFinish,
  type StatusUpdate,
} from "../../src/shared/protocol.ts";
import type {
  JsonObject,
  TelegramChat,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "../../src/shared/types.ts";

export type TelegramCall = { method: string; params: JsonObject; files: string[] };

export type FakeUpload = { method: string; field: string; name: string; bytes: Uint8Array };

export type FakeStatus = {
  id: string;
  chatId: number;
  replyTo: number | null;
  markdown: string;
  leaseSeconds: number;
  finished: { keep: boolean; markdown: string | null } | null;
};

type Connection = { generation: number; socket: ServerWebSocket<unknown> };

export const fakeBot: TelegramUser = {
  id: 999,
  is_bot: true,
  first_name: "Loylex",
  username: "loylex_bot",
};

export class FakeBridge {
  readonly token = "bridge-token";
  readonly calls: TelegramCall[] = [];
  readonly sent: TelegramMessage[] = [];
  readonly uploads: FakeUpload[] = [];
  readonly approvals: JsonObject[] = [];
  readonly statuses = new Map<string, FakeStatus>();
  readonly acks: number[] = [];
  readonly hellos: Array<{ generation: number; after: number | null }> = [];
  legacyExport: LegacyExport | null = null;
  telegramResponder: (call: TelegramCall) => JsonObject | null = () => null;
  sentResponseGate: Promise<unknown> = Promise.resolve();
  failStatusCreates = 0;
  statusRenewGate: Promise<unknown> = Promise.resolve();
  statusRenewals = 0;
  #events: BridgeEvent[] = [];
  #cursor = 0;
  #connections: Connection[] = [];
  #nextMessageId = 10_000;
  #nextStatusId = 1;
  #server: Server<unknown>;

  constructor() {
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, server) => this.#route(request, server),
      websocket: {
        message: (socket, raw) => this.#onClientMessage(socket, String(raw)),
        close: (socket) => {
          this.#connections = this.#connections.filter((entry) => entry.socket !== socket);
        },
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.port}`;
  }

  get cursor(): number {
    return this.#cursor;
  }

  get events(): readonly BridgeEvent[] {
    return this.#events;
  }

  dropConnections(): void {
    for (const connection of this.#connections) connection.socket.close(1011, "dropped");
  }

  stop(): void {
    this.#server.stop(true);
  }

  update(update: Omit<TelegramUpdate, "update_id">): BridgeEvent {
    return this.#emit("update", { update_id: this.#events.length + 1, ...update });
  }

  message(
    chat: TelegramChat,
    from: TelegramUser,
    text: string,
    extra: Partial<TelegramMessage> = {},
  ): TelegramMessage {
    const message: TelegramMessage = {
      message_id: this.#nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat,
      from,
      text,
      ...extra,
    };
    this.update({ message });
    return message;
  }

  notice(notice: BridgeNotice): BridgeEvent {
    return this.#emit("bridge", notice);
  }

  expireStatus(statusId: string): void {
    const status = this.statuses.get(statusId);
    if (!status) throw new Error(`unknown status ${statusId}`);
    this.notice({ notice: "status_expired", statusId, chatId: status.chatId, messageId: null });
  }

  sentTo(chatId: number): TelegramCall[] {
    return this.calls.filter(
      (call) => call.params.chat_id === chatId && call.method.startsWith("send"),
    );
  }

  #emit(
    kind: BridgeEvent["kind"],
    payload: BridgeEvent["payload"],
    origin: string | null = null,
  ): BridgeEvent {
    const event = {
      seq: this.#events.length + 1,
      at: new Date().toISOString(),
      replayed: false,
      kind,
      payload,
      ...(kind === "sent" ? { origin } : {}),
    } as BridgeEvent;
    this.#events.push(event);
    const active = this.#active();
    if (active) active.socket.send(JSON.stringify(event));
    return event;
  }

  #active(): Connection | undefined {
    return this.#connections.reduce<Connection | undefined>(
      (best, entry) => (best === undefined || entry.generation > best.generation ? entry : best),
      undefined,
    );
  }

  #onClientMessage(socket: ServerWebSocket<unknown>, raw: string): void {
    const message = JSON.parse(raw) as EventClientMessage;
    if ("ack" in message) {
      this.acks.push(message.ack);
      this.#cursor = Math.max(this.#cursor, message.ack);
      return;
    }
    this.hellos.push(message.hello);
    for (const older of this.#connections.filter(
      (entry) => entry.generation < message.hello.generation,
    )) {
      older.socket.close(4001, "superseded");
    }
    this.#connections.push({ generation: message.hello.generation, socket });
    const after = message.hello.after ?? this.#cursor;
    for (const event of this.#events.filter((entry) => entry.seq > after)) {
      socket.send(JSON.stringify(event));
    }
  }

  async #route(request: Request, server: Server<unknown>): Promise<Response | undefined> {
    if (request.headers.get("authorization") !== `Bearer ${this.token}`) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const url = new URL(request.url);
    if (url.pathname === "/v1/events") {
      return server.upgrade(request, { data: undefined })
        ? undefined
        : new Response("upgrade failed", { status: 400 });
    }
    const telegram = url.pathname.match(/^\/v1\/telegram\/(\w+)$/);
    if (telegram?.[1]) return this.#telegram(telegram[1], request);
    const status = url.pathname.match(/^\/v1\/status(?:\/(\w+))?$/);
    if (status) return this.#status(request, status[1]);
    if (url.pathname === "/v1/media")
      return new Response(`media:${url.searchParams.get("file_id")}`);
    if (request.method === "POST" && url.pathname === "/v1/approvals") {
      this.approvals.push((await request.json()) as JsonObject);
      return Response.json({ id: String(this.approvals.length).padStart(32, "0") });
    }
    const approval = url.pathname.match(/^\/v1\/approvals\/([a-f0-9]{32})$/);
    if (approval?.[1]) return Response.json({ id: approval[1], state: "pending", result: null });
    if (url.pathname === "/v1/metrics") return Response.json({ routes: {} });
    if (url.pathname === "/v1/legacy/export") {
      return this.legacyExport
        ? Response.json(this.legacyExport)
        : Response.json({ error: "gone" }, { status: 404 });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }

  async #telegram(method: string, request: Request): Promise<Response> {
    let params: JsonObject;
    const files: string[] = [];
    if ((request.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
      const form = await request.formData();
      params = JSON.parse(String(form.get("params") ?? "{}")) as JsonObject;
      for (const [field, value] of form.entries())
        if (field !== "params" && value instanceof File) {
          files.push(field);
          this.uploads.push({
            method,
            field,
            name: value.name,
            bytes: new Uint8Array(await value.arrayBuffer()),
          });
        }
    } else {
      params = (await request.json()) as JsonObject;
    }
    const call = { method, params, files };
    this.calls.push(call);
    const scripted = this.telegramResponder(call);
    if (scripted)
      return Response.json(scripted, {
        status: scripted.ok === false ? Number(scripted.error_code) : 200,
      });
    if (method === "getMe") return Response.json({ ok: true, result: fakeBot });
    if (!method.startsWith("send") || method === "sendChatAction")
      return Response.json({ ok: true, result: true });
    const chatId = Number(params.chat_id);
    const sent: TelegramMessage = {
      message_id: this.#nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" },
      from: fakeBot,
      text: String(
        (params.rich_message as { markdown?: string } | undefined)?.markdown ??
          params.text ??
          params.caption ??
          "",
      ),
    };
    this.sent.push(sent);
    this.#emit("sent", sent, request.headers.get(originHeader));
    await this.sentResponseGate;
    return Response.json({ ok: true, result: sent });
  }

  async #status(request: Request, id: string | undefined): Promise<Response> {
    if (request.method === "POST" && id === undefined) {
      if (this.failStatusCreates > 0) {
        this.failStatusCreates--;
        return Response.json({ error: "unavailable" }, { status: 503 });
      }
      const create = (await request.json()) as StatusCreate;
      const statusId = String(this.#nextStatusId++);
      this.statuses.set(statusId, {
        id: statusId,
        chatId: create.chatId,
        replyTo: create.replyTo,
        markdown: create.markdown,
        leaseSeconds: create.leaseSeconds,
        finished: null,
      });
      const created: StatusCreated = { statusId };
      return Response.json(created);
    }
    const status = id === undefined ? undefined : this.statuses.get(id);
    if (!status) return Response.json({ error: "unknown status" }, { status: 404 });
    if (request.method === "PATCH") {
      const update = (await request.json()) as StatusUpdate;
      if (update.leaseSeconds !== null) {
        this.statusRenewals++;
        await this.statusRenewGate;
      }
      if (update.markdown !== null) status.markdown = update.markdown;
      if (update.leaseSeconds !== null) status.leaseSeconds = update.leaseSeconds;
      return Response.json({ ok: true });
    }
    const finish = (await request.json()) as StatusFinish;
    status.finished = finish.keep
      ? { keep: true, markdown: finish.markdown }
      : { keep: false, markdown: null };
    return Response.json({ ok: true });
  }
}
