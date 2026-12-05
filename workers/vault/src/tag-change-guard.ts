/**
 * Non-admin write fence for live typed-key grants and the published tag (T-581).
 *
 * Mirrors the box's `tag-change-guard.ts` fence for Cloud's own primitives: Cloud vaults have no `private_tags`,
 * and live typed-key grants live in the vault's SQLite `grants` table (`listGrants(db)` + `grantState` + `grantReach`,
 * core `grants.ts`). A rename, merge, delete or re-parent that changes what an in-force grant or the `publish` tag
 * reaches requires admin — even when a write caller passes `force: true` / `?force=true`.
 */
import { grantReach, grantState, listGrants } from "@openparachute/core/src/grants.js";
import { stripTagHash } from "@openparachute/core/src/tag-hierarchy.js";
import type { Store } from "@openparachute/core/src/types.js";

const PUBLISHED_TAG = "publish";

export type TagChange =
  | { kind: "rename"; from: string; to: string }
  | { kind: "merge"; sources: string[]; target: string }
  | { kind: "delete"; tag: string }
  | { kind: "reparent"; tag: string; parents: string[] | null };

function ancestorsOf(store: Store, tag: string): Set<string> {
  const h = store.getTagHierarchy();
  const parentsOf = new Map<string, string[]>();
  for (const [parent, children] of h.childrenOf) {
    for (const c of children) parentsOf.set(c, [...(parentsOf.get(c) ?? []), parent]);
  }
  const out = new Set<string>();
  const walk = [tag];
  while (walk.length > 0) {
    for (const p of parentsOf.get(walk.pop()!) ?? []) {
      if (p === tag || p === "_default" || out.has(p)) continue;
      out.add(p);
      walk.push(p);
    }
  }
  return out;
}

function reaches(store: Store, holder: string, name: string): boolean {
  if (holder === name || name.startsWith(`${holder}/`)) return true;
  for (const a of ancestorsOf(store, name)) if (a === holder || a.startsWith(`${holder}/`)) return true;
  return false;
}

function touches(store: Store, change: TagChange, holder: string): boolean {
  const under = (name: string) => holder === name || holder.startsWith(`${name}/`);
  const underAnyCase = (name: string) => {
    const lh = holder.toLowerCase();
    const ln = name.toLowerCase();
    return under(name) || lh === ln || lh.startsWith(`${ln}/`) || ln.startsWith(`${lh}/`);
  };
  switch (change.kind) {
    case "rename":
      return underAnyCase(change.from) || under(change.to) || reaches(store, holder, change.from) || reaches(store, holder, change.to);
    case "merge":
      return [...change.sources, change.target].some((n) => holder === n || reaches(store, holder, n));
    case "delete":
      return holder === change.tag || reaches(store, holder, change.tag);
    case "reparent": {
      for (const a of ancestorsOf(store, change.tag)) if (a === holder || a.startsWith(`${holder}/`)) return true;
      return (change.parents ?? []).some((p) => reaches(store, holder, p));
    }
  }
}

function normalized(change: TagChange): TagChange {
  switch (change.kind) {
    case "rename":
      return { kind: "rename", from: stripTagHash(change.from), to: stripTagHash(change.to) };
    case "merge":
      return { kind: "merge", sources: change.sources.map(stripTagHash), target: stripTagHash(change.target) };
    case "delete":
      return { kind: "delete", tag: stripTagHash(change.tag) };
    case "reparent":
      return { kind: "reparent", tag: stripTagHash(change.tag), parents: change.parents?.map(stripTagHash) ?? null };
  }
}

/** Whether `parents` differs from the declared parents `tag` currently has. */
export function parentsChange(store: Store, tag: string, parents: string[] | null): boolean {
  const cleanTag = stripTagHash(tag);
  const h = store.getTagHierarchy();
  const now = new Set<string>();
  for (const [parent, children] of h.childrenOf) if (children.has(cleanTag)) now.add(parent);
  const next = new Set((parents ?? []).map(stripTagHash).filter(Boolean));
  return now.size !== next.size || [...next].some((p) => !now.has(p));
}

export interface TagFenceHit {
  message: string;
  keys: string[];
  published_tag?: string;
}

/**
 * Check whether a non-admin write tag/type change touches any live typed-key grant or the `publish` tag.
 * Returns null when nothing fenced is touched; otherwise the admin-required refusal details.
 */
export function writeTagFenceHit(store: Store, change: TagChange, now: Date = new Date()): TagFenceHit | null {
  const named = normalized(change);
  const hits = (name: string) => touches(store, named, stripTagHash(name));
  const db = store.db as unknown as Parameters<typeof listGrants>[0];
  let grantNames: string[] = [];
  let unreadable = false;
  try {
    grantNames = listGrants(db)
      .filter((g) => grantState(g, now) === "in_force")
      .filter((g) => grantReach(g).types.some((t) => hits(t)))
      .map((g) => g.id);
  } catch {
    unreadable = true;
  }
  const publishedHit = hits(PUBLISHED_TAG);
  if (grantNames.length === 0 && !publishedHit && !unreadable) return null;

  const what: string[] = [];
  if (grantNames.length > 0) what.push(`what ${grantNames.length} key${grantNames.length === 1 ? "" : "s"} can see (${grantNames.join(", ")})`);
  if (publishedHit) what.push(`which notes are public (the published tag, ${PUBLISHED_TAG})`);
  if (unreadable) what.push("possibly what keys can see (the grants could not be read)");
  return {
    message: `This change would change ${what.join(" and ")}. Overriding key tag-scopes or the published tag requires admin.`,
    keys: grantNames,
    ...(publishedHit ? { published_tag: PUBLISHED_TAG } : {}),
  };
}
