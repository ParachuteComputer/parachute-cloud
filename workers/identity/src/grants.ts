/**
 * Grants — "user U approved scope-set S for client C". Port of the hub's
 * `grants.ts`. UNION-merge on record; skip consent iff every requested scope is
 * already in the grant's set (a strict superset re-prompts).
 *
 * ACCOUNT-VAULTS EXCEPTION — union-merge is one-way for a NARROWING choice: if a
 * user first grants the blanket `account:<id>:vaults` and later re-consents to a
 * NARROWED subset, a plain union would keep the blanket too, silently re-widening
 * the grant. So when a recorded consent carries account-vaults-FAMILY scopes, the
 * existing family for that grant is DROPPED before the merge (family-replace),
 * letting a later narrowing actually narrow. Every other scope family stays
 * union-merged.
 *
 * The family spans BOTH the legacy Wave A forms (`account:<id>:vaults[:<vault>]`)
 * AND the composed grammar (`account:<id>:vaults:*:<verb>`, the 5-part per-vault
 * form, and the `account:<id>:vault-create` capability) — recognized via
 * `parseComposedAccountScope`, the superset recognizer. So a composed re-consent
 * REPLACES a legacy family and vice-versa, and narrowing narrows across the
 * legacy→composed migration. MODULE grants (`account:<id>:mod:…`) are deliberately
 * EXCLUDED — they are a disjoint family whose replace semantics Phase 3 decides;
 * a vault re-consent must not wipe a module grant (or vice-versa).
 *
 * THE GRANT RECORD IS ONLY HALF OF A RE-CONSENT (cloud#211). Family-replace
 * narrows what this table SAYS; it does nothing to the credentials already in
 * the client's hands, which carry their own copy of the scopes and re-mint them
 * on every rotation without ever reading this table. So a consent that MOVES
 * the vault family also revokes that client's live tokens for that user, in the
 * same D1 batch as the grant write. See `recordGrant` for why the trigger is
 * "moved" rather than "narrowed", and why it belongs here and not in the
 * consent handler.
 *
 * A REVOKE NARROWS TOO. `/oauth/revoke` takes back the named vault scopes no
 * other live token (or unspent code) of that user + client still holds
 * ({@link dropVaultScopesNoLiveTokenHolds}), so a given-back verb asks for
 * consent again. Only that endpoint does this: rotation, a replay's family
 * revoke and expiry leave the grant as recorded.
 */
import { parseComposedAccountScope } from "@openparachute/door-contract";
import { prepareRevokeClientTokens } from "./tokens.ts";
import { vaultScopeName } from "./vaults.ts";

/**
 * A vault-family account scope the re-consent REPLACES rather than unions — every
 * composed/legacy vault form and the create capability, but NOT module grants.
 */
function isAccountVaultsFamilyScope(scope: string): boolean {
  const kind = parseComposedAccountScope(scope)?.kind;
  return kind !== undefined && kind !== "module";
}

/**
 * Whether a grant still reaches a vault: a vault scope, or an account scope naming vaults (not only the create
 * capability or a module). The consent page's "You already connected" line (T-592 F6) keys on this, so an app the
 * person disconnected from every vault, whose grant keeps only `vault-create`, reads as new.
 */
export function grantReachesVaults(scopes: readonly string[]): boolean {
  return scopes.some((s) => {
    if (s.startsWith("vault:")) return true;
    const kind = parseComposedAccountScope(s)?.kind;
    return kind !== undefined && kind !== "module" && kind !== "vault-create";
  });
}

export interface Grant {
  userId: string;
  clientId: string;
  scopes: string[];
  grantedAt: string;
}

interface GrantRow {
  user_id: string;
  client_id: string;
  scopes: string;
  granted_at: string;
}

function rowToGrant(row: GrantRow): Grant {
  return {
    userId: row.user_id,
    clientId: row.client_id,
    scopes: row.scopes.split(" ").filter((s) => s.length > 0),
    grantedAt: row.granted_at,
  };
}

function findGrantRow(db: D1Database, userId: string, clientId: string): Promise<GrantRow | null> {
  return db
    .prepare("SELECT user_id, client_id, scopes, granted_at FROM grants WHERE user_id = ? AND client_id = ?")
    .bind(userId, clientId)
    .first<GrantRow>();
}

export async function findGrant(db: D1Database, userId: string, clientId: string): Promise<Grant | null> {
  const row = await findGrantRow(db, userId, clientId);
  return row ? rowToGrant(row) : null;
}

/** The account-vaults family of a scope set, as a stable comparison key. */
function vaultFamilyKey(scopes: readonly string[]): string {
  return scopes.filter(isAccountVaultsFamilyScope).sort().join(" ");
}

