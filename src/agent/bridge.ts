import {
  type LegacyExport,
  originHeader,
  type StatusCreate,
  type StatusCreated,
  type StatusFinish,
  type StatusUpdate,
} from "../shared/protocol.ts";
import type { JsonObject } from "../shared/types.ts";
import { retryTransient } from "./retry.ts";

export type TelegramResponse = {
  ok: boolean;
  result?: unknown;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
};

export function jobOrigin(jobId: number): string {
  return `job:${jobId}`;
}

export function statusOrigin(jobId: number): string {
  return `${jobOrigin(jobId)}:status`;
}

export function parseOrigin(origin: string | null): { jobId: number; status: boolean } | null {
  const match = origin?.match(/^job:(\d+)(:status)?$/);
  return match ? { jobId: Number(match[1]), status: match[2] !== undefined } : null;
}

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

  private async json<T>(path: string, init: RequestInit = {}, timeoutMs = 65_000): Promise<T> {
    const response = await this.fetch(path, init, timeoutMs);
    if (!response.ok) throw new Error(`Bridge ${response.status}: ${await response.text()}`);
    return (await response.json()) as T;
  }

  async telegram(
    method: string,
    params: JsonObject,
    origin: string | null,
  ): Promise<TelegramResponse> {
    const response = await this.fetch(`/v1/telegram/${method}`, {
      method: "POST",
      body: JSON.stringify(params),
      headers: origin === null ? {} : { [originHeader]: origin },
    });
    return (await response.json()) as TelegramResponse;
  }

  createStatus(status: StatusCreate): Promise<StatusCreated> {
    return this.json<StatusCreated>("/v1/status", {
      method: "POST",
      body: JSON.stringify(status),
    });
  }

  async updateStatus(statusId: string, update: StatusUpdate, timeoutMs: number): Promise<boolean> {
    const response = await this.fetch(
      `/v1/status/${encodeURIComponent(statusId)}`,
      { method: "PATCH", body: JSON.stringify(update) },
      timeoutMs,
    );
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`Bridge ${response.status}: ${await response.text()}`);
    return true;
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
