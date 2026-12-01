/**
 * Vaults on other doors, in a Parachute Cloud account (T-476, sharing, second slice; on when env CROSS_DOOR = "on").
 * The case it is for: a vault lives on its owner's own Cloudflare door; the owner invites an address; the person has
 * a Parachute Cloud account with that address; the vault shows under "Shared with you" here, and their AI reads and
 * writes it through this account's own MCP, as them.
 *
 *   POST   /account/door-invites  {notice}      another door's signed notice of one open invite (door-statements.ts
 *                                               signInviteNotice). No account is needed to send it: the signature is
 *                                               the door's. → 202 {ok: true}, the same whether or not any account here
 *                                               has that address. It sends no mail, and it is only ever shown, as an
 *                                               invite from that door's address, to the account whose own proven
 *                                               address hashes to the notice's.
 *   GET    /account/invites                     (vault-members.ts) also lists these, each with `door`; ids `door:<id>`
 *   POST   /account/invites/accept {id}         (vault-members.ts) with the account's own bearer also accepts one:
 *                                               this door signs a sign-in statement for that door alone and presents
 *                                               it there (door-guests.ts accept), then keeps the membership row.
 *   GET    /account/shared                      (vault-members.ts) also lists them, each with `door`
 *   DELETE /account/shared/<vault>@<door host>  leave: the member's own token at that door ends the membership there
 *   PUT    /account/shared/<vault>@<door host>  {ai: "write" | "read"}: what the person's AI may do there
 *
 * What this door holds for another door's vault: where it is and what to call it. No token of that door is kept: each
 * forwarded call asks that door for a 60-second member token with a fresh statement, so the other door decides at
 * every request, and its owner's End is felt on the member's next call.
 *
 * The rules, each with a test (test/cross-door.test.ts):
 *   - a statement is made only for a door this account holds an invite or a membership at, only for a verified
 *     account, and names that door as its one audience;
 *   - a notice shows only to the account whose address it hashes; a door can't make this door send mail, and can
 *     hold at most {@link NOTICES_PER_DOOR_PER_DAY} notices a day, {@link OPEN_INVITES_PER_DOOR_AND_ADDRESS} open for
 *     one address, and an address at most {@link OPEN_INVITES_PER_ADDRESS} open from all doors; notices are fenced
 *     per sender (a Worker's own zone, else the address: rate-limit.ts doorNoticeSender) before anything is fetched;
 *   - a connection reaches another door's vault only when its grant covers every vault of the account (the person's
 *     one address), and **reads only, until the person allows writing for that vault, once** ({@link aiLevel};
 *     Aaron, 11-30: "a vault shared with you starts at Read for your AI"). Then it is the lowest of the grant's
 *     level, the member's and that allowance. A narrowed connection (named vaults) never reaches it. Only the person
 *     sets the allowance (their own token, or this door's own page): never an app, never the AI;
 *   - the other door's answer is data, read up to a bound: nothing in it is followed, and nothing but the member's
 *     own token (which that door minted) is sent to it;
 *   - a membership ends here only on that door's own word (`not_a_member`), never on some other refusal on the way.
 */
import { requireAccount } from "./account-api.ts";
import { withAnyOrigin } from "./account-keys.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import { randomBase64url } from "./crypto.ts";
import {
  DoorStatementError,
  INVITE_NOTICE_TYP,
  callDoor,
  doorOrigin,
  inviteEmailHash,
  readDoorJson,
  signSignInStatement,
  verifyDoorJwt,
} from "./door-statements.ts";
import { frontDoorOrigin, jsonResponse, type OAuthDeps } from "./oauth-shared.ts";
import { checkAndBumpDoorNotice, doorNoticeSender } from "./rate-limit.ts";
import type { User } from "./users.ts";

export const NOTICES_PER_DOOR_PER_DAY = 50;
export const OPEN_INVITES_PER_ADDRESS = 20;
/** Open invites one door may hold for one address: no single door can fill an address's list. */
export const OPEN_INVITES_PER_DOOR_AND_ADDRESS = 3;
/** The most this door reads of another door's answer to a forwarded call. */
export const DOOR_ANSWER_MAX_BYTES = 2 * 1024 * 1024;
const SMALL_ANSWER_MAX_BYTES = 64 * 1024;
/** The id prefix of another door's invite in this account's invite list. */
export const DOOR_INVITE_PREFIX = "door:";
const HOP_TIMEOUT_MS = 10_000;

