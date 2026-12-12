/**
 * People on a vault, by email (T-476, sharing, first slice; the design: parachute-core T-476 collab DESIGN.md §2–§5,
 * Aaron's five calls of 11-30). Parachute Cloud's twin of a box's invite-to-vault, with an address in place of a key:
 *
 *   Owner (the account token, or a token the owner's own Parachute holds for the vault: {@link ownParachuteSubject};
 *   never another app, never a member):
 *     GET    /account/vaults/<v>/people          → 200 {people: [...], invites: [...], limit}
 *     POST   /account/vaults/<v>/invites         {email, name, can?, from?} → 201 {id, name, email, can, expires_at, sent}
 *     DELETE /account/vaults/<v>/invites/<id>    → 200 {id, taken_back: true}
 *     DELETE /account/vaults/<v>/people/<id>     → 200 {id, ended: true}            (also the one list's person:<id> row)
 *   The person invited:
 *     POST   /account/invites/look   {code}                 → 200 {vault, from, name, can, email, expires_at} | 404 no_invite
 *     POST   /account/invites/join   {code}                 → 200 {ok, email}: mails the invited address a 6-digit code
 *     POST   /account/invites/accept {code, signin_code}    → 200 {vault, name, can, from, url, signed_in}
 *            or {code} / {id} with the account's own bearer (a person whose key is linked to their account signs in
 *            with it, POST /account/token, and accepts as themself: an invite by email reaches their key)
 *     GET    /account/invites                               → 200 {invites: [...]}: open invites to my proven address
 *   A member:
 *     GET    /account/shared                                → 200 {vaults: [...]}: the vaults shared with me
 *     DELETE /account/vaults/<v>/membership                 → 200 {vault, left: true}            (Leave)
 *   Anyone holding a token for the vault (its owner or a member):
 *     GET    /account/vaults/<v>/names?by=<stamp>…          → 200 {names: {<by>: {name, you}}}   (the box's shape)
 *
 * The rules it holds:
 *   - **Nothing opens before a code.** The mailed link carries a random code (only its SHA-256 is kept); it shows the
 *     invite and nothing else. Join mails the invited address a fresh sign-in code (the magic-link row's code: 10
 *     minutes, 5 guesses, magic-links.ts); only that code, or the account that already proved the address, accepts.
 *   - **The owner learns nothing by sending**: the same answer whether or not the address has an account.
 *   - **The name is the owner's**: the person can't name themself; their edits carry that name (names).
 *   - **A member is never more than write**, never admin: no keys, sharing, types or settings. Their reach is checked
 *     live at every mint (vaults.ts memberLevel): the row in force, the vault still that vault_id AND still owned by
 *     the account that let them in, both accounts live. Only Parachute's own web app is minted a token for a shared
 *     vault in this slice (oauth-authorize.ts / oauth-token.ts); a member's own AI is a later slice.
 *   - **Every member's token can be ended.** A member signs in through OAuth, whose tokens have registry rows: End,
 *     Leave, a handover or an account delete revokes them, drops their standing consent and codes for the vault, and
 *     tells the vault to refuse every token of theirs from the next request (POST /api/internal/member-cut, vault
 *     app-keys.ts `member`). A re-invite lets them in again with their old tokens still refused.
 *   - **Limits.** At most {@link PEOPLE_MAX} people per vault (members and open invites); {@link INVITES_PER_DAY}
 *     invite mails per owner a day; the join code under the magic-link throttle.
 */
import { cleanLabel } from "@openparachute/core/src/account-brief.js";
import { requireAccount, readJsonBody } from "./account-api.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import { VAULT_ADMIN_CLIENTS, withAnyOrigin } from "./account-keys.ts";
import { getClient, isOwnWebClient } from "./clients.ts";
import { resolveVerifiedUser } from "./auth-handlers.ts";
import { randomBase64url, sha256Hex } from "./crypto.ts";
import type { EmailSender } from "./email.ts";
import { createMagicLink, verifyMagicCode } from "./magic-links.ts";
import { isSameOriginRequest, jsonResponse, resolveBoundOrigins, vaultAdvertisedUrl, type OAuthDeps } from "./oauth-shared.ts";
import { attemptLogin, checkAndBumpMagic, clearLoginFailures, clientIp, loginKey } from "./rate-limit.ts";
import { buildSessionCookie, createSession } from "./sessions.ts";
import { sessionUser } from "./session-user.ts";
import { validateAccessToken } from "./tokens.ts";
import { isTotpEnrolled } from "./two-factor.ts";
import { getUserByEmail, getUserById, type User } from "./users.ts";
import { EMAIL_RE, cleanName, normalizeEmail } from "./validation.ts";
import { callVaultApi, CAP_PUSH_MAX_ATTEMPTS } from "./vault-call.ts";
import { endOldOwnerReach } from "./vault-handover.ts";
import { isUniqueViolation } from "./nostr-auth.ts";
import { getVault, memberLevel, type Vault } from "./vaults.ts";
import { doorJoinWays, passOnInvite, routeDoorGuests } from "./door-guests.ts";
import { DOOR_INVITE_PREFIX, acceptDoorInvite, doorInvitesFor, doorSharedFor } from "./door-shares.ts";
import {
  clearAllFollowsForVaultStatements,
  clearFollowsStatements,
  fetchVaultSkills,
  followsForVault,
  memberRulesStatus,
  type MemberRulesStatus,
} from "./vault-words.ts";

/** How long an invite stays open. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** People on one vault: members in force and open invites together (DESIGN §5: about ten; more is a community). */
export const PEOPLE_MAX = 10;
/** Invite mails one owner may send in a day: otherwise a free account is a way to mail strangers. */
export const INVITES_PER_DAY = 20;
const PUSH_TIMEOUT_MS = 3000;

type Can = "read" | "write";
type EndedHow = "ended" | "left" | "handover" | "account_deleted" | "vault_deleted";