export interface RecordedGrant extends Grant {
  /**
   * Live credential rows this consent revoked (cloud#211). 0 whenever the vault
   * family did not move — including the ordinary re-connect of an unchanged
   * app, which must NOT log anyone out.
   */
  revokedTokens: number;
}

/**
 * Record a consent approval, merging `newScopes` into any existing grant.
 *
 * WHY THIS FUNCTION, AND NOT ITS CALLERS, KILLS TOKENS (cloud#211). The
 * family-replace above fixed the GRANT RECORD — a narrowing re-consent really
 * does narrow the row. It did not fix the CREDENTIALS. An already-issued
 * refresh family keeps minting its OWN recorded scopes on every rotation:
 * `rotateAndRespond` re-signs `row.scopes` verbatim and never re-consults this
 * table (oauth-token.ts). So after a user moved a client from "any vault" down
 * to one vault, that client's outstanding token went on minting the wildcard
 * until the family expired — up to 30 days — and the consent screen's
 * "re-elect every connect" framing was stronger than what actually happened.
 *
 * This lives in `recordGrant` because `recordGrant` is the CHOKEPOINT. Put it
 * in `handleConsentSubmit` and it holds only for the two call sites that exist
 * today; put it here and "recording a consent that moves the vault family
 * invalidates that client's prior credentials" is a property of recording a
 * consent. A future third consent path inherits it instead of having to
 * remember it.
 *
 * WHY SET-INEQUALITY AND NOT A NARROWING TEST. The issue asks for this on a
 * NARROWING. Deciding narrow-vs-widen means ranking authority across two
 * grammars at once — legacy `account:<id>:vaults` against composed
 * `account:<id>:vaults:*:write` against a 5-part per-vault set — and any pair
 * a comparator ranks wrong becomes a silently retained privilege, which is the
 * exact bug wearing a disguise. Set inequality on the family cannot be ranked
 * wrong: it is total, it needs no notion of direction, and it fails toward
 * revoking. So the rule is "the family MOVED", not "the family shrank":
 *
 *   - narrowing  → moved → prior credentials die. The point of the fix.
 *   - widening   → moved → prior credentials die. Costs one rotation; the
 *                  client is mid-authorization and gets a fresh code
 *                  immediately, now carrying the wider scope it just asked for.
 *   - unchanged  → not moved → nothing revoked. This is the common re-connect,
 *                  and it must stay silent: gratuitously logging out a user's
 *                  other devices would make re-consent something to avoid.
 *   - no vault family in this consent → not moved → nothing revoked. Nothing
 *                  narrowed, so nothing to invalidate (the family-replace does
 *                  not fire either, so the grant keeps its prior family).
 *
 * ONE BATCH, because there is no correct order for two statements. Revoke-then-
 * record leaves a window where the credentials are dead but the record still
 * says "wide" — harmless, but a crash between them strands the user needing a
 * re-auth the screen already gave them. Record-then-revoke leaves the far worse
 * window: the record says "narrow" while a wide token is still spendable, which
 * is the bug, reintroduced as a race. D1's batch is its atomic unit, so neither
 * window exists.
 *
 * THE WRITE IS CONDITIONAL ON THE ROW IT READ (T-318 review c of cloud#314).
 * This is read-merge-write. An unconditional INSERT OR REPLACE let a
 * Disconnect that committed between the read and the write be overwritten:
 * the disconnected vault's scopes came back from the stale read, and the next
 * authorize for that vault skipped consent. So the write only lands on the
 * row we merged from (UPDATE … WHERE scopes = <read>, or INSERT OR IGNORE when
 * there was none); if anything changed it meanwhile, re-read and merge again,
 * like Disconnect's own guarded rewrite. A revoke that ran in a batch whose
 * write missed still counts: it fails toward revoking, and this client is
 * mid-authorization. After four misses in a row it gives up with
 * {@link GrantWriteConflictError} rather than write over a row it never read.
 *
 * `whileSession`: the write lands only while that session still exists, in
 * the same statement. The consent submit passes the session it checked, so a
 * legacy-account claim (auth-handlers.ts claimUnverifiedAccount), which
 * deletes every session and grant, can't be followed by a grant written from
 * the planter's session that was already in flight. A miss with the session
 * gone gives up at once with {@link GrantWriteConflictError}.
 */
export async function recordGrant(
  db: D1Database,
  userId: string,
  clientId: string,
  newScopes: readonly string[],
  now: Date = new Date(),
  whileSession?: string,
): Promise<RecordedGrant> {
  let revokedTokens = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await tryRecordGrant(db, userId, clientId, newScopes, now, whileSession);
    revokedTokens += r.revokedTokens;
    if (!r.written) {
      if (whileSession !== undefined && !(await sessionExists(db, whileSession, userId))) break;
      continue;
    }
    if (r.familyMoved || revokedTokens > 0) {
      // Ids only. No scope strings, no jtis, no token material — this line is for
      // answering "why did that client have to re-authorize", and a count answers
      // it. Both ids are already routine in this worker's logs.
      console.log(`event=grant_vault_family_moved user=${userId} client=${clientId} revoked_tokens=${revokedTokens}`);
    }
    return { userId, clientId, scopes: r.scopes, grantedAt: r.grantedAt, revokedTokens };
  }
  throw new GrantWriteConflictError();
}