type Can = "read" | "write";

interface DoorInviteRow {
  id: string;
  door: string;
  invite_id: string;
  email_hash: string;
  vault: string;
  from_name: string | null;
  name: string;
  can: Can;
  state: "open" | "accepted" | "closed";
  created_at: string;
  expires_at: string;
}

export interface DoorMembership {
  door: string;
  vault: string;
  name: string;
  /** The level the vault's owner gave the person. */
  can: Can;
  /** The level the person gave their AI there: read until they allow writing ({@link setDoorShareAi}). */
  ai_can: Can;
  from_name: string | null;
  created_at: string;
}

/** What an AI of this person may do in a vault shared with them: the lower of what they were given and what they
 *  allowed their AI. A shared vault starts at read for an AI (Aaron, 11-30, several vaults, call 5b). */
export const aiLevel = (m: Pick<DoorMembership, "can" | "ai_can">): Can => (m.can === "write" && m.ai_can === "write" ? "write" : "read");

/** Where the person allows (or takes back) writing for their AI in one shared vault: this door's own page. */
export const doorSharePage = (deps: OAuthDeps, m: { vault: string; door: string }) => `${frontDoorOrigin(deps)}/account/door-share?vault=${encodeURIComponent(doorVaultRef(m))}`;

const json = (status: number, body: unknown) => withAnyOrigin(jsonResponse(body, status, { "cache-control": "no-store" }));
const err = (status: number, error: string, message: string) => json(status, { error, message });
const nowOf = (deps: OAuthDeps) => deps.now?.() ?? new Date();
const hostOf = (door: string) => new URL(door).host;
/** What the tools call a vault on another door: `<name>@<door host>`. A vault's own name never holds an `@`. */
export const doorVaultRef = (m: { vault: string; door: string }) => `${m.vault}@${hostOf(m.door)}`;

const VAULT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const shown = (raw: unknown, max: number): string | null => {
  if (typeof raw !== "string") return null;
  const x = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  return x.length >= 1 && [...x].length <= max ? x : null;
};

// --- a door's notice ---------------------------------------------------------------------------------------------------

