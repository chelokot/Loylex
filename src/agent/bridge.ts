import type { LegacyExport, StatusCreate, StatusFinish, StatusUpdate } from "../shared/protocol.ts";
import type { JsonObject } from "../shared/types.ts";
import { retryTransient } from "./retry.ts";

export type TelegramResponse = {
  ok: boolean;
  result?: unknown;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
};

export class BridgeClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
  ) {}

  fetch(path: string, init: RequestInit = {}, timeoutMs = 65_000): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.token}`);
    if (typeof init.body === "string") headers.set("content-type", "application/json");
    return fetch(this.baseUrl + path, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
  }

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetch(path, init);
    if (!response.ok) throw new Error(`Bridge ${response.status}: ${await response.text()}`);
    return (await response.json()) as T;
  }

  async telegram(method: string, params: JsonObject): Promise<TelegramResponse> {
    const response = await this.fetch(`/v1/telegram/${method}`, {
      method: "POST",
      body: JSON.stringify(params),
    });
    return (await response.json()) as TelegramResponse;
  }

  async createStatus(status: StatusCreate): Promise<string> {
    const created = await this.json<{ status_id: string }>("/v1/status", {
      method: "POST",
      body: JSON.stringify({
        chat_id: status.chatId,
        reply_to: status.replyTo,
        message_thread_id: status.messageThreadId,
        markdown: status.markdown,
        lease_seconds: status.leaseSeconds,
      }),
    });
    return created.status_id;
  }

  async updateStatus(statusId: string, update: StatusUpdate): Promise<void> {
    await this.json(`/v1/status/${encodeURIComponent(statusId)}`, {
      method: "PATCH",
      body: JSON.stringify({
        ...(update.markdown === null ? {} : { markdown: update.markdown }),
        ...(update.leaseSeconds === null ? {} : { lease_seconds: update.leaseSeconds }),
      }),
    });
  }

  async finishStatus(statusId: string, finish: StatusFinish): Promise<void> {
    await this.json(`/v1/status/${encodeURIComponent(statusId)}`, {
      method: "DELETE",
      body: JSON.stringify(finish),
    });
  }

  async legacyExport(): Promise<LegacyExport | null> {
    const response = await this.fetch("/v1/legacy/export", {}, 600_000);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Bridge ${response.status}: ${await response.text()}`);
    return (await response.json()) as LegacyExport;
  }

  async downloadMedia(fileId: string, maxBytes: number): Promise<Uint8Array> {
    return retryTransient(async () => {
      const response = await this.fetch(`/v1/media?file_id=${encodeURIComponent(fileId)}`);
      if (!response.ok) throw new Error(`Bridge ${response.status}: ${await response.text()}`);
      const declaredLength = Number.parseInt(response.headers.get("content-length") ?? "", 10);
      if (Number.isSafeInteger(declaredLength) && declaredLength > maxBytes) {
        throw new Error(`file is larger than ${maxBytes} bytes`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) throw new Error(`file is larger than ${maxBytes} bytes`);
      return bytes;
    });
  }
}
