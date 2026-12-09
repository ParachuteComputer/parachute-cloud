import { getNoteByTitle } from "@openparachute/core/src/notes.js";
import { resolveVisibleNote } from "@openparachute/core/src/mcp.js";
/**
 * Pure query-param / body parsing for the REST surface — ported verbatim from
 * parachute-vault/src/routes.ts (the wire contract lives in the parser, so we
 * transcribe it rather than reinvent it; the conformance suite pins any drift).
 * Everything here is a pure URL→object function with no runtime-specific deps,
 * so it is identical to the bun vault.
 */
import type { Store, Note, QueryOpts, AggregateSpec } from "@openparachute/core/src/types.js";
import {
  TAG_EXPAND_MODES,
  type TagExpandMode,
} from "@openparachute/core/src/tag-hierarchy.js";
import {
  parseContentRange,
  contentRangeRequiresContent,
  type ContentRange,
} from "@openparachute/core/src/content-range.js";
import {
  DEFAULT_EXPAND_DEPTH,
  MAX_EXPAND_DEPTH,
  type ExpandContext,
  type ExpandMode,
} from "@openparachute/core/src/expand.js";
import type { QueryWarning } from "@openparachute/core/src/query-warnings.js";
import { type TagScopeCtx, NO_TAG_SCOPE, buildNoteVisibility } from "./tag-scope.js";

export { type TagScopeCtx, NO_TAG_SCOPE } from "./tag-scope.js";

/**
 * Write-attribution context (vault#298) — the principal (`actor`) and interface
 * (`via`) threaded from the authenticated request into store writes.
 */
export type WriteCtx = {
  actor: string | null;
  via: string | null;
  bypassStrict?: boolean;
  /** T-476: only an admin key adds or changes a skill, and never a member (core skills.ts mayWriteSkills); the box's routing.ts sets it the same way. */
  maySkills?: boolean;
  /** T-476: the caller is a member of this vault, which another account owns: it may not shape it (core type-write.ts). */
  member?: boolean;
};

export const NO_WRITE_CTX: WriteCtx = { actor: null, via: null };

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

/**
 * `json(...)` plus the `X-Parachute-Warnings` response header (ported from
 * routes.ts:jsonWithWarnings, vault#550/contracts-brief C1.3) —
 * `encodeURIComponent(JSON.stringify(warnings))`, set only when `warnings` is
 * non-empty. Percent-encoded for the same reason bun's does: HTTP header
 * VALUES are Latin1/ASCII-only, while a warning `message` may not be 7-bit
 * clean. Decode with `decodeURIComponent` then `JSON.parse`. Callers that want
 * warnings INLINE in an envelope body should also spread them in before
 * calling this (mirrors the bun cursor-envelope call sites).
 */
export function jsonWithWarnings(data: unknown, warnings: QueryWarning[], status = 200): Response {
  const res = json(data, status);
  if (warnings.length > 0) {
    res.headers.set("X-Parachute-Warnings", encodeURIComponent(JSON.stringify(warnings)));
  }
  return res;
}

/**
 * REST-only `removed_param` warning (vault#550) — the flat `date_field` /
 * `date_from` / `date_to` query-string params were removed at 0.6.4
 * (vault#288) and have been silently ignored ever since (routes.ts:633-ish
 * comment). A request that passes any of them now gets a warning naming
 * the ignored param and the bracket-style replacement, instead of quietly
 * coming back unfiltered. One warning per param present (a caller passing
 * all three gets three entries — precise, not lossy-summarized).
 */
export function collectRemovedParamWarnings(url: URL): QueryWarning[] {
  const REMOVED_DATE_PARAMS = ["date_field", "date_from", "date_to"] as const;
  const warnings: QueryWarning[] = [];
  for (const param of REMOVED_DATE_PARAMS) {
    if (url.searchParams.has(param)) {
      warnings.push({
        code: "removed_param",
        message: `\`${param}\` was removed in 0.6.4 (vault#288) and is silently ignored — use bracket-style date filters instead: \`meta[created_at][gte]=…\` / \`meta[created_at][lt]=…\` (or \`meta[updated_at][...]\`).`,
        param,
      });
    }
  }
  return warnings;
}