/** `POST /account/door-invites {notice}`. */
export async function handleDoorInviteNotice(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  if (!deps.crossDoor) return err(404, "not_found", "no such route");
  const fence = await checkAndBumpDoorNotice(deps.rateLimiter, doorNoticeSender(req), nowOf(deps));
  if (!fence.allowed) return err(429, "rate_limited", "too many notices; try again later");
  const body = (await readDoorJson(req, 16 * 1024)) as { notice?: unknown } | null;
  if (!body || typeof body !== "object") return err(400, "invalid_request", "send {notice}");
  let door: string;
  let invite: Record<string, unknown>;
  try {
    const v = await verifyDoorJwt(db, deps, body?.notice, { typ: INVITE_NOTICE_TYP, allowed: "any" });
    door = v.issuer;
    invite = (v.payload.invite && typeof v.payload.invite === "object" ? v.payload.invite : {}) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof DoorStatementError && e.code === "unreachable") return err(502, "door_unreachable", "that door's keys couldn't be fetched");
    return err(401, "bad_notice", "that notice wasn't accepted");
  }
  const now = nowOf(deps);
  const nowIso = now.toISOString();
  const inviteId = typeof invite.invite_id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(invite.invite_id) ? invite.invite_id : null;
  const emailHash = typeof invite.email_hash === "string" && /^[0-9a-f]{64}$/.test(invite.email_hash) ? invite.email_hash : null;
  const vault = typeof invite.vault === "string" && VAULT_NAME_RE.test(invite.vault) ? invite.vault : null;
  const name = shown(invite.name, 40);
  const from = invite.from === null || invite.from === undefined ? null : shown(invite.from, 40);
  const can = invite.can === "read" || invite.can === "write" ? invite.can : null;
  const expires = typeof invite.expires_at === "string" && !Number.isNaN(Date.parse(invite.expires_at)) ? new Date(invite.expires_at) : null;
  if (!inviteId || !emailHash || !vault || !name || !can || !expires || expires <= now || expires.getTime() - now.getTime() > 31 * 24 * 60 * 60 * 1000) {
    return err(400, "invalid_notice", "that notice doesn't describe an open invite");
  }
  // What one door may put here, and what one address may be shown: past either, the notice is dropped with the same
  // answer (the invite still works by its link at that door).
  // Rows long closed or run out go first, so the table holds what is open and a month of what was.
  await db.prepare("DELETE FROM door_invites WHERE expires_at < ?").bind(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString()).run();
  // A new invite to the same address for the same vault replaces the open one, as it does at the door.
  await db
    .prepare("UPDATE door_invites SET state = 'closed', closed_at = ? WHERE door = ? AND email_hash = ? AND vault = ? AND state = 'open' AND invite_id <> ?")
    .bind(nowIso, door, emailHash, vault, inviteId)
    .run();
  const today = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const fromDoor = (await db.prepare("SELECT COUNT(*) AS n FROM door_invites WHERE door = ? AND created_at > ?").bind(door, today).first<number>("n")) ?? 0;
  const toAddress =
    (await db.prepare("SELECT COUNT(*) AS n FROM door_invites WHERE email_hash = ? AND state = 'open' AND expires_at > ?").bind(emailHash, nowIso).first<number>("n")) ?? 0;
  const fromDoorToAddress =
    (await db
      .prepare("SELECT COUNT(*) AS n FROM door_invites WHERE door = ? AND email_hash = ? AND state = 'open' AND expires_at > ?")
      .bind(door, emailHash, nowIso)
      .first<number>("n")) ?? 0;
  if (fromDoor < NOTICES_PER_DOOR_PER_DAY && toAddress < OPEN_INVITES_PER_ADDRESS && fromDoorToAddress < OPEN_INVITES_PER_DOOR_AND_ADDRESS) {
    await db
      .prepare(
        `INSERT INTO door_invites (id, door, invite_id, email_hash, vault, from_name, name, can, state, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
         ON CONFLICT (door, invite_id) DO NOTHING`,
      )
      .bind(randomBase64url(12), door, inviteId, emailHash, vault, from, name, can, nowIso, expires.toISOString())
      .run();
  } else {
    console.warn(
      `event=door_invite_notice_dropped door_over=${fromDoor >= NOTICES_PER_DOOR_PER_DAY} address_over=${toAddress >= OPEN_INVITES_PER_ADDRESS} door_address_over=${fromDoorToAddress >= OPEN_INVITES_PER_DOOR_AND_ADDRESS}`,
    );
  }
  return json(202, { ok: true });
}

// --- the person's lists --------------------------------------------------------------------------------------------------

async function openDoorInvites(db: D1Database, user: User, nowIso: string): Promise<DoorInviteRow[]> {
  if (!user.emailVerified) return [];
  const res = await db
    .prepare("SELECT * FROM door_invites WHERE email_hash = ? AND state = 'open' AND expires_at > ? ORDER BY created_at")
    .bind(await inviteEmailHash(user.email), nowIso)
    .all<DoorInviteRow>();
  return res.results ?? [];
}

/** Other doors' open invites to this account's proven address, in the shape of the account's own invite list, each
 *  with `door` (where it lives). Empty when cross-door is off. */
export async function doorInvitesFor(db: D1Database, deps: OAuthDeps, user: User, opts: { withInviteIds?: boolean } = {}) {
  if (!deps.crossDoor) return [];
  return (await openDoorInvites(db, user, nowOf(deps).toISOString())).map((r) => ({
    id: `${DOOR_INVITE_PREFIX}${r.id}`,
    vault: r.vault,
    from: r.from_name,
    name: r.name,
    can: r.can,
    expires_at: r.expires_at,
    door: r.door,
    // The invite's own id at that door: for this door's join page (door-join-page.ts), not for the lists.
    ...(opts.withInviteIds ? { invite_id: r.invite_id } : {}),
  })) as { id: string; vault: string; from: string | null; name: string; can: Can; expires_at: string; door: string; invite_id?: string }[];
}

/** This account's memberships on other doors, in force as far as this door knows. */
export async function doorMembershipsFor(db: D1Database, deps: OAuthDeps, userId: string): Promise<DoorMembership[]> {
  if (!deps.crossDoor) return [];
  const res = await db
    .prepare("SELECT door, vault, name, can, ai_can, from_name, created_at FROM door_memberships WHERE user_id = ? AND ended_at IS NULL ORDER BY created_at")
    .bind(userId)
    .all<DoorMembership>();
  return res.results ?? [];
}

