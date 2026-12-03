import { routerOperatorId } from "../shared/protocol.ts";
import type { TelegramUpdate } from "../shared/types.ts";
import type { BotApi } from "./bot-api.ts";
import type { EventLog } from "./event-log.ts";
import type { EventStream } from "./event-stream.ts";
import type { Supervisor } from "./supervisor.ts";

function failure(error: unknown): string {
  return `Не получилось: ${error instanceof Error ? error.message : String(error)}`;
}

export class SafeMode {
  #offline = false;
  readonly #timer: Timer;

  constructor(
    private readonly stream: EventStream,
    private readonly log: EventLog,
    private readonly telegram: BotApi,
    private readonly supervisor: Pick<Supervisor, "rollbackAgent" | "deploymentStatus">,
    private readonly offlineAfterMs: number,
  ) {
    this.#timer = setInterval(() => void this.#check(), Math.min(1_000, offlineAfterMs / 4));
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  async handle(update: TelegramUpdate): Promise<void> {
    const message = update.message;
    if (
      !this.#offline ||
      message === undefined ||
      message.chat.type !== "private" ||
      message.from?.id !== routerOperatorId
    )
      return;
    const command = (message.text ?? "").trim().split(/[\s@]/, 1)[0];
    await this.#tell(
      command === "/rollback"
        ? await this.#rollback()
        : command === "/status"
          ? await this.#status()
          : await this.#summary(),
    );
  }

  async #check(): Promise<void> {
    const silentSince = this.stream.routerSilentSince();
    const offline = silentSince !== null && Date.now() - silentSince > this.offlineAfterMs;
    if (offline === this.#offline) return;
    this.#offline = offline;
    if (silentSince !== null && offline) {
      const since = new Date(silentSince).toISOString();
      this.log.append([{ kind: "bridge", payload: { notice: "router_offline", since } }]);
      await this.#tell(await this.#summary());
      return;
    }
    this.log.append([{ kind: "bridge", payload: { notice: "router_online" } }]);
    await this.#tell("**Роутер снова на связи.**");
  }

  async #summary(): Promise<string> {
    const deployed = await this.supervisor.deploymentStatus().then(
      (status) => `\`${status.deployedSha}\``,
      () => "неизвестен: супервизор не ответил",
    );
    return [
      "**Роутер не подтверждает события.**",
      `Последний задеплоенный коммит: ${deployed}.`,
      "/rollback — вернуть предыдущий слот агента",
      "/status — состояние слотов",
    ].join("\n");
  }

  async #status(): Promise<string> {
    try {
      const status = await this.supervisor.deploymentStatus();
      return [
        `Коммит: \`${status.deployedSha}\`, активный слот: **${status.activeSlot}**.`,
        ...Object.entries(status.components).map(([name, state]) => `- ${name}: ${state}`),
      ].join("\n");
    } catch (error) {
      return failure(error);
    }
  }

  async #rollback(): Promise<string> {
    try {
      return `Агент переключён на слот **${(await this.supervisor.rollbackAgent()).slot}**.`;
    } catch (error) {
      return failure(error);
    }
  }

  #tell(markdown: string): Promise<void> {
    return tellOperator(this.telegram, this.log, markdown);
  }
}

export async function tellOperator(
  telegram: BotApi,
  log: EventLog,
  markdown: string,
): Promise<void> {
  try {
    const message = await telegram.sendRich(
      routerOperatorId,
      { markdown, skip_entity_detection: false },
      { replyTo: null, threadId: null },
    );
    log.append([{ kind: "sent", payload: message, origin: null }]);
  } catch (error) {
    console.error(
      JSON.stringify({ level: "error", component: "operator", message: failure(error) }),
    );
  }
}
