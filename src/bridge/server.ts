import type { Server } from "bun";
import { accessHeader } from "../shared/protocol.ts";
import type { TelegramUpdate } from "../shared/types.ts";
import { ArchiveWriter } from "./archive-writer.ts";
import { BotApi } from "./bot-api.ts";
import type { BridgeConfig } from "./config.ts";
import { Dreamdb } from "./dreamdb.ts";
import { EventLog } from "./event-log.ts";
import { EventStream, type Subscriber } from "./event-stream.ts";
import { GitHubApp } from "./github.ts";
import { json } from "./http-json.ts";
import { Ingest } from "./ingest.ts";
import { legacyExport } from "./legacy-export.ts";
import { LiveAccess } from "./live-access.ts";
import { Metrics } from "./metrics.ts";
import {
  approvalSubmission,
  fields,
  statusCreate,
  statusFinish,
  statusUpdate,
} from "./requests.ts";
import { SafeMode, tellOperator } from "./safe-mode.ts";
import { Statuses } from "./statuses.ts";
import type { Supervisor } from "./supervisor.ts";
import { telegramMedia, telegramPassthrough } from "./telegram-passthrough.ts";

type Route = {
  method: string | null;
  pattern: RegExp;
  name: string;
  handle: (request: Request, match: RegExpExecArray) => Promise<Response> | Response;
};

export type RunningBridge = { url: URL; stop(): Promise<void> };

const maxRequestBodyBytes = 512 * 1024 * 1024;
const pruneIntervalMs = 60 * 60 * 1_000;

