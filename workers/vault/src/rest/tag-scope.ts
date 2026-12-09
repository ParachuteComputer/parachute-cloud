/**
 * Tag scope for the cloud runtime: what a narrowed credential may see and change.
 *
 * Cloud has two kinds of narrowed credential. A pass with `permissions.skills_pin` (T-641, core skills-rev.ts) sees
 * every record but the skills while its pin doesn't match their live revision (`noteVisibleWithSkillsPin` and its kin
 * below). The other is a key held to some types by a grant the vault keeps (T-476, typed keys:
 * core docs/SPEC-1.0-grants.md §7.3, vault grants.ts). Its grant's types become the token's tag scope, exactly as the
 * box narrows a typed key (core packages/vault/src/auth.ts underGrant → `scoped_tags`), and the rules here are the
 * box's (core packages/vault/src/tag-scope.ts), minus `private_tags`, which Cloud vaults don't have:
 *
 *   - a record is visible when one of its tags is in scope: a granted type, a subtype of one (the hierarchy, read
 *     now), or a `/` sub-tag of one (`recipe/soup`);
 *   - a write must leave the record with a tag in scope, and may attach or detach only tags in scope;
 *   - a visible record's other tags are scrubbed from what the credential reads.
 *
 * A token that itself carries `permissions.scoped_tags` is still refused at auth (auth.ts): the scope comes from the
 * vault's own grant row, never from the token. And a narrowed credential reaches only the routes and tools this vault
 * opens to it (vault-do.ts `grantedRestGate`, mcp.ts); everything else answers {@link tagScopedVaultWideForbidden}.
 * Unscoped (`raw === null`) is every other credential: every helper is a passthrough for it.
 */
import type { Note, Store } from "@openparachute/core/src/types.js";
import type { NoteVisible } from "@openparachute/core/src/notes.js";
import { getTagExpansion } from "@openparachute/core/src/tag-hierarchy.js";
import { isSkillTypeName } from "@openparachute/core/src/skills.js";
import { noteHiddenBySkillsPin, skillsHiddenForPin, skillTypeNamesInUse } from "@openparachute/core/src/skills-rev.js";

/**
 * Tag-scope + skills_pin context threaded through handlers. Both null = unscoped; `allowed` is the expanded scope
 * (granted types, their subtypes), `raw` the granted roots themselves. `noHistory` hides version history (set for
 * grants and skills_pin); `skillsPin` holds `permissions.skills_pin` ("none" or 64-char sha256 hex).
 */
export type TagScopeCtx = {
  allowed: Set<string> | null;
  raw: string[] | null;
  noHistory?: boolean;
  skillsPin?: string | null;
};

export const NO_TAG_SCOPE: TagScopeCtx = { allowed: null, raw: null };

/** The scope for `roots`, read from the vault's tag hierarchy now: each root and its subtypes. */
export function tagScopeFor(store: Store, roots: string[]): TagScopeCtx {
  const hierarchy = store.getTagHierarchy();
  const allowed = new Set<string>();
  for (const t of roots) for (const x of getTagExpansion(hierarchy, t, "subtypes")) allowed.add(x);
  for (const t of roots) allowed.add(t);
  return { allowed, raw: [...roots] };
}

/** Is a single tag visible under this scope: in the expanded set, or a `/` sub-tag of a root? */
export function tagVisibleInScope(tag: string, allowed: Set<string> | null, raw: string[] | null): boolean {
  if (raw === null) return true;
  if (allowed && allowed.has(tag)) return true;
  const root = tag.split("/")[0];
  return !!root && raw.includes(root);
}

/** A record is visible when one of its tags is. A record with no tags is never visible to a narrowed credential. */
export function noteWithinTagScope(
  note: { tags?: string[] },
  allowed: Set<string> | null,
  raw: string[] | null,
): boolean {
  if (raw === null) return true;
  for (const t of note.tags ?? []) if (tagVisibleInScope(t, allowed, raw)) return true;
  return false;
}