/**
 * Warnings ride inline and in the header, matching bun.
 * Cursor-mode response. Keeps the bun body shape (`{ notes, next_cursor }` — so
 * REST clients work unchanged) AND mirrors the watermark into an `X-Next-Cursor`
 * header (design §5 discriminator list). The header is present only when the
 * watermark is non-null. `X-Next-Cursor` is a CLOUD-ONLY additive convenience —
 * bun never emits it (the body's `next_cursor` is the cross-door contract,
 * contracts-brief item 3/C1.3) — kept for existing header-reading clients.
 */
export function cursorJson(notes: unknown[], nextCursor: string | null, warnings: QueryWarning[] = []): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (nextCursor !== null) headers["X-Next-Cursor"] = nextCursor;
  if (warnings.length > 0) headers["X-Parachute-Warnings"] = encodeURIComponent(JSON.stringify(warnings));
  return new Response(JSON.stringify({ notes, next_cursor: nextCursor, ...(warnings.length > 0 ? { warnings } : {}) }), { status: 200, headers });
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export function parseBool(val: string | null, defaultVal: boolean): boolean {
  if (val === null) return defaultVal;
  return val === "true" || val === "1";
}

export function parseBoolOrUndef(val: string | null): boolean | undefined {
  if (val === null) return undefined;
  if (val === "true" || val === "1") return true;
  if (val === "false" || val === "0") return false;
  return undefined;
}

export function parseQuery(url: URL, key: string): string | null {
  return url.searchParams.get(key);
}

export function parseLinkCountDirection(url: URL): "both" | "outbound" | "inbound" {
  const v = url.searchParams.get("link_count_direction");
  if (v === "outbound" || v === "inbound") return v;
  return "both";
}

export function parseQueryList(url: URL, key: string): string[] | undefined {
  const all = url.searchParams.getAll(key);
  if (all.length === 0) return undefined;
  // Flatten comma-lists inside each param.
  const flat = all.flatMap((v) => v.split(",")).filter((s) => s.length > 0);
  return flat.length > 0 ? flat : undefined;
}

export function parseContentRangeQuery(
  url: URL,
  includeContent: boolean,
): { range: ContentRange | null; error?: Response } {
  try {
    const range = parseContentRange(
      parseQuery(url, "content_offset") ?? undefined,
      parseQuery(url, "content_length") ?? undefined,
    );
    if (range && !includeContent) throw contentRangeRequiresContent();
    return { range };
  } catch (e: any) {
    if (e && e.name === "QueryError") {
      return {
        range: null,
        error: json(
          { error: e.message, code: e.code ?? "INVALID_QUERY", error_type: e.error_type ?? "invalid_query" },
          400,
        ),
      };
    }
    throw e;
  }
}

export function parseExtensionFilter(url: URL): string | string[] | undefined {
  const all = url.searchParams.getAll("extension");
  if (all.length === 0) return undefined;
  const flat = all.flatMap((v) => v.split(",")).map((s) => s.trim()).filter((s) => s.length > 0);
  if (flat.length === 0) return undefined;
  if (flat.length === 1) return flat[0]!;
  return flat;
}

export function parseInt10(val: string | null): number | undefined {
  if (!val) return undefined;
  const n = parseInt(val, 10);
  return isNaN(n) ? undefined : n;
}

/**
 * Bracket-style metadata filters (`?meta[field][op]=value`). Ported from
 * routes.ts:parseMetaBrackets.
 */
