/**
 * Several vaults (T-476; Aaron's five calls, 11-30) and shared-vault working-rules opt-in (T-641, C4):
 * what a person says of their vaults for their AI, what they let their AI do in a vault shared with them
 * on this door, and which revision of a shared vault's working rules (skills) they have read and opted into.
 * The box's twin is parachute-core `packages/hub/src/vault-words.ts`; the brief's words are the engine's
 * (`@openparachute/core` account-brief.ts), the same text on every door.
 *
 *   GET|PUT /account/vaults/<vault>/brief   {for?: string|null, main?: boolean, follow?: string|null, from?: string}
 *       The person's own line on what a vault is for, their main vault, and their working-rules opt-in (`follow`).
 *       Said by the person: a token their own Parachute holds for that vault (vault-members.ts ownParachuteSignIn),
 *       or their own account token. Never an app they connected, never the account door's own connection (what an AI
 *       holds), so an AI can't rewrite what it is told or opt itself into working rules. Owner or member in force;
 *       each person's words and consent record are their own.
 *   PUT /account/shared/<vault>             {ai: "write"|"read"}       (the account's own token; index.ts routes
 *       a name with no `@` here, and `<name>@<host>` to door-shares.ts)
 *   GET|POST /account/shared-vault?vault=   the page a refused write or changed working rules point the person to
 *       (session, CSRF). Holds what their AI may do there (read until they allow writing, once) and Leave; with
 *       {@link SHOW_WORKING_RULES_UI} on, also the working-rules review/consent section (and, for the owner of a
 *       shared vault, each member's quiet status). Hidden for now (T-657); the rules-use/rules-stop acts still work.
 *
 * Note on `vault_words` authority (updating 0037_several_vaults.sql's original "a hint, never authority" note):
 * `label` and `main` remain non-authoritative hints (`main: true` on a shared vault is refused, and a mark already
 * set is ignored once someone joins or is invited; a main vault is one nobody else is in, {@link sharedState}), so a
 * wrong hint can misfile a note among the person's own vaults and can never send one to a shared vault. `follows`
 * (migration 0039) IS the person's explicit consent record: every account-door hop to a shared vault pins `permissions.skills_pin` from `follows.rev` (or `"none"`
 * when NULL), and the vault enforces that pin fail-closed.
 */
import { LABEL_MAX, cleanLabel } from "@openparachute/core/src/account-brief.js";
import { requireAccount, readJsonBody } from "./account-api.ts";

// `GET /api/skills`'s wire shape, as core skills-rev.ts says it. Copied, not imported: skills-rev.ts is typed against
// bun:sqlite, which this worker's typecheck doesn't load. Identity only compares a `rev`; the vault validates a pin.
/** Explicit sentinel meaning "follow no shared working rules" (core skills-rev.ts SKILLS_PIN_NONE). */
export const SKILLS_PIN_NONE = "none";

/**
 * Whether `/account/shared-vault` shows working rules: a member's review-and-use section, the owner's line and each
 * member's status (T-657, Aaron 12-09: hidden until someone asks for shared AI instructions). Only the page: every
 * guard stays on whatever this says. A hop to a vault someone else owns is still pinned to `follows.rev`, else
 * `"none"` ({@link hopSkillsPin}), so another person's working rules never reach a member's AI unread; `follows` and
 * `GET|PUT /account/vaults/<v>/brief` stay. Turn it back on here; the sections below are kept whole for that.
 */
export const SHOW_WORKING_RULES_UI = false;

/** Canonical SHA-256 hex digest shape (core skills-rev.ts SKILLS_PIN_RE). */
export const SKILLS_PIN_RE = /^[0-9a-f]{64}$/;

/** One outbound link in `GET /api/skills` (core skills-rev.ts SkillSnapshotLink). */
export interface SkillSnapshotLink {
  target_id: string;
  target_path: string | null;
  relationship: string;
}

/** One skill record in `GET /api/skills` (core skills-rev.ts SkillSnapshotItem). */
export interface SkillSnapshotItem {
  id: string;
  path: string | null;
  name: string;
  hash: string;
  fields: Record<string, unknown>;
  body: string;
  links: SkillSnapshotLink[];
  updated_at: string | null;
  last_updated_by: string | null;
}

/** `GET /api/skills` (core skills-rev.ts SkillsSnapshot). */
export interface SkillsSnapshot {
  rev: string;
  skills: SkillSnapshotItem[];
}
import { DOOR_ANSWER_MAX_BYTES } from "./door-shares.ts";
import { readDoorJson } from "./door-statements.ts";
import { withAnyOrigin } from "./account-keys.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import { CSRF_FIELD, ensureCsrfToken, verifyCsrfToken } from "./csrf.ts";
import { frontDoorOrigin, htmlResponse, isSameOriginRequest, jsonResponse, resolveBoundOrigins, type OAuthDeps } from "./oauth-shared.ts";
import { sessionUser } from "./session-user.ts";
import { esc, page } from "./ui.ts";
import { callVaultApi } from "./vault-call.ts";
import { endMember, membersOf, namesFor, ownParachuteSignIn, type MemberRow } from "./vault-members.ts";
import { getVault, memberLevel, type Vault } from "./vaults.ts";

type Can = "read" | "write";

const json = (status: number, body: unknown) => withAnyOrigin(jsonResponse(body, status, { "cache-control": "no-store" }));
const err = (status: number, error: string, message: string, extra?: Record<string, unknown>) =>
  json(status, { error, message, ...(extra ?? {}) });
const nowOf = (deps: OAuthDeps) => deps.now?.() ?? new Date();

/** Timeout for reading `GET /api/skills` from the vault worker. */
const SKILLS_FETCH_TIMEOUT_MS = 5_000;

/** Maximum combined body characters rendered whole on `/account/shared-vault` before omitting the accept button. */
export const MAX_PAGE_RULES_CHARS = 100_000;