/** The grant kept changing under a consent write; nothing was recorded. */
export class GrantWriteConflictError extends Error {
  constructor() {
    super("grant changed concurrently; consent not recorded");
    this.name = "GrantWriteConflictError";
  }
}

async function sessionExists(db: D1Database, sessionId: string, userId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM sessions WHERE id = ? AND user_id = ?")
    .bind(sessionId, userId)
    .first();
  return row !== null;
}

/** One read-merge-conditional-write. `written` is false when the row changed after the read (or the session is gone). */
async function tryRecordGrant(
  db: D1Database,
  userId: string,
  clientId: string,
  newScopes: readonly string[],
  now: Date,
  whileSession?: string,
): Promise<{ written: boolean; familyMoved: boolean; scopes: string[]; grantedAt: string; revokedTokens: number }> {
  const existingRow = await findGrantRow(db, userId, clientId);
  const existing = existingRow ? rowToGrant(existingRow) : null;
  // Family-replace the account-vaults family when this consent carries one, so a
  // narrowing re-consent is not silently re-widened by a union with the prior
  // blanket. Every other scope family is preserved (union).
  const recordingAccountVaults = newScopes.some(isAccountVaultsFamilyScope);
  const base = (existing?.scopes ?? []).filter(
    (s) => !(recordingAccountVaults && isAccountVaultsFamilyScope(s)),
  );
  const merged = new Set<string>(base);
  for (const s of newScopes) if (s.length > 0) merged.add(s);
  const scopes = Array.from(merged).sort();
  const grantedAt = now.toISOString();

  const familyMoved = vaultFamilyKey(existing?.scopes ?? []) !== vaultFamilyKey(scopes);
  const live = whileSession === undefined ? "" : " AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = ?)";
  const liveBinds = whileSession === undefined ? [] : [whileSession, userId];
  const record = existingRow
    ? db
        .prepare(`UPDATE grants SET scopes = ?, granted_at = ? WHERE user_id = ? AND client_id = ? AND scopes = ?${live}`)
        .bind(scopes.join(" "), grantedAt, userId, clientId, existingRow.scopes, ...liveBinds)
    : db
        .prepare(`INSERT OR IGNORE INTO grants (user_id, client_id, scopes, granted_at) SELECT ?, ?, ?, ? WHERE 1${live}`)
        .bind(userId, clientId, scopes.join(" "), grantedAt, ...liveBinds);

  if (!familyMoved) {
    const written = await record.run();
    return { written: written.meta.changes === 1, familyMoved, scopes, grantedAt, revokedTokens: 0 };
  }
  const [revoke, written] = await db.batch([prepareRevokeClientTokens(db, userId, clientId, now), record]);
  return {
    written: written?.meta.changes === 1,
    familyMoved,
    scopes,
    grantedAt,
    revokedTokens: revoke?.meta.changes ?? 0,
  };
}

/**
 * True iff every requested scope is already granted. False on no grant, any
 * missing scope, or an empty request (we don't auto-approve "ask for nothing").
 */
export async function isCoveredByGrant(
  db: D1Database,
  userId: string,
  clientId: string,
  requestedScopes: readonly string[],
): Promise<boolean> {
  if (requestedScopes.length === 0) return false;
  const grant = await findGrant(db, userId, clientId);
  if (!grant) return false;
  const granted = new Set(grant.scopes);
  for (const s of requestedScopes) if (!granted.has(s)) return false;
  return true;
}

/** Delete the standing consent for (user, client). Brings consent back. */
export async function revokeGrant(db: D1Database, userId: string, clientId: string): Promise<void> {
  await db.prepare("DELETE FROM grants WHERE user_id = ? AND client_id = ?").bind(userId, clientId).run();
}