export async function startBridge(
  config: BridgeConfig,
  supervisor: Supervisor,
): Promise<RunningBridge> {
  const metrics = new Metrics();
  const log = new EventLog(config.databasePath);
  const telegram = new BotApi(config.botToken, config.telegramApiUrl, metrics);
  const access = new LiveAccess(log.database, config.bridgeToken);
  const stream = new EventStream(log, metrics, config.timings.replayedAfterMs, (id) =>
    access.take(id),
  );
  const statuses = new Statuses(
    log.database,
    log,
    telegram,
    metrics,
    config.timings.statusEditIntervalMs,
  );
  const safeMode = new SafeMode(stream, log, telegram, supervisor, config.timings.routerOfflineMs);
  const archive = new ArchiveWriter(
    log,
    new Dreamdb(config.dreamdb, metrics),
    config.timings,
    (markdown) => tellOperator(telegram, log, markdown),
  );
  const github = new GitHubApp(config.github);
  const pruner = setInterval(() => log.prune(Date.now()), pruneIntervalMs);

  async function bridgeUpdate(update: TelegramUpdate): Promise<void> {
    const callback = update.callback_query;
    if (callback !== undefined && /^(approve|cancel):/.test(callback.data ?? "")) {
      const result = await supervisor.callback(callback);
      await telegram.answerCallbackQuery(
        callback.id,
        result.accepted
          ? result.state === "rejected"
            ? "Заявка отменена"
            : result.state === "done"
              ? "Доступ закрыт"
              : "Одобрено; операция выполняется"
          : "Не удалось подтвердить. Проверьте права, исходную кнопку и срок заявки.",
      );
      return;
    }
    await safeMode.handle(update);
  }

  const invalid = (what: string) => json({ error: `invalid ${what}` }, 400);
  const routes: Route[] = [
    {
      method: "POST",
      pattern: /^\/v1\/telegram\/([A-Za-z][A-Za-z0-9_]{0,63})$/,
      name: "/v1/telegram/:method",
      handle: (request, [, method = ""]) => telegramPassthrough(request, method, telegram, log),
    },
    {
      method: "GET",
      pattern: /^\/v1\/media$/,
      name: "/v1/media",
      handle: (request) => {
        const fileId = new URL(request.url).searchParams.get("file_id");
        return fileId ? telegramMedia(fileId, telegram) : invalid("file_id");
      },
    },
    {
      method: "POST",
      pattern: /^\/v1\/status$/,
      name: "/v1/status",
      handle: async (request) => {
        const body = await fields(request);
        const status = body && statusCreate(body);
        return status ? json(statuses.create(status), 201) : invalid("status");
      },
    },
    {
      method: "PATCH",
      pattern: /^\/v1\/status\/(\d+)$/,
      name: "/v1/status/:id",
      handle: async (request, [, id]) => {
        const body = await fields(request);
        const update = body && statusUpdate(body);
        if (!update) return invalid("status update");
        return statuses.update(Number(id), update)
          ? json({ ok: true })
          : json({ error: "status not found" }, 404);
      },
    },
    {
      method: "DELETE",
      pattern: /^\/v1\/status\/(\d+)$/,
      name: "/v1/status/:id",
      handle: async (request, [, id]) => {
        const body = await fields(request);
        const finish = body && statusFinish(body);
        if (!finish) return invalid("status finish");
        const finished = await statuses.finish(Number(id), finish);
        return finished ? json(finished) : json({ error: "status not found" }, 404);
      },
    },
    {
      method: "POST",
      pattern: /^\/v1\/approvals$/,
      name: "/v1/approvals",
      handle: async (request) => {
        const body = await fields(request);
        const submission = body && approvalSubmission(body);
        if (!submission) return invalid("approval");
        const actor = access.actor(request.headers.get(accessHeader), submission);
        if (actor !== undefined) {
          submission.actor = actor;
          const purpose =
            submission.request.kind === "telegram"
              ? submission.request.purpose
              : (body?.request as Record<string, unknown>).purpose;
          if (typeof purpose === "string") submission.purpose = purpose;
        }
        return json(await supervisor.submit(submission), 202);
      },
    },
    {
      method: "GET",
      pattern: /^\/v1\/approvals\/([a-f0-9]{32})$/,
      name: "/v1/approvals/:id",
      handle: async (request, [, id = ""]) =>
        json(await supervisor.status(id, access.actor(request.headers.get(accessHeader)))),
    },
    {
      method: null,
      pattern: /^\/v1\/github\/(.+)$/,
      name: "/v1/github/*",
      handle: (request, [, path = ""]) => github.proxyApi(request, path),
    },
    {
      method: null,
      pattern: /^\/v1\/git\/([\w.-]+\/[\w.-]+\.git\/.+)$/,
      name: "/v1/git/*",
      handle: (request, [, path = ""]) => github.proxyGit(request, path),
    },
    {
      method: "GET",
      pattern: /^\/v1\/metrics$/,
      name: "/v1/metrics",
      handle: () => json({ ...metrics.snapshot(), archive: archive.lag() }),
    },
    {
      method: "GET",
      pattern: /^\/v1\/legacy\/export$/,
      name: "/v1/legacy/export",
      handle: () => json(legacyExport(config.legacyDatabasePath)),
    },
  ];

  async function route(
    request: Request,
    server: Server<Subscriber>,
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return json({ ok: true });
    if (request.headers.get("authorization") !== `Bearer ${config.bridgeToken}`)
      return json({ error: "unauthorized" }, 401);
    if (request.method === "GET" && url.pathname === "/v1/events") {
      const upgraded = server.upgrade(request, {
        data: { generation: null, delivered: 0, unacked: [] },
      });
      return upgraded ? undefined : json({ error: "WebSocket upgrade required" }, 426);
    }
    for (const candidate of routes) {
      const match = candidate.pattern.exec(url.pathname);
      if (match === null || (candidate.method !== null && candidate.method !== request.method))
        continue;
      const started = performance.now();
      const response = await Promise.resolve()
        .then(() => candidate.handle(request, match))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.error(JSON.stringify({ level: "error", route: candidate.name, message }));
          return json({ error: message }, 502);
        });
      metrics.record(
        "route",
        `${request.method} ${candidate.name}`,
        performance.now() - started,
        response.status >= 500,
      );
      return response;
    }
    return json({ error: "not found" }, 404);
  }

  await telegram.call("deleteWebhook", { drop_pending_updates: false });
  const server = Bun.serve<Subscriber>({
    hostname: config.listenHost,
    port: config.listenPort,
    maxRequestBodySize: maxRequestBodyBytes,
    idleTimeout: 0,
    fetch: route,
    websocket: stream.handlers,
  });
  const ingest = new Ingest(log, telegram, config.pollTimeoutSeconds, bridgeUpdate, (update) =>
    access.receive(update),
  );

  return {
    url: server.url,
    async stop() {
      clearInterval(pruner);
      safeMode.stop();
      statuses.stop();
      stream.closeAll();
      await Promise.all([ingest.stop(), archive.stop(), server.stop(true)]);
      log.close();
    },
  };
}