export function parseMetaBrackets(url: URL): {
  metadata?: Record<string, unknown>;
  dateFilter?: { field: string; from?: string; to?: string };
  error?: Response;
} {
  const REAL_DATE_COLUMNS = new Set(["created_at", "updated_at"]);
  const ARRAY_OPS = new Set(["in", "not_in"]);
  const META_RE = /^meta\[([^\]]+)\](?:\[([^\]]+)\](\[\])?)?$/;

  const metadata: Record<string, unknown> = {};
  const shorthandFields = new Set<string>();
  const opBucketsByField = new Map<string, Map<string, string[]>>();
  const opObjectByField = new Map<string, Record<string, unknown>>();

  let dateField: "created_at" | "updated_at" | null = null;
  let dateFrom: string | undefined;
  let dateTo: string | undefined;

  function rejectMixedForms(field: string): Response {
    return json(
      {
        error: `bracket-meta filter: cannot mix shorthand and operator forms for the same field — \`meta[${field}]=…\` and \`meta[${field}][<op>]=…\` are mutually exclusive in one request. Pick one form.`,
        code: "INVALID_QUERY",
        error_type: "invalid_query",
        field,
        hint: `pick either \`meta[${field}]=value\` or \`meta[${field}][<op>]=value\`, not both`,
      },
      400,
    );
  }

  function getOpObject(field: string): Record<string, unknown> {
    let bucket = opObjectByField.get(field);
    if (!bucket) {
      bucket = {};
      opObjectByField.set(field, bucket);
    }
    return bucket;
  }

  for (const [key, value] of url.searchParams.entries()) {
    const m = META_RE.exec(key);
    if (!m) continue;
    const field = m[1]!;
    const op = m[2];
    const isArray = m[3] === "[]";

    if (REAL_DATE_COLUMNS.has(field)) {
      if (!op) {
        return {
          error: json(
            {
              error: `bracket-date filter on \`${field}\` requires an operator: meta[${field}][gte]=… (lower bound) or meta[${field}][lt]=… (upper bound, exclusive).`,
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field,
              hint: `pass meta[${field}][gte]=… and/or meta[${field}][lt]=…`,
            },
            400,
          ),
        };
      }
      if (op !== "gte" && op !== "lt") {
        return {
          error: json(
            {
              error: `bracket-date filter on \`${field}\` supports only \`gte\` (inclusive lower bound) and \`lt\` (exclusive upper bound). Got: \`${op}\`. The dateFilter contract is half-open by design.`,
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field,
              got: op,
              hint: `use \`gte\` or \`lt\` — meta[${field}][gte]=… / meta[${field}][lt]=…`,
            },
            400,
          ),
        };
      }
      if (dateField !== null && dateField !== field) {
        return {
          error: json(
            {
              error: `bracket-date filter cannot span both \`created_at\` and \`updated_at\` in one request — issue two queries or use one column per request.`,
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field,
              hint: "issue two queries, or filter one date column per request",
            },
            400,
          ),
        };
      }
      dateField = field as "created_at" | "updated_at";
      if (op === "gte") dateFrom = value;
      else dateTo = value;
      continue;
    }

    if (!op) {
      if (opObjectByField.has(field) || opBucketsByField.has(field)) {
        return { error: rejectMixedForms(field) };
      }
      shorthandFields.add(field);
      metadata[field] = value;
      continue;
    }
    if (shorthandFields.has(field)) {
      return { error: rejectMixedForms(field) };
    }
    if (isArray && !ARRAY_OPS.has(op)) {
      return {
        error: json(
          {
            error: `bracket-meta filter: array form \`meta[${field}][${op}][]=…\` is only valid for \`in\` and \`not_in\`. \`${op}\` takes a single value — use \`meta[${field}][${op}]=value\` instead.`,
            code: "INVALID_OPERATOR_VALUE",
            error_type: "invalid_query",
            field,
            got: op,
            hint: `use \`meta[${field}][${op}]=value\` (no \`[]\`) — array form is only for \`in\`/\`not_in\``,
          },
          400,
        ),
      };
    }
    if (isArray) {
      let fieldBucket = opBucketsByField.get(field);
      if (!fieldBucket) {
        fieldBucket = new Map<string, string[]>();
        opBucketsByField.set(field, fieldBucket);
      }
      let values = fieldBucket.get(op);
      if (!values) {
        values = [];
        fieldBucket.set(op, values);
      }
      values.push(value);
      continue;
    }
    if (op === "in" || op === "not_in") {
      const arr = value.includes(",")
        ? value.split(",").map((s) => s.trim()).filter((s) => s.length > 0)
        : [value];
      getOpObject(field)[op] = arr;
    } else if (op === "exists") {
      const bool = value === "true" ? true : value === "false" ? false : null;
      if (bool === null) {
        return {
          error: json(
            {
              error: `bracket-meta filter: \`exists\` on \`${field}\` requires "true" or "false", got "${value}"`,
              code: "INVALID_OPERATOR_VALUE",
              error_type: "invalid_query",
              field,
              got: value,
              hint: `pass meta[${field}][exists]=true or meta[${field}][exists]=false`,
            },
            400,
          ),
        };
      }
      getOpObject(field)[op] = bool;
    } else {
      getOpObject(field)[op] = value;
    }
  }

  for (const [field, opMap] of opBucketsByField) {
    for (const [op, values] of opMap) {
      getOpObject(field)[op] = values;
    }
  }
  for (const [field, opObj] of opObjectByField) {
    metadata[field] = opObj;
  }

  const result: {
    metadata?: Record<string, unknown>;
    dateFilter?: { field: string; from?: string; to?: string };
  } = {};
  if (Object.keys(metadata).length > 0) result.metadata = metadata;
  if (dateField) {
    result.dateFilter = { field: dateField };
    if (dateFrom !== undefined) result.dateFilter.from = dateFrom;
    if (dateTo !== undefined) result.dateFilter.to = dateTo;
  }
  return result;
}