/** One person's explicit working-rules consent record stored in `vault_words.follows`. */
export interface FollowsRecord {
  /** The exact `skillsRev` (64 lowercase hex) the person read and accepted. */
  rev: string;
  /** Per-skill canonical hashes (`{ [recordId]: sha256Hex }`) at the time they read them, for New/Changed/Removed diffs. */
  skills: Record<string, string>;
  /** ISO-8601 timestamp when they accepted this revision. */
  at: string;
}

export interface VaultWords {
  for: string | null;
  main: boolean;
  follows: FollowsRecord | null;
}

export type MemberRulesState = "using" | "changed" | "not_using" | "unknown";
export interface MemberRulesStatus {
  state: MemberRulesState;
  label: "uses them" | "waiting for them to read your change" | "not using them" | "can't check right now";
  at?: string;
}

/** Parse a stored `vault_words.follows` JSON string fail-closed; returns null if empty or malformed. */
export function parseFollows(raw: string | null | undefined): FollowsRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as { rev?: unknown; skills?: unknown; at?: unknown };
    if (typeof obj.rev !== "string" || !SKILLS_PIN_RE.test(obj.rev)) return null;
    if (typeof obj.at !== "string" || obj.at.length === 0) return null;
    if (!obj.skills || typeof obj.skills !== "object" || Array.isArray(obj.skills)) return null;
    const skills: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.skills as Record<string, unknown>)) {
      if (typeof v !== "string" || !SKILLS_PIN_RE.test(v)) return null;
      skills[k] = v;
    }
    return { rev: obj.rev, skills, at: obj.at };
  } catch {
    return null;
  }
}

/** Quiet per-member working-rules status shown to the vault owner (Aaron's decision 4). */
export function memberRulesStatus(follows: FollowsRecord | null, liveRev: string | null): MemberRulesStatus {
  if (!follows) return { state: "not_using", label: "not using them" };
  // The vault's rules couldn't be read: say so, never claim a change nobody made.
  if (liveRev === null) return { state: "unknown", label: "can't check right now", at: follows.at };
  if (follows.rev === liveRev) {
    return { state: "using", label: "uses them", at: follows.at };
  }
  return { state: "changed", label: "waiting for them to read your change", at: follows.at };
}

/** Everything one person has said and followed, by vault ref. */
export async function wordsFor(db: D1Database, userId: string): Promise<Map<string, VaultWords>> {
  const res = await db
    .prepare("SELECT vault_ref, label, main, follows FROM vault_words WHERE user_id = ?")
    .bind(userId)
    .all<{ vault_ref: string; label: string | null; main: number; follows: string | null }>();
  return new Map(
    (res.results ?? []).map((r) => [r.vault_ref, { for: r.label, main: r.main === 1, follows: parseFollows(r.follows) }]),
  );
}

/** Read one person's `follows` record for one vault ref (single indexed PK lookup). */
export async function followsForUserVault(db: D1Database, userId: string, vaultRef: string): Promise<FollowsRecord | null> {
  const row = await db
    .prepare("SELECT follows FROM vault_words WHERE user_id = ? AND vault_ref = ?")
    .bind(userId, vaultRef.toLowerCase())
    .first<{ follows: string | null }>();
  return parseFollows(row?.follows);
}

/** Batch-read `follows` records for a set of users on one vault (owner's per-member status view). */
export async function followsForVault(db: D1Database, vaultRef: string, userIds: readonly string[]): Promise<Map<string, FollowsRecord>> {
  const out = new Map<string, FollowsRecord>();
  const ref = vaultRef.toLowerCase();
  for (let i = 0; i < userIds.length; i += 40) {
    const chunk = userIds.slice(i, i + 40);
    if (chunk.length === 0) continue;
    const marks = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(`SELECT user_id, follows FROM vault_words WHERE vault_ref = ? AND user_id IN (${marks}) AND follows IS NOT NULL`)
      .bind(ref, ...chunk)
      .all<{ user_id: string; follows: string | null }>();
    for (const r of res.results ?? []) {
      const parsed = parseFollows(r.follows);
      if (parsed) out.set(r.user_id, parsed);
    }
  }
  return out;
}

/**
 * Statements to clear one person's `follows` consent on one vault (leave, removal, account delete, first accept,
 * rejoin) and remove the row only if label, main, and follows are all empty.
 */
export function clearFollowsStatements(
  db: D1Database,
  userId: string,
  vaultRef: string,
  nowIso: string,
  guard?: { sql: string; binds: unknown[] },
): D1PreparedStatement[] {
  const ref = vaultRef.toLowerCase();
  const whereGuard = guard ? ` AND ${guard.sql}` : "";
  const guardBinds = guard ? guard.binds : [];
  return [
    db
      .prepare(`UPDATE vault_words SET follows = NULL, updated_at = ? WHERE user_id = ? AND vault_ref = ? AND follows IS NOT NULL${whereGuard}`)
      .bind(nowIso, userId, ref, ...guardBinds),
    db
      .prepare(`DELETE FROM vault_words WHERE user_id = ? AND vault_ref = ? AND label IS NULL AND main = 0 AND follows IS NULL${whereGuard}`)
      .bind(userId, ref, ...guardBinds),
  ];
}

/**
 * Statements to clear every person's `follows` consent on a vault (used inside the handover batch when every
 * membership ends).
 */
