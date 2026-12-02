import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type FieldSpec = {
  type: "string" | "long" | "integer" | "date" | "bool" | "double" | "object" | "array";
  fields?: Record<string, FieldSpec>;
  items?: FieldSpec;
};

type Mapping = { id: string; fields: Record<string, FieldSpec> };

type Document = Record<string, unknown>;

type UpsertResult = { id: unknown; outcome: string; reason?: string; error?: string };

type Filter = { not: Filter } | { exists: { field: string } };

function matches(document: Document, filter: Filter): boolean {
  return "not" in filter
    ? !matches(document, filter.not)
    : document[filter.exists.field] !== undefined;
}

const mappingDirectory = join(import.meta.dir, "../../deploy/dreamdb");

export const fakeDreamdbWriteKey = "fake-dreamdb-write-key";
export const fakeDreamdbReadKey = "fake-dreamdb-read-key";

function mismatch(spec: FieldSpec, value: unknown, path: string, element: boolean): string | null {
  if (value === null) return null;
  switch (spec.type) {
    case "string":
      return typeof value === "string" ? null : `${path} must be a string`;
    case "bool":
      return typeof value === "boolean" ? null : `${path} must be a bool`;
    case "double":
      return typeof value === "number" ? null : `${path} must be a number`;
    case "long":
    case "integer":
    case "date":
      return Number.isSafeInteger(value) ? null : `${path} must be an integer`;
    case "array":
      if (!Array.isArray(value)) return `${path} must be an array`;
      for (const [index, item] of value.entries()) {
        const problem = spec.items && mismatch(spec.items, item, `${path}[${index}]`, true);
        if (problem) return problem;
      }
      return null;
    case "object":
      if (!element) return `${path} is an object outside an array, which upsert rejects`;
      return typeof value === "object" && !Array.isArray(value)
        ? fieldsMismatch(spec.fields ?? {}, value as Document, `${path}.`)
        : `${path} must be an object`;
  }
}

function fieldsMismatch(fields: Record<string, FieldSpec>, value: Document, prefix: string) {
  for (const [name, item] of Object.entries(value)) {
    const spec = fields[name];
    if (spec === undefined) return `${prefix}${name} is not in the mapping`;
    const problem = mismatch(spec, item, `${prefix}${name}`, false);
    if (problem) return problem;
  }
  return null;
}

function merged(existing: Document | undefined, document: Document): Document {
  return Object.fromEntries(
    Object.entries({ ...existing, ...document }).filter(([, value]) => value !== null),
  );
}

export class FakeDreamdb {
  readonly #collections = new Map<string, Map<string, Document>>();
  readonly #mappings = new Map<string, Mapping>();
  readonly #server: ReturnType<typeof Bun.serve>;
  readonly upserts: Array<{ collection: string; ids: string[]; ifAbsent: boolean }> = [];
  readonly failuresAfterWrite = new Map<string, number>();
  failures = 0;
  latencyMs = 0;

  constructor() {
    for (const file of readdirSync(mappingDirectory).filter((name) =>
      name.endsWith(".mapping.json"),
    )) {
      const mapping: Mapping = JSON.parse(readFileSync(join(mappingDirectory, file), "utf8"));
      for (const [name, spec] of Object.entries(mapping.fields))
        if (spec.type === "object") throw new Error(`${file}: ${name} is a top-level object`);
      this.#mappings.set(file.replace(".mapping.json", ""), mapping);
    }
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
    this.#server.stop(true);
  }

  documents(collection: string): Map<string, Document> {
    const documents = this.#collections.get(collection);
    if (documents === undefined) throw new Error(`no collection ${collection}`);
    return documents;
  }

  create(collection: string, source: string): void {
    const mapping = this.#mappings.get(collection);
    if (mapping === undefined) throw new Error(`no mapping for ${collection}`);
    const documents = new Map<string, Document>();
    for (const line of readFileSync(join(source, "posts.jsonl"), "utf8").split("\n")) {
      if (line === "") continue;
      const { [mapping.id]: id, ...values } = JSON.parse(line) as Document;
      const problem = fieldsMismatch(mapping.fields, values, "");
      if (typeof id !== "string" || documents.has(id) || problem)
        throw new Error(`${collection} source row ${line} is invalid: ${problem}`);
      documents.set(id, merged(undefined, { [mapping.id]: id, ...values }));
    }
    if (documents.size === 0) throw new Error(`${collection} cannot be created empty`);
    this.#collections.set(collection, documents);
  }