/** `?metadata=<json>` alias. Ported from routes.ts:parseMetadataJsonAlias. */
export function parseMetadataJsonAlias(url: URL): {
  metadata?: Record<string, unknown>;
  error?: Response;
} {
  const raw = parseQuery(url, "metadata");
  if (raw === null) return {};

  const malformed = (detail: string): Response =>
    json(
      {
        error: `metadata query param must be a JSON object of the form {"field":{"op":value}} — ${detail}`,
        code: "INVALID_QUERY",
        error_type: "invalid_query",
        field: "metadata",
        hint: 'pass a JSON object, e.g. ?metadata={"status":{"eq":"active"}}',
      },
      400,
    );

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { error: malformed(`failed to parse: ${e instanceof Error ? e.message : String(e)}`) };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    const got = Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed;
    return { error: malformed(`got ${got}`) };
  }
  if (Object.keys(parsed).length === 0) return {};
  return { metadata: parsed as Record<string, unknown> };
}

/** `?expand=` tag-expansion axis. Ported from routes.ts:parseExpandParam. */
export function parseExpandParam(url: URL): { expand?: TagExpandMode; error?: Response } {
  const expandParam = parseQuery(url, "expand");
  if (expandParam === null || expandParam === "") return {};
  if (!(TAG_EXPAND_MODES as readonly string[]).includes(expandParam)) {
    return {
      error: json(
        {
          error: `invalid \`expand\` value "${expandParam}" — must be one of ${TAG_EXPAND_MODES.map((m) => `"${m}"`).join(", ")}. Omit for the default ("subtypes": parent_names descendants).`,
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          field: "expand",
          got: expandParam,
          hint: `pass one of ${TAG_EXPAND_MODES.map((m) => `"${m}"`).join(", ")}, or omit for the default`,
        },
        400,
      ),
    };
  }
  return { expand: expandParam as TagExpandMode };
}

/**
 * Parse the `?aggregate[group_by]=…&aggregate[op]=…&aggregate[field]=…`
 * aggregation params (bracket-style, consistent with `meta[field][op]=`
 * above) into an `AggregateSpec`. Absent entirely (none of the three keys
 * present) → `{}` — no aggregate intent, the caller falls through to a
 * normal query. `op` is required when ANY of the three is present.
 * `group_by` is required for `sum` and optional for `count` (vault#626 —
 * `?aggregate[op]=count` alone is the filtered total). `field` is optional
 * at the parser level (its requiredness depends on `op`, enforced by
 * `aggregateNotes` itself). Value validity beyond shape (indexed field,
 * numeric type, sum-requires-field) is ALSO enforced by `aggregateNotes` —
 * same FIELD_NOT_INDEXED / INVALID_QUERY contract every other query
 * surface uses.
 *
 * Returns `{ aggregate? }` or `{ error }` (a 400 Response) on a malformed
 * shape (missing `op`, `sum` without `group_by`, or an unrecognized `op`).
 */