export function filterNotesByTagScope<T extends { tags?: string[] }>(
  notes: T[],
  allowed: Set<string> | null,
  raw: string[] | null,
): T[] {
  if (raw === null) return notes;
  return notes.filter((n) => noteWithinTagScope(n, allowed, raw)).map((n) => scrubNoteTagsByScope(n, allowed, raw));
}

/** A visible record's tags (and types) without the ones out of scope: their names are not this credential's to read. */
export function scrubNoteTagsByScope<T extends { tags?: string[]; types?: string[] }>(
  note: T,
  allowed: Set<string> | null,
  raw: string[] | null,
): T {
  if (raw === null || !note || !Array.isArray(note.tags)) return note;
  const tags = note.tags.filter((t) => tagVisibleInScope(t, allowed, raw));
  const types = Array.isArray(note.types) ? note.types.filter((t) => tagVisibleInScope(t, allowed, raw)) : undefined;
  if (tags.length === note.tags.length && (!types || types.length === note.types!.length)) return note;
  return { ...note, tags, ...(types ? { types } : {}) };
}

type LinkEnd = { tags?: string[] } | null | undefined;

/** Links whose both ends are visible, with each end's tags scrubbed (the box's rule). */
export function filterHydratedLinksByTagScope<T>(
  links: T[],
  allowed: Set<string> | null,
  raw: string[] | null,
): T[] {
  if (raw === null) return links;
  const visible = (end: LinkEnd) => !!end && noteWithinTagScope(end, allowed, raw);
  return links
    .filter((l) => {
      const link = l as unknown as { sourceNote?: LinkEnd; targetNote?: LinkEnd };
      return visible(link.sourceNote) && visible(link.targetNote);
    })
    .map((l) => {
      const link = l as unknown as { sourceNote?: { tags?: string[] }; targetNote?: { tags?: string[] } };
      return {
        ...link,
        ...(link.sourceNote ? { sourceNote: scrubNoteTagsByScope(link.sourceNote, allowed, raw) } : {}),
        ...(link.targetNote ? { targetNote: scrubNoteTagsByScope(link.targetNote, allowed, raw) } : {}),
      } as unknown as T;
    });
}

/**
 * May a write leave a record with `tags`, attaching `added` and detaching `removed`? The result must keep a tag in
 * scope, and every tag attached or detached must itself be in scope (detaching a hidden one would change what other
 * readers see, and checking only when present would tell the writer whether it is there). The box's rule.
 */