export function clearAllFollowsForVaultStatements(
  db: D1Database,
  vaultId: string,
  nowIso: string,
  guard: { sql: string; binds: unknown[] },
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE vault_words SET follows = NULL, updated_at = ?
          WHERE vault_ref = (SELECT name FROM vaults WHERE vault_id = ?) AND follows IS NOT NULL AND ${guard.sql}`,
      )
      .bind(nowIso, vaultId, ...guard.binds),
    db
      .prepare(
        `DELETE FROM vault_words
          WHERE vault_ref = (SELECT name FROM vaults WHERE vault_id = ?) AND label IS NULL AND main = 0 AND follows IS NULL AND ${guard.sql}`,
      )
      .bind(vaultId, ...guard.binds),
  ];
}

/**
 * Fetch one vault's live `{ rev, skills }` snapshot via `GET /api/skills` (60s read token, no `skills_pin`).
 * Returns `null` on transport error, timeout, non-2xx, or malformed payload so callers fail closed.
 */
export async function fetchVaultSkills(
  db: D1Database,
  deps: OAuthDeps,
  userId: string,
  vaultName: string,
): Promise<SkillsSnapshot | null> {
  try {
    const res = await callVaultApi(db, deps, {
      userId,
      vaultName,
      method: "GET",
      apiPath: "/api/skills",
      verb: "read",
      clientId: ACCOUNT_TOKEN_CLIENT_ID,
      signal: AbortSignal.timeout(SKILLS_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    // Read up to a bound, as every answer from a vault is: an owner's long rules can't fill this worker's memory.
    const body = (await readDoorJson(res, DOOR_ANSWER_MAX_BYTES)) as { rev?: unknown; skills?: unknown } | null;
    if (!body || typeof body !== "object" || typeof body.rev !== "string" || !SKILLS_PIN_RE.test(body.rev) || !Array.isArray(body.skills)) {
      return null;
    }
    const skills: SkillSnapshotItem[] = [];
    for (const item of body.skills) {
      if (!item || typeof item !== "object") return null;
      const s = item as Record<string, unknown>;
      if (typeof s.id !== "string" || typeof s.hash !== "string" || !SKILLS_PIN_RE.test(s.hash) || typeof s.body !== "string") {
        return null;
      }
      const links: SkillSnapshotItem["links"] = Array.isArray(s.links)
        ? s.links
            .filter((l): l is Record<string, unknown> => !!l && typeof l === "object" && typeof (l as Record<string, unknown>).target_id === "string")
            .map((l) => ({
              target_id: l.target_id as string,
              target_path: typeof l.target_path === "string" ? l.target_path : null,
              relationship: typeof l.relationship === "string" ? l.relationship : "links_to",
            }))
        : [];
      skills.push({
        id: s.id,
        path: typeof s.path === "string" ? s.path : null,
        name: typeof s.name === "string" ? s.name : (typeof s.path === "string" ? s.path : s.id),
        hash: s.hash,
        fields: s.fields && typeof s.fields === "object" && !Array.isArray(s.fields) ? (s.fields as Record<string, unknown>) : {},
        body: s.body,
        links,
        updated_at: typeof s.updated_at === "string" ? s.updated_at : null,
        last_updated_by: typeof s.last_updated_by === "string" ? s.last_updated_by : null,
      });
    }
    return { rev: body.rev, skills };
  } catch {
    return null;
  }
}

/** Build a `FollowsRecord` from a verified live snapshot at `now`. */
function followsFromSnapshot(snap: SkillsSnapshot, now: Date): FollowsRecord {
  const skills: Record<string, string> = {};
  for (const s of snap.skills) skills[s.id] = s.hash;
  return { rev: snap.rev, skills, at: now.toISOString() };
}

/**
 * Set a person's label, main mark, and/or working-rules consent (`follows`) on one vault.
 * Marking one main unmarks their others: there is one.
 * When `change.fromRev` is provided, the `follows` update is guarded atomically on `json_extract(follows, '$.rev') = fromRev`;
 * if the stored revision no longer matches, returns `{ ok: false }` without modifying the row.
 */
export async function setWords(
  db: D1Database,
  userId: string,
  ref: string,
  change: { for?: string | null; main?: boolean; follows?: FollowsRecord | null; fromRev?: string },
  now: Date,
): Promise<{ ok: true; words: VaultWords } | { ok: false }> {
  const at = now.toISOString();
  const followsJson = change.follows !== undefined ? (change.follows ? JSON.stringify(change.follows) : null) : undefined;

  if (change.fromRev !== undefined) {
    // Atomic CAS on stored `follows.rev`: must already have a row matching `fromRev` (never inserts a blank row).
    if (followsJson === undefined) return { ok: false };
    const guardSql = "json_extract(follows, '$.rev') = ?";
    const updateFollows = db
      .prepare(`UPDATE vault_words SET follows = ?, updated_at = ? WHERE user_id = ? AND vault_ref = ? AND ${guardSql}`)
      .bind(followsJson, at, userId, ref, change.fromRev);
    const res = await updateFollows.run();
    if ((res.meta.changes ?? 0) === 0) return { ok: false };
    // Apply any bundled `for` / `main` changes only after the CAS succeeded.
    const rest: D1PreparedStatement[] = [];
    if (change.for !== undefined) rest.push(db.prepare("UPDATE vault_words SET label = ?, updated_at = ? WHERE user_id = ? AND vault_ref = ?").bind(change.for, at, userId, ref));
    if (change.main === true) rest.push(db.prepare("UPDATE vault_words SET main = 0, updated_at = ? WHERE user_id = ? AND vault_ref <> ? AND main = 1").bind(at, userId, ref));
    if (change.main !== undefined) rest.push(db.prepare("UPDATE vault_words SET main = ?, updated_at = ? WHERE user_id = ? AND vault_ref = ?").bind(change.main ? 1 : 0, at, userId, ref));
    rest.push(db.prepare("DELETE FROM vault_words WHERE user_id = ? AND label IS NULL AND main = 0 AND follows IS NULL").bind(userId));
    await db.batch(rest);
    return { ok: true, words: (await wordsFor(db, userId)).get(ref) ?? { for: null, main: false, follows: null } };
  }

  const stmts = [
    db
      .prepare("INSERT INTO vault_words (user_id, vault_ref, label, main, follows, updated_at) VALUES (?, ?, NULL, 0, NULL, ?) ON CONFLICT (user_id, vault_ref) DO NOTHING")
      .bind(userId, ref, at),
  ];
  if (change.for !== undefined) stmts.push(db.prepare("UPDATE vault_words SET label = ?, updated_at = ? WHERE user_id = ? AND vault_ref = ?").bind(change.for, at, userId, ref));
  if (change.main === true) stmts.push(db.prepare("UPDATE vault_words SET main = 0, updated_at = ? WHERE user_id = ? AND vault_ref <> ? AND main = 1").bind(at, userId, ref));
  if (change.main !== undefined) stmts.push(db.prepare("UPDATE vault_words SET main = ?, updated_at = ? WHERE user_id = ? AND vault_ref = ?").bind(change.main ? 1 : 0, at, userId, ref));
  if (followsJson !== undefined) stmts.push(db.prepare("UPDATE vault_words SET follows = ?, updated_at = ? WHERE user_id = ? AND vault_ref = ?").bind(followsJson, at, userId, ref));
  stmts.push(db.prepare("DELETE FROM vault_words WHERE user_id = ? AND label IS NULL AND main = 0 AND follows IS NULL").bind(userId));
  await db.batch(stmts);
  return { ok: true, words: (await wordsFor(db, userId)).get(ref) ?? { for: null, main: false, follows: null } };
}

// A vault deleted: its rows go in the same batch as the vault's (vaults.ts deleteVault), so a vault that takes the name
// later inherits no label, no mark, and no working-rules opt-in.
/** An account purged: its words and follows go with it. */
export const purgeWords = (db: D1Database, userId: string): D1PreparedStatement => db.prepare("DELETE FROM vault_words WHERE user_id = ?").bind(userId);

/**
 * Who else is in each of these vaults (the owner's own): a member in force, or an invite still open (someone may join
 * at any moment; a private note must not be waiting there). `othersWrite` when any of them may write. One read for
 * all of them; a vault nobody else is in has no entry.
 */
export async function sharedStates(db: D1Database, allIds: readonly (string | null)[], now: Date): Promise<Map<string, { shared: boolean; othersWrite: boolean }>> {
  const out = new Map<string, { shared: boolean; othersWrite: boolean }>();
  // members and invites are kept by a vault's id: a vault from before ids has neither
  const vaultIds = allIds.filter((id): id is string => typeof id === "string");
  for (let i = 0; i < vaultIds.length; i += 40) {
    const ids = vaultIds.slice(i, i + 40);
    const marks = ids.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT vault_id, can FROM vault_members WHERE vault_id IN (${marks}) AND ended_at IS NULL
         UNION ALL SELECT vault_id, can FROM vault_invites WHERE vault_id IN (${marks}) AND state = 'open' AND expires_at > ?`,
      )
      .bind(...ids, ...ids, now.toISOString())
      .all<{ vault_id: string; can: Can }>();
    for (const r of res.results ?? []) out.set(r.vault_id, { shared: true, othersWrite: (out.get(r.vault_id)?.othersWrite ?? false) || r.can === "write" });
  }
  return out;
}

