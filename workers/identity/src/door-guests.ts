/**
 * Guests on a single-owner door (T-476, sharing, second slice; behind the gate of door-gate.ts). The owner's side, the
 * lists, leave and names are vault-members.ts, the same code Parachute Cloud runs. What differs on a door that sends
 * no mail is how an invite travels and how the person proves who they are:
 *
 *   POST /account/vaults/<v>/invites   (the owner; vault-members.ts) → 201 {…, sent: false, link, code, passed_to}
 *        `link` and `code` are for the owner to pass on, apart. `passed_to` lists the trusted doors that were told, so
 *        the invite also shows in the person's account there (door-shares.ts, by a hash of the address).
 *   POST /account/invites/accept
 *        {id | code, statement}                    a trusted door's sign-in statement (door-statements.ts) whose proven
 *                                                  address is the invited one. That door proved the address, so no
 *                                                  second code is asked.
 *        {code, pass_code}  + Authorization: Nostr  the person's own key signs the request (NIP-98, as a box's accept),
 *                                                  and `pass_code` is the 6-digit code the owner passed on. Five wrong
 *                                                  codes close the invite.
 *   POST /account/invites/join          → 409 no_mail (this door mails no code; `look` says how to join instead)
 *   POST /account/member-token  {vault, statement}   or the guest's own account token (Bearer) with {vault}
 *        → 200 {token, expires_at, vault, level, url, name}: a 60-second token for that one member on that one vault,
 *          at their level, never admin. The member row is read live at every mint (vaults.ts memberLevel), and ending
 *          it tells the vault to refuse every token of theirs from its next request (vault-members.ts endMember), so
 *          what a member holds is theirs alone and can be ended.
 *
 * Who a statement's person is here: the guest account bound to that (issuer, subject) at their first accept
 * (door_identities). Later statements are matched on that pair, never on the address alone.
 *
 * A guest account holds nothing: no vault (limit 0), no key but their own, and the account door refuses it everything
 * but the invite and shared lists, leave, and this file's routes (door-gate.ts).
 */
import { requireAccount } from "./account-api.ts";
import { withAnyOrigin } from "./account-keys.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import { randomNumericCode, sha256Hex, timingSafeEqualString } from "./crypto.ts";
import { isDoorOwner } from "./door-gate.ts";
import {
  DoorStatementError,
  callDoor,
  inviteEmailHash,
  readCapped,
  readDoorJson,
  signInviteNotice,
  verifySignInStatement,
  type SignInStatement,
} from "./door-statements.ts";
import {
  NostrAuthError,
  extractNostrEvent,
  findPubkeyUser,
  isNostrAuthorization,
  isPlaceholderAddress,
  placeholderAddress,
  verifyNostrRequest,
} from "./nostr-auth.ts";
import { billingModeOf, jsonResponse, vaultAdvertisedUrl, type OAuthDeps } from "./oauth-shared.ts";
import { checkAndBumpNostrSignin, clientIp } from "./rate-limit.ts";
import { signAccessToken } from "./tokens.ts";
import { createUser, getUserByEmail, getUserById, type User } from "./users.ts";
import { admitMember, noInvite, stillUsable, usableInvite, type InviteRow } from "./vault-members.ts";
import { memberLevel, type Vault } from "./vaults.ts";

/** The `client_id` on a member token: not a registered client, and none of Parachute's own (it manages nothing). */
export const MEMBER_TOKEN_CLIENT_ID = "parachute-member";
/** A member token's life: one hop. Short enough that it needs no registry row (as vault-call.ts's own hops). */
export const MEMBER_TOKEN_TTL_SECONDS = 60;
/** Wrong pass codes before the invite closes. */
export const PASS_CODE_MAX_TRIES = 5;
const MAX_BODY_BYTES = 16 * 1024;

const json = (status: number, body: unknown) => withAnyOrigin(jsonResponse(body, status, { "cache-control": "no-store" }));
const err = (status: number, error: string, message: string) => json(status, { error, message });
const nowOf = (deps: OAuthDeps) => deps.now?.() ?? new Date();

/** How a person joins an invite at this door, for `look`: with a trusted door's account, or with their own key. */
export function doorJoinWays(deps: OAuthDeps, inviteId: string): { join: "link"; id: string; with: { doors: string[]; key: true } } {
  // `id` is the invite's handle, not its secret: it lets the invite page hand the person to a trusted door's own
  // join page (which accepts only with that door's statement for the invited address).
  return { join: "link", id: inviteId, with: { doors: deps.trustedIssuers ?? [], key: true } };
}

// --- the owner's side: the invite is passed on -------------------------------------------------------------------------

