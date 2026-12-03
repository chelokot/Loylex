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

type Filter =
  | { and: Filter[] }
  | { or: Filter[] }
  | { not: Filter }
  | { exists: { field: string } }
  | { terms: { field: string; values: unknown[] } }
  | { range: { field: string; min?: number; max?: number } }
  | { text: { field: string; query: string; match?: string } };

type SortKey = { field: string; direction: "asc" | "desc" };

type Page = { filter?: Filter; sort?: SortKey[]; offset?: number; limit: number };

type Query = Page & { columns?: string[] };

type ReadEndpoint = "search" | "query" | "aggregate" | "documents";

const readBodies: Record<
  ReadEndpoint,
  { required: string[]; optional: string[]; unimplemented: string[] }
> = {
  search: {
    required: ["filter"],
    optional: ["sort", "offset", "limit", "revision", "risk"],
    unimplemented: [
      "embedding",
      "kind",
      "vector",
      "similarity",
      "recall",
      "aggs",
      "columns",
      "ranking",
      "after",
      "cursor",
      "include_documents",
      "lookups",
    ],
  },
  query: {
    required: ["limit"],
    optional: ["revision", "filter", "sort", "offset", "columns"],
    unimplemented: ["keep_alive_ms", "format"],
  },
  aggregate: { required: ["aggs"], optional: ["revision", "filter"], unimplemented: [] },
  documents: { required: ["ids"], optional: ["revision"], unimplemented: [] },
};

const riskFields: Record<string, (value: unknown) => boolean> = {
  confidence: (value) => typeof value === "number" && value > 0 && value < 1,
  aggregate_rel_error: (value) => typeof value === "number" && value >= 0 && value <= 1,
  retrieval_recall: (value) => typeof value === "number" && value > 0 && value <= 1,
  budget_cpu_ms: (value) => value === null || (typeof value === "number" && value > 0),
  include_sketch: (value) => typeof value === "boolean",
};

function isReadEndpoint(operation: string): operation is ReadEndpoint {
  return operation in readBodies;
}

function isFilter(node: unknown): node is Filter {
  if (typeof node !== "object" || node === null) return false;
  const [atom, value, ...rest] = Object.entries(node).flat();
  if (rest.length > 0) return false;
  if (atom === "and" || atom === "or") return Array.isArray(value) && value.every(isFilter);
  if (atom === "not") return isFilter(value);
  if (typeof value !== "object" || value === null) return false;
  const operand = value as Record<string, unknown>;
  if (typeof operand.field !== "string") return false;
  if (atom === "terms") return Array.isArray(operand.values);
  if (atom === "text") return typeof operand.query === "string";
  return atom === "exists" || atom === "range";
}

const termSets = new WeakMap<object, Set<unknown>>();

function matches(document: Document, filter: Filter): boolean {
  if ("and" in filter) return filter.and.every((node) => matches(document, node));
  if ("or" in filter) return filter.or.some((node) => matches(document, node));
  if ("not" in filter) return !matches(document, filter.not);
  if ("exists" in filter) return document[filter.exists.field] !== undefined;
  if ("terms" in filter) {
    const values = termSets.get(filter.terms) ?? new Set(filter.terms.values);
    termSets.set(filter.terms, values);
    return values.has(document[filter.terms.field]);
  }
  if ("text" in filter) {
    const text = String(document[filter.text.field] ?? "").toLowerCase();
    const query = filter.text.query.toLowerCase();
    const operands = filter.text.match ? [query] : (query.match(/"[^"]*"|[^\s"]+/g) ?? []);
    return operands.every((operand) => text.includes(operand.replaceAll('"', "")));
  }
  const { field, min = -Infinity, max = Infinity } = filter.range;
  const value = document[field];
  return typeof value === "number" && value >= min && value <= max;
}

function hasText(filter: Filter): boolean {
  if ("and" in filter) return filter.and.some(hasText);
  if ("or" in filter) return filter.or.some(hasText);
  if ("not" in filter) return hasText(filter.not);
  return "text" in filter;
}

function refusal(code: string, message: string, status = 400): Response {
  return Response.json({ error: { code, message } }, { status });
}