/** {@link sharedStates} for one vault. */
export async function sharedState(db: D1Database, vault: Pick<Vault, "vaultId">, now: Date): Promise<{ shared: boolean; othersWrite: boolean }> {
  return (vault.vaultId ? (await sharedStates(db, [vault.vaultId], now)).get(vault.vaultId) : undefined) ?? { shared: false, othersWrite: false };
}

// --- a vault shared with this account, on this door ----------------------------------------------------------------------

export interface SharedHere {
  vault: string;
  /** The level the vault's owner gave the person. */
  can: Can;
  /** The level the person gave their AI there: read until they allow writing. */
  ai_can: Can;
  /** The person's name there. */
  name: string;
}

/** What an AI of this person may do there: the lower of what they were given and what they allowed their AI (call 5b). */
export const aiLevelHere = (m: Pick<SharedHere, "can" | "ai_can">): Can => (m.can === "write" && m.ai_can === "write" ? "write" : "read");

/** The vaults shared with this account on this door, in force (vaults.ts memberLevel's own conditions). */
export async function sharedHereFor(db: D1Database, userId: string): Promise<SharedHere[]> {
  const res = await db
    .prepare(
      `SELECT v.name AS vault, m.can AS can, m.ai_can AS ai_can, m.name AS name
         FROM vault_members m
         JOIN vaults v ON v.vault_id = m.vault_id AND v.owner_user_id = m.owner_user_id
         JOIN users o ON o.id = m.owner_user_id AND o.deleted_at IS NULL AND o.suspended_at IS NULL
         JOIN users u ON u.id = m.user_id AND u.deleted_at IS NULL AND u.suspended_at IS NULL AND u.email_verified = 1
        WHERE m.user_id = ? AND m.ended_at IS NULL AND v.import_pending_at IS NULL AND v.deleted_at IS NULL AND m.user_id <> v.owner_user_id
        ORDER BY m.created_at`,
    )
    .bind(userId)
    .all<SharedHere>();
  return res.results ?? [];
}

export const sharedHereByName = async (db: D1Database, userId: string, vault: string): Promise<SharedHere | null> =>
  (await sharedHereFor(db, userId)).find((m) => m.vault === vault) ?? null;

/** Where the person allows (or takes back) their AI writing and reviews working rules in a vault shared with them here. */
export const sharedVaultPage = (deps: OAuthDeps, vault: string) => `${frontDoorOrigin(deps)}/account/shared-vault?vault=${encodeURIComponent(vault)}`;

/** Set what the person's AI may do in one vault shared with them here. False when they may only read it and asked for write. */
export async function setSharedHereAi(db: D1Database, userId: string, vault: string, can: Can): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE vault_members SET ai_can = ?1
        WHERE user_id = ?2 AND ended_at IS NULL AND (?1 = 'read' OR can = 'write')
          AND vault_id = (SELECT vault_id FROM vaults WHERE name = ?3 AND owner_user_id = vault_members.owner_user_id)`,
    )
    .bind(can, userId, vault)
    .run();
  if ((res.meta.changes ?? 0) === 0) return false;
  console.log(`event=shared_vault_ai_set can=${can}`);
  return true;
}

/** `PUT /account/shared/<vault>` {ai}: the person's own account token only (never an app's, never the AI's). */
export async function handleSharedHereAi(db: D1Database, req: Request, deps: OAuthDeps, vault: string): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "admin");
  if (!auth.ok) return withAnyOrigin(auth.response);
  if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return err(403, "insufficient_scope", "what an AI may do in a shared vault is set by the person, not by an app");
  const m = await sharedHereByName(db, auth.accountId, vault);
  if (!m) return err(404, "not_a_member", `you aren't on ${vault}`);
  const body = (await readJsonBody(req).catch(() => null)) as { ai?: unknown } | null;
  const ai = body?.ai === "write" || body?.ai === "read" ? body.ai : null;
  if (!ai) return err(400, "invalid_request", 'send {"ai": "write"} or {"ai": "read"}');
  if (!(await setSharedHereAi(db, auth.accountId, vault, ai))) return err(403, "read_only", `You can only read ${vault}, so your AI can only read it too.`);
  return json(200, { vault, level: m.can, ai });
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const shell = (title: string, inner: string, status = 200, setCookie?: string) =>
  htmlResponse(page(title, `<main class="card">${inner}</main>`), status, { "cache-control": "no-store", "referrer-policy": "same-origin", ...(setCookie ? { "set-cookie": setCookie } : {}) });

