/**
 * MCP for a typed key (T-476): the tools a key held to some types may use, each narrowed to them. A compact port of
 * the box's wrappers (core packages/vault/src/mcp-tools.ts applyTagScopeWrappers), for the five note tools the 0.9
 * record surface is built over (core mcp-surface.ts shapeRecordSurface), so `query-records`, `create-record`,
 * `update-record`, `delete-record` and `list-types` inherit the narrowing from their twins, as on a box.
 *
 * Deny by default: after shaping, a narrowed session lists only {@link NARROWED_TOOLS}; everything else acts on the
 * whole vault (vault-info's map, doctor, find-path's graph, the type and tag tools, migrate) and isn't offered.
 *
 * What each wrapper holds (the box's rules):
 *   - query-notes: a record by id or path, a `near` anchor, a history request: one it can't see is "not found", the
 *     same answer as a missing one; under a grant no version is visible (spec §4.1); a tag it can't see named in the
 *     query matches nothing; results keep only visible records, each with its hidden tags scrubbed; a rollup counts
 *     only visible records (the engine's own `aggregateVisibility`) and names only visible tag groups; warnings are
 *     dropped (core's did_you_mean reads the whole vault's names) but the box's scope-safe ones ({@link SCOPE_SAFE}).
 *     A plain search's any-word fallback (core #227) is decided on visible records, as the box's `visible` does: the
 *     search ran over the whole vault, so a hidden record holding every word must not keep it from falling back, and
 *     `search_any_word` is said only when a visible record holds some of the words.
 *   - list-tags: only visible names; a hidden one asked for by name is "not found".
 *   - create-note: every record must carry a type in scope, and every type it names must be in scope (create on all).
 *   - update-note: the record must be visible; the tags it ends with keep one in scope, and every tag attached or
 *     detached is in scope.
 *   - delete-note: the record must be visible (`ids` is the engine's, resolved among visible records only).
 */
import type { McpToolDef } from "@openparachute/core/src/mcp.js";
import { resolveNote } from "@openparachute/core/src/mcp.js";
import { getNoteTags, type NoteVisible } from "@openparachute/core/src/notes.js";
import { anyWordFallbackQuery } from "@openparachute/core/src/hybrid.js";
import { searchAnyWordWarning } from "@openparachute/core/src/query-warnings.js";
import { mergeTypesIntoTags } from "@openparachute/core/src/tag-kind.js";
import type { Note, Store } from "@openparachute/core/src/types.js";
import { queryAsksForSkills, skillsHiddenForPin } from "@openparachute/core/src/skills-rev.js";
import {
  buildNoteVisibility,
  doctorScopeWithSkillsPin,
  noteVisibleWithSkillsPin,
  projectTagUpdate,
  scrubNoteTagsByScope,
  scrubTagCountsForHiddenSkills,
  scrubValidationStatusByScope,
  tagsWithinScope,
  tagVisibleInScope,
} from "@openparachute/core/src/rest/scope.js";
import type { TagScopeCtx } from "@openparachute/core/src/rest/host.js";
import { filterHydratedLinksByVisibility } from "./cloud-scope.js";

/** The tools a narrowed session lists (note tools and their 0.9 record twins, and the file tools). */
export const NARROWED_TOOLS: ReadonlySet<string> = new Set([
  "query-records", "create-record", "update-record", "delete-record", "list-types",
  "query-notes", "create-note", "update-note", "delete-note", "list-tags",
  "attachment-url", "read-attachment", "request-attachment-upload", "request-attachment-download",
]);

/** The warnings a narrowed session may see (the box's scopeSafeWarnings, mcp-tools.ts): they say how the query ran
 * and carry only the caller's own words. `search_any_word` is decided here, on visible records (see the module note). */
const SCOPE_SAFE = ["scan", "search_auto", "semantic_unavailable"];
const warningCode = (w: unknown): unknown => (w as { code?: unknown } | null)?.code;

/** A query tag the key can't see becomes this: a name no record carries (the box's rule, vault#675). */
const OUT_OF_SCOPE_QUERY_TAG = "\u0000out-of-scope";

type Db = Parameters<typeof resolveNote>[0];

/** The engine's visibility predicate for a scope + skills_pin, with the per-tag rule its SQL arms use (core notes.ts NoteVisible). */
export function scopeVisibility(db: Db, scope: TagScopeCtx): NoteVisible | undefined {
  return buildNoteVisibility(db as never, scope.allowed, scope.raw, scope.skillsPin);
}

