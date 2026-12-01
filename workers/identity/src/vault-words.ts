/**
 * Several vaults (T-476; Aaron's five calls, 11-30): what a person says of their vaults for their AI, and what they
 * let their AI do in a vault shared with them on this door. The box's twin is parachute-core
 * `packages/hub/src/vault-words.ts`; the brief's words are the engine's (`@openparachute/core` account-brief.ts), the
 * same text on every door.
 *
 *   GET|PUT /account/vaults/<vault>/brief   {for?: string|null, main?: boolean}
 *       The person's own line on what a vault is for, and their main vault. Said by the person: a token their own
 *       Parachute holds for that vault (vault-members.ts ownParachuteSubject), or their own account token. Never an
 *       app they connected, never the account door's own connection (what an AI holds), so an AI can't rewrite what
 *       it is told. Owner or member in force; each person's words are their own.
 *   PUT /account/shared/<vault>             {ai: "write"|"read"}       (the account's own token; index.ts routes
 *       a name with no `@` here, and `<name>@<host>` to door-shares.ts)
 *   GET|POST /account/shared-vault?vault=   the page a refused write points the person to (session, CSRF)
 *       What their AI may do in a vault shared with them on this door: read, until they allow writing there, once.
 *
 * A main vault is one nobody else is in ({@link sharedState}): `main: true` on a shared vault is refused, and a mark
 * already set is ignored once someone joins or is invited. So a wrong hint can misfile a note among the person's own
 * vaults and can never send one to a shared vault.
 */
import { LABEL_MAX, cleanLabel } from "@openparachute/core/src/account-brief.js";
import { requireAccount, readJsonBody } from "./account-api.ts";
import { withAnyOrigin } from "./account-keys.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import { CSRF_FIELD, ensureCsrfToken, verifyCsrfToken } from "./csrf.ts";
import { frontDoorOrigin, htmlResponse, isSameOriginRequest, jsonResponse, resolveBoundOrigins, type OAuthDeps } from "./oauth-shared.ts";
import { sessionUser } from "./session-user.ts";
import { esc, page } from "./ui.ts";
import { ownParachuteSubject } from "./vault-members.ts";
import { getVault, memberLevel, type Vault } from "./vaults.ts";

type Can = "read" | "write";

const json = (status: number, body: unknown) => withAnyOrigin(jsonResponse(body, status, { "cache-control": "no-store" }));
const err = (status: number, error: string, message: string) => json(status, { error, message });
const nowOf = (deps: OAuthDeps) => deps.now?.() ?? new Date();

export interface VaultWords {
  for: string | null;
  main: boolean;
}

/** Everything one person has said, by vault ref. */
export async function wordsFor(db: D1Database, userId: string): Promise<Map<string, VaultWords>> {
  const res = await db.prepare("SELECT vault_ref, label, main FROM vault_words WHERE user_id = ?").bind(userId).all<{ vault_ref: string; label: string | null; main: number }>();
  return new Map((res.results ?? []).map((r) => [r.vault_ref, { for: r.label, main: r.main === 1 }]));
}

/** Set a person's label and/or main mark on one vault. Marking one main unmarks their others: there is one. */
export async function setWords(db: D1Database, userId: string, ref: string, change: { for?: string | null; main?: boolean }, now: Date): Promise<VaultWords> {
  const at = now.toISOString();
  const stmts = [db.prepare("INSERT INTO vault_words (user_id, vault_ref, label, main, updated_at) VALUES (?, ?, NULL, 0, ?) ON CONFLICT (user_id, vault_ref) DO NOTHING").bind(userId, ref, at)];
  if (change.for !== undefined) stmts.push(db.prepare("UPDATE vault_words SET label = ?, updated_at = ? WHERE user_id = ? AND vault_ref = ?").bind(change.for, at, userId, ref));
  if (change.main === true) stmts.push(db.prepare("UPDATE vault_words SET main = 0, updated_at = ? WHERE user_id = ? AND vault_ref <> ? AND main = 1").bind(at, userId, ref));
  if (change.main !== undefined) stmts.push(db.prepare("UPDATE vault_words SET main = ?, updated_at = ? WHERE user_id = ? AND vault_ref = ?").bind(change.main ? 1 : 0, at, userId, ref));
  stmts.push(db.prepare("DELETE FROM vault_words WHERE user_id = ? AND label IS NULL AND main = 0").bind(userId));
  await db.batch(stmts);
  return (await wordsFor(db, userId)).get(ref) ?? { for: null, main: false };
}