export interface InviteRow {
  id: string;
  vault_id: string;
  vault_name: string;
  from_user_id: string;
  from_name: string | null;
  to_email: string;
  name: string;
  can: Can;
  code_hash: string;
  state: "open" | "taken_back" | "accepted" | "expired";
  created_at: string;
  expires_at: string;
  closed_at: string | null;
  accepted_by: string | null;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  withAnyOrigin(jsonResponse(body, status, { "cache-control": "no-store", ...headers }));
const err = (status: number, error: string, message: string) => json(status, { error, message });
export const noInvite = () => err(404, "no_invite", "This invite isn't open: it was used, taken back, or has run out. Ask for a new one.");
const nowOf = (deps: OAuthDeps) => deps.now?.() ?? new Date();

/** A name as a person writes it (validation.ts): what an invite's names and the account's own name are held to. */
export { cleanName };

/** Who an invite is from when its owner gave no name: never their sign-in address (T-476). */
const SOMEONE = "Someone";

/** A readable date for the mail ("7 December 2026"), in UTC. */
const readableDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

// --- who may ---------------------------------------------------------------------------------------------------------

/**
 * A token the person's own Parachute holds for this vault: `aud=vault.<v>`, minted for one of Parachute's own clients
 * at write or admin (account-keys.ts VAULT_ADMIN_CLIENTS: the account's own mint, the installed app's reserved client,
 * the console), or at any level for Parachute's own web app (the reserved `parachute-web`, clients.ts isOwnWebClient: the rule that
 * lets it skip the consent page), narrowed by nothing, not minted before the
 * address was proven. Its subject, or null. Never an app the person connected, never an app key.
 */
export async function ownParachuteSubject(db: D1Database, req: Request, deps: OAuthDeps, vaultName: string): Promise<string | null> {
  const got = await ownParachuteSignIn(db, req, deps, vaultName);
  return got && !got.readOnly ? got.sub : null;
}

/**
 * {@link ownParachuteSubject}, and also a read-only sign-in of the installed app (`readOnly: true`), which may read what
 * concerns the person (their vault's brief) but changes nothing: a caller that takes it refuses every change with 403.
 */
export async function ownParachuteSignIn(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
  vaultName: string,
): Promise<{ sub: string; readOnly: boolean } | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  let payload: Record<string, unknown>;
  try {
    payload = (await validateAccessToken(db, m[1]!, deps.issuer)).payload as Record<string, unknown>;
  } catch {
    return null;
  }
  const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
  // A stateless token says whether the address was proven when it was minted; one minted before an unverified account
  // was claimed is the previous holder's (an OAuth token's registry row is revoked at that claim instead).
  if (aud !== `vault.${vaultName}` || typeof payload.sub !== "string" || !payload.sub || payload.email_verified === false) return null;
  const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/) : [];
  if (!scopes.some((s) => s.startsWith(`vault:${vaultName}:`))) return null;
  const perms = payload.permissions;
  if (perms !== undefined && perms !== null && (typeof perms !== "object" || Array.isArray(perms) || Object.keys(perms).some((k) => k !== "principal_pubkey"))) return null;
  const clientId = typeof payload.client_id === "string" ? payload.client_id : "";
  if (VAULT_ADMIN_CLIENTS.has(clientId)) {
    // the installed app's reserved client returns to a loopback port any program on the device can hold (cloud #425):
    // only its write or admin speaks for the person (ownParachuteSubject); its read is `readOnly`, which a caller may
    // let read what the person already reads with it (the brief, as a box does) and must refuse every change
    const writes = scopes.some((s) => s === `vault:${vaultName}:write` || s === `vault:${vaultName}:admin`);
    return { sub: payload.sub, readOnly: !writes };
  }
  // Parachute's own web app: its code lands only on Cloud's own page, so any level it holds is the person's own
  const client = await getClient(db, clientId);
  if (!client || !isOwnWebClient(client)) return null;
  return { sub: payload.sub, readOnly: false };
}

/**
 * The vault's owner, for `vault`: their own account token (first-party), or a token their own Parachute holds for this
 * vault ({@link ownParachuteSubject}), whose subject owns it. Never another app, never a member (a member's token's
 * subject doesn't own the vault).
 */
async function ownerGate(db: D1Database, req: Request, deps: OAuthDeps, vaultName: string): Promise<{ owner: User; vault: Vault } | Response> {
  let ownerId = await ownParachuteSubject(db, req, deps, vaultName);
  if (!ownerId) {
    const auth = await requireAccount(db, req, deps, "admin");
    if (!auth.ok) return withAnyOrigin(auth.response);
    if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return err(403, "insufficient_scope", "who a vault is shared with is managed from Parachute, not by an app");
    ownerId = auth.accountId;
  }
  const vault = await getVault(db, vaultName);
  const owner = await getUserById(db, ownerId);
  // A soft-deleted vault (T-700 F3) is not found here: nobody is invited to, or managed on, a vault being deleted.
  if (!vault || vault.ownerUserId !== ownerId || vault.deletedAt !== null || !owner || owner.deletedAt !== null || owner.suspendedAt !== null) return err(404, "vault_not_found", `you have no vault named "${vaultName}"`);
  if (!owner.emailVerified) return err(403, "unverified_account", "prove your account's address before you invite anyone");
  return { owner, vault };
}

/** The subject of a valid token minted for this vault (`aud=vault.<v>`), or null. Revoked registry tokens are refused. */
async function vaultTokenSubject(db: D1Database, req: Request, deps: OAuthDeps, vaultName: string): Promise<string | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return null;
  try {
    const { payload } = await validateAccessToken(db, m[1]!, deps.issuer);
    const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    if (aud !== `vault.${vaultName}` || typeof payload.sub !== "string" || !payload.sub) return null;
    return payload.sub;
  } catch {
    return null;
  }
}

// --- reads -----------------------------------------------------------------------------------------------------------

export interface MemberRow {
  user_id: string;
  name: string;
  can: Can;
  created_at: string;
  email: string;
  keyed: number;
}

/** The members in force on a vault (this vault_id, let in by its current owner), with whether each has a key linked. */
export async function membersOf(db: D1Database, vault: Vault): Promise<MemberRow[]> {
  const res = await db
    .prepare(
      `SELECT m.user_id, m.name, m.can, m.created_at, u.email,
              EXISTS (SELECT 1 FROM user_pubkeys k WHERE k.user_id = m.user_id) AS keyed
         FROM vault_members m JOIN users u ON u.id = m.user_id
        WHERE m.vault_id = ? AND m.owner_user_id = ? AND m.ended_at IS NULL
        ORDER BY m.created_at, m.user_id`,
    )
    .bind(vault.vaultId, vault.ownerUserId)
    .all<MemberRow>();
  return res.results ?? [];
}

async function openInvites(db: D1Database, vault: Vault, nowIso: string): Promise<InviteRow[]> {
  const res = await db
    .prepare("SELECT * FROM vault_invites WHERE vault_id = ? AND from_user_id = ? AND state = 'open' AND expires_at > ? ORDER BY created_at")
    .bind(vault.vaultId, vault.ownerUserId, nowIso)
    .all<InviteRow>();
  return res.results ?? [];
}