/**
 * A new invite on a door that can't mail: make the 6-digit code the owner passes on beside the link (kept only as a
 * hash), and tell each trusted door, so the invite shows in the account there that has the address. The notice
 * carries a hash of the address, never the address. A door that can't be told is left out of `passed_to`; the link
 * and code work regardless.
 */
export async function passOnInvite(
  db: D1Database,
  deps: OAuthDeps,
  i: { id: string; email: string; vault: string; from: string | null; name: string; can: "read" | "write"; expiresAt: string; link: string },
): Promise<{ link: string; code: string; passed_to: string[] }> {
  const code = randomNumericCode(6);
  // The codes of invites no longer open go first.
  await db.prepare("DELETE FROM door_invite_passes WHERE invite_id NOT IN (SELECT id FROM vault_invites WHERE state = 'open')").run();
  await db
    .prepare("INSERT INTO door_invite_passes (invite_id, pass_hash, tries) VALUES (?, ?, 0)")
    .bind(i.id, await sha256Hex(`${i.id}:${code}`))
    .run();
  const passedTo: string[] = [];
  for (const door of deps.trustedIssuers ?? []) {
    try {
      const notice = await signInviteNotice(
        db,
        deps,
        { invite_id: i.id, email_hash: await inviteEmailHash(i.email), vault: i.vault, from: i.from, name: i.name, can: i.can, expires_at: i.expiresAt },
        door,
      );
      const res = await callDoor(deps, `${door}/account/door-invites`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ notice }),
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) passedTo.push(door);
      else console.warn(`event=door_invite_notice_refused status=${res.status}`);
    } catch {
      console.warn("event=door_invite_notice_failed");
    }
  }
  return { link: i.link, code, passed_to: passedTo };
}

// --- who a guest is ------------------------------------------------------------------------------------------------------

const live = (u: User | null): u is User => !!u && u.deletedAt === null && u.suspendedAt === null;

/** The guest account a trusted door's statement names, if they have been let in here before. Never makes one. */
async function guestOfStatement(db: D1Database, st: SignInStatement): Promise<User | null> {
  const row = await db.prepare("SELECT user_id FROM door_identities WHERE issuer = ? AND subject = ?").bind(st.issuer, st.subject).first<{ user_id: string }>();
  return row ? getUserById(db, row.user_id) : null;
}

/**
 * The guest account for a statement's person, made on their first accepted invite: an account with the address the
 * trusted door proved, bound to their account there. Null when the address is already another account's here (the
 * owner's, or a guest bound to a different account at that door): nothing is merged on an address alone.
 */
async function guestForStatement(db: D1Database, deps: OAuthDeps, st: SignInStatement, now: Date): Promise<User | null> {
  const known = await guestOfStatement(db, st);
  if (known) return live(known) ? known : null;
  if (isPlaceholderAddress(st.email) || (await getUserByEmail(db, st.email))) return null;
  let user: User;
  try {
    user = await createUser(db, st.email, "", now, { emailVerified: true, billingMode: billingModeOf(deps) });
  } catch {
    // A racing accept by the same person made the account first: it is theirs if it is bound to them by now.
    const winner = await guestOfStatement(db, st);
    return live(winner) ? winner : null;
  }
  try {
    await db.batch([
      db.prepare("INSERT INTO door_identities (issuer, subject, user_id, created_at) VALUES (?, ?, ?, ?)").bind(st.issuer, st.subject, user.id, now.toISOString()),
      ...markGuest(db, user.id, now),
    ]);
  } catch {
    await db.prepare("DELETE FROM users WHERE id = ?").bind(user.id).run();
    const winner = await guestOfStatement(db, st);
    return live(winner) ? winner : null;
  }
  return (await getUserById(db, user.id)) ?? null;
}

/** What makes an account a guest, in the batch that binds it: marked (never the owner, door-gate.ts), and able to
 *  hold no vault (the operator's own lever, migration 0033, set to none). */
function markGuest(db: D1Database, userId: string, now: Date): D1PreparedStatement[] {
  return [
    db.prepare("INSERT INTO door_guests (user_id, created_at) VALUES (?, ?)").bind(userId, now.toISOString()),
    db.prepare("UPDATE users SET vault_limit_override = 0 WHERE id = ?").bind(userId),
  ];
}

/** A key's account, when it is a guest's: never the owner's, whichever way it was found. */
async function guestByKey(db: D1Database, deps: OAuthDeps, pubkey: string): Promise<User | null> {
  const linked = await findPubkeyUser(db, pubkey);
  return live(linked) && !(await isDoorOwner(db, deps, linked)) ? linked : null;
}