/**
 * After a token is revoked, take back the vault scopes its grant no longer
 * stands behind (RFC 7009 §2.1: revoking a token may also revoke "the
 * underlying authorization grant"). For each named `vault:<name>:<verb>` in
 * `revokedScopes`, if no OTHER live token row of this user + client carries
 * that exact scope, it leaves the (user, client) grant; the row is deleted
 * when nothing is left. So "revoke" means the hub asks again next time: an
 * app that gives back write (asks for read alone, keeps that token, revokes
 * the read+write one) is shown the consent page the next time it asks for
 * write, instead of skipping it on the UNION of everything it was ever given.
 *
 * Only named vault scopes move. Account-family scopes (`account:<id>:…`,
 * including module grants), the unnamed `vault:<verb>` and anything else stay
 * as recorded. They narrow by their own paths: the account-vaults consent
 * re-elects every time and family-replaces (`recordGrant`), and Disconnect
 * drops an account-wide grant whole.
 *
 * Live is what `prepareRevokeClientTokens` means by it: `revoked_at IS NULL
 * AND expires_at > now`. Access and refresh tokens share one row and jti
 * (oauth-token.ts), so one row per authorization. An unspent, unexpired auth
 * code of the same user + client counts as holding its scopes too: it is a
 * token about to be minted (a consent approved on another device a moment
 * ago, a skip-consent code not yet exchanged), and the grant should not drop
 * what it is about to carry.
 *
 * Same write discipline as `recordGrant` and Disconnect: the write lands only
 * on the row it read (UPDATE/DELETE … WHERE scopes = <read> AND granted_at =
 * <read>), and only while nothing holds a removed scope, checked in the same
 * statement; on a miss it re-reads the grant AND the holders and tries again,
 * up to four times, then gives up and leaves the grant as it is (wider than
 * the tokens, which is how it was before this existed). Returns the scopes it
 * removed. One window stays open: an exchange between its code being stamped
 * used and its token row being inserted (oauth-token.ts) holds nothing this
 * can see, so that token can end up wider than the grant.
 */
export async function dropVaultScopesNoLiveTokenHolds(
  db: D1Database,
  userId: string,
  clientId: string,
  revokedJti: string,
  revokedScopes: readonly string[],
  now: Date,
): Promise<string[]> {
  const candidates = new Set(revokedScopes.filter((s) => vaultScopeName(s) !== null));
  if (candidates.size === 0) return [];
  const nowIso = now.toISOString();
  // What still holds a scope: another live token row, or an unspent code. The
  // same predicate is read below to decide, and re-checked inside the write.
  const liveTokens =
    "FROM tokens t WHERE t.user_id = ? AND t.client_id = ? AND t.jti <> ? AND t.revoked_at IS NULL AND t.expires_at > ?";
  const unspentCodes = "FROM auth_codes c WHERE c.user_id = ? AND c.client_id = ? AND c.used_at IS NULL AND c.expires_at > ?";
  const holderBinds = [userId, clientId, revokedJti, nowIso, userId, clientId, nowIso];
  for (let attempt = 0; attempt < 4; attempt++) {
    const [grantRes, liveRes] = await db.batch([
      db
        .prepare("SELECT user_id, client_id, scopes, granted_at FROM grants WHERE user_id = ? AND client_id = ?")
        .bind(userId, clientId),
      db.prepare(`SELECT t.scopes ${liveTokens} UNION ALL SELECT c.scopes ${unspentCodes}`).bind(...holderBinds),
    ]);
    const grant = (grantRes?.results as GrantRow[] | undefined)?.[0];
    if (!grant) return [];
    const held = new Set<string>();
    for (const r of (liveRes?.results ?? []) as Array<{ scopes: string }>) {
      for (const s of r.scopes.split(" ")) if (s) held.add(s);
    }
    const scopes = grant.scopes.split(" ").filter((s) => s.length > 0);
    const removed = new Set(scopes.filter((s) => candidates.has(s) && !held.has(s)));
    if (removed.size === 0) return [];
    const remaining = scopes.filter((s) => !removed.has(s));
    // Guarded on the row as read (scopes AND granted_at, so a same-scope
    // re-consent also counts as a change) and on nothing having come to hold
    // a removed scope since the read: a code issued in between (its INSERT is
    // itself guarded on the grant, auth-codes.ts issueGrantedAuthCode) makes
    // this miss and re-read, rather than leave a token the grant doesn't cover.
    const guard = `user_id = ? AND client_id = ? AND scopes = ? AND granted_at = ?
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) j
         WHERE EXISTS (SELECT 1 ${liveTokens} AND instr(' ' || t.scopes || ' ', ' ' || j.value || ' ') > 0)
            OR EXISTS (SELECT 1 ${unspentCodes} AND instr(' ' || c.scopes || ' ', ' ' || j.value || ' ') > 0)
      )`;
    const guardBinds = [userId, clientId, grant.scopes, grant.granted_at, JSON.stringify([...removed]), ...holderBinds];
    const write =
      remaining.length === 0
        ? db.prepare(`DELETE FROM grants WHERE ${guard}`).bind(...guardBinds)
        : db.prepare(`UPDATE grants SET scopes = ? WHERE ${guard}`).bind(remaining.join(" "), ...guardBinds);
    const res = await write.run();
    if ((res.meta.changes ?? 0) === 1) return [...removed];
  }
  console.log(`event=grant_narrow_on_revoke_gave_up user=${userId} client=${clientId}`);
  return [];
}
