/**
 * The gate on a single-owner door (T-476, sharing, second slice). Until now such a door was closed to strangers only
 * because it can't send mail: its sign-up pages are Parachute Cloud's, and nothing else said "one owner" where an
 * account, a vault or a key is made. With guests it needs to say so. On a door with an owner key (env OWNER_PUBKEY):
 *
 *   - **Sign-up is closed.** No sign-in link or code is ever minted there, and a proven link makes no account
 *     (auth-handlers.ts). An account is made in exactly two ways: the owner's first signed request (nostr-auth.ts
 *     bootstrapOwner), and an invite the owner sent being accepted (door-guests.ts).
 *   - **A guest holds nothing.** Every account that isn't the owner's is a guest: it can hold no vault (its vault
 *     limit is 0), and the account door refuses it everything but its own few routes (account-api.ts requireAccount,
 *     default deny) and its MCP (account-mcp-http.ts). What a guest reaches is a vault it was invited to, through a
 *     member token (door-guests.ts), at its level, never admin.
 *
 * Parachute Cloud sets no owner key: nothing here applies there.
 */
import { NOT_GUESTS, findPubkeyUser, placeholderAddress } from "./nostr-auth.ts";
import type { OAuthDeps } from "./oauth-shared.ts";

/**
 * Whether `user` is this single-owner door's owner: the key-only account OWNER_PUBKEY's first sign-in made (known by
 * the address it was given, which no other account can hold), or the account OWNER_PUBKEY is linked to now; and,
 * only while OWNER_PUBKEY names no account at all, the door's first account that isn't a guest's (the owner after an OWNER_PUBKEY change).
 * Never an account marked as a guest. False on a door with no owner key.
 */
export async function isDoorOwner(db: D1Database, deps: Pick<OAuthDeps, "ownerPubkey">, user: { id: string; email: string }): Promise<boolean> {
  if (!deps.ownerPubkey) return false;
  // A guest is marked when it is made (door-guests.ts), and a marked account is never the owner.
  if (await db.prepare("SELECT 1 AS x FROM door_guests WHERE user_id = ?").bind(user.id).first<number>("x")) return false;
  if (user.email === placeholderAddress(deps.ownerPubkey)) return true;
  const linked = await findPubkeyUser(db, deps.ownerPubkey);
  if (linked) return linked.id === user.id;
  // OWNER_PUBKEY names nobody here: no account holds its address and it is linked to none. That is the owner whose
  // setting was changed before the new key was linked. They are still the door's first account that isn't a guest's (the bootstrap makes
  // it when only guests' accounts exist, nostr-auth.ts), signing in with the key that is linked, and they keep the account door
  // so they can link the new one. Once OWNER_PUBKEY is linked to an account, only that account is the owner: this
  // rule is off, and an old key that should no longer sign in is unlinked there (DELETE /account/pubkeys/<key>).
  if (await db.prepare("SELECT 1 AS x FROM users WHERE email = ?").bind(placeholderAddress(deps.ownerPubkey)).first<number>("x")) return false;
  const first = await db.prepare(`SELECT u.id ${NOT_GUESTS} ORDER BY u.created_at, u.rowid LIMIT 1`).first<string>("id");
  return first === user.id;
}

/** A browser session of `userId` counts for nothing on a single-owner door when that account is a guest's. */
export async function isGuestSession(db: D1Database, deps: Pick<OAuthDeps, "ownerPubkey">, userId: string): Promise<boolean> {
  if (!deps.ownerPubkey) return false;
  const user = await db.prepare("SELECT id, email FROM users WHERE id = ?").bind(userId).first<{ id: string; email: string }>();
  return !user || !(await isDoorOwner(db, deps, user));
}

/** Whether `user` is a guest of a single-owner door: any account there but the owner's. Always false on Cloud. */
export async function isDoorGuest(db: D1Database, deps: Pick<OAuthDeps, "ownerPubkey">, user: { id: string; email: string }): Promise<boolean> {
  return !!deps.ownerPubkey && !(await isDoorOwner(db, deps, user));
}
