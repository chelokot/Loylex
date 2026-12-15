import type {
  ArchiveBatch,
  ChatDocument,
  EventDocument,
  MessageDeletion,
  MessageDocument,
  MessageForward,
  UserDocument,
} from "./archive-documents.ts";
import type { DreamdbConfig } from "./config.ts";
import type { Metrics } from "./metrics.ts";

type ArchiveDocuments = {
  events: EventDocument[];
  messages: MessageDocument[] | MessageDeletion[] | MessageForward[];
  users: UserDocument[];
  chats: ChatDocument[];
};

export type ArchiveCollection = keyof ArchiveDocuments;

export type UpsertRejection = { id: string | null; reason: string; error: string | null };

export type ArchiveStore = {
  upsert<C extends ArchiveCollection>(
    collection: C,
    documents: ArchiveDocuments[C],
    ifAbsent: boolean,
  ): Promise<UpsertRejection[]>;
};

type UpsertResponse = {
  results: Array<{ id: string | null; outcome: string; reason?: string; error?: string }>;
};

type TermsResponse = {
  exact: boolean;
  aggregations: { counts: { buckets: Array<{ key: number; doc_count: number }> } };
};

const maxBuckets = 65_536;

export class Dreamdb implements ArchiveStore {
  constructor(
    private readonly config: DreamdbConfig,
    private readonly metrics: Metrics,
  ) {}

  async upsert<C extends ArchiveCollection>(
    collection: C,
    documents: ArchiveDocuments[C],
    ifAbsent: boolean,
  ): Promise<UpsertRejection[]> {
    if (documents.length === 0) return [];
    const response = await this.metrics.time("dreamdb", `upsert ${collection}`, () =>
      this.#post<UpsertResponse>(`${collection}/sync/upsert`, {
        documents,
        ...(ifAbsent ? { if_absent: true } : {}),
      }),
    );
    return response.results.flatMap((result) =>
      result.outcome === "rejected" && !(ifAbsent && result.reason === "exists")
        ? [{ id: result.id, reason: result.reason ?? "unknown", error: result.error ?? null }]
        : [],
    );
  }

  async countsBy(
    collection: ArchiveCollection,
    field: string,
    keys: number[],
  ): Promise<{ exact: boolean; counts: Map<number, number> }> {
    const counts = new Map<number, number>();
    let exact = true;
    for (let start = 0; start < keys.length; start += maxBuckets) {
      const chunk = keys.slice(start, start + maxBuckets);
      const response = await this.#post<TermsResponse>(`${collection}/aggregate`, {
        filter: { terms: { field, values: chunk } },
        aggs: { counts: { terms: { field, size: chunk.length } } },
      });
      exact &&= response.exact;
      for (const bucket of response.aggregations.counts.buckets)
        counts.set(bucket.key, bucket.doc_count);
    }
    return { exact, counts };
  }

  async countWithout(
    collection: ArchiveCollection,
    field: string,
  ): Promise<{ exact: boolean; count: number }> {
    const response = await this.#post<{ exact: boolean; doc_count: number }>(
      `${collection}/aggregate`,
      { filter: { not: { exists: { field } } }, aggs: {} },
    );
    return { exact: response.exact, count: response.doc_count };
  }

  async #post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.config.syncUrl}/api/collections/${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.config.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok)
      throw new Error(`dreamdb ${path} ${response.status}: ${await response.text()}`);
    return (await response.json()) as T;
  }
}

export async function writeArchive(
  store: ArchiveStore,
  batch: ArchiveBatch,
  ifAbsent: boolean,
): Promise<UpsertRejection[]> {
  const rejected = await Promise.all([
    store.upsert("events", batch.events, true),
    store.upsert("chats", batch.chats, ifAbsent),
    store.upsert("users", batch.users, ifAbsent),
    store
      .upsert("messages", batch.messages, ifAbsent)
      .then(async (rejected) => [
        ...rejected,
        ...(await store.upsert("messages", batch.deleted, ifAbsent)),
      ]),
  ]);
  return rejected.flat();
}