const readableDate = (iso: string | null | undefined): string | null => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
};

interface SharedPageData {
  vaultName: string;
  vault: Vault;
  member: SharedHere | null;
  ownerMembers?: Array<{ member: MemberRow; status: MemberRulesStatus }>;
  live: SkillsSnapshot | null;
  follows: FollowsRecord | null;
  editorNames: Record<string, { name: string | null; you: boolean }>;
}

function renderWorkingRulesSection(data: SharedPageData, csrf: string): string {
  const { vaultName, vault, live, follows, editorNames } = data;
  const formStart = `<form method="post" action="/account/shared-vault" style="margin-top:.6rem">
    <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf)}">
    <input type="hidden" name="vault" value="${esc(vaultName)}">`;
  const stopBtn = `${formStart}<button class="linkbtn" type="submit" name="do" value="rules-stop">Stop using</button></form>`;

  const parts: string[] = ['<hr style="margin:1.25rem 0;border:0;border-top:1px solid #ddd">', "<h2>Working rules for your AI</h2>"];

  if (!live) {
    parts.push(`<p class="muted">Could not load this vault's working rules right now. Try again in a moment.</p>`);
    if (follows) parts.push(stopBtn);
    return parts.join("\n");
  }

  const totalChars = live.skills.reduce((n, s) => n + s.body.length, 0);
  const tooLong = totalChars > MAX_PAGE_RULES_CHARS;
  const liveIds = new Set(live.skills.map((s) => s.id));
  const removedIds = follows ? Object.keys(follows.skills).filter((id) => !liveIds.has(id)) : [];
  const inUse = follows !== null && follows.rev === live.rev;
  const changed = follows !== null && follows.rev !== live.rev;

  if (inUse) {
    const when = readableDate(follows.at);
    parts.push(`<p>Your AI uses these working rules${when ? ` (you read them on ${esc(when)})` : ""}.</p>`);
  } else if (changed) {
    parts.push(`<p><strong>The working rules changed since you last read them.</strong> Your AI is not using them until you read the change.</p>`);
  } else if (live.skills.length === 0) {
    parts.push(`<p class="muted">No working rules in this vault yet.</p>`);
  } else {
    parts.push(`<p>Your AI is not using these working rules yet.</p>`);
  }

  if (tooLong) {
    parts.push(
      `<p>These working rules are too long to show in full on this page, so they cannot be accepted here. Ask the vault's owner to shorten them.</p>`,
    );
  } else {
    for (const s of live.skills) {
      const prevHash = follows ? follows.skills[s.id] : undefined;
      const badge = follows
        ? prevHash === undefined
          ? "<strong>New</strong>"
          : prevHash !== s.hash
            ? "<strong>Changed</strong>"
            : ""
        : "";
      const desc = typeof s.fields.description === "string" && s.fields.description.trim() ? s.fields.description.trim() : null;
      const editor = s.last_updated_by ? editorNames[s.last_updated_by] : undefined;
      const editorLabel = editor
        ? editor.you
          ? "you"
          : editor.name ?? (s.last_updated_by === vault.ownerUserId ? "the owner" : "someone else")
        : s.last_updated_by === vault.ownerUserId
          ? "the owner"
          : s.last_updated_by
            ? "someone else"
            : null;
      const dateStr = readableDate(s.updated_at);
      const byline = [editorLabel ? `Last changed by ${esc(editorLabel)}` : null, dateStr ? `on ${esc(dateStr)}` : null].filter(Boolean).join(" ");
      const linksNote =
        s.links.length > 0
          ? `<p class="muted">Points to ${s.links.length} other ${s.links.length === 1 ? "note" : "notes"}, which your AI treats as an ordinary note: ${s.links
              .map((l) => esc(l.target_path ?? l.target_id))
              .join(", ")}.</p>`
          : "";
      parts.push(
        `<section style="margin:.9rem 0;padding:.75rem;border:1px solid #ddd;border-radius:6px">
          <h3 style="margin:0 0 .25rem">${esc(s.name)}${badge ? ` &middot; ${badge}` : ""}</h3>
          ${desc ? `<p class="muted" style="margin:.2rem 0">${esc(desc)}</p>` : ""}
          ${byline ? `<p class="muted" style="margin:.2rem 0;font-size:.9em">${byline}</p>` : ""}
          <pre style="white-space:pre-wrap;overflow-wrap:anywhere;background:#f7f7f7;padding:.6rem;border-radius:4px;margin:.5rem 0">${esc(s.body)}</pre>
          ${linksNote}
        </section>`,
      );
    }

    for (const removedId of removedIds) {
      parts.push(
        `<section style="margin:.9rem 0;padding:.75rem;border:1px solid #ddd;border-radius:6px">
          <h3 style="margin:0 0 .25rem">${esc(removedId)} &middot; <strong>Removed</strong></h3>
          <p class="muted" style="margin:.2rem 0">This working rule was removed since you last read it.</p>
        </section>`,
      );
    }

    if (!inUse && (live.skills.length > 0 || changed)) {
      const btnLabel = changed ? "Read &amp; update" : "Use these working rules";
      parts.push(
        `${formStart}
          <input type="hidden" name="rev" value="${esc(live.rev)}">
          <button class="primary" type="submit" name="do" value="rules-use">${btnLabel}</button>
        </form>`,
      );
    }
  }

  if (follows) parts.push(stopBtn);

  if (live.skills.length > 0 || follows) {
    parts.push(
      `<p class="muted" style="margin-top:.8rem;font-size:.9em">Your AI uses them only inside ${esc(vaultName)}. It can see your other vaults too, and it is told never to bring anything from them here because a rule said so. An AI can still get that wrong, so read working rules before you use them. If they change, your AI stops using them until you've read the change.</p>`,
    );
  }

  return parts.join("\n");
}