export function tagsWithinScope(
  tags: string[] | undefined,
  allowed: Set<string> | null,
  raw: string[] | null,
  added: string[] = tags ?? [],
  removed: string[] = [],
): boolean {
  if (raw === null) return true;
  const bare = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter((t): t is string => typeof t === "string").map((t) => t.replace(/^#/, "")).filter((t) => t !== "");
  if ([...added, ...removed].some((t) => typeof t !== "string")) return false;
  for (const t of [...bare(added), ...bare(removed)]) if (!tagVisibleInScope(t, allowed, raw)) return false;
  return bare(tags).some((t) => tagVisibleInScope(t, allowed, raw));
}

export function tagScopeForbidden(raw: string[]): Response {
  return Response.json(
    {
      error: "Forbidden",
      error_type: "tag_scope_violation",
      message: `This key is held to: ${raw.join(", ")}. The record (or write) is outside that.`,
      scoped_tags: raw,
    },
    { status: 403 },
  );
}

/** The refusal for a route that acts on the whole vault, to a narrowed credential (the box's words and shape). */
export function tagScopedVaultWideForbidden(raw: string[]): Response {
  return Response.json(
    {
      error: "Forbidden",
      error_type: "tag_scope_violation",
      message: `This key is held to: ${raw.join(", ")}. This endpoint acts on the whole vault and needs a key with no such limit.`,
      scoped_tags: raw,
    },
    { status: 403 },
  );
}

/** Wikilink-expansion visibility predicate; undefined when unscoped (expansion is unchanged). */
export function buildExpandVisibility(
  allowed: Set<string> | null,
  raw: string[] | null,
): ((note: Note) => boolean) | undefined {
  if (raw === null) return undefined;
  return (note: Note) => noteWithinTagScope(note, allowed, raw);
}

/**
 * An update's `tags: {add, remove}` applied to a record's tags the way the store applies them (add, then remove, each
 * without a leading `#`): the tags it ends with, and what the write asks to attach and detach. Feed all three to
 * {@link tagsWithinScope}. The box's rule (core packages/vault/src/tag-scope.ts projectTagUpdate).
 */
export function projectTagUpdate(
  existing: string[] | undefined,
  add: unknown,
  remove: unknown,
): { projected: string[]; added: string[]; removed: string[] } {
  const bare = (v: unknown) =>
    (Array.isArray(v) ? v : []).filter((t): t is string => typeof t === "string").map((t) => t.replace(/^#/, "")).filter((t) => t !== "");
  const before = new Set(existing ?? []);
  const removed = new Set(bare(remove));
  const after = new Set([...before, ...bare(add)].filter((t) => !removed.has(t)));
  return { projected: [...after], added: [...new Set(bare(add))], removed: [...removed] };
}

/**
 * A narrowed credential's JSON answer, with every record in it scrubbed of the tags (and types) it can't see:
 * wherever the handler echoes a record (a read by id, a write's echo, a batch, links' ends), one place catches it.
 * Non-JSON and unscoped answers pass unchanged.
 */
/**
 * A visible record's `validation_status` without what names a type the reader can't see: a warning whose schema (or,
 * for a conflict, the schema it lost to) is hidden, and hidden names in `schemas`; undefined when nothing visible is
 * left (the record then reads as one with no schema). The box's rule (tag-scope.ts scrubValidationStatusByScope).
 */
export function scrubValidationStatusByScope<S extends { schemas?: string[]; warnings?: Array<{ schema?: string; loser_schema?: string }> }>(
  status: S | null | undefined,
  allowed: Set<string> | null,
  raw: string[] | null,
): S | undefined {
  if (!status || raw === null) return status ?? undefined;
  const visible = (t: unknown) => typeof t === "string" && tagVisibleInScope(t, allowed, raw);
  const schemas = (status.schemas ?? []).filter(visible);
  const warnings = (status.warnings ?? []).filter((w) => visible(w.schema) && (w.loser_schema === undefined || visible(w.loser_schema)));
  if (schemas.length === 0 && warnings.length === 0) return undefined;
  return { ...status, schemas, warnings };
}

export async function scrubResponseByScope(res: Response, scope: TagScopeCtx): Promise<Response> {
  if (scope.raw === null) return res;
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return res;
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = walk(x);
    if (out.validation_status && typeof out.validation_status === "object") {
      const v = scrubValidationStatusByScope(out.validation_status as { schemas?: string[]; warnings?: { schema?: string; loser_schema?: string }[] }, scope.allowed, scope.raw);
      if (v === undefined) delete out.validation_status;
      else out.validation_status = v;
    }
    return typeof out.id === "string" && Array.isArray(out.tags) ? scrubNoteTagsByScope(out as { tags?: string[]; types?: string[] }, scope.allowed, scope.raw) : out;
  };
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(walk(body)), { status: res.status, statusText: res.statusText, headers });
}

/** A query tag a typed key can't see is rewritten to this, a name no record carries (the box's rule, vault#675). */
export const OUT_OF_SCOPE_QUERY_TAG = "\u0000out-of-scope";

/**
 * A query's tag filters (`tag`, `type`, `exclude_tag`, `exclude_tags`, comma lists or repeated) with every name the
 * scope can't see rewritten to {@link OUT_OF_SCOPE_QUERY_TAG}: the answer is then the same as for a tag that doesn't
 * exist, so a typed key can't tell which hidden ones do. Used for the record list, live subscriptions and the socket.
 * Returns the params unchanged (the same object) when nothing needed rewriting.
 */
export function scopeQueryParams(params: URLSearchParams, scope: TagScopeCtx): URLSearchParams {
  if (scope.raw === null) return params;
  const out = new URLSearchParams(params);
  let changed = false;
  for (const key of ["tag", "type", "exclude_tag", "exclude_tags"]) {
    const values = params.getAll(key);
    if (values.length === 0) continue;
    const scoped = values.map((v) => v.split(",").map((t) => {
      const bare = t.trim().replace(/^#/, "");
      if (bare === "" || tagVisibleInScope(bare, scope.allowed, scope.raw)) return t;
      changed = true;
      return OUT_OF_SCOPE_QUERY_TAG;
    }).join(","));
    out.delete(key);
    for (const v of scoped) out.append(key, v);
  }
  return changed ? out : params;
}

// ---------------------------------------------------------------------------
// Unified tag-scope + skills_pin visibility (T-641 C3, box parity with core K2)
// ---------------------------------------------------------------------------

type DbLike = Parameters<typeof noteHiddenBySkillsPin>[0];

/** Note visibility combining tag scope AND live `skills_pin` check (fail-closed). */
export function noteVisibleWithSkillsPin(
  db: DbLike,
  note: { tags?: readonly string[] },
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): boolean {
  if (!noteWithinTagScope(note as { tags?: string[] }, allowed, rawRoots)) return false;
  if (skillsPin && noteHiddenBySkillsPin(db, note, skillsPin)) return false;
  return true;
}

/** Filter notes by both tag scope and live `skills_pin`, scrubbing hidden tags if tag-scoped. */
export function filterNotesByVisibility<T extends { tags?: string[]; types?: string[] }>(
  db: DbLike,
  notes: T[],
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): T[] {
  if (rawRoots === null && !skillsPin) return notes;
  const kept = notes.filter((n) => noteVisibleWithSkillsPin(db, n, allowed, rawRoots, skillsPin));
  return rawRoots === null ? kept : kept.map((n) => scrubNoteTagsByScope(n, allowed, rawRoots));
}

/**
 * Unified `NoteVisible` predicate combining tag scope and live `skills_pin`.
 * Returns `undefined` when unscoped and unpinned. Attaches `.byTag` only when tag-scoped
 * (an un-tag-scoped `skills_pin` token must still see untagged notes in FTS search).
 */
export function buildNoteVisibility(
  db: DbLike,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): NoteVisible | undefined {
  if (rawRoots === null && !skillsPin) return undefined;
  const visible = ((note: Note) => noteVisibleWithSkillsPin(db, note, allowed, rawRoots, skillsPin)) as NoteVisible;
  if (rawRoots !== null) {
    visible.byTag = (tag: string) => ({
      admits: tagVisibleInScope(tag, allowed, rawRoots),
      denies: Boolean(skillsPin) && skillsHiddenForPin(db, skillsPin) && isSkillTypeName(db, tag),
    });
  }
  return visible;
}

/** Filter hydrated links by both tag scope and live `skills_pin`, scrubbing surviving summaries' tags if tag-scoped. */
export function filterHydratedLinksByVisibility<T>(
  db: DbLike,
  links: T[],
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): T[] {
  if (rawRoots === null && !skillsPin) return links;
  const visible = (end: LinkEnd) => !end || noteVisibleWithSkillsPin(db, end, allowed, rawRoots, skillsPin);
  return links
    .filter((l) => {
      const link = l as unknown as { sourceNote?: LinkEnd; targetNote?: LinkEnd };
      if (rawRoots !== null && (!link.sourceNote || !link.targetNote)) return false;
      return visible(link.sourceNote) && visible(link.targetNote);
    })
    .map((l) => {
      if (rawRoots === null) return l;
      const link = l as unknown as { sourceNote?: { tags?: string[] }; targetNote?: { tags?: string[] } };
      return {
        ...link,
        ...(link.sourceNote ? { sourceNote: scrubNoteTagsByScope(link.sourceNote, allowed, rawRoots) } : {}),
        ...(link.targetNote ? { targetNote: scrubNoteTagsByScope(link.targetNote, allowed, rawRoots) } : {}),
      } as unknown as T;
    });
}

/** Count/stats filter combining tag scope and withheld skills (`excludeTags`). `undefined` when unrestricted. */
export function scopedCountFilterWithSkillsPin(
  store: Store,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): { tagFilter?: string[]; excludeTags?: string[] } | undefined {
  const db = store.db as unknown as DbLike;
  const hideSkills = Boolean(skillsPin && skillsHiddenForPin(db, skillsPin));
  if (rawRoots === null && !hideSkills) return undefined;
  const skillExcludes = hideSkills ? skillTypeNamesInUse(db) : [];
  if (rawRoots === null) {
    return skillExcludes.length > 0 ? { excludeTags: skillExcludes } : undefined;
  }
  const tagFilter = new Set(allowed ?? []);
  for (const r of store.db.prepare("SELECT DISTINCT tag_name FROM note_tags").all() as { tag_name: string }[]) {
    if (tagVisibleInScope(r.tag_name, allowed, rawRoots)) tagFilter.add(r.tag_name);
  }
  return {
    tagFilter: [...tagFilter],
    ...(skillExcludes.length > 0 ? { excludeTags: skillExcludes } : {}),
  };
}

/** Subtract hidden skill notes from `list-tags` / `GET /api/tags` counts when `skillsPin` withholds skills. */
export async function scrubTagCountsForHiddenSkills<T extends { name: string; count: number; expanded_count?: number }>(
  store: Store,
  tags: T[],
  skillsPin?: string | null,
): Promise<T[]> {
  const db = store.db as unknown as DbLike;
  if (!skillsPin || !skillsHiddenForPin(db, skillsPin)) return tags;
  const skillSet = new Set(skillTypeNamesInUse(db));
  if (skillSet.size === 0) return tags;
  const ph = [...skillSet].map(() => "?").join(", ");
  const rows = store.db
    .prepare(`SELECT note_id, tag_name FROM note_tags WHERE note_id IN (SELECT note_id FROM note_tags WHERE tag_name IN (${ph}))`)
    .all(...skillSet) as { note_id: string; tag_name: string }[];
  const byNote = new Map<string, string[]>();
  for (const r of rows) {
    const l = byNote.get(r.note_id);
    if (l) l.push(r.tag_name);
    else byNote.set(r.note_id, [r.tag_name]);
  }
  const hidden = [...byNote.values()].filter((ts) => ts.some((t) => skillSet.has(t)));
  if (hidden.length === 0) return tags;
  const out: T[] = [];
  for (const t of tags) {
    const exact = hidden.filter((ts) => ts.includes(t.name)).length;
    let next = { ...t, count: Math.max(0, t.count - exact) };
    if (typeof t.expanded_count === "number") {
      const expansion = await store.expandTagsWithDescendants([t.name]);
      const under = hidden.filter((ts) => ts.some((x) => expansion.has(x))).length;
      next = { ...next, expanded_count: Math.max(0, t.expanded_count - under) };
    }
    out.push(next);
  }
  return out;
}

/** Doctor note predicate combining tag scope and live `skills_pin`. */
export function doctorNoteTagsPredicateWithSkillsPin(
  db: DbLike,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): ((tags: string[]) => boolean) | undefined {
  if (rawRoots === null && !skillsPin) return undefined;
  return (tags: string[]) => noteVisibleWithSkillsPin(db, { tags }, allowed, rawRoots, skillsPin);
}

/**
 * Doctor scope combining tag scope and withheld skills (`null` when unrestricted). Core's doctor runs its per-note
 * predicate only when `allowedTags` is set, so an un-tag-scoped withheld pin passes every non-skill tag plus the
 * per-note predicate.
 */
export function doctorScopeWithSkillsPin(
  db: DbLike,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): { allowedTags: Set<string>; noteTagsInScope: (tags: string[]) => boolean } | null {
  const hidden = Boolean(skillsPin && skillsHiddenForPin(db, skillsPin));
  if (allowed === null && !hidden) return null;
  const noteTagsInScope = doctorNoteTagsPredicateWithSkillsPin(db, allowed, rawRoots, skillsPin)!;
  if (!hidden) return { allowedTags: allowed!, noteTagsInScope };
  const names = allowed ?? new Set((db.prepare("SELECT name FROM tags").all() as { name: string }[]).map((r) => r.name));
  const kept = new Set([...names].filter((t) => !isSkillTypeName(db, t)));
  return { allowedTags: kept, noteTagsInScope };
}