/**
 * The guest account a key signs in as, made on its first accepted invite: key-only, like the owner's (a placeholder
 * address no mail reaches), with the key linked. Null for the owner's key or an admin's (they are the owner).
 */
async function guestForKey(db: D1Database, deps: OAuthDeps, pubkey: string, now: Date): Promise<User | null> {
  if (pubkey === deps.ownerPubkey || deps.adminPubkeys?.includes(pubkey)) return null;
  if (await findPubkeyUser(db, pubkey)) return guestByKey(db, deps, pubkey);
  let user: User;
  try {
    user = await createUser(db, placeholderAddress(pubkey), "", now, { emailVerified: true, billingMode: billingModeOf(deps) });
  } catch {
    return guestByKey(db, deps, pubkey);
  }
  try {
    await db.batch([
      db.prepare("INSERT INTO user_pubkeys (pubkey, user_id, label, created_at) VALUES (?, ?, 'guest', ?)").bind(pubkey, user.id, now.toISOString()),
      ...markGuest(db, user.id, now),
    ]);
  } catch {
    await db.prepare("DELETE FROM users WHERE id = ?").bind(user.id).run();
    return guestByKey(db, deps, pubkey);
  }
  return (await getUserById(db, user.id)) ?? null;
}

// --- the router ----------------------------------------------------------------------------------------------------------

/** The paths that differ on a single-owner door; null for the rest (vault-members.ts serves them). */
export async function routeDoorGuests(db: D1Database, req: Request, deps: OAuthDeps, path: string): Promise<Response | null> {
  if (path === "/account/invites/join") {
    return req.method === "POST"
      ? err(409, "no_mail", "This Parachute sends no mail. Join with your Parachute Cloud account, or with your key in the Parachute app and the code you were given.")
      : err(405, "method_not_allowed", "use POST");
  }
  if (path === "/account/invites/accept") return req.method === "POST" ? accept(db, req, deps) : err(405, "method_not_allowed", "use POST");
  return null;
}

async function readBody(req: Request): Promise<{ bytes: Uint8Array; body: Record<string, unknown> } | null> {
  const bytes = (await readCapped(req, MAX_BODY_BYTES)) ?? (req.body ? null : new Uint8Array());
  if (!bytes) return null;
  try {
    const body = bytes.byteLength ? (JSON.parse(new TextDecoder().decode(bytes)) as unknown) : {};
    return body && typeof body === "object" && !Array.isArray(body) ? { bytes, body: body as Record<string, unknown> } : null;
  } catch {
    return null;
  }
}

const statementRefusal = (e: unknown) =>
  e instanceof DoorStatementError && e.code === "unreachable"
    ? err(503, "issuer_unreachable", "The Parachute that vouches for you couldn't be reached. Try again.")
    : err(401, "bad_statement", "That sign-in wasn't accepted here.");