// A vault deleted: its rows go in the same batch as the vault's (vaults.ts deleteVault), so a vault that takes the name
// later inherits no label and no mark.
/** An account purged: its words go with it. */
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
        WHERE m.user_id = ? AND m.ended_at IS NULL AND v.import_pending_at IS NULL AND m.user_id <> v.owner_user_id
        ORDER BY m.created_at`,
    )
    .bind(userId)
    .all<SharedHere>();
  return res.results ?? [];
}

export const sharedHereByName = async (db: D1Database, userId: string, vault: string): Promise<SharedHere | null> =>
  (await sharedHereFor(db, userId)).find((m) => m.vault === vault) ?? null;

/** Where the person allows (or takes back) their AI writing in a vault shared with them here. */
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

function sharedPage(m: SharedHere, csrf: string, setCookie?: string, said?: string): Response {
  const ai = aiLevelHere(m);
  const button = (act: string, label: string, primary = false) =>
    `<form method="post" action="/account/shared-vault" style="margin-top:.6rem">
       <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf)}">
       <input type="hidden" name="vault" value="${esc(m.vault)}">
       <button ${primary ? 'class="primary"' : 'class="linkbtn"'} type="submit" name="do" value="${act}">${label}</button>
     </form>`;
  return shell(
    "A shared notebook",
    `<h1>${esc(m.vault)}</h1>
     <p class="muted">Shared with you. You are ${esc(m.name)} there.</p>
     ${said ? `<p><strong>${esc(said)}</strong></p>` : ""}
     <p><strong>You</strong> can ${m.can === "write" ? "read and change it" : "read it"}.</p>
     <p><strong>Your AI</strong> (one you connected to all your vaults) can ${ai === "write" ? "read and write it" : "read it"}.${m.can === "write" && ai !== "write" ? " A shared notebook starts at read: what your AI writes there, other people read." : ""}</p>
     ${m.can !== "write" ? "" : ai === "write" ? button("ai-read", "Back to read only for my AI") : button("ai-write", "Let my AI write there too", true)}
     <p style="margin-top:1rem"><a href="/">Open Parachute</a></p>`,
    200,
    setCookie,
  );
}

const notShared = (email: string, setCookie?: string) =>
  shell("Not shared with you", `<h1>Not shared with ${esc(email)}</h1><p>This notebook isn't shared with this account, or it was ended.</p><p><a href="/">Open Parachute</a></p>`, 404, setCookie);