function readRefusal(
  endpoint: ReadEndpoint,
  body: Record<string, unknown>,
  revision: number,
): Response | null {
  const { required, optional, unimplemented } = readBodies[endpoint];
  const names = Object.keys(body);
  const unknown = names.filter(
    (name) => ![...required, ...optional, ...unimplemented].includes(name),
  );
  if (unknown.length > 0) return refusal("INVALID_BODY", `unknown field ${unknown.join()}`);
  const missing = required.filter((name) => body[name] === undefined || body[name] === null);
  if (missing.length > 0) return refusal("INVALID_BODY", `missing field ${missing.join()}`);
  const unfaked = names.filter((name) => unimplemented.includes(name));
  if (unfaked.length > 0) return refusal("NOT_IMPLEMENTED_BY_FAKE", unfaked.join(), 501);
  if (body.filter !== undefined && !isFilter(body.filter))
    return refusal("NOT_IMPLEMENTED_BY_FAKE", `filter ${JSON.stringify(body.filter)}`, 501);
  if (body.revision !== undefined && body.revision !== revision)
    return refusal("REVISION_NOT_HELD", String(body.revision), endpoint === "search" ? 410 : 503);
  const { risk } = body;
  if (risk === undefined || risk === null) return null;
  if (typeof risk !== "object" || Array.isArray(risk))
    return refusal("INVALID_BODY", "risk must be a contract object or null");
  const invalid = Object.entries(risk).filter(
    ([name, value]) => !(name in riskFields) || !riskFields[name]?.(value),
  );
  return invalid.length > 0
    ? refusal("INVALID_REQUEST", `invalid risk ${invalid.map(([name]) => name).join()}`)
    : null;
}

function matching(
  documents: Map<string, Document>,
  { filter, sort = [] }: Pick<Page, "filter" | "sort">,
): Document[] {
  const hits = [...documents.values()].filter(
    (document) => filter === undefined || matches(document, filter),
  );
  for (const key of sort.filter(({ field }) => !field.startsWith("_")).reverse())
    hits.sort(
      (left, right) =>
        ((left[key.field] as number) - (right[key.field] as number)) *
        (key.direction === "asc" ? 1 : -1),
    );
  return hits;
}

const mappingDirectory = join(import.meta.dir, "../../deploy/dreamdb");

export const fakeDreamdbWriteKey = "fake-dreamdb-write-key";
export const fakeDreamdbReadKey = "fake-dreamdb-read-key";

function mismatch(
  spec: FieldSpec,
  value: unknown,
  path: string,
  element: boolean,
  unmapped: Set<string>,
): string | null {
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
        const problem =
          spec.items && mismatch(spec.items, item, `${path}[${index}]`, true, unmapped);
        if (problem) return problem;
      }
      return null;
    case "object":
      if (!element) return `${path} is an object outside an array, which upsert rejects`;
      return typeof value === "object" && !Array.isArray(value)
        ? fieldsMismatch(spec.fields ?? {}, value as Document, `${path}.`, unmapped)
        : `${path} must be an object`;
  }
}