function renderOwnerStatusSection(ownerMembers: Array<{ member: MemberRow; status: MemberRulesStatus }> | undefined): string {
  if (!ownerMembers) return "";
  const lines =
    ownerMembers.length === 0
      ? `<p class="muted">No members have joined yet.</p>`
      : `<ul style="padding-left:1.2rem">${ownerMembers
          .map(({ member, status }) => {
            const since = status.state === "using" ? readableDate(status.at) : null;
            return `<li>${esc(member.name)}'s AI: ${esc(status.label)}${since ? ` (since ${esc(since)})` : ""}</li>`;
          })
          .join("")}</ul>`;
  return `<hr style="margin:1.25rem 0;border:0;border-top:1px solid #ddd"><h2>People on this vault</h2>${lines}`;
}

/** The owner's own vault: their AI always uses its working rules (only they write them); members' AIs, once read. */
const OWNER_RULES_LINE =
  '<hr style="margin:1.25rem 0;border:0;border-top:1px solid #ddd"><h2>Working rules</h2><p>Your AI always uses your working rules here. Someone you share it with has their AI use them only after they read them, and again after each change you make.</p>';

function sharedPage(data: SharedPageData, csrf: string, status = 200, setCookie?: string, said?: string): Response {
  const { vaultName, member } = data;
  const rules = SHOW_WORKING_RULES_UI ? `${member ? renderWorkingRulesSection(data, csrf) : OWNER_RULES_LINE}
     ${renderOwnerStatusSection(data.ownerMembers)}` : "";
  const button = (act: string, label: string, primary = false) =>
    `<form method="post" action="/account/shared-vault" style="margin-top:.6rem">
       <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf)}">
       <input type="hidden" name="vault" value="${esc(vaultName)}">
       <button ${primary ? 'class="primary"' : 'class="linkbtn"'} type="submit" name="do" value="${act}">${label}</button>
     </form>`;

  let introHtml: string;
  if (member) {
    const ai = aiLevelHere(member);
    introHtml = `<p class="muted">Shared with you. You are ${esc(member.name)} there.</p>
      ${said ? `<p><strong>${esc(said)}</strong></p>` : ""}
      <p><strong>You</strong> can ${member.can === "write" ? "read and change it" : "read it"}.</p>
      <p><strong>Your AI</strong> (one you connected to all your vaults) can ${ai === "write" ? "read and write it" : "read it"}.${member.can === "write" && ai !== "write" ? " A shared vault starts at read: what your AI writes there, other people read." : ""}</p>
      ${member.can !== "write" ? "" : ai === "write" ? button("ai-read", "Back to read only for my AI") : button("ai-write", "Let my AI write there too", true)}
      ${button("leave", "Leave this vault")}`;
  } else {
    introHtml = `<p class="muted">Shared by you.</p>
      ${said ? `<p><strong>${esc(said)}</strong></p>` : ""}`;
  }

  return shell(
    "A shared vault",
    `<h1>${esc(vaultName)}</h1>
     ${introHtml}
     ${rules}
     <p style="margin-top:1rem"><a href="/">Open Parachute</a></p>`,
    status,
    setCookie,
  );
}

const notShared = (email: string, setCookie?: string) =>
  shell("Not shared with you", `<h1>Not shared with ${esc(email)}</h1><p>This vault isn't shared with this account, or it was ended.</p><p><a href="/">Open Parachute</a></p>`, 404, setCookie);

/** Load all data needed to render `/account/shared-vault` for a member OR the owner of a shared vault. */
async function loadSharedPageData(
  db: D1Database,
  deps: OAuthDeps,
  userId: string,
  vaultName: string,
  withRules = SHOW_WORKING_RULES_UI,
): Promise<SharedPageData | null> {
  const member = await sharedHereByName(db, userId, vaultName);
  const vault = await getVault(db, vaultName);
  if (!vault || vault.deletedAt !== null) return null; // a soft-deleted vault (T-700 F3) has no shared page
  const now = nowOf(deps);
  const isOwnerShared = !member && vault.ownerUserId === userId && (await sharedState(db, vault, now)).shared;
  if (!member && !isOwnerShared) return null;
  if (!withRules) return { vaultName: vault.name, vault, member, live: null, follows: null, editorNames: {} };

  const [live, follows] = await Promise.all([
    fetchVaultSkills(db, deps, userId, vault.name),
    followsForUserVault(db, userId, vault.name),
  ]);
  const stamps = live ? live.skills.map((s) => s.last_updated_by).filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  const editorNames = stamps.length > 0 ? await namesFor(db, vault, userId, stamps) : {};

  let ownerMembers: Array<{ member: MemberRow; status: MemberRulesStatus }> | undefined;
  if (isOwnerShared) {
    const members = await membersOf(db, vault);
    const followsMap = await followsForVault(db, vault.name, members.map((m) => m.user_id));
    ownerMembers = members.map((m) => ({
      member: m,
      status: memberRulesStatus(followsMap.get(m.user_id) ?? null, live?.rev ?? null),
    }));
  }

  return { vaultName: vault.name, vault, member, ownerMembers, live, follows, editorNames };
}