/** `GET /account/shared-vault?vault=<name>`: the person's own page for one vault shared with them here. */
export async function handleSharedVaultGet(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const vault = new URL(req.url).searchParams.get("vault") ?? "";
  if (!NAME_RE.test(vault)) return shell("Not found", `<h1>No such notebook</h1><p><a href="/">Open Parachute</a></p>`, 404);
  const csrf = ensureCsrfToken(req);
  const user = await sessionUser(db, req, deps);
  if (!user) {
    return shell(
      "Sign in",
      `<h1>Sign in</h1>
       <p>Sign in to Parachute Cloud to see this shared notebook.</p>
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
  const m = await sharedHereByName(db, user.id, vault);
  return m ? sharedPage(m, csrf.token, csrf.setCookie) : notShared(user.email, csrf.setCookie);
}

/** `POST /account/shared-vault`: allow the AI to write there, or take it back. The person's session, CSRF, same origin. */
export async function handleSharedVaultPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const form = await req.formData().catch(() => null);
  const user = await sessionUser(db, req, deps);
  if (!form || !user || !verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return shell("Try again", `<h1>That didn't go through</h1><p>Your sign-in or this page ran out. Open the page again.</p>`, 403);
  }
  const vault = String(form.get("vault") ?? "");
  const m = NAME_RE.test(vault) ? await sharedHereByName(db, user.id, vault) : null;
  if (!m) return notShared(user.email);
  const act = String(form.get("do") ?? "");
  const want: Can | null = act === "ai-write" ? "write" : act === "ai-read" ? "read" : null;
  if (!want) return sharedPage(m, String(form.get(CSRF_FIELD) ?? ""));
  const ok = await setSharedHereAi(db, user.id, vault, want);
  const after = (await sharedHereByName(db, user.id, vault)) ?? m;
  return sharedPage(after, String(form.get(CSRF_FIELD) ?? ""), undefined, !ok ? "You can only read this notebook, so your AI can only read it too." : want === "write" ? "Your AI can write there now." : "Your AI can only read there now.");
}

// --- the person's words ------------------------------------------------------------------------------------------------------

/** Route `GET|PUT /account/vaults/<vault>/brief`. */
export async function handleVaultWords(db: D1Database, req: Request, deps: OAuthDeps, vaultName: string): Promise<Response> {
  if (req.method !== "GET" && req.method !== "PUT") return err(405, "method_not_allowed", "use GET or PUT");
  // The person: a token their own Parachute holds for this vault, else their own account token (never an app's).
  let sub = await ownParachuteSubject(db, req, deps, vaultName);
  if (!sub) {
    const auth = await requireAccount(db, req, deps, "admin");
    if (!auth.ok) return withAnyOrigin(auth.response);
    if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return err(403, "insufficient_scope", "what an AI is told about your vaults is said by you in Parachute, not by an app or a connection to the account door");
    sub = auth.accountId;
  }
  const vault = await getVault(db, vaultName);
  const mine = !!vault && vault.ownerUserId === sub;
  const member = vault && !mine ? await memberLevel(db, sub, vaultName) : null;
  if (!vault || (!mine && member === null)) return err(404, "vault_not_found", `you have no vault named "${vaultName}"`);
  const now = nowOf(deps);
  const name = vault.name; // the vault's own name, whatever case the address was typed in: the brief looks words up by it
  const shared = mine ? (await sharedState(db, vault, now)).shared : true;
  const reply = (w: VaultWords) => json(200, { vault: name, for: w.for, main: w.main && !shared, shared });
  if (req.method === "GET") return reply((await wordsFor(db, sub)).get(name) ?? { for: null, main: false });

  const b = (await readJsonBody(req).catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b !== "object" || Array.isArray(b)) return err(400, "invalid_request", "send JSON: {for?: string | null, main?: boolean}");
  const change: { for?: string | null; main?: boolean } = {};
  if ("for" in b) {
    if (b.for !== null && typeof b.for !== "string") return err(400, "invalid_request", "`for` is one line of text, or null to clear it");
    if (typeof b.for === "string" && b.for.length > LABEL_MAX * 4) return err(400, "invalid_request", `\`for\` is one line, at most ${LABEL_MAX} characters`);
    change.for = cleanLabel(b.for);
  }
  if ("main" in b) {
    if (typeof b.main !== "boolean") return err(400, "invalid_request", "`main` is true or false");
    change.main = b.main;
  }
  if (change.for === undefined && change.main === undefined) return err(400, "invalid_request", "nothing to change: send `for`, `main` or both");
  // a main vault is where a thing goes when nobody said where, so nobody else may be in it
  if (change.main === true && shared) return err(409, "shared_vault", `${name} is shared: a main vault is one that is yours alone`);
  return reply(await setWords(db, sub, name, change, now));
}