const personView = (m: MemberRow, workingRules: MemberRulesStatus) => ({
  id: m.user_id,
  name: m.name,
  email: m.email,
  can: m.can,
  signs_in: m.keyed ? ("key" as const) : ("email" as const),
  since: m.created_at,
  working_rules: workingRules,
});

const inviteView = (i: InviteRow) => ({ id: i.id, name: i.name, email: i.to_email, can: i.can, expires_at: i.expires_at });

/** An invite by its link's code, while it can still be used: open, unexpired, and its vault still the very vault, still
 *  owned by the account that invited, which is live. Null otherwise (one answer for every reason). */
export async function usableInvite(db: D1Database, code: unknown, nowIso: string): Promise<{ invite: InviteRow; vault: Vault } | null> {
  if (typeof code !== "string" || code.length < 16 || code.length > 128) return null;
  const invite = await db.prepare("SELECT * FROM vault_invites WHERE code_hash = ?").bind(await sha256Hex(code)).first<InviteRow>();
  return invite ? stillUsable(db, invite, nowIso) : null;
}

export async function stillUsable(db: D1Database, invite: InviteRow, nowIso: string): Promise<{ invite: InviteRow; vault: Vault } | null> {
  if (invite.state !== "open" || invite.expires_at <= nowIso) return null;
  const vault = await getVault(db, invite.vault_name);
  if (!vault || vault.vaultId !== invite.vault_id || vault.ownerUserId !== invite.from_user_id || vault.importPendingAt !== null || vault.deletedAt !== null) return null;
  const owner = await getUserById(db, invite.from_user_id);
  if (!owner || owner.deletedAt !== null || owner.suspendedAt !== null) return null;
  return { invite, vault };
}

// --- ending ----------------------------------------------------------------------------------------------------------

/**
 * Tell the vault to refuse (`barred`) or again take (`!barred`) a person's tokens, from `at`. Minted for the vault's
 * owner, first-party; retried like the handover cut. False when it couldn't land: the registry revocations still end
 * every registry-backed token within the revocation list's minute, and the mint gates refuse every new one.
 */
async function pushMemberCut(db: D1Database, deps: OAuthDeps, vault: Vault, subject: string, barred: boolean, at: string): Promise<boolean> {
  if (subject === vault.ownerUserId) return false;
  for (let attempt = 1; attempt <= CAP_PUSH_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await callVaultApi(db, deps, {
        userId: vault.ownerUserId,
        vaultName: vault.name,
        method: "POST",
        apiPath: "/api/internal/member-cut",
        verb: "admin",
        jsonBody: { subject, barred, at },
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return true;
      if (res.status < 500 && res.status !== 429) break;
    } catch {
      // network: retry
    }
  }
  console.warn(`event=member_cut_push_failed vault=${vault.name} barred=${barred}`);
  return false;
}

/**
 * Everything a person's membership gave them on this vault ends: their OAuth tokens naming it are revoked (the public
 * revocation list carries them; no refresh mints again), their standing consent for it is dropped, their unredeemed
 * codes for it are deleted (the same statements a handover runs for the old owner, vault-handover.ts
 * endOldOwnerReach), and the vault refuses every token of theirs from its next request.
 */
async function endReach(db: D1Database, deps: OAuthDeps, vault: Vault, subject: string, nowIso: string): Promise<boolean> {
  const grants = await db.prepare("SELECT client_id, scopes FROM grants WHERE user_id = ?").bind(subject).all<{ client_id: string; scopes: string }>();
  await db.batch([
    ...endOldOwnerReach(db, { oldOwner: subject, vault: vault.name, nowIso, grants: grants.results ?? [] }, { sql: "1 = 1", binds: [] }),
    ...clearFollowsStatements(db, subject, vault.name, nowIso),
  ]);
  return pushMemberCut(db, deps, vault, subject, true, nowIso);
}

/** End one person's membership of `vault`; false when they had none in force. */
export async function endMember(db: D1Database, deps: OAuthDeps, vault: Vault, subject: string, how: EndedHow): Promise<{ ended: boolean; cut_now: boolean }> {
  const nowIso = nowOf(deps).toISOString();
  const res = await db
    .prepare("UPDATE vault_members SET ended_at = ?, ended_how = ? WHERE vault_id = ? AND user_id = ? AND ended_at IS NULL")
    .bind(nowIso, how, vault.vaultId, subject)
    .run();
  if ((res.meta.changes ?? 0) === 0) return { ended: false, cut_now: false };
  return { ended: true, cut_now: await endReach(db, deps, vault, subject, nowIso) };
}

/**
 * A handover of `vault` to `newOwner` (vault-handover.ts, after its batch closed the offer): every member's reach ends
 * and every open invite is taken back, as a handover ends every credential. Their rows are ended inside the handover
 * batch ({@link handoverMemberStatements}); this ends what each held. The new owner, if they were a member, is not
 * barred: they own it now.
 */
export async function endMembersAfterHandover(db: D1Database, deps: OAuthDeps, vaultName: string, members: string[], newOwner: string): Promise<void> {
  const vault = await getVault(db, vaultName);
  if (!vault) return;
  const nowIso = nowOf(deps).toISOString();
  for (const m of members) if (m !== newOwner) await endReach(db, deps, vault, m, nowIso);
}

/** The statements a handover's batch runs (only when its request closed the offer): members ended, invites taken back. */
export function handoverMemberStatements(db: D1Database, vaultId: string, nowIso: string, closedHere: { sql: string; binds: unknown[] }): D1PreparedStatement[] {
  return [
    db
      .prepare(`UPDATE vault_members SET ended_at = ?, ended_how = 'handover' WHERE vault_id = ? AND ended_at IS NULL AND ${closedHere.sql}`)
      .bind(nowIso, vaultId, ...closedHere.binds),
    db
      .prepare(`UPDATE vault_invites SET state = 'taken_back', closed_at = ? WHERE vault_id = ? AND state = 'open' AND ${closedHere.sql}`)
      .bind(nowIso, vaultId, ...closedHere.binds),
    ...clearAllFollowsForVaultStatements(db, vaultId, nowIso, closedHere),
  ];
}

/** The members a handover's batch just ended (their rows, stamped with the batch's own time): whose reach to end next.
 *  Read after the batch, so a member let in while the handover was under way is among them too. */
export async function endedByHandover(db: D1Database, vaultId: string, at: string): Promise<string[]> {
  const res = await db
    .prepare("SELECT user_id FROM vault_members WHERE vault_id = ? AND ended_how = 'handover' AND ended_at = ?")
    .bind(vaultId, at)
    .all<{ user_id: string }>();
  return (res.results ?? []).map((r) => r.user_id);
}

/**
 * An account asked to be deleted (account-delete.ts): every vault it is a member of stops reaching it now, and every
 * invite it sent is taken back. Its own vaults' members are refused by the mint gate from the same moment (the owner
 * must be live) and their rows end when the vaults are torn down.
 */
export async function endMembershipsOfAccount(db: D1Database, deps: OAuthDeps, userId: string): Promise<void> {
  const nowIso = nowOf(deps).toISOString();
  await db.prepare("UPDATE vault_invites SET state = 'taken_back', closed_at = ? WHERE from_user_id = ? AND state = 'open'").bind(nowIso, userId).run();
  const res = await db.prepare("SELECT vault_name FROM vault_members WHERE user_id = ? AND ended_at IS NULL").bind(userId).all<{ vault_name: string }>();
  for (const r of res.results ?? []) {
    const vault = await getVault(db, r.vault_name);
    if (vault) await endMember(db, deps, vault, userId, "account_deleted");
    else {
      await db.batch([
        db.prepare("UPDATE vault_members SET ended_at = ?, ended_how = 'account_deleted' WHERE vault_name = ? AND user_id = ? AND ended_at IS NULL").bind(nowIso, r.vault_name, userId),
        ...clearFollowsStatements(db, userId, r.vault_name, nowIso),
      ]);
    }
  }
}

// --- the router ------------------------------------------------------------------------------------------------------

/** The preflight for these bearer routes: any origin, no credentials (the app calls from its own origin). */
function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-max-age": "600",
      vary: "Origin",
    },
  });
}