/** `GET /account/shared-vault?vault=<name>`: the person's own page for a shared vault (member or owner). */
export async function handleSharedVaultGet(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const vault = new URL(req.url).searchParams.get("vault") ?? "";
  if (!NAME_RE.test(vault)) return shell("Not found", `<h1>No such vault</h1><p><a href="/">Open Parachute</a></p>`, 404);
  const csrf = ensureCsrfToken(req);
  const user = await sessionUser(db, req, deps);
  if (!user) {
    return shell(
      "Sign in",
      `<h1>Sign in</h1>
       <p>Sign in to Parachute Cloud to see this shared vault.</p>
       <form method="post" action="/auth/magic">
         <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf.token)}">
         <input type="hidden" name="next" value="${esc(`/account/shared-vault?vault=${encodeURIComponent(vault)}`)}">
         <label>Email <input type="email" name="email" required autocomplete="email"></label>
         <button class="primary" type="submit">Email me a sign-in link</button>
       </form>`,
      200,
      csrf.setCookie,
    );
  }
  const data = await loadSharedPageData(db, deps, user.id, vault);
  return data ? sharedPage(data, csrf.token, 200, csrf.setCookie) : notShared(user.email, csrf.setCookie);
}

/** `POST /account/shared-vault`: allow AI writing or manage working rules opt-in. Session, CSRF, same origin. */
export async function handleSharedVaultPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const form = await req.formData().catch(() => null);
  const user = await sessionUser(db, req, deps);
  if (!form || !user || !verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return shell("Try again", `<h1>That didn't go through</h1><p>Your sign-in or this page ran out. Open the page again.</p>`, 403);
  }
  const vault = String(form.get("vault") ?? "");
  const act = String(form.get("do") ?? "");
  // The working-rules acts still take the person's consent with the page's rules hidden (they read what they accept).
  const withRules = SHOW_WORKING_RULES_UI || act === "rules-use" || act === "rules-stop";
  const data = NAME_RE.test(vault) ? await loadSharedPageData(db, deps, user.id, vault, withRules) : null;
  if (!data) return notShared(user.email);
  const csrfToken = String(form.get(CSRF_FIELD) ?? "");
  const now = nowOf(deps);

  if (act === "leave" && data.member) {
    // Leaving is undone only by a new invite: ask once more.
    return shell(
      "Leave?",
      `<h1>Leave ${esc(data.vaultName)}?</h1>
       <p>You and your AI will no longer reach it. What you wrote there stays, with your name. Coming back needs a new invite.</p>
       <form method="post" action="/account/shared-vault">
         <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrfToken)}">
         <input type="hidden" name="vault" value="${esc(data.vaultName)}">
         <button class="primary" type="submit" name="do" value="leave-yes">Leave ${esc(data.vaultName)}</button>
       </form>
       <p style="text-align:center;margin-top:.8rem"><a href="/account/shared-vault?vault=${esc(encodeURIComponent(data.vaultName))}">Stay</a></p>`,
    );
  }
  if (act === "leave-yes" && data.member) {
    await endMember(db, deps, data.vault, user.id, "left");
    return shell(
      "Left",
      `<h1>You left ${esc(data.vaultName)}</h1><p>Your AI no longer reaches it. What you wrote there stays, with your name.</p><p><a href="/">Open Parachute</a></p>`,
    );
  }

  if (act === "ai-write" || act === "ai-read") {
    if (!data.member) return sharedPage(data, csrfToken);
    const want: Can = act === "ai-write" ? "write" : "read";
    const ok = await setSharedHereAi(db, user.id, vault, want);
    const after = (await loadSharedPageData(db, deps, user.id, vault, withRules)) ?? data;
    return sharedPage(
      after,
      csrfToken,
      200,
      undefined,
      !ok ? "You can only read this vault, so your AI can only read it too." : want === "write" ? "Your AI can write there now." : "Your AI can only read there now.",
    );
  }

  // The owner follows nothing: their own vault's working rules are theirs (hopSkillsPin never pins them).
  if ((act === "rules-use" || act === "rules-stop") && !data.member) return sharedPage(data, csrfToken);

  if (act === "rules-use") {
    const rev = String(form.get("rev") ?? "");
    if (!SKILLS_PIN_RE.test(rev)) {
      return sharedPage(data, csrfToken, 400, undefined, "Could not confirm the working rules. Reload the page and try again.");
    }
    const live = data.live;
    if (!live) {
      return sharedPage(data, csrfToken, 502, undefined, "Could not load the working rules right now. Try again in a moment.");
    }
    const totalChars = live.skills.reduce((n, s) => n + s.body.length, 0);
    if (totalChars > MAX_PAGE_RULES_CHARS) {
      return sharedPage(data, csrfToken, 400, undefined, "These working rules are too long to review here.");
    }
    if (live.rev !== rev) {
      return sharedPage(data, csrfToken, 409, undefined, SHOW_WORKING_RULES_UI ? "The working rules changed while you were reading them. Read the updated text below before deciding." : "The working rules changed while you were reading them.");
    }
    await setWords(db, user.id, data.vaultName, { follows: followsFromSnapshot(live, now) }, now);
    const after = (await loadSharedPageData(db, deps, user.id, vault, withRules)) ?? data;
    return sharedPage(after, csrfToken, 200, undefined, "Your AI uses these working rules now.");
  }

  if (act === "rules-stop") {
    await setWords(db, user.id, data.vaultName, { follows: null }, now);
    const after = (await loadSharedPageData(db, deps, user.id, vault, withRules)) ?? data;
    return sharedPage(after, csrfToken, 200, undefined, "Your AI is no longer using these working rules.");
  }

  return sharedPage(data, csrfToken);
}

// --- the person's words & working-rules opt-in ---------------------------------------------------------------------------

interface BriefSkillsPayload {
  state: "followed" | "changed" | "not_followed";
  rev?: string | null;
  followed_rev?: string;
  count?: number;
  at?: string;
}

function briefSkillsPayload(follows: FollowsRecord | null, live: SkillsSnapshot | null): BriefSkillsPayload {
  if (!follows) {
    return live
      ? { state: "not_followed", rev: live.rev, count: live.skills.length }
      : { state: "not_followed" };
  }
  if (live && live.rev === follows.rev) {
    return { state: "followed", rev: follows.rev, count: live.skills.length, at: follows.at };
  }
  return {
    state: "changed",
    rev: live?.rev ?? null,
    followed_rev: follows.rev,
    count: live ? live.skills.length : Object.keys(follows.skills).length,
    at: follows.at,
  };
}