  withCollections(): this {
    for (const collection of this.#mappings.keys()) this.#collections.set(collection, new Map());
    return this;
  }

  async #handle(request: Request): Promise<Response> {
    const match = new URL(request.url).pathname.match(
      /^\/api\/collections\/(\w+)\/(sync\/upsert|aggregate)$/,
    );
    const [, collection, operation] = match ?? [];
    const key = operation === "aggregate" ? fakeDreamdbReadKey : fakeDreamdbWriteKey;
    if (request.headers.get("authorization") !== `Bearer ${key}`)
      return Response.json({ error: { code: "ACTION_FORBIDDEN" } }, { status: 403 });
    await Bun.sleep(this.latencyMs);
    if (this.failures > 0) {
      this.failures -= 1;
      return Response.json({ error: { code: "INTERNAL" } }, { status: 500 });
    }
    const mapping = collection === undefined ? undefined : this.#mappings.get(collection);
    const documents = collection === undefined ? undefined : this.#collections.get(collection);
    if (collection === undefined || mapping === undefined || documents === undefined)
      return Response.json({ error: { code: "COLLECTION_NOT_FOUND" } }, { status: 404 });
    const body = (await request.json()) as Record<string, unknown>;
    if (operation === "aggregate") return this.#aggregate(documents, body);
    const unknown = Object.keys(body).filter(
      (name) => name !== "documents" && name !== "if_absent",
    );
    if (unknown.length > 0)
      return Response.json(
        { error: { code: "INVALID_BODY", message: unknown.join() } },
        { status: 400 },
      );
    const upserted = body.documents as Document[];
    this.upserts.push({
      collection,
      ids: upserted.map((document) => String(document[mapping.id])),
      ifAbsent: body.if_absent === true,
    });
    const seen = new Set<unknown>();
    const results = upserted.map((document): UpsertResult => {
      const id = document[mapping.id];
      if (typeof id !== "string")
        return { id: null, outcome: "rejected", reason: "document", error: "not a string id" };
      if (seen.has(id)) return { id, outcome: "rejected", reason: "repeated" };
      seen.add(id);
      const { [mapping.id]: _, ...values } = document;
      const problem = fieldsMismatch(mapping.fields, values, "");
      if (problem) return { id, outcome: "rejected", reason: "field", error: problem };
      const existing = documents.get(id);
      if (existing && body.if_absent === true) return { id, outcome: "rejected", reason: "exists" };
      documents.set(id, merged(existing, document));
      return { id, outcome: existing ? "replaced" : "inserted" };
    });
    const failuresAfterWrite = this.failuresAfterWrite.get(collection) ?? 0;
    if (failuresAfterWrite > 0) {
      this.failuresAfterWrite.set(collection, failuresAfterWrite - 1);
      return Response.json({ error: { code: "INTERNAL" } }, { status: 500 });
    }
    return Response.json({ revision: this.upserts.length, results });
  }

  #aggregate(documents: Map<string, Document>, body: Record<string, unknown>): Response {
    const { filter, aggs } = body as {
      filter?: Filter;
      aggs: Record<string, { terms: { field: string } }>;
    };
    const matched = [...documents.values()].filter(
      (document) => filter === undefined || matches(document, filter),
    );
    const aggregations = Object.fromEntries(
      Object.entries(aggs).map(([name, { terms }]) => {
        const counts = new Map<unknown, number>();
        for (const document of matched)
          counts.set(document[terms.field], (counts.get(document[terms.field]) ?? 0) + 1);
        return [name, { buckets: [...counts].map(([key, count]) => ({ key, doc_count: count })) }];
      }),
    );
    return Response.json({
      revision: this.upserts.length,
      exact: true,
      doc_count: matched.length,
      aggregations,
    });
  }
}
