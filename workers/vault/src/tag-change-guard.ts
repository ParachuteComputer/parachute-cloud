/**
 * Cloud's holder source for the engine's one tag-change guard (core `tag-change-guard.ts` `tagChangeGuard`, scope gap 6,
 * T-576 C2). The policy, the graph walk and the refusal words are the engine's, the same a box runs; this file only
 * says what decides who sees what in a Cloud vault:
 *
 * - keys: the vault's in-force typed-key grants (its SQLite `grants` table, core `grants.ts`), each named by its grant
 *   id (the name the owner files and revokes it by) and reaching the types it lists;
 * - private_tags: none (a Cloud vault has no vault.yaml);
 * - the published tag: `publish`.
 *
 * So an admin caller's rename, merge, delete or re-parent that touches one of those is refused 409 `tag_in_use` until
 * it passes `force`; any other caller (an owner write key on `/api/types/*` or `manage-types`, T-581) is refused 403
 * `insufficient_scope`, `force` or not.
 */
import { grantReach, grantState, listGrants } from "@openparachute/core/src/grants.js";
import {
  forceFlag,
  parentsChange as coreParentsChange,
  tagChangeGuard,
  type TagChange,
  type TagChangeRefusal,
  type TagHolders,
} from "@openparachute/core/src/tag-change-guard.js";
import { stripTagHash } from "@openparachute/core/src/tag-hierarchy.js";
import type { Store } from "@openparachute/core/src/types.js";

export { forceFlag, type TagChange, type TagChangeRefusal };

/** What decides who sees what in this Cloud vault. A grants table that can't be read is said so (the guard refuses). */
export function cloudTagHolders(store: Store, now: Date = new Date()): TagHolders {
  let keys: TagHolders["keys"];
  try {
    const db = store.db as unknown as Parameters<typeof listGrants>[0];
    keys = listGrants(db)
      .filter((g) => grantState(g, now) === "in_force")
      .map((g) => ({ name: g.id, tags: grantReach(g).types }))
      .filter((k) => k.tags.length > 0);
  } catch (err) {
    keys = { unreadable: (err as Error)?.message ?? String(err) };
  }
  return { keys, privateTags: [], publishedTag: "publish" };
}

/** The guard with Cloud's holders: null to go ahead, or the refusal (status and body) to send. */
export function cloudTagChangeGuard(
  store: Store,
  change: TagChange,
  caller: { admin: boolean; scoped: boolean; force: boolean; vaultName?: string },
): TagChangeRefusal | null {
  return tagChangeGuard(store, change, () => cloudTagHolders(store), caller);
}

/** Whether `parents` differs from the declared parents `tag` has now (names read without a leading `#`). */
export function parentsChange(store: Store, tag: string, parents: string[] | null): boolean {
  return coreParentsChange(store, stripTagHash(tag), parents ? parents.map(stripTagHash).filter(Boolean) : null);
}
