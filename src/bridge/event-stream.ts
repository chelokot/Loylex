import type { ServerWebSocket, WebSocketHandler } from "bun";
import {
  type BridgeEvent,
  type EventClientMessage,
  supersededCloseCode,
} from "../shared/protocol.ts";
import type { EventLog, LoggedEvent } from "./event-log.ts";
import type { Metrics } from "./metrics.ts";

export type Subscriber = { generation: number | null; delivered: number; unacked: number[] };

type Socket = ServerWebSocket<Subscriber>;

const unackedWindow = 512;
const policyViolationCloseCode = 1008;

function clientMessage(raw: string | Buffer): EventClientMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(String(raw));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  if ("ack" in value && Number.isSafeInteger(value.ack)) return { ack: value.ack as number };
  if (!("hello" in value) || typeof value.hello !== "object" || value.hello === null) return null;
  const hello = value.hello as Record<string, unknown>;
  const after = hello.after ?? null;
  if (!Number.isSafeInteger(hello.generation) || (after !== null && !Number.isSafeInteger(after)))
    return null;
  return { hello: { generation: hello.generation as number, after: after as number | null } };
}

export class EventStream {
  #active: Socket | null = null;
  #highestGeneration = Number.NEGATIVE_INFINITY;
  #lastAckAt = 0;
  #disconnectedAt = Date.now();

  constructor(
    private readonly log: EventLog,
    private readonly metrics: Metrics,
    private readonly replayedAfterMs: number,
    private readonly issue?: (id: number) => string | undefined,
  ) {
    log.onAppend(() => this.#pump());
  }

  readonly handlers: WebSocketHandler<Subscriber> = {
    idleTimeout: 30,
    sendPings: true,
    message: (socket, raw) => this.#receive(socket, raw),
    close: (socket) => {
      if (this.#active !== socket) return;
      this.#active = null;
      this.#disconnectedAt = Date.now();
    },
  };

  routerSilentSince(): number | null {
    if (this.#active === null) return this.#disconnectedAt;
    const pendingAt = this.log.oldestPendingAt("router");
    return pendingAt === null ? null : Math.max(pendingAt, this.#lastAckAt);
  }

  closeAll(): void {
    this.#active?.close(1001, "bridge stopping");
  }

  #receive(socket: Socket, raw: string | Buffer): void {
    const message = clientMessage(raw);
    if (message === null) {
      socket.close(policyViolationCloseCode, "expected hello or ack");
      return;
    }
    if ("hello" in message) {
      this.#register(socket, message.hello.generation, message.hello.after);
      return;
    }
    if (socket !== this.#active) return;
    const seq = Math.min(message.ack, socket.data.delivered);
    this.log.advance("router", seq);
    socket.data.unacked = socket.data.unacked.filter((pending) => pending > seq);
    this.#lastAckAt = Date.now();
    this.#pump();
  }

  #register(socket: Socket, generation: number, after: number | null): void {
    if (generation < this.#highestGeneration) {
      socket.close(supersededCloseCode, "a newer router generation is connected");
      return;
    }
    if (this.#active !== null && this.#active !== socket)
      this.#active.close(supersededCloseCode, "superseded by a newer router connection");
    this.#highestGeneration = generation;
    this.#active = socket;
    this.#lastAckAt = Date.now();
    socket.data = { generation, delivered: after ?? this.log.cursor("router"), unacked: [] };
    this.#pump();
  }

  #pump(): void {
    const socket = this.#active;
    if (socket === null) return;
    const room = unackedWindow - socket.data.unacked.length;
    if (room <= 0) return;
    const now = Date.now();
    for (const event of this.log.after(socket.data.delivered, room)) {
      socket.send(JSON.stringify(this.#wire(event, now)));
      socket.data.delivered = event.seq;
      socket.data.unacked.push(event.seq);
      this.metrics.record("event_lag", event.kind, now - event.createdAt);
    }
  }

  #wire({ seq, createdAt, ...body }: LoggedEvent, now: number): BridgeEvent {
    return {
      ...body,
      ...(body.kind === "update" ? { accessTicket: this.issue?.(body.payload.update_id) } : {}),
      seq,
      at: new Date(createdAt).toISOString(),
      replayed: now - createdAt > this.replayedAfterMs,
    };
  }
}