async function accept(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const read = await readBody(req);
  if (!read) return noInvite();
  const { bytes, body } = read;
  const now = nowOf(deps);
  const nowIso = now.toISOString();

  if (typeof body.statement === "string") {
    // The trusted door's word comes first: nothing about an invite is said to a caller who has none.
    let st: SignInStatement;
    try {
      st = await verifySignInStatement(db, deps, body.statement);
    } catch (e) {
      return statementRefusal(e);
    }
    let found: { invite: InviteRow; vault: Vault } | null = null;
    if (typeof body.code === "string") found = await usableInvite(db, body.code, nowIso);
    else if (typeof body.id === "string" && body.id.length <= 64) {
      const row = await db.prepare("SELECT * FROM vault_invites WHERE id = ?").bind(body.id).first<InviteRow>();
      found = row ? await stillUsable(db, row, nowIso) : null;
    }
    // One answer whether the invite is gone or is for another address: the statement's holder learns nothing of it.
    if (!found || found.invite.to_email !== st.email) return noInvite();
    const user = await guestForStatement(db, deps, st, now);
    if (!user) return err(403, "wrong_account", "This invite can't be accepted as that account. Try once more; if it still can't, ask its owner.");
    return admitMember(db, deps, found, user, nowIso);
  }

  if (!isNostrAuthorization(req)) return err(401, "unauthorized", "Accept with your Parachute Cloud account, or sign the request with your key.");
  const fence = await checkAndBumpNostrSignin(deps.rateLimiter, clientIp(req), now);
  if (!fence.allowed) return err(429, "rate_limited", "Too many tries. Wait a few minutes.");
  let pubkey: string;
  try {
    const event = extractNostrEvent(req);
    await verifyNostrRequest(db, req, event, bytes, now);
    pubkey = event.pubkey;
  } catch (e) {
    if (e instanceof NostrAuthError) return err(401, "unauthorized", "Accepting an invite is signed with your key.");
    throw e;
  }
  const found = await usableInvite(db, body.code, nowIso);
  if (!found) return noInvite();
  // A try is taken before the code is looked at, in one statement, so tries made at the same moment each count: no
  // more than {@link PASS_CODE_MAX_TRIES} codes are ever compared for one invite. A right code gives its try back.
  const pass = await db
    .prepare("UPDATE door_invite_passes SET tries = tries + 1 WHERE invite_id = ? AND tries < ? RETURNING pass_hash, tries")
    .bind(found.invite.id, PASS_CODE_MAX_TRIES)
    .first<{ pass_hash: string; tries: number }>();
  if (!pass) return noInvite();
  const given = typeof body.pass_code === "string" ? body.pass_code.replace(/[\s-]+/g, "") : "";
  if (!/^\d{6}$/.test(given) || !timingSafeEqualString(await sha256Hex(`${found.invite.id}:${given}`), pass.pass_hash)) {
    if (pass.tries >= PASS_CODE_MAX_TRIES) {
      await db.prepare("UPDATE vault_invites SET state = 'taken_back', closed_at = ? WHERE id = ? AND state = 'open'").bind(nowIso, found.invite.id).run();
      return noInvite();
    }
    return err(401, "bad_code", "That code isn't right. It is the 6-digit code you were given with the link.");
  }
  // The code was right: its try comes back at once, whatever follows (the owner trying their own invite with the
  // right code takes nothing from the person it is for).
  await db.prepare("UPDATE door_invite_passes SET tries = MAX(tries - 1, 0) WHERE invite_id = ?").bind(found.invite.id).run();
  const user = await guestForKey(db, deps, pubkey, now);
  if (!user) return err(409, "that_is_you", "This key is the owner's here already.");
  return admitMember(db, deps, found, user, nowIso);
}

// --- a member's token ----------------------------------------------------------------------------------------------------

/**
 * `POST /account/member-token`: a member's own token for one vault they were invited to. Who is asking is a trusted
 * door's statement (their account there, bound here at their first accept) or the guest's own account token. Every
 * refusal past "who are you" is one 403 `not_a_member`, whether the vault doesn't exist, was never shared with them,
 * or their membership ended.
 */
export async function handleMemberToken(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  if (!deps.ownerPubkey) return err(404, "not_found", "no such route");
  const notMember = () => err(403, "not_a_member", "That vault isn't shared with you here.");
  let user: User | null;
  let body: Record<string, unknown>;
  if (/^Bearer\s/i.test(req.headers.get("authorization") ?? "")) {
    const auth = await requireAccount(db, req, deps, "admin", { guest: true });
    if (!auth.ok) return withAnyOrigin(auth.response);
    if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return err(403, "insufficient_scope", "a member's token is asked for by the person, not an app");
    user = auth.user;
    body = ((await readDoorJson(req, MAX_BODY_BYTES)) ?? {}) as Record<string, unknown>;
  } else {
    const read = await readBody(req);
    if (!read || typeof read.body.statement !== "string") return err(401, "unauthorized", "Send your Parachute Cloud sign-in, or your own account token.");
    body = read.body;
    try {
      user = await guestOfStatement(db, await verifySignInStatement(db, deps, body.statement));
    } catch (e) {
      return statementRefusal(e);
    }
  }
  const vault = typeof body.vault === "string" ? body.vault.toLowerCase() : "";
  if (!live(user) || !vault || vault.length > 64) return notMember();
  const level = await memberLevel(db, user.id, vault);
  if (!level) return notMember();
  const name = await db
    .prepare("SELECT m.name AS name FROM vault_members m JOIN vaults v ON v.vault_id = m.vault_id WHERE v.name = ? AND m.user_id = ? AND m.ended_at IS NULL")
    .bind(vault, user.id)
    .first<string>("name");
  const minted = await signAccessToken(db, {
    sub: user.id,
    scopes: level === "write" ? [`vault:${vault}:read`, `vault:${vault}:write`] : [`vault:${vault}:read`],
    audience: `vault.${vault}`,
    clientId: MEMBER_TOKEN_CLIENT_ID,
    issuer: deps.issuer,
    vaultScope: [vault],
    ttlSeconds: MEMBER_TOKEN_TTL_SECONDS,
    now: deps.now,
    emailVerified: true,
  });
  return json(200, { token: minted.token, expires_at: minted.expiresAt, vault, level, url: vaultAdvertisedUrl(vault, deps), name });
}
