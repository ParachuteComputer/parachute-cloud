/**
 * The few tag-scope helpers Cloud needs that the engine's REST layer (`core/src/rest/scope.ts`) does not export
 * (T-700 C-2). Every rule here is the engine's: a typed key's scope is built by `expandTokenTagScopeNow`, the box's
 * own, and visibility is `noteVisibleWithSkillsPin` / `tagVisibleInScope`. Cloud keeps only what its own surfaces
 * (live subscriptions, the socket, MCP's visibility seams, the typed-key pre-gate) call outside the REST handlers.
 */
import type { Note, Store } from "@openparachute/core/src/types.js";
import { getNoteTags, type NoteVisible } from "@openparachute/core/src/notes.js";
import {
  buildNoteVisibility,
  expandTokenTagScopeNow,
  noteVisibleWithSkillsPin,
  tagVisibleInScope,
  OUT_OF_SCOPE_QUERY_TAG,
} from "@openparachute/core/src/rest/scope.js";
import { type PrivateTagsHost, type TagScopeCtx } from "@openparachute/core/src/rest/host.js";

/** A Cloud vault has no `private_tags` (cloud-door-host.ts answers `none` too): what the engine's scope code is handed. */
export const NO_PRIVATE_TAGS: PrivateTagsHost = { privateTags: () => ({ state: "none" }) };

/** The engine's visibility predicate for a scope + skills_pin, with the per-tag rule its SQL arms use (core notes.ts NoteVisible). */
export function scopeVisibility(db: Store["db"], scope: TagScopeCtx): NoteVisible | undefined {
  return buildNoteVisibility(db as never, scope.allowed, scope.raw, scope.skillsPin);
}

/** By id: is the record visible under this scope + skills_pin? */
export function idVisibility(db: Store["db"], scope: TagScopeCtx): ((noteId: string) => boolean) | undefined {
  if (scope.raw === null && !scope.skillsPin) return undefined;
  return (noteId: string) =>
    noteVisibleWithSkillsPin(db as never, { tags: getNoteTags(db as never, noteId) } as Note, scope.allowed, scope.raw, scope.skillsPin);
}

/**
 * Whether a key or ticket carries a tag scope. An empty allowlist (`[]`) IS scoped (permits zero tags) and must
 * never be treated as unscoped (`null`/`undefined`).
 */
export function isTagScoped(scopedTags: readonly string[] | null | undefined): scopedTags is readonly string[] {
  return Array.isArray(scopedTags);
}

/**
 * The scope for a typed key's `roots`, read from the vault's tag hierarchy now: the engine's expansion (each root,
 * its subtypes, the legacy aliases). A Cloud vault has no `private_tags`, so none are carved out.
 */
export function tagScopeFor(store: Store, roots: string[]): TagScopeCtx {
  // A scope that names nothing sees nothing (the engine reads an empty list as "no scope", the whole vault).
  if (roots.length === 0) return { allowed: new Set(), raw: [] };
  // Cloud grants do not carry folder paths yet (PUT /api/grants refuses `paths`).
  const allowed = expandTokenTagScopeNow(store, roots, null, []);
  // No expansion for named roots is never "no scope" (`NO_TAG_SCOPE`, the whole vault): it is those names and no more.
  if (!allowed) return { allowed: new Set(), raw: [...roots] };
  return { allowed, raw: [...roots] };
}

/**
 * A query's tag filters (`tag`, `type`, `exclude_tag`, `exclude_tags`, comma lists or repeated) with every name the
 * scope can't see rewritten to the engine's `OUT_OF_SCOPE_QUERY_TAG`: the answer is then the same as for a tag that
 * doesn't exist. Used where a query string reaches the engine outside the REST handlers (live subscriptions, the
 * socket, attachment listings). Returns the params unchanged (the same object) when nothing needed rewriting.
 */
export function scopeQueryParams(params: URLSearchParams, scope: TagScopeCtx): URLSearchParams {
  if (scope.raw === null) return params;
  const out = new URLSearchParams(params);
  let changed = false;
  for (const key of ["tag", "type", "exclude_tag", "exclude_tags"]) {
    const values = params.getAll(key);
    if (values.length === 0) continue;
    const scoped = values.map((v) =>
      v
        .split(",")
        .map((t) => {
          const bare = t.trim().replace(/^#/, "");
          if (bare === "" || tagVisibleInScope(bare, scope.allowed, scope.raw)) return t;
          changed = true;
          return OUT_OF_SCOPE_QUERY_TAG;
        })
        .join(","),
    );
    out.delete(key);
    for (const v of scoped) out.append(key, v);
  }
  return changed ? out : params;
}
