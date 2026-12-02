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

const mappingDirectory = join(import.meta.dir, "../../deploy/dreamdb");

export const fakeDreamdbKey = "fake-dreamdb-write-key";

function mismatch(spec: FieldSpec, value: unknown, path: string): string | null {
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
        const problem = spec.items && mismatch(spec.items, item, `${path}[${index}]`);
        if (problem) return problem;
      }
      return null;
    case "object":
      return typeof value === "object" && !Array.isArray(value)
        ? fieldsMismatch(spec.fields ?? {}, value as Document, `${path}.`)
        : `${path} must be an object`;
  }
}

function fieldsMismatch(fields: Record<string, FieldSpec>, value: Document, prefix: string) {
  for (const [name, item] of Object.entries(value)) {
    const spec = fields[name];
    if (spec === undefined) return `${prefix}${name} is not in the mapping`;
    const problem = mismatch(spec, item, `${prefix}${name}`);
    if (problem) return problem;
  }
  return null;
}

export class FakeDreamdb {
  readonly collections = new Map<string, Map<string, Document>>();
  readonly #mappings = new Map<string, Mapping>();
  readonly #server: ReturnType<typeof Bun.serve>;
  failures = 0;
  requests = 0;

  constructor() {
    for (const file of readdirSync(mappingDirectory).filter((name) =>
      name.endsWith(".mapping.json"),
    )) {
      const name = file.replace(".mapping.json", "");
      this.#mappings.set(name, JSON.parse(readFileSync(join(mappingDirectory, file), "utf8")));
      this.collections.set(name, new Map());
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
    const documents = this.collections.get(collection);
    if (documents === undefined) throw new Error(`no collection ${collection}`);
    return documents;
  }

  async #handle(request: Request): Promise<Response> {
    this.requests += 1;
    if (request.headers.get("authorization") !== `Bearer ${fakeDreamdbKey}`)
      return Response.json({ error: { code: "INVALID_KEY" } }, { status: 401 });
    if (this.failures > 0) {
      this.failures -= 1;
      return Response.json({ error: { code: "INTERNAL" } }, { status: 500 });
    }
    const match = new URL(request.url).pathname.match(
      /^\/api\/collections\/(\w+)\/(sync\/upsert|aggregate)$/,
    );
    const mapping = match?.[1] === undefined ? undefined : this.#mappings.get(match[1]);
    if (match?.[1] === undefined || mapping === undefined)
      return Response.json({ error: { code: "COLLECTION_NOT_FOUND" } }, { status: 404 });
    const body = (await request.json()) as Record<string, unknown>;
    const documents = this.documents(match[1]);
    if (match[2] === "aggregate") return this.#aggregate(documents, body);
    const unknown = Object.keys(body).filter((key) => key !== "documents" && key !== "if_absent");
    if (unknown.length > 0)
      return Response.json(
        { error: { code: "INVALID_BODY", message: unknown.join() } },
        { status: 400 },
      );
    const seen = new Set<unknown>();
    const results = (body.documents as Document[]).map((document): UpsertResult => {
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
      documents.set(id, { ...existing, ...document });
      return { id, outcome: existing ? "replaced" : "inserted" };
    });
    return Response.json({ revision: this.requests, results });
  }

  #aggregate(documents: Map<string, Document>, body: Record<string, unknown>): Response {
    const terms = (body.aggs as { counts: { terms: { field: string } } }).counts.terms;
    const counts = new Map<unknown, number>();
    for (const document of documents.values())
      counts.set(document[terms.field], (counts.get(document[terms.field]) ?? 0) + 1);
    return Response.json({
      revision: this.requests,
      exact: true,
      doc_count: documents.size,
      aggregations: {
        counts: {
          buckets: [...counts].map(([key, count]) => ({ key, doc_count: count })),
        },
      },
    });
  }
}
