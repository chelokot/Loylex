import type { TelegramUpdate } from "../shared/types.ts";
import type { BotApi } from "./bot-api.ts";
import type { EventLog } from "./event-log.ts";

const retryDelayMs = 1_000;

function report(event: string, error: unknown): void {
  console.error(
    JSON.stringify({
      level: "error",
      component: "ingest",
      event,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
}

export class Ingest {
  readonly #abort = new AbortController();
  readonly done: Promise<void>;

  constructor(
    private readonly log: EventLog,
    private readonly telegram: BotApi,
    private readonly pollTimeoutSeconds: number,
    private readonly handle: (update: TelegramUpdate) => Promise<void>,
    private readonly received: (update: TelegramUpdate) => void = () => {},
  ) {
    this.done = this.#run();
  }

  stop(): Promise<void> {
    this.#abort.abort();
    return this.done;
  }

  async #run(): Promise<void> {
    const signal = this.#abort.signal;
    while (!signal.aborted) {
      try {
        const updates = await this.telegram.getUpdates(
          this.log.cursor("telegram"),
          this.pollTimeoutSeconds,
          signal,
        );
        for (const update of updates) this.received(update);
        this.log.appendUpdates(updates);
        for (const update of updates)
          void this.handle(update).catch((error) => report("bridge_update_failed", error));
      } catch (error) {
        if (signal.aborted) return;
        report("poll_failed", error);
        await Bun.sleep(retryDelayMs);
      }
    }
  }
}