export function parseAggregateParam(url: URL): { aggregate?: AggregateSpec; error?: Response } {
  const groupByRaw = parseQuery(url, "aggregate[group_by]");
  const op = parseQuery(url, "aggregate[op]");
  const field = parseQuery(url, "aggregate[field]");
  // Empty `aggregate[group_by]=` is omitted, not an empty grouping key.
  const groupBy = groupByRaw === "" ? null : groupByRaw;
  if (groupBy === null && op === null && field === null) return {};
  if (op === null) {
    return {
      error: json(
        {
          error: `aggregate requires aggregate[op] ("count" or "sum"). group_by is optional for count (filtered total) and required for sum.`,
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          field: "aggregate",
          hint: `pass ?aggregate[op]=count or ?aggregate[group_by]=<field|tag>&aggregate[op]=<count|sum>[&aggregate[field]=<numeric field>]`,
        },
        400,
      ),
    };
  }
  if (op !== "count" && op !== "sum") {
    return {
      error: json(
        {
          error: `invalid aggregate[op]: "${op}" — must be "count" or "sum"`,
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          field: "aggregate.op",
          got: op,
          hint: `pass "count" or "sum"`,
        },
        400,
      ),
    };
  }
  if (op === "sum" && groupBy === null) {
    return {
      error: json(
        {
          error: `aggregate[group_by] is required when aggregate[op] is "sum"`,
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          field: "aggregate.group_by",
          hint: `pass ?aggregate[group_by]=<field|tag>&aggregate[op]=sum&aggregate[field]=<numeric field>`,
        },
        400,
      ),
    };
  }
  return {
    aggregate: {
      ...(groupBy !== null ? { group_by: groupBy } : {}),
      op,
      field: field ?? undefined,
    },
  };
}


/** Shared structured-query parser. Ported from routes.ts:parseNotesQueryOpts. */
export function parseNotesQueryOpts(url: URL): {
  queryOpts?: QueryOpts;
  hasSearch: boolean;
  hasNear: boolean;
  hasCursor: boolean;
  error?: Response;
} {
  const hasSearch = parseQuery(url, "search") !== null && parseQuery(url, "search") !== "";
  const hasNear = parseQuery(url, "near[note_id]") !== null;
  const cursorParam = parseQuery(url, "cursor");
  const hasCursor = cursorParam !== null && cursorParam !== "";

  const tags = parseQueryList(url, "tag");
  const bracket = parseMetaBrackets(url);
  if (bracket.error) return { hasSearch, hasNear, hasCursor, error: bracket.error };
  const metadataAlias = parseMetadataJsonAlias(url);
  if (metadataAlias.error) return { hasSearch, hasNear, hasCursor, error: metadataAlias.error };
  if (metadataAlias.metadata && bracket.metadata) {
    return {
      hasSearch,
      hasNear,
      hasCursor,
      error: json(
        {
          error: "pass metadata filters as either the JSON `metadata=` param or bracket `meta[field][op]=` form, not both.",
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          hint: "pick one metadata-filter form: `metadata=` or `meta[field][op]=`, not both",
        },
        400,
      ),
    };
  }

  const expandParsed = parseExpandParam(url);
  if (expandParsed.error) return { hasSearch, hasNear, hasCursor, error: expandParsed.error };
  const expand = expandParsed.expand;

  const queryOpts: QueryOpts = {
    tags,
    tagMatch: (parseQuery(url, "tag_match") as "all" | "any") ?? (tags && tags.length > 1 ? "any" : undefined),
    expand,
    excludeTags: parseQueryList(url, "exclude_tag"),
    hasTags: parseBoolOrUndef(parseQuery(url, "has_tags")),
    hasLinks: parseBoolOrUndef(parseQuery(url, "has_links")),
    hasBrokenLinks: parseBoolOrUndef(parseQuery(url, "has_broken_links")),
    hasAmbiguousLinks: parseBoolOrUndef(parseQuery(url, "has_ambiguous_links")),
    path: parseQuery(url, "path") ?? undefined,
    pathPrefix: parseQuery(url, "path_prefix") ?? undefined,
    excludePathPrefix: parseQueryList(url, "exclude_path_prefix"),
    extension: parseExtensionFilter(url),
    metadata: bracket.metadata ?? metadataAlias.metadata,
    createdBy: parseQuery(url, "created_by") ?? undefined,
    lastUpdatedBy: parseQuery(url, "last_updated_by") ?? undefined,
    createdVia: parseQuery(url, "created_via") ?? undefined,
    lastUpdatedVia: parseQuery(url, "last_updated_via") ?? undefined,
    ...(bracket.dateFilter ? { dateFilter: bracket.dateFilter } : {}),
    sort: (parseQuery(url, "sort") as "asc" | "desc") ?? undefined,
    orderBy: parseQuery(url, "order_by") ?? undefined,
    limit: parseInt10(parseQuery(url, "limit")) ?? 50,
    offset: parseInt10(parseQuery(url, "offset")),
    cursor: cursorParam ?? undefined,
  };

  return { queryOpts, hasSearch, hasNear, hasCursor };
}

