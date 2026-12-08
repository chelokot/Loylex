import { basename } from "../shell-syntax.ts";
import { listed } from "./arguments.ts";
import { type Candidate, candidate, inspection } from "./weights.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const endpointVerbs: Record<string, string> = {
  search: "Searched archive",
  query: "Queried archive",
  aggregate: "Aggregated archive",
  documents: "Read archive",
};

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsed(body: string): Json | undefined {
  try {
    return JSON.parse(body) as Json;
  } catch {
    return undefined;
  }
}

function scalar(value: Json | undefined): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function bound(field: string, min: Json | undefined, max: Json | undefined): string {
  if (min === undefined) return `${field}≤${scalar(max)}`;
  if (max === undefined) return `${field}≥${scalar(min)}`;
  return `${scalar(min)}≤${field}≤${scalar(max)}`;
}

function filterSummary(filter: Json | undefined): string {
  if (!isObject(filter)) return scalar(filter);
  return Object.entries(filter)
    .map(([kind, body]) => {
      if (Array.isArray(body) && (kind === "and" || kind === "or")) {
        const parts = body.map(filterSummary);
        return kind === "and" ? parts.join(" ") : `(${parts.join(" or ")})`;
      }
      if (kind === "not") return `not ${filterSummary(body)}`;
      if (!isObject(body)) return kind;
      const field = scalar(body.field);
      switch (kind) {
        case "text":
          return `${field}~"${scalar(body.query)}"`;
        case "terms":
          return `${field}=${Array.isArray(body.values) ? body.values.map(scalar).join(",") : ""}`;
        case "range":
          return bound(field, body.min, body.max);
        case "exists":
          return `has ${field}`;
        default:
          return kind;
      }
    })
    .join(" ");
}

function requestSummary(request: Json | undefined): string | null {
  if (!isObject(request)) return null;
  if (Array.isArray(request.ids)) return listed(request.ids.map(scalar));
  return request.filter === undefined ? null : filterSummary(request.filter);
}

export function archiveQueryActivity(
  collection: string | undefined,
  endpoint: string | undefined,
  body: string | undefined,
): Candidate {
  const verb = endpointVerbs[endpoint ?? ""] ?? "Queried archive";
  const request = body?.startsWith("@")
    ? basename(body.slice(1))
    : body === undefined
      ? null
      : requestSummary(parsed(body));
  const detail = [collection, request].filter((part) => part).join(" ");
  return candidate(verb, detail || null, inspection);
}