function fieldsMismatch(
  fields: Record<string, FieldSpec>,
  value: Document,
  prefix: string,
  unmapped: Set<string>,
) {
  for (const [name, item] of Object.entries(value)) {
    const spec = fields[name];
    if (spec === undefined) unmapped.add(`${prefix}${name}`);
    const problem = spec && mismatch(spec, item, `${prefix}${name}`, false, unmapped);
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
  readonly requests: Array<{ path: string; body: unknown }> = [];
  readonly failuresAfterWrite = new Map<string, number>();
  readonly rejections = new Map<string, number>();
  readonly #unmapped = new Set<string>();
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
    if (this.#unmapped.size > 0)
      throw new Error(`dreamdb would drop unmapped fields ${[...this.#unmapped].join()}`);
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
      const problem = fieldsMismatch(mapping.fields, values, "", this.#unmapped);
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
    const { pathname } = new URL(request.url);
    const match = pathname.match(
      /^\/api\/collections\/(\w+)\/(sync\/upsert|search|aggregate|query|documents)$/,
    );
    const [, collection, operation] = match ?? [];
    const key = operation === "sync/upsert" ? fakeDreamdbWriteKey : fakeDreamdbReadKey;
    const presented = request.headers.get("authorization");
    if (![fakeDreamdbWriteKey, fakeDreamdbReadKey].some((known) => presented === `Bearer ${known}`))
      return refusal("INVALID_KEY", "unknown key", 401);
    if (presented !== `Bearer ${key}`) return refusal("ACTION_FORBIDDEN", "wrong scope", 403);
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
    this.requests.push({ path: pathname, body });
    if (operation !== undefined && isReadEndpoint(operation)) {
      const refused = readRefusal(operation, body, this.upserts.length);
      if (refused) return refused;
    }
    if (operation === "search") return this.#search(mapping, documents, body as Page);
    if (operation === "aggregate") return this.#aggregate(documents, body);
    if (operation === "query") return this.#query(mapping, documents, body);
    if (operation === "documents") return this.#documents(documents, body);
    const unknown = Object.keys(body).filter(
      (name) => name !== "documents" && name !== "if_absent",
    );
    if (unknown.length > 0) return refusal("INVALID_BODY", unknown.join());
    const upserted = body.documents as Document[];
    this.upserts.push({
      collection,
      ids: upserted.map((document) => String(document[mapping.id])),
      ifAbsent: body.if_absent === true,
    });
    const rejecting = this.rejections.get(collection) ?? 0;
    if (rejecting > 0) this.rejections.set(collection, rejecting - 1);
    const seen = new Set<unknown>();
    const removedWhereMissing = Object.fromEntries(
      upserted.flatMap((document) => Object.keys(document)).map((field) => [field, null]),
    );
    const results = upserted.map((document): UpsertResult => {
      const id = document[mapping.id];
      if (typeof id !== "string")
        return { id: null, outcome: "rejected", reason: "document", error: "not a string id" };
      if (seen.has(id)) return { id, outcome: "rejected", reason: "repeated" };
      seen.add(id);
      const { [mapping.id]: _, ...values } = document;
      const problem =
        fieldsMismatch(mapping.fields, values, "", this.#unmapped) ??
        (rejecting > 0 ? "rejected by the test" : null);
      if (problem) return { id, outcome: "rejected", reason: "document", error: problem };
      const existing = documents.get(id);
      if (existing && body.if_absent === true) return { id, outcome: "rejected", reason: "exists" };
      documents.set(id, merged(existing, { ...removedWhereMissing, ...document }));
      return { id, outcome: existing ? "replaced" : "inserted" };
    });
    const failuresAfterWrite = this.failuresAfterWrite.get(collection) ?? 0;
    if (failuresAfterWrite > 0) {
      this.failuresAfterWrite.set(collection, failuresAfterWrite - 1);
      return Response.json({ error: { code: "INTERNAL" } }, { status: 500 });
    }
    return Response.json({ revision: this.upserts.length, results });
  }

  #search(mapping: Mapping, documents: Map<string, Document>, body: Page): Response {
    const { offset = 0, limit = 48 } = body;
    if (!Number.isSafeInteger(limit) || limit > 100)
      return refusal("INVALID_REQUEST", "a request holds at most 100 posts");
    const ranked = body.sort?.some(({ field }) => field === "_relevance");
    if (ranked && !(body.filter && hasText(body.filter)))
      return refusal("INVALID_REQUEST", "`_relevance` ranks text filters, and the filter has none");
    const hits = matching(documents, body);
    return Response.json({
      revision: this.upserts.length,
      total: hits.length,
      offset,
      hits: hits.slice(offset, offset + limit).map((document) => ({ id: document[mapping.id] })),
    });
  }

  #query(mapping: Mapping, documents: Map<string, Document>, body: Record<string, unknown>) {
    if (!Number.isSafeInteger(body.limit)) return refusal("INVALID_BODY", "limit is an integer");
    const query = body as Query;
    const { sort = [], columns = [], offset = 0, limit } = query;
    if (sort.length > 1) return refusal("TOO_MANY_SORT_KEYS", "a query takes one sort key");
    const unmapped = columns.filter((column) =>
      [undefined, "array"].includes(mapping.fields[column]?.type),
    );
    if (unmapped.length > 0) return refusal("UNKNOWN_FIELD", unmapped.join());
    const hits = matching(documents, query);
    return Response.json({
      revision: this.upserts.length,
      total: hits.length,
      hits: hits.slice(offset, offset + limit).map((document) => ({
        id: document[mapping.id],
        values: Object.fromEntries(
          columns.map((column) => [column, String(document[column] ?? "")]),
        ),
      })),
    });
  }

  #documents(documents: Map<string, Document>, body: Record<string, unknown>): Response {
    const { ids } = body as { ids: string[] };
    if (!Array.isArray(ids)) return refusal("INVALID_BODY", "ids is a list");
    return Response.json({
      revision: this.upserts.length,
      documents: ids.flatMap((id) => documents.get(id) ?? []),
      missing: ids.filter((id) => !documents.has(id)),
    });
  }

  #aggregate(documents: Map<string, Document>, body: Record<string, unknown>): Response {
    const request = body as Pick<Page, "filter"> & {
      aggs: Record<string, { terms: { field: string; size?: number } }>;
    };
    const aggs = Object.entries(request.aggs);
    const invalid = aggs.find(([, { terms }]) => !((terms.size ?? 10) <= 65_536));
    if (invalid)
      return refusal("INVALID_BUCKET_COUNT", `${invalid[0]} asks for over 65536 buckets`);
    const matched = matching(documents, request);
    const aggregations = Object.fromEntries(
      aggs.map(([name, { terms }]) => {
        const counts = new Map<unknown, number>();
        for (const value of matched.map((document) => document[terms.field]))
          if (value !== undefined) counts.set(value, (counts.get(value) ?? 0) + 1);
        const buckets = [...counts]
          .map(([key, count]) => ({ key, doc_count: count }))
          .sort((left, right) => right.doc_count - left.doc_count);
        const kept = buckets.slice(0, terms.size ?? 10);
        const other = buckets.slice(kept.length).reduce((sum, { doc_count }) => sum + doc_count, 0);
        return [name, { buckets: kept, sum_other_doc_count: other }];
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
