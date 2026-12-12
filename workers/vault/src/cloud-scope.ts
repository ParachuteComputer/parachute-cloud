/**
 * The few tag-scope helpers Cloud needs that the engine's REST layer (`core/src/rest/scope.ts`) does not export
 * (T-700 C-2). Every rule here is the engine's: a typed key's scope is built by `expandTokenTagScopeNow`, the box's
 * own, and visibility is `noteVisibleWithSkillsPin` / `tagVisibleInScope`. Cloud keeps only what its own surfaces
 * (live subscriptions, the socket, MCP's hydrated links, the typed-key pre-gate) call outside the REST handlers.
 */
import type { Note, Store } from "@openparachute/core/src/types.js";
import {
  expandTokenTagScopeNow,
  noteVisibleWithSkillsPin,
  scrubNoteTagsByScope,
  tagVisibleInScope,
  OUT_OF_SCOPE_QUERY_TAG,
} from "@openparachute/core/src/rest/scope.js";
import { NO_TAG_SCOPE, type TagScopeCtx } from "@openparachute/core/src/rest/host.js";

/**
 * The scope for a typed key's `roots`, read from the vault's tag hierarchy now: the engine's expansion (each root,
 * its subtypes, the legacy aliases). A Cloud vault has no `private_tags`, so none are carved out.
 */
export function tagScopeFor(store: Store, roots: string[]): TagScopeCtx {
  // A scope that names nothing sees nothing (the engine reads an empty list as "no scope", the whole vault).
  if (roots.length === 0) return { allowed: new Set(), raw: [] };
  const allowed = expandTokenTagScopeNow(store, roots, []);
  if (!allowed) return NO_TAG_SCOPE;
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

type LinkEnd = { tags?: string[] } | null | undefined;

/** Hydrated links whose both ends are visible (tag scope and `skills_pin`), each end's tags scrubbed if tag-scoped. */
export function filterHydratedLinksByVisibility<T>(
  db: Store["db"],
  links: T[],
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): T[] {
  if (rawRoots === null && !skillsPin) return links;
  const visible = (end: LinkEnd) => !end || noteVisibleWithSkillsPin(db, end as Note, allowed, rawRoots, skillsPin);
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