/** By id: is the record visible under this scope + skills_pin? */
export function idVisibility(db: Db, scope: TagScopeCtx): ((noteId: string) => boolean) | undefined {
  if (scope.raw === null && !scope.skillsPin) return undefined;
  return (noteId: string) =>
    noteVisibleWithSkillsPin(
      db as never,
      { tags: getNoteTags(db as Parameters<typeof getNoteTags>[0], noteId) } as Note,
      scope.allowed,
      scope.raw,
      scope.skillsPin,
    );
}

function wrap(
  tools: McpToolDef[],
  name: string,
  wrapper: (orig: (params: Record<string, unknown>) => Promise<unknown>, params: Record<string, unknown>) => Promise<unknown>,
): void {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return;
  const orig = tool.execute;
  tool.execute = (params) => wrapper((p) => Promise.resolve(orig(p)), params);
}

/** Wrap the note tools for a session narrowed to `scope` (see the module note) and/or pinned by `scope.skillsPin`. `grant`: the session is a typed key's. */
export function applyScopeWrappers(
  tools: McpToolDef[],
  store: Store,
  scope: TagScopeCtx,
  grant: boolean,
  /** query-notes built without the engine's searchVisibility: a search (text or meaning) runs there, filtered after. */
  searchQuery?: (params: Record<string, unknown>) => Promise<unknown>,
): void {
  const { allowed, raw, skillsPin } = scope;
  const scoped = raw !== null;
  if (!scoped && !skillsPin) return;
  const db = store.db as unknown as Db;
  const visible = (n: Note) => noteVisibleWithSkillsPin(db as never, n, allowed, raw, skillsPin);
  const skillsHiddenNow = () => Boolean(skillsPin && skillsHiddenForPin(db as never, skillsPin));
  const notFound = (id: unknown) => ({ error: "Note not found", error_type: "not_found", id: id ?? null });
  const forbidden = (msg: string) => ({
    error: "Forbidden",
    error_type: "tag_scope_violation",
    message: raw ? `${msg} (this key is held to: ${raw.join(", ")})` : msg,
    ...(raw ? { scoped_tags: raw } : {}),
  });
  const resolveVisible = (ref: string): Note | null => {
    try {
      return resolveNote(db, ref, visible);
    } catch {
      // An ambiguous reference is never resolved for a narrowed session: its candidates could be hidden.
      return null;
    }
  };
  const scrub = (n: any): any => {
    if (n && Array.isArray(n.links)) n.links = filterHydratedLinksByVisibility(db as never, n.links, allowed, raw, skillsPin);
    if (scoped || skillsHiddenNow()) {
      if (n && Array.isArray(n.warnings)) delete n.warnings;
    }
    if (scoped && n && n.validation_status) {
      const v = scrubValidationStatusByScope(n.validation_status, allowed, raw);
      if (v === undefined) delete n.validation_status;
      else n.validation_status = v;
    }
    return scoped ? scrubNoteTagsByScope(n, allowed, raw) : n;
  };
  const scrubWrite = (result: any): any => {
    if (!result || typeof result !== "object") return result;
    if (Array.isArray(result)) return result.map(scrub);
    if ("error" in result) return result;
    if (Array.isArray(result.notes)) return { ...result, notes: result.notes.map(scrub) };
    if ("id" in result && "tags" in result) return scrub(result);
    return result;
  };
  const scopeQueryTag = (v: unknown): unknown => {
    if (typeof v === "string") return tagVisibleInScope(v.replace(/^#/, ""), allowed, raw) ? v : OUT_OF_SCOPE_QUERY_TAG;
    if (Array.isArray(v)) return v.map(scopeQueryTag);
    return v;
  };

  wrap(tools, "query-notes", async (orig, params) => {
    const p = params as any;
    const historyRef = p?.versions?.note_id;
    if (typeof historyRef === "string") {
      if (!resolveVisible(historyRef)) return notFound(historyRef);
      if (grant || Boolean(skillsPin)) {
        const v = p.versions;
        if (v.version_ix !== undefined || v.import_ix !== undefined || v.origin !== undefined) return { error: "Version not found", error_type: "not_found", id: historyRef };
        return { versions: [], total: 0 };
      }
    }
    if (typeof p?.id === "string" && p.id && p.aggregate === undefined && !p.versions) {
      if (!resolveVisible(p.id)) return notFound(p.id);
    }
    if (typeof p?.near?.note_id === "string" && !resolveVisible(p.near.note_id)) {
      return { error: "Anchor note not found", error_type: "not_found", note_id: p.near.note_id };
    }
    // T-641 C3: explicit query for skill records while skills_pin withholds them returns empty + one withheld indicator.
    if (
      skillsHiddenNow() &&
      p?.id === undefined &&
      !p?.versions &&
      p?.aggregate === undefined &&
      queryAsksForSkills(db as never, p?.type, p?.tag)
    ) {
      return { notes: [], withheld: true };
    }
    let next: Record<string, unknown> = params;
    if (scoped) {
      for (const key of ["tag", "type", "exclude_tags", "excludeTags", "exclude_tag"]) {
        if (p?.[key] === undefined) continue;
        const scopedVal = scopeQueryTag(p[key]);
        if (JSON.stringify(scopedVal) !== JSON.stringify(p[key])) next = { ...next, [key]: scopedVal };
      }
    }
    // A search runs without the engine's visible-only ranking (a temporary FTS table the Durable Object refuses) and
    // is filtered below; everything else (lists, cursor pages) keeps the engine's visibility.
    const isSearch = (typeof p?.search === "string" && p.search !== "") || p?.near_text !== undefined;
    if (scoped && isSearch && p?.cursor !== undefined) return { error: "A search with a cursor isn't available to a key held to some types; ask for a higher limit instead.", error_type: "invalid_query", field: "cursor" };
    const result: any = await (isSearch && searchQuery ? searchQuery(next) : orig(next));
    if (p?.aggregate && Array.isArray(result) && result.every((r: any) => r && typeof r === "object" && "group" in r && "value" in r && !("id" in r))) {
      return scoped && p.aggregate?.group_by === "tag" ? result.filter((r: any) => typeof r.group === "string" && tagVisibleInScope(r.group, allowed, raw)) : result;
    }
    if (result && typeof result === "object" && "versions" in result && Array.isArray(result.versions)) {
      if (grant || Boolean(skillsPin)) return { versions: [], total: 0 };
      return result;
    }
    const isList = Array.isArray(result);
    if (isList || (result && typeof result === "object" && Array.isArray(result.notes))) {
      const engineWarnings: unknown[] = !isList && Array.isArray(result.warnings) ? result.warnings : [];
      const raws: any[] = isList ? result : result.notes;
      let notes: any[] = raws.filter(visible);
      const hiddenAfter = skillsHiddenNow();
      // In the engine's order (search_any_word before scan, as on a box); search_any_word only over visible records.
      const warnings =
        scoped || hiddenAfter
          ? engineWarnings.filter((w) => SCOPE_SAFE.includes(warningCode(w) as string) || (warningCode(w) === "search_any_word" && notes.length > 0))
          : engineWarnings;
      const fellBack = engineWarnings.some((w) => warningCode(w) === "search_any_word");
      const literal = p?.search_mode === undefined || p?.search_mode === "literal";
      // Only when the page wasn't full: a full page of hidden records may have crowded out a visible one holding every
      // word, and then "no record holds every word" would be false (the limit counts before the scope on this door);
      // the key gets what it got before the fallback existed. 50 is the engine's query-notes default (core mcp.ts).
      const limit = typeof p?.limit === "number" ? p.limit : 50;
      const pageFull = limit >= 0 && raws.length >= limit;
      if (!fellBack && notes.length === 0 && !pageFull && typeof p?.search === "string" && literal && !warnings.some((w) => warningCode(w) === "search_auto")) {
        const anyWord = anyWordFallbackQuery(p.search);
        if (anyWord) {
          const again: any = await (searchQuery ?? orig)({ ...next, search: anyWord, search_mode: "advanced" });
          const partial = (Array.isArray(again) ? again : Array.isArray(again?.notes) ? again.notes : []).filter(visible);
          if (partial.length > 0) {
            notes = partial;
            warnings.unshift(searchAnyWordWarning(p.search, p.sort !== undefined));
          }
        }
      }
      notes = notes.map(scrub);
      if (isList && warnings.length === 0) return notes;
      return { notes, ...(!isList && "next_cursor" in result ? { next_cursor: result.next_cursor } : {}), ...(warnings.length > 0 ? { warnings } : {}) };
    }
    if (result && typeof result === "object" && "id" in result && "tags" in result) {
      return visible(result) ? scrub(result) : notFound(p?.id);
    }
    return result;
  });

  wrap(tools, "list-tags", async (orig, params) => {
    if (scoped) {
      const single = typeof (params as any).tag === "string" ? ((params as any).tag as string) : null;
      if (single !== null && !tagVisibleInScope(single.replace(/^#/, ""), allowed, raw)) {
        return { error: "Tag not found", error_type: "tag_not_found", tag: single };
      }
    }
    const result: any = await orig(params);
    if (Array.isArray(result)) {
      const afterScope = scoped ? result.filter((t: any) => typeof t?.name === "string" && tagVisibleInScope(t.name, allowed, raw)) : result;
      return await scrubTagCountsForHiddenSkills(store, afterScope, skillsPin);
    }
    if (skillsPin && result && typeof result === "object" && typeof result.count === "number" && typeof result.name === "string") {
      const [scrubbed] = await scrubTagCountsForHiddenSkills(store, [result], skillsPin);
      return scrubbed;
    }
    if (scoped && result && typeof result === "object" && result.error_type === "tag_not_found" && "did_you_mean" in result) {
      const { did_you_mean: _hidden, ...rest } = result;
      return rest;
    }
    return result;
  });

  wrap(tools, "find-path", async (orig, params) => {
    let result: any;
    try {
      result = await orig(params);
    } catch (e: any) {
      if (e?.error_type === "not_found") return null;
      throw e;
    }
    if (!result || typeof result !== "object" || !Array.isArray(result.path)) return result;
    for (const id of result.path as string[]) {
      const note = await store.getNote(id);
      if (!note || !visible(note)) return null;
    }
    return result;
  });

  wrap(tools, "doctor", async (orig, params) => {
    if ((params as any)?.deep) {
      return { error: "Forbidden", error_type: "insufficient_scope", message: "deep history audit requires an unrestricted session" };
    }
    const docScope = doctorScopeWithSkillsPin(db as never, allowed, raw, skillsPin);
    if (!docScope) return await orig(params);
    return await store.doctor({ allowedTags: docScope.allowedTags, noteTagsInScope: docScope.noteTagsInScope });
  });

  if (scoped) {
    wrap(tools, "create-note", async (orig, params) => {
      const items = Array.isArray((params as any).notes) ? (params as any).notes : [params];
      for (const rawItem of items) {
        const item = mergeTypesIntoTags(rawItem as Record<string, unknown>, "create") as any;
        const tags = Array.isArray(item.tags) ? (item.tags as string[]) : [];
        if (!tagsWithinScope(tags, allowed, raw)) return forbidden("create: a record must carry a type this key may write, and only those");
      }
      return scrubWrite(await orig(params));
    });
  }

  wrap(tools, "update-note", async (orig, params) => {
    const items = Array.isArray((params as any).notes) ? (params as any).notes : [params];
    for (const rawItem of items) {
      const item = mergeTypesIntoTags(rawItem as Record<string, unknown>, "update") as any;
      if (!scoped) {
        // A pinned pass only (T-641), as on the box (mcp-tools.ts update-note): a record that exists and is hidden reads
        // as not found. Anything else is the engine's: it resolves a path through the same visibility, and a missing
        // record may be created (`if_missing: "create"`).
        const id = item.id ?? item.note_id;
        if (typeof id === "string" && id) {
          const hidden = await store.getNote(id);
          if (hidden && !visible(hidden)) return notFound(id);
        }
        continue;
      }
      const ref = item.id ?? item.note_id ?? item.path;
      if (typeof ref !== "string" || !ref) continue;
      const existing = resolveVisible(ref);
      if (!existing) return notFound(ref);
      const { projected, added, removed } = projectTagUpdate(existing.tags, item.tags?.add, item.tags?.remove);
      if (!tagsWithinScope(projected, allowed, raw, added, removed)) return forbidden("update: the record must keep a type this key may write, and change only those");
    }
    return scrubWrite(await orig(params));
  });

  wrap(tools, "delete-note", async (orig, params) => {
    const ref = (params as any).id ?? (params as any).note_id ?? (params as any).path;
    if (typeof ref === "string" && ref && !resolveVisible(ref)) return notFound(ref);
    return await orig(params);
  });
}
