import {
  type BridgeEvent,
  type EventClientMessage,
  supersededCloseCode,
} from "../shared/protocol.ts";

export type EventStreamOptions = {
  bridgeUrl: string;
  token: string;
  generation: number;
  handle(event: BridgeEvent): Promise<void>;
  maxBackoffMs?: number;
};

export type EventStreamEnd = "superseded" | "stopped";

export class EventStream {
  #stopped = false;
  #socket: WebSocket | null = null;
  #wake: (() => void) | null = null;

  constructor(private readonly options: EventStreamOptions) {}

  stop(): void {
    this.#stopped = true;
    this.#socket?.close(1000);
    this.#wake?.();
  }

  async run(): Promise<EventStreamEnd> {
    let backoffMs = 250;
    while (!this.#stopped) {
      const closeCode = await this.#connect(() => {
        backoffMs = 250;
      });
      if (closeCode === supersededCloseCode) return "superseded";
      if (this.#stopped) break;
      console.error(JSON.stringify({ level: "warn", event: "event_stream_closed", closeCode }));
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        setTimeout(resolve, backoffMs);
      });
      backoffMs = Math.min(backoffMs * 2, this.options.maxBackoffMs ?? 30_000);
    }
    return "stopped";
  }

  #connect(onDelivered: () => void): Promise<number> {
    const url = `${this.options.bridgeUrl.replace(/^http/, "ws")}/v1/events`;
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${this.options.token}` },
    } as unknown as string[]);
    this.#socket = socket;
    let live = true;
    let queue = Promise.resolve();
    const send = (message: EventClientMessage) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };
    socket.addEventListener("open", () => {
      send({ hello: { generation: this.options.generation, after: null } });
    });
    socket.addEventListener("message", (message) => {
      const event = JSON.parse(String(message.data)) as BridgeEvent;
      queue = queue.then(async () => {
        if (!live) return;
        try {
          await this.options.handle(event);
          send({ ack: event.seq });
          onDelivered();
        } catch (error) {
          console.error(
            JSON.stringify({
              level: "error",
              event: "event_handling_failed",
              seq: event.seq,
              message: error instanceof Error ? error.message : String(error),
            }),
          );
          live = false;
          socket.close(1011);
        }
      });
    });
    return new Promise((resolve) => {
      socket.addEventListener("close", (event) => {
        live = false;
        void queue.then(() => resolve(event.code));
      });
    });
  }
}