/** The preflight for a credentialed accept from one of Cloud's own origins. */
function credentialedPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: { "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "600" },
  });
}

/** Reflect one of Cloud's own origins (the caller checked it is bound), with credentials: never another site's. */
function withBoundCors(res: Response, req: Request): Response {
  const headers = new Headers(res.headers);
  headers.set("access-control-allow-origin", new URL(req.headers.get("origin") ?? req.headers.get("referer")!).origin);
  headers.set("access-control-allow-credentials", "true");
  headers.append("vary", "Origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Route the sharing paths (any method); null for another path. */
export async function routeVaultMembers(db: D1Database, req: Request, deps: OAuthDeps, sender: EmailSender): Promise<Response | null> {
  const path = new URL(req.url).pathname.replace(/\/$/, "");
  const vm = /^\/account\/vaults\/([^/]+)\/(people|invites|names|membership)(?:\/([^/]+))?$/.exec(path);
  const im = /^\/account\/invites(?:\/(look|join|accept))?$/.exec(path);
  if (!vm && !im && path !== "/account/shared") return null;
  // Accept signs the browser in: from Parachute's own pages on another origin of Cloud's (the app on my. while sign-in
  // and OAuth are on the issuer), with credentials. Same-site, and only for the origins Cloud serves itself.
  const bound = isSameOriginRequest(req, resolveBoundOrigins(deps));
  if (req.method === "OPTIONS") return im?.[1] === "accept" && bound ? withBoundCors(credentialedPreflight(), req) : preflight();
  // A single-owner door (OWNER_PUBKEY) sends no mail and has its own way in (door-guests.ts, behind the gate of
  // door-gate.ts): an invite is passed on as a link and a code, and accepted with a trusted door's statement or a key.
  // Everything else here (the owner's side, look, the lists, leave, names) is the same on every door.
  if (deps.ownerPubkey) {
    const mine = await routeDoorGuests(db, req, deps, path);
    if (mine) return mine;
  }

  if (path === "/account/shared") return req.method === "GET" ? sharedWithMe(db, req, deps) : err(405, "method_not_allowed", "use GET");
  if (im) {
    const step = im[1];
    if (!step) return req.method === "GET" ? invitesForMe(db, req, deps) : err(405, "method_not_allowed", "use GET");
    if (req.method !== "POST") return err(405, "method_not_allowed", "use POST");
    if (step === "look") return look(db, req, deps);
    if (step === "join") return join(db, req, deps, sender);
    // every answer, refusals too, readable by Parachute's own pages that sent it with credentials
    const answer = await accept(db, req, deps);
    return bound ? withBoundCors(answer, req) : answer;
  }

  let vaultName: string;
  let id: string | null;
  try {
    vaultName = decodeURIComponent(vm![1]!).toLowerCase();
    id = vm![3] === undefined ? null : decodeURIComponent(vm![3]);
  } catch {
    return err(400, "invalid_request", "the path is not valid percent-encoding");
  }
  const what = vm![2]!;
  if (what === "names") return id === null && req.method === "GET" ? names(db, req, deps, vaultName) : err(405, "method_not_allowed", "use GET");
  if (what === "membership") return id === null && req.method === "DELETE" ? leave(db, req, deps, vaultName) : err(405, "method_not_allowed", "use DELETE");

  const g = await ownerGate(db, req, deps, vaultName);
  if (g instanceof Response) return g;
  if (what === "people") {
    if (id === null) return req.method === "GET" ? people(db, deps, g.vault) : err(405, "method_not_allowed", "use GET");
    if (req.method !== "DELETE") return err(405, "method_not_allowed", "use DELETE to end it");
    const r = await endMember(db, deps, g.vault, id, "ended");
    return r.ended ? json(200, { id, ended: true, cut_now: r.cut_now }) : err(404, "not_found", `nobody with that id is on ${vaultName}`);
  }
  // invites
  if (id === null) return req.method === "POST" ? invite(db, req, deps, sender, g.owner, g.vault) : err(405, "method_not_allowed", "use POST");
  if (req.method !== "DELETE") return err(405, "method_not_allowed", "use DELETE to take it back");
  const nowIso = nowOf(deps).toISOString();
  const res = await db
    .prepare("UPDATE vault_invites SET state = 'taken_back', closed_at = ? WHERE id = ? AND vault_id = ? AND state = 'open'")
    .bind(nowIso, id, g.vault.vaultId)
    .run();
  return (res.meta.changes ?? 0) > 0 ? json(200, { id, taken_back: true }) : err(404, "not_found", "no open invite with that id");
}

// --- the owner's side ------------------------------------------------------------------------------------------------

async function people(db: D1Database, deps: OAuthDeps, vault: Vault): Promise<Response> {
  const nowIso = nowOf(deps).toISOString();
  const members = await membersOf(db, vault);
  const followsMap = members.length > 0 ? await followsForVault(db, vault.name, members.map((m) => m.user_id)) : new Map();
  const live = followsMap.size > 0 ? await fetchVaultSkills(db, deps, vault.ownerUserId, vault.name) : null;
  const liveRev = live?.rev ?? null;
  return json(200, {
    people: members.map((m) => personView(m, memberRulesStatus(followsMap.get(m.user_id) ?? null, liveRev))),
    invites: (await openInvites(db, vault, nowIso)).map(inviteView),
    limit: PEOPLE_MAX,
  });
}

/** How many invites this sender has made since `sinceIso` (every open invite replaced or made counts). */
async function invitesSentSince(db: D1Database, fromUserId: string, sinceIso: string): Promise<number> {
  return (
    (await db
      .prepare("SELECT COUNT(*) AS n FROM vault_invites WHERE from_user_id = ? AND created_at > ?")
      .bind(fromUserId, sinceIso)
      .first<number>("n")) ?? 0
  );
}

async function invite(db: D1Database, req: Request, deps: OAuthDeps, sender: EmailSender, owner: User, vault: Vault): Promise<Response> {
  const body = await readJsonBody(req);
  const email = normalizeEmail(typeof body.email === "string" ? body.email : "");
  if (!EMAIL_RE.test(email) || email.length > 254) return err(400, "invalid_email", "Enter their email address.");
  const name = cleanName(body.name);
  if (!name) return err(400, "invalid_name", "What you call them: 1 to 40 characters you can see, and not “You”.");
  const can: Can = body.can === undefined || body.can === "write" ? "write" : body.can === "read" ? "read" : ("" as Can);
  if (!can) return err(400, "invalid_can", "can: write (can change) or read (can only read)");
  const from = body.from === undefined || body.from === null || body.from === "" ? null : cleanName(body.from);
  if (body.from !== undefined && body.from !== null && body.from !== "" && !from) return err(400, "invalid_from", "Your name: 1 to 40 characters you can see.");
  if (email === normalizeEmail(owner.email)) return err(409, "that_is_you", `You own ${vault.name} already.`);
  if (vault.importPendingAt !== null) return err(409, "vault_busy", "This vault is still being imported or restored; invite once that finishes.");
  const now = nowOf(deps);
  const nowIso = now.toISOString();
  const already = await db
    .prepare(
      "SELECT 1 AS n FROM vault_members m JOIN users u ON u.id = m.user_id WHERE m.vault_id = ? AND m.owner_user_id = ? AND m.ended_at IS NULL AND lower(u.email) = ?",
    )
    .bind(vault.vaultId, vault.ownerUserId, email)
    .first<{ n: number }>();
  if (already) return err(409, "already_member", `${email} is on ${vault.name} already.`);
  const dayCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const sentToday = await invitesSentSince(db, owner.id, dayCutoff);
  if (sentToday >= INVITES_PER_DAY) return err(429, "invite_limit", `You've sent ${INVITES_PER_DAY} invites today. Try again tomorrow.`);

  const id = randomBase64url(12);
  const code = randomBase64url(32);
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();
  // Room on the vault, counted inside the write: members in force and open invites, an open invite to this same
  // address not counted (the new one replaces it). The take-back and the insert both carry it, in one batch, so a
  // refused invite leaves the open one working, and two invites at once can't pass the limit together.
  const room = `((SELECT COUNT(*) FROM vault_members WHERE vault_id = ? AND owner_user_id = ? AND ended_at IS NULL)
    + (SELECT COUNT(*) FROM vault_invites WHERE vault_id = ? AND from_user_id = ? AND state = 'open' AND expires_at > ? AND to_email <> ?)) < ${PEOPLE_MAX}`;
  // The day's cap counted inside the write too, for the same reason: the SELECT above is only a friendly early 429.
  // Without it in the batch, a parallel burst each reads the same low count and each mails, so one address can be
  // flooded past the cap (a replaced same-address invite still counts against the day). Every open invite replaced
  // or made counts, so the sender can mint at most INVITES_PER_DAY mails a day no matter how many run at once.
  const underDayCap = `(SELECT COUNT(*) FROM vault_invites WHERE from_user_id = ? AND created_at > ?) < ${INVITES_PER_DAY}`;
  const guard = `${room} AND ${underDayCap}`;
  const guardBinds = [vault.vaultId, vault.ownerUserId, vault.vaultId, vault.ownerUserId, nowIso, email, owner.id, dayCutoff];
  let res: D1Result[];
  try {
    res = await db.batch([
      // a new invite to the same address replaces the open one (its link stops working)
      db
        .prepare(`UPDATE vault_invites SET state = 'taken_back', closed_at = ? WHERE vault_id = ? AND to_email = ? AND state = 'open' AND ${guard}`)
        .bind(nowIso, vault.vaultId, email, ...guardBinds),
      db
        .prepare(
          `INSERT INTO vault_invites (id, vault_id, vault_name, from_user_id, from_name, to_email, name, can, code_hash, state, created_at, expires_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ? WHERE ${guard}`,
        )
        .bind(id, vault.vaultId, vault.name, owner.id, from, email, name, can, await sha256Hex(code), nowIso, expiresAt, ...guardBinds),
    ]);
  } catch (e) {
    // a racing invite to the same address got the one open slot
    if (isUniqueViolation(e)) return err(409, "invite_open", `An invite to ${email} is open already.`);
    throw e;
  }
  if ((res[1]?.meta.changes ?? 0) === 0) {
    // The write's guard refused: say which cap it was (the day's cap wins a race the early SELECT let through).
    if ((await invitesSentSince(db, owner.id, dayCutoff)) >= INVITES_PER_DAY) {
      return err(429, "invite_limit", `You've sent ${INVITES_PER_DAY} invites today. Try again tomorrow.`);
    }
    return err(403, "people_limit", `${vault.name} has ${PEOPLE_MAX} people on it, with the open invites. End someone, or take an invite back, first.`);
  }
  // The app's own page for an invite (its web build serves /invite on Cloud); the code rides the fragment, so it never
  // reaches a server log.
  const link = deps.ownerPubkey ? `${deps.issuer}/account/invite#${code}` : `${deps.appOrigin}/invite#${code}`;
  if (deps.ownerPubkey) {
    const passed = await passOnInvite(db, deps, { id, email, vault: vault.name, from, name, can, expiresAt, link });
    return json(201, { id, name, email, can, expires_at: expiresAt, sent: false, ...passed });
  }
  const sent = sender.sendInvite
    ? await sender.sendInvite(email, { from: from ?? SOMEONE, vault: vault.name, can, link, until: readableDate(expiresAt) })
    : { ok: false as const, error: "this sender has no invite mail" };
  if (!sent.ok) console.error(`event=invite_send_failed sender=${sender.kind} domain=${email.split("@")[1] ?? "unknown"}`);
  const extra: Record<string, string> = deps.exposeDevLinks ? { "x-parachute-dev-invite-link": link } : {};
  return json(201, { id, name, email, can, expires_at: expiresAt, sent: sent.ok }, extra);
}

/**
 * Where the vault is once they've joined: the app, where the invite's link opens (the join-code mail says it, T-629).
 * Only Cloud mails a code; a single-owner door refuses `join` (`no_mail`).
 */
const joinedHome = (deps: OAuthDeps): string => deps.appOrigin.replace(/\/$/, "");

// --- the person invited ----------------------------------------------------------------------------------------------

async function look(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const body = await readJsonBody(req);
  const found = await usableInvite(db, body.code, nowOf(deps).toISOString());
  if (!found) return noInvite();
  const { invite: i, vault } = found;
  return json(200, {
    vault: vault.name,
    // the name the owner gave themself, as the app's sheet tells them ("as the people you invite see it"); never their
    // sign-in address (T-476: that was a stranger's view of the owner's mail). To be known by it, they write it there.
    from: i.from_name,
    name: i.name,
    can: i.can === "write" ? "read and write" : "read",
    email: i.to_email,
    expires_at: i.expires_at,
    ...(deps.ownerPubkey ? doorJoinWays(deps, i.id) : { join: "email" }),
  });
}

async function join(db: D1Database, req: Request, deps: OAuthDeps, sender: EmailSender): Promise<Response> {
  const body = await readJsonBody(req);
  const now = nowOf(deps);
  const found = await usableInvite(db, body.code, now.toISOString());
  if (!found) return noInvite();
  const { invite: i, vault } = found;
  const email = i.to_email;
  const extra: Record<string, string> = {};
  // The magic-link throttle (per IP and address): throttled, suspended or deleted, the answer is the same and nothing
  // is sent.
  const throttle = await checkAndBumpMagic(deps.rateLimiter, clientIp(req), email, now);
  if (throttle.allowed) {
    const existing = await getUserByEmail(db, email);
    if (!existing?.suspendedAt && !existing?.deletedAt) {
      const { code } = await createMagicLink(db, email, existing?.id ?? null, now, "/", null);
      const sent = sender.sendJoinCode
        ? await sender.sendJoinCode(email, { from: i.from_name ?? SOMEONE, vault: vault.name, code, home: joinedHome(deps) })
        : { ok: false as const, error: "no join mail" };
      if (!sent.ok) console.error(`event=join_code_send_failed sender=${sender.kind} domain=${email.split("@")[1] ?? "unknown"}`);
      if (deps.exposeDevLinks) extra["x-parachute-dev-magic-code"] = code;
    }
  }
  return json(200, { ok: true, email }, extra);
}

/**
 * Accept: the invite's code, and who is accepting — the sign-in code mailed by join (which proves the address and, on
 * Parachute's own origin, signs this browser in), or the account's own credential (a bearer, or the session cookie on
 * Parachute's own origin) whose proven address is the invited one. `{id}` in place of the code is taken only with
 * the account's own credential (the invite list of {@link invitesForMe}).
 */
async function accept(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const body = await readJsonBody(req);
  const now = nowOf(deps);
  const nowIso = now.toISOString();
  let raw: InviteRow | null = null;
  if (typeof body.code === "string" && body.code.length >= 16 && body.code.length <= 128) {
    raw = await db.prepare("SELECT * FROM vault_invites WHERE code_hash = ?").bind(await sha256Hex(body.code)).first<InviteRow>();
  } else if (typeof body.id === "string" && body.id.length <= 64) {
    raw = await db.prepare("SELECT * FROM vault_invites WHERE id = ?").bind(body.id).first<InviteRow>();
  }
  const found = raw ? await stillUsable(db, raw, nowIso) : null;
  const sameOrigin = isSameOriginRequest(req, resolveBoundOrigins(deps));

  let user: User | null = null;
  let signedIn = false;
  let setCookie: string | null = null;
  if (typeof body.signin_code === "string") {
    if (!found) return noInvite();
    const email = found.invite.to_email;
    const key = loginKey(clientIp(req), `code:${email}`);
    if ((await attemptLogin(deps.rateLimiter, key, now)).locked) return err(429, "too_many_tries", "Too many tries. Wait a few minutes, then ask for a new code.");
    const consumed = await verifyMagicCode(db, email, body.signin_code, now);
    const resolved = consumed ? await resolveVerifiedUser(db, consumed, now, deps, req) : null;
    if (!resolved) return err(401, "bad_code", "That code didn't work. Ask for a new one.");
    await clearLoginFailures(deps.rateLimiter, key);
    user = await getUserById(db, resolved.userId);
    // Only on Parachute's own origin does the browser get a session (a page elsewhere can't sign a browser in), and
    // never past a second factor: an account with one signs in the usual way.
    if (user && sameOrigin && !(await isTotpEnrolled(db, user.id))) {
      const session = await createSession(db, user.id, now);
      setCookie = buildSessionCookie(session.id);
      signedIn = true;
    }
  } else if (/^Bearer\s/i.test(req.headers.get("authorization") ?? "")) {
    const auth = await requireAccount(db, req, deps, "admin");
    if (!auth.ok) return withAnyOrigin(auth.response);
    if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return err(403, "insufficient_scope", "an invite is accepted by the person, not an app");
    // An invite at another door (door-shares.ts): accepted there, as this account, on this door's signed word.
    if (typeof body.id === "string" && body.id.startsWith(DOOR_INVITE_PREFIX)) return acceptDoorInvite(db, deps, auth.user, body.id);
    user = auth.user;
  } else if (sameOrigin) {
    user = await sessionUser(db, req, deps);
    if (user && typeof body.code !== "string") user = null; // {id} needs the bearer: a cookie alone is ambient
  }
  if (!found && !user) return noInvite();
  if (!user) return err(401, "unauthorized", "Join first: we mail a code to the address the invite is for.");
  if (!found) {
    // Accepted already, by this very account, and still a member: the vault is told again (a push that didn't land the
    // first time lands now). Anyone else, or an ended membership: the one answer.
    const v = raw?.state === "accepted" && raw.accepted_by === user.id ? await getVault(db, raw.vault_name) : null;
    if (!v || v.vaultId !== raw!.vault_id || (await memberLevel(db, user.id, v.name)) === null) return noInvite();
    const again = await pushMemberCut(db, deps, v, user.id, false, nowIso);
    const answer = jsonResponse({ vault: v.name, name: raw!.name, can: raw!.can, already: true, cut_now: again }, 200, { "cache-control": "no-store" });
    return sameOrigin ? withBoundCors(answer, req) : withAnyOrigin(answer);
  }
  const { invite: i, vault } = found;
  if (!user.emailVerified || normalizeEmail(user.email) !== i.to_email) {
    return err(403, "wrong_account", "This invite is for another address. Sign in as that address, or ask for an invite to yours.");
  }
  return admitMember(db, deps, found, user, nowIso, { signedIn, setCookie, bound: sameOrigin ? req : null });
}

/**
 * Let `user` in on the invite `found` (the caller has established who they are and that the invite is theirs to take):
 * the invite closes and the member row is written in one batch, each conditional on the other; a person let in again
 * after an end gets their new tokens taken and their old ones still refused. The one place a member is made, for
 * every way of proving who accepts (the mailed code, the account's own credential, another door's statement, a key).
 */
export async function admitMember(
  db: D1Database,
  deps: OAuthDeps,
  found: { invite: InviteRow; vault: Vault },
  user: User,
  nowIso: string,
  /** `bound`: the request, when it came from one of Parachute's own origins (the answer is then readable there). */
  session: { signedIn: boolean; setCookie: string | null; bound: Request | null } = { signedIn: false, setCookie: null, bound: null },
): Promise<Response> {
  const { invite: i, vault } = found;
  const { signedIn, setCookie, bound } = session;
  if (user.id === vault.ownerUserId) return err(409, "that_is_you", `You own ${vault.name} already.`);

  const acceptedHere = {
    sql: "EXISTS (SELECT 1 FROM vault_invites WHERE id = ? AND accepted_by = ? AND closed_at = ?)",
    binds: [i.id, user.id, nowIso],
  };
  const res = await db.batch([
    db
      .prepare(
        `UPDATE vault_invites SET state = 'accepted', closed_at = ?, accepted_by = ?
          WHERE id = ? AND state = 'open' AND expires_at > ?
            AND EXISTS (SELECT 1 FROM vaults WHERE name = ? AND vault_id = ? AND owner_user_id = ? AND deleted_at IS NULL)`,
      )
      .bind(nowIso, user.id, i.id, nowIso, vault.name, vault.vaultId, i.from_user_id),
    db
      .prepare(
        `INSERT INTO vault_members (vault_id, vault_name, user_id, owner_user_id, name, can, invite_id, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${acceptedHere.sql}
         ON CONFLICT (vault_id, user_id) DO UPDATE SET vault_name = excluded.vault_name, owner_user_id = excluded.owner_user_id,
           name = excluded.name, can = excluded.can, invite_id = excluded.invite_id, created_at = excluded.created_at,
           ended_at = NULL, ended_how = NULL, ai_can = 'read'`,
      )
      .bind(vault.vaultId, vault.name, user.id, i.from_user_id, i.name, i.can, i.id, nowIso, ...acceptedHere.binds),
    ...clearFollowsStatements(db, user.id, vault.name, nowIso, acceptedHere),
  ]);
  if ((res[0]?.meta.changes ?? 0) === 0) return noInvite();
  // The vault takes their tokens from now on, whatever it was told of them before (an earlier end, or a handover that
  // took this vault from them), and still refuses the ones from before that. Pushed on every accept: when it can't
  // land, the answer says so (`cut_now: false`), and accepting the same invite again as the same account (above)
  // pushes again.
  const cutNow = await pushMemberCut(db, deps, vault, user.id, false, nowIso);
  const headers: Record<string, string> = setCookie ? { "set-cookie": setCookie } : {};
  const answer = jsonResponse(
    { vault: vault.name, name: i.name, can: i.can, from: i.from_name, url: vaultAdvertisedUrl(vault.name, deps), signed_in: signedIn, cut_now: cutNow },
    200,
    { "cache-control": "no-store", ...headers },
  );
  // A cookie only for Parachute's own origins (and readable there, with credentials); a bearer answer any origin may read.
  return bound ? withBoundCors(answer, bound) : withAnyOrigin(answer);
}

async function invitesForMe(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "read", { guest: true });
  if (!auth.ok) return withAnyOrigin(auth.response);
  if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return err(403, "insufficient_scope", "the invites to a person are theirs to read in Parachute, not an app's");
  if (!auth.user.emailVerified) return json(200, { invites: [] });
  const elsewhere = await doorInvitesFor(db, deps, auth.user);
  const nowIso = nowOf(deps).toISOString();
  const res = await db
    .prepare("SELECT * FROM vault_invites WHERE to_email = ? AND state = 'open' AND expires_at > ? ORDER BY created_at")
    .bind(normalizeEmail(auth.user.email), nowIso)
    .all<InviteRow>();
  const out = [];
  for (const row of res.results ?? []) {
    if (!(await stillUsable(db, row, nowIso))) continue;
    out.push({ id: row.id, vault: row.vault_name, from: row.from_name, name: row.name, can: row.can, expires_at: row.expires_at });
  }
  return json(200, { invites: [...out, ...elsewhere] });
}

// --- a member's side -------------------------------------------------------------------------------------------------

async function sharedWithMe(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "read", { guest: true });
  if (!auth.ok) return withAnyOrigin(auth.response);
  if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return err(403, "insufficient_scope", "who shared what with a person is theirs to read in Parachute, not an app's");
  return json(200, { vaults: [...(await sharedVaultsFor(db, deps, auth.accountId)), ...(await doorSharedFor(db, deps, auth.accountId))] });
}