/** The membership this account holds through that very invite (it accepted it, and is still in), or null. */
export async function joinedByInvite(db: D1Database, deps: OAuthDeps, user: User, door: string, inviteId: string): Promise<DoorMembership | null> {
  if (!deps.crossDoor || !user.emailVerified) return null;
  const vault = await db
    .prepare("SELECT vault FROM door_invites WHERE door = ? AND invite_id = ? AND email_hash = ? AND state = 'accepted'")
    .bind(door, inviteId, await inviteEmailHash(user.email))
    .first<string>("vault");
  return vault ? ((await doorMembershipsFor(db, deps, user.id)).find((m) => m.door === door && m.vault === vault) ?? null) : null;
}

/** The same, in the shape of the account's shared list: `door` set, and `vault` what the tools take. */
export async function doorSharedFor(db: D1Database, deps: OAuthDeps, userId: string) {
  return (await doorMembershipsFor(db, deps, userId)).map((m) => ({
    name: m.vault,
    vault: doorVaultRef(m),
    door: m.door,
    url: `${m.door}/vault/${m.vault}`,
    level: m.can,
    // what the person's AI may do there (read until they allow writing)
    ai: aiLevel(m),
    from: m.from_name,
    you_are: m.name,
    since: m.created_at,
  }));
}

/** The membership a tool's `vault` names (`<name>@<door host>`), or null. */
export async function doorMembershipByRef(db: D1Database, deps: OAuthDeps, userId: string, ref: string): Promise<DoorMembership | null> {
  const at = ref.lastIndexOf("@");
  if (at < 1) return null;
  const vault = ref.slice(0, at);
  const host = ref.slice(at + 1).toLowerCase();
  return (await doorMembershipsFor(db, deps, userId)).find((m) => m.vault === vault && hostOf(m.door) === host) ?? null;
}

// --- accept ----------------------------------------------------------------------------------------------------------------

/**
 * Accept another door's invite as this account (`POST /account/invites/accept {id: "door:…"}`, the account's own
 * bearer; vault-members.ts hands it here): sign a statement for that door alone, present it there, keep the row.
 */