export function parseIncludeMetadata(url: URL): boolean | string[] | undefined {
  const val = url.searchParams.get("include_metadata");
  if (val === null) return undefined;
  if (val === "true" || val === "1") return true;
  if (val === "false" || val === "0") return false;
  const fields = val.split(",").map((s) => s.trim()).filter(Boolean);
  if (fields.length === 0) return undefined;
  return fields;
}

/** Wikilink-expansion params. Ported from routes.ts:parseExpandParams. */
export function parseExpandParams(
  url: URL,
  db: any,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
): { ctx: ExpandContext; depth: number } | null {
  if (!parseBool(parseQuery(url, "expand_links"), false)) return null;
  const modeRaw = parseQuery(url, "expand_mode");
  const mode: ExpandMode = modeRaw === "summary" ? "summary" : "full";
  const depth = Math.max(
    0,
    Math.min(parseInt10(parseQuery(url, "expand_depth")) ?? DEFAULT_EXPAND_DEPTH, MAX_EXPAND_DEPTH),
  );
  const isVisible = buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
  return { ctx: { db, mode, expanded: new Set(), ...(isVisible ? { isVisible } : {}) }, depth };
}

/**
 * Resolve a note by ID or path. Tries ID first, then case-insensitive
 * path. A trailing `.<ext>` matching the extension pattern is parsed
 * as `(path, extension)` to disambiguate notes sharing a path
 * differing only by extension (vault#330 S1). When the path is
 * ambiguous and no extension hint is supplied, `getNoteByPath` throws
 * `AmbiguousPathError` — REST handlers catch it and return 409.
 *
 * Title fallback (additive): when id AND path/extension both miss
 * cleanly (no throw), tries an H1-title match via `getNoteByTitle` — the
 * note whose first `# ` content line equals `idOrPath`, only when
 * exactly one note has that title. Mirrors the MCP-layer `resolveNote`
 * in core/src/mcp.ts and `[[wikilink]]` resolution (core/src/wikilinks.ts);
 * exact id/path always wins first. Skipped (falls through to "not found")
 * when `store.db` isn't available — the `Store` interface documents `db`
 * as always present on the concrete class, but a handful of tests pass a
 * minimal duck-typed stub (e.g. `handleViewNote`'s coverage in
 * published.test.ts) that only implements `getNote`/`getNoteByPath`; this
 * fallback must never turn that into a crash.
 */
export async function resolveNote(store: Store, idOrPath: string, visible?: (note: Note) => boolean): Promise<Note | null> {
  if (visible && store.db) return resolveVisibleNote(store.db as unknown as Parameters<typeof resolveVisibleNote>[0], idOrPath, visible);
  const byId = await store.getNote(idOrPath);
  if (byId) return byId;
  const extMatch = idOrPath.match(/^(.*)\.([a-z0-9]{1,16})$/i);
  if (extMatch) {
    const explicit = await store.getNoteByPath(extMatch[1]!, extMatch[2]!);
    if (explicit) return explicit;
  }
  const byPath = await store.getNoteByPath(idOrPath);
  if (byPath) return byPath;
  return store.db ? getNoteByTitle(store.db, idOrPath) : null;
}

export async function requireNote(store: Store, idOrPath: string): Promise<Note> {
  const note = await resolveNote(store, idOrPath);
  if (!note) throw new NotFoundError(`Note not found: "${idOrPath}"`);
  return note;
}

/** AmbiguousPathError → 409. Ported from routes.ts:ambiguousPathResponse. */
export function ambiguousPathResponse(e: any): Response | null {
  if (!e || e.code !== "AMBIGUOUS_PATH") return null;
  return json(
    {
      error_type: "ambiguous_path",
      error: "ambiguous_path",
      path: e.path,
      candidates: e.candidates,
      message: e.message,
    },
    409,
  );
}
