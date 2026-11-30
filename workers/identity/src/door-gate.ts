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
import { findPubkeyUser, placeholderAddress } from "./nostr-auth.ts";
import type { OAuthDeps } from "./oauth-shared.ts";

/**
 * Whether `user` is this single-owner door's owner: the key-only account OWNER_PUBKEY's first sign-in made (known by
 * the address it was given, which no other account can hold), or the account OWNER_PUBKEY is linked to now. The same
 * two tests as the browser sign-in link (account-session-link.ts). False on a door with no owner key.
 */
export async function isDoorOwner(db: D1Database, deps: Pick<OAuthDeps, "ownerPubkey">, user: { id: string; email: string }): Promise<boolean> {
  if (!deps.ownerPubkey) return false;
  if (user.email === placeholderAddress(deps.ownerPubkey)) return true;
  return (await findPubkeyUser(db, deps.ownerPubkey))?.id === user.id;
}

/** Whether `user` is a guest of a single-owner door: any account there but the owner's. Always false on Cloud. */
export async function isDoorGuest(db: D1Database, deps: Pick<OAuthDeps, "ownerPubkey">, user: { id: string; email: string }): Promise<boolean> {
  return !!deps.ownerPubkey && !(await isDoorOwner(db, deps, user));
}