export async function acceptDoorInvite(db: D1Database, deps: OAuthDeps, user: User, id: string): Promise<Response> {
  const gone = () => err(404, "no_invite", "This invite isn't open: it was used, taken back, or has run out. Ask for a new one.");
  if (!deps.crossDoor || !user.emailVerified) return gone();
  const now = nowOf(deps);
  const nowIso = now.toISOString();
  const row = (await openDoorInvites(db, user, nowIso)).find((r) => r.id === id.slice(DOOR_INVITE_PREFIX.length));
  // The stored door is checked again as an address before it is called.
  if (!row || doorOrigin(row.door, deps) !== row.door) return gone();
  let res: Response;
  try {
    res = await callDoor(deps, `${row.door}/account/invites/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: row.invite_id, statement: await signSignInStatement(db, deps, user, row.door) }),
      signal: AbortSignal.timeout(HOP_TIMEOUT_MS),
    });
  } catch {
    return err(502, "door_unreachable", `${hostOf(row.door)} couldn't be reached. Try again.`);
  }
  const answer = (await readDoorJson(res, SMALL_ANSWER_MAX_BYTES)) as { vault?: unknown; name?: unknown; can?: unknown; from?: unknown } | null;
  if (res.status === 404) {
    await db.prepare("UPDATE door_invites SET state = 'closed', closed_at = ? WHERE id = ? AND state = 'open'").bind(nowIso, row.id).run();
    return gone();
  }
  // The names kept are the notice's; the level is that door's answer (it is the one that enforces it, at every call).
  if (res.status !== 200 || answer?.vault !== row.vault || (answer.can !== "read" && answer.can !== "write")) {
    return err(502, "door_refused", `${hostOf(row.door)} didn't accept that. Ask its owner for a new invite.`);
  }
  await db.batch([
    db.prepare("UPDATE door_invites SET state = 'accepted', closed_at = ? WHERE id = ?").bind(nowIso, row.id),
    db
      .prepare(
        `INSERT INTO door_memberships (user_id, door, vault, name, can, from_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, door, vault) DO UPDATE SET name = excluded.name, can = excluded.can, from_name = excluded.from_name,
           created_at = excluded.created_at, ended_at = NULL, ai_can = 'read'`,
      )
      .bind(user.id, row.door, row.vault, row.name, answer.can, row.from_name, nowIso),
  ]);
  return json(200, { vault: row.vault, name: row.name, can: answer.can, from: row.from_name, url: `${row.door}/vault/${row.vault}`, door: row.door, signed_in: false });
}

// --- reaching the vault ------------------------------------------------------------------------------------------------

export class DoorHopError extends Error {
  constructor(
    public readonly errorType: "not_shared" | "door_unreachable",
    message: string,
  ) {
    super(message);
    this.name = "DoorHopError";
  }
}

/**
 * A 60-second member token for `m`, asked of its door with a fresh statement. When the door says the person is no
 * longer a member, the row here ends too (it stops being listed) and the call is refused as `not_shared`.
 */
async function memberToken(db: D1Database, deps: OAuthDeps, user: User, m: DoorMembership): Promise<{ token: string; level: Can }> {
  const ref = doorVaultRef(m);
  if (!user.emailVerified || doorOrigin(m.door, deps) !== m.door) throw new DoorHopError("not_shared", `${ref} isn't shared with this account.`);
  let res: Response;
  try {
    res = await callDoor(deps, `${m.door}/account/member-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ vault: m.vault, statement: await signSignInStatement(db, deps, user, m.door) }),
      signal: AbortSignal.timeout(HOP_TIMEOUT_MS),
    });
  } catch {
    throw new DoorHopError("door_unreachable", `${hostOf(m.door)} couldn't be reached; nothing was read or written.`);
  }
  const answer = (await readDoorJson(res, SMALL_ANSWER_MAX_BYTES)) as { token?: unknown; level?: unknown; error?: unknown } | null;
  // Only that door's own "not a member" ends the row here. Any other refusal on the way (a firewall, a challenge page,
  // a door mid-deploy) is the door being unreachable: the membership stands and the next call tries again.
  if (res.status === 403 && answer?.error === "not_a_member") {
    await db
      .prepare("UPDATE door_memberships SET ended_at = ? WHERE user_id = ? AND door = ? AND vault = ? AND ended_at IS NULL")
      .bind(nowOf(deps).toISOString(), user.id, m.door, m.vault)
      .run();
    throw new DoorHopError("not_shared", `${ref} is no longer shared with you: its owner ended it, or you left.`);
  }
  if (res.status !== 200 || typeof answer?.token !== "string" || (answer.level !== "read" && answer.level !== "write")) {
    throw new DoorHopError("door_unreachable", `${hostOf(m.door)} didn't answer; nothing was read or written.`);
  }
  // The level is the door's to change. This door's copy follows it: lowered, the person's allowance for their AI goes
  // back to read with it; raised, they may now allow writing.
  if (answer.level !== m.can) {
    await db
      .prepare("UPDATE door_memberships SET can = ?, ai_can = CASE WHEN ? = 'read' THEN 'read' ELSE ai_can END WHERE user_id = ? AND door = ? AND vault = ? AND ended_at IS NULL")
      .bind(answer.level, answer.level, user.id, m.door, m.vault)
      .run();
  }
  return { token: answer.token, level: answer.level };
}

/**
 * One call to a vault on another door, as the member: `path` under the vault's own address there (`/api/…`, `/mcp`).
 * `need` is the level the call needs; a read-only member's write is refused here, before anything is sent (the door
 * would refuse it too). Throws {@link DoorHopError}; the door's own answer comes back as it is.
 */
export async function callDoorVault(
  db: D1Database,
  deps: OAuthDeps,
  user: User,
  m: DoorMembership,
  p: { method: "GET" | "POST" | "DELETE"; path: string; need: Can; jsonBody?: unknown; headers?: Record<string, string>; timeoutMs?: number },
): Promise<Response> {
  const { token, level } = await memberToken(db, deps, user, m);
  if (p.need === "write" && level !== "write") throw new DoorHopError("not_shared", `You can only read ${doorVaultRef(m)}.`);
  try {
    return await callDoor(deps, `${m.door}/vault/${m.vault}${p.path}`, {
      method: p.method,
      headers: { authorization: `Bearer ${token}`, ...(p.jsonBody !== undefined ? { "content-type": "application/json" } : {}), ...(p.headers ?? {}) },
      ...(p.jsonBody !== undefined ? { body: JSON.stringify(p.jsonBody) } : {}),
      signal: AbortSignal.timeout(p.timeoutMs ?? HOP_TIMEOUT_MS),
    });
  } catch {
    throw new DoorHopError("door_unreachable", `${hostOf(m.door)} couldn't be reached; nothing is known to be written.`);
  }
}

// --- leave -----------------------------------------------------------------------------------------------------------------

/** End one membership at its door with the member's own token there (best effort), and here regardless. */
async function leaveOne(db: D1Database, deps: OAuthDeps, user: User, m: DoorMembership): Promise<boolean> {
  let told = false;
  try {
    const { token } = await memberToken(db, deps, user, m);
    const res = await callDoor(deps, `${m.door}/account/vaults/${m.vault}/membership`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
    await res.body?.cancel().catch(() => {});
    told = res.ok;
  } catch (e) {
    told = e instanceof DoorHopError && e.errorType === "not_shared"; // already ended there
  }
  await db
    .prepare("UPDATE door_memberships SET ended_at = ? WHERE user_id = ? AND door = ? AND vault = ? AND ended_at IS NULL")
    .bind(nowOf(deps).toISOString(), user.id, m.door, m.vault)
    .run();
  return told;
}

/**
 * Set what the person's AI may do in one vault shared with them: `write` (only when they may write there themself)
 * or back to `read`. The person's own act: the callers are the account's own token and this door's own page, never an
 * app or the AI. False when they may only read the vault and asked for write.
 */
export async function setDoorShareAi(db: D1Database, deps: OAuthDeps, userId: string, m: DoorMembership, can: Can): Promise<boolean> {
  if (can === "write" && m.can !== "write") return false;
  // Write is set only while the row itself says the person may write (the door may have lowered them a moment ago).
  const res = await db
    .prepare("UPDATE door_memberships SET ai_can = ? WHERE user_id = ? AND door = ? AND vault = ? AND ended_at IS NULL AND (? = 'read' OR can = 'write')")
    .bind(can, userId, m.door, m.vault, can)
    .run();
  if ((res.meta.changes ?? 0) === 0) return false;
  console.log(`event=door_share_ai_set can=${can}`);
  return true;
}

/**
 * `/account/shared/<vault>@<door host>`, the person's own account token only (never an app's):
 *   DELETE            leave the vault
 *   PUT {ai}          what their AI may do there: "write" or "read"
 */
export async function handleDoorShare(db: D1Database, req: Request, deps: OAuthDeps, ref: string): Promise<Response> {
  if (!deps.crossDoor) return err(404, "not_found", "no such route");
  const auth = await requireAccount(db, req, deps, "admin");
  if (!auth.ok) return withAnyOrigin(auth.response);
  if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return err(403, "insufficient_scope", "a shared vault is left, and what an AI may do there is set, by the person, not by an app");
  const m = await doorMembershipByRef(db, deps, auth.accountId, ref);
  if (!m) return err(404, "not_a_member", `you aren't on ${ref}`);
  if (req.method === "DELETE") {
    const told = await leaveOne(db, deps, auth.user, m);
    return json(200, { vault: doorVaultRef(m), left: true, told_door: told });
  }
  const body = (await readDoorJson(req, 1024)) as { ai?: unknown } | null;
  const ai = body?.ai === "write" || body?.ai === "read" ? body.ai : null;
  if (!ai) return err(400, "invalid_request", 'send {"ai": "write"} or {"ai": "read"}');
  if (!(await setDoorShareAi(db, deps, auth.accountId, m, ai))) return err(403, "read_only", `You can only read ${doorVaultRef(m)}, so your AI can only read it too.`);
  return json(200, { vault: doorVaultRef(m), level: m.can, ai });
}

/** The person leaves one vault on another door (this door's own page; the REST twin is {@link handleDoorShare}). */
export const leaveDoorShare = (db: D1Database, deps: OAuthDeps, user: User, m: DoorMembership): Promise<boolean> => leaveOne(db, deps, user, m);

/** An account's purge (account-delete.ts): what this door kept about it on either side of a share. The invite rows
 *  hold no account id (a hash of an address) and go by their date. */
export function purgeDoorRows(db: D1Database, userId: string): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM door_memberships WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM door_identities WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM door_guests WHERE user_id = ?").bind(userId),
  ];
}

/** An account asked to be deleted: it leaves every vault on another door (each door told, best effort). */
export async function leaveAllDoors(db: D1Database, deps: OAuthDeps, user: User): Promise<void> {
  for (const m of await doorMembershipsFor(db, deps, user.id)) await leaveOne(db, deps, user, m);
}