/** The vaults shared with this account, in force (memberLevel's own conditions), with who let them in. */
export async function sharedVaultsFor(db: D1Database, deps: OAuthDeps, userId: string) {
  const res = await db
    .prepare(
      `SELECT v.name AS vault, m.can AS can, m.name AS you_are, m.created_at AS since, i.from_name AS from_name
         FROM vault_members m
         JOIN vaults v ON v.vault_id = m.vault_id AND v.owner_user_id = m.owner_user_id
         JOIN users o ON o.id = m.owner_user_id AND o.deleted_at IS NULL AND o.suspended_at IS NULL
         LEFT JOIN vault_invites i ON i.id = m.invite_id
        WHERE m.user_id = ? AND m.ended_at IS NULL AND v.import_pending_at IS NULL AND v.deleted_at IS NULL
        ORDER BY m.created_at`,
    )
    .bind(userId)
    .all<{ vault: string; can: Can; you_are: string; since: string; from_name: string | null }>();
  return (res.results ?? []).map((r) => ({
    name: r.vault,
    url: vaultAdvertisedUrl(r.vault, deps),
    level: r.can,
    from: r.from_name,
    you_are: r.you_are,
    since: r.since,
  }));
}

/** Leave: the member's own account token, or a token of theirs for this vault. Ends only their own membership. */
async function leave(db: D1Database, req: Request, deps: OAuthDeps, vaultName: string): Promise<Response> {
  let subject = await vaultTokenSubject(db, req, deps, vaultName);
  if (!subject) {
    const auth = await requireAccount(db, req, deps, "admin", { guest: true });
    if (!auth.ok) return withAnyOrigin(auth.response);
    if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return err(403, "insufficient_scope", "leaving is the person's, not an app's");
    subject = auth.accountId;
  }
  const vault = await getVault(db, vaultName);
  if (!vault) return err(404, "not_a_member", `you aren't on ${vaultName}`);
  const r = await endMember(db, deps, vault, subject, "left");
  return r.ended ? json(200, { vault: vault.name, left: true, cut_now: r.cut_now }) : err(404, "not_a_member", `you aren't on ${vaultName}`);
}