/** Route `GET|PUT /account/vaults/<vault>/brief`. */
export async function handleVaultWords(db: D1Database, req: Request, deps: OAuthDeps, vaultName: string): Promise<Response> {
  if (req.method !== "GET" && req.method !== "PUT") return err(405, "method_not_allowed", "use GET or PUT");
  // The person: a token their own Parachute holds for this vault, else their own account token (never an app's).
  // A read-only sign-in of the installed app reads the brief and changes nothing (the box's answer: 403 on a change).
  const signIn = await ownParachuteSignIn(db, req, deps, vaultName);
  if (signIn?.readOnly && req.method !== "GET") {
    return err(403, "insufficient_scope", "a read-only sign-in can read what an AI is told about this vault, not change it");
  }
  let sub = signIn?.sub ?? null;
  if (!sub) {
    const auth = await requireAccount(db, req, deps, "admin");
    if (!auth.ok) return withAnyOrigin(auth.response);
    if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) {
      return err(403, "insufficient_scope", "what an AI is told about your vaults is said by you in Parachute, not by an app or a connection to the account door");
    }
    sub = auth.accountId;
  }
  const found = await getVault(db, vaultName);
  const vault = found && found.deletedAt === null ? found : null; // soft-deleted (T-700 F3): not found
  const mine = !!vault && vault.ownerUserId === sub;
  const member = vault && !mine ? await memberLevel(db, sub, vaultName) : null;
  if (!vault || (!mine && member === null)) return err(404, "vault_not_found", `you have no vault named "${vaultName}"`);
  const now = nowOf(deps);
  const name = vault.name; // the vault's own name, whatever case the address was typed in: the brief looks words up by it
  const shared = mine ? (await sharedState(db, vault, now)).shared : true;

  const reply = (w: VaultWords, live: SkillsSnapshot | null) => {
    const base = { vault: name, for: w.for, main: w.main && !shared, shared };
    // The owner's AI always uses their own vault's working rules: there is no follow state to show them.
    if (mine) return json(200, base);
    return json(200, { ...base, skills: briefSkillsPayload(w.follows, live) });
  };

  if (req.method === "GET") {
    const current = (await wordsFor(db, sub)).get(name) ?? { for: null, main: false, follows: null };
    const live = !mine ? await fetchVaultSkills(db, deps, sub, name) : null;
    return reply(current, live);
  }

  const b = (await readJsonBody(req).catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b !== "object" || Array.isArray(b)) {
    return err(400, "invalid_request", "send JSON: {for?: string | null, main?: boolean, follow?: string | null, from?: string}");
  }
  const change: { for?: string | null; main?: boolean; follows?: FollowsRecord | null; fromRev?: string } = {};
  if ("for" in b) {
    if (b.for !== null && typeof b.for !== "string") return err(400, "invalid_request", "`for` is one line of text, or null to clear it");
    if (typeof b.for === "string" && b.for.length > LABEL_MAX * 4) return err(400, "invalid_request", `\`for\` is one line, at most ${LABEL_MAX} characters`);
    change.for = cleanLabel(b.for);
  }
  if ("main" in b) {
    if (typeof b.main !== "boolean") return err(400, "invalid_request", "`main` is true or false");
    change.main = b.main;
  }

  const hasFollow = "follow" in b && b.follow !== undefined;
  const hasFrom = "from" in b && b.from !== undefined;
  if ((hasFollow || hasFrom) && mine) {
    return err(409, "own_vault", `${name} is yours: your AI always uses its working rules, so there is nothing to follow`);
  }
  if (hasFrom) {
    if (!hasFollow || typeof b.follow !== "string") {
      return err(400, "invalid_request", "`from` requires a 64-character hex `follow` revision");
    }
    if (typeof b.from !== "string" || !SKILLS_PIN_RE.test(b.from)) {
      return err(400, "invalid_request", "`from` must be a 64-character lowercase SHA-256 hex digest");
    }
    change.fromRev = b.from;
  }

  let verifiedLive: SkillsSnapshot | null = null;
  if (hasFollow) {
    if (b.follow === null) {
      change.follows = null;
    } else if (typeof b.follow === "string" && SKILLS_PIN_RE.test(b.follow)) {
      if (change.fromRev !== undefined) {
        const stored = await followsForUserVault(db, sub, name);
        if (!stored || stored.rev !== change.fromRev) {
          return err(409, "skills_changed", "Your previous working-rules revision no longer matches; read the current working rules before updating.");
        }
      }
      const live = await fetchVaultSkills(db, deps, sub, name);
      if (!live) {
        return err(502, "vault_unavailable", "Could not read this vault's current working rules.");
      }
      if (live.rev !== b.follow) {
        return err(409, "skills_changed", "The working rules changed before you accepted them. Read the current version and try again.", {
          current_rev: live.rev,
        });
      }
      verifiedLive = live;
      change.follows = followsFromSnapshot(live, now);
    } else {
      return err(400, "invalid_request", "`follow` must be null or a 64-character lowercase SHA-256 hex digest");
    }
  }

  if (change.for === undefined && change.main === undefined && change.follows === undefined) {
    return err(400, "invalid_request", "nothing to change: send `for`, `main`, `follow` or a combination");
  }
  // a main vault is where a thing goes when nobody said where, so nobody else may be in it
  if (change.main === true && shared) return err(409, "shared_vault", `${name} is shared: a main vault is one that is yours alone`);

  const updated = await setWords(db, sub, name, change, now);
  if (!updated.ok) {
    return err(409, "skills_changed", "Your previous working-rules revision changed concurrently; read the current working rules before updating.");
  }
  const liveForReply = mine ? null : verifiedLive ?? (await fetchVaultSkills(db, deps, sub, name));
  return reply(updated.words, liveForReply);
}