// --- names ---------------------------------------------------------------------------------------------------------

/** A stamp `/names` and the account door look up: a person's id as a vault stamps their writes (never a path or a word). */
export const NAME_STAMP_RE = /^[A-Za-z0-9-]{1,64}$/;
/** The most stamps one lookup resolves. */
export const NAMES_MAX = 64;

/**
 * The name the owner goes by in this one vault: the newest name they gave themself on this vault's invites
 * (`from_name`), else the account's own name (`users.display_name`, migration 0038), else null. A name given for one
 * vault never shows in another (each vault's invites are its own).
 */
export async function ownerNameIn(db: D1Database, vault: Vault): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT COALESCE(
         (SELECT from_name FROM vault_invites WHERE vault_id = ? AND from_user_id = ? AND from_name IS NOT NULL ORDER BY created_at DESC LIMIT 1),
         (SELECT display_name FROM users WHERE id = ?)
       ) AS name`,
    )
    .bind(vault.vaultId, vault.ownerUserId, vault.ownerUserId)
    .first<{ name: string | null }>();
  return row?.name ?? null;
}

/**
 * The names writes carry in `vault`, for `sub` reading them (T-476 names; T-641 the account door's `people`). Each
 * stamp that is the owner ({@link ownerNameIn}), or a person who was ever a member (an ended member keeps the name the
 * owner gave them on their old writes), gets `{name, you}`; anything else is left out. At most {@link NAMES_MAX}
 * stamps, one query for the members. Names and `you` only: never an address, a handle or a role.
 */
export async function namesFor(db: D1Database, vault: Vault, sub: string, stamps: readonly string[]): Promise<Record<string, { name: string | null; you: boolean }>> {
  const wanted = [...new Set(stamps)].filter((b) => NAME_STAMP_RE.test(b)).slice(0, NAMES_MAX);
  const out: Record<string, { name: string | null; you: boolean }> = {};
  if (wanted.length === 0) return out;
  const others = wanted.filter((b) => b !== vault.ownerUserId);
  const members = new Map<string, string>();
  if (others.length > 0) {
    const res = await db
      .prepare(`SELECT user_id, name FROM vault_members WHERE vault_id = ? AND user_id IN (${others.map(() => "?").join(", ")})`)
      .bind(vault.vaultId, ...others)
      .all<{ user_id: string; name: string }>();
    for (const r of res.results ?? []) members.set(r.user_id, r.name);
  }
  for (const by of wanted) {
    if (by === vault.ownerUserId) out[by] = { name: await ownerNameIn(db, vault), you: by === sub };
    else if (members.has(by)) out[by] = { name: members.get(by)!, you: by === sub };
  }
  return out;
}

/**
 * The names writes carry, for the people who can read them: a token for this vault whose subject owns it or is a
 * member in force ({@link namesFor}). The owner's name is null when they gave none (the app says "You", or the name
 * they gave themself).
 */
async function names(db: D1Database, req: Request, deps: OAuthDeps, vaultName: string): Promise<Response> {
  const sub = await vaultTokenSubject(db, req, deps, vaultName);
  const vault = sub ? await getVault(db, vaultName) : null;
  const unauthorized = () => err(401, "unauthorized", "A token for this vault is needed.");
  if (!sub || !vault) return unauthorized();
  if (sub !== vault.ownerUserId && (await memberLevel(db, sub, vaultName)) === null) return unauthorized();
  // the first 64 distinct `by` values, as before: a malformed one still takes its place
  const stamps = [...new Set(new URL(req.url).searchParams.getAll("by"))].slice(0, NAMES_MAX);
  return json(200, { names: await namesFor(db, vault, sub, stamps) });
}

/** A name as compared by {@link personNamed}: cleaned as the account door shows it, then without case. */
const nameKey = (raw: string | null): string | null => cleanLabel(raw)?.normalize("NFC").toLowerCase() ?? null;

/**
 * Who in `vault` is called `name` now (T-641, the account door's `created_by: "<name>"`): the owner (by the name
 * {@link ownerNameIn} gives) or a member in force, matched without case. A former member is never matched by name
 * (their old writes keep it, but a name filter can't be used to find out who has left), and two people in force with
 * one name match neither: `ambiguous`. Nobody's name, address or id is in the answer but the one stamp found.
 */
export async function personNamed(db: D1Database, vault: Vault, name: string): Promise<{ stamp: string } | "none" | "ambiguous"> {
  const want = nameKey(name);
  if (!want) return "none";
  const res = await db
    .prepare("SELECT user_id, name FROM vault_members WHERE vault_id = ? AND owner_user_id = ? AND ended_at IS NULL")
    .bind(vault.vaultId, vault.ownerUserId)
    .all<{ user_id: string; name: string }>();
  const found = new Set<string>();
  for (const m of res.results ?? []) if (nameKey(m.name) === want) found.add(m.user_id);
  if (nameKey(await ownerNameIn(db, vault)) === want) found.add(vault.ownerUserId);
  if (found.size === 0) return "none";
  if (found.size > 1) return "ambiguous";
  return { stamp: [...found][0]! };
}
