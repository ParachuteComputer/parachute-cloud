/**
 * JWT access-token issuance + the opaque refresh-token registry. Port of the
 * hub's `jwt-sign.ts` on D1 + jose.
 *
 * Access tokens: RS256 JWT, 15-min TTL, claims `{scope, client_id, vault_scope,
 * sub, iss, iat, exp, aud, jti}` plus optional `permissions` (cloud#278:
 * `principal_pubkey` for a NIP-98 hop). Refresh tokens: opaque base64url, SHA-256
 * hashed into a `tokens` row keyed by the shared `jti`; rotation revokes the
 * old row + inserts a new one in the same family and links predecessor→successor
 * (`rotated_to`) for the one-generation grace window.
 */
import { SignJWT, decodeProtectedHeader, importPKCS8, importSPKI, jwtVerify } from "jose";
import type { JWTPayload } from "jose";
import { KEY_NAME_RE } from "@openparachute/core/src/write-stamp.js";
import { WEB_CLIENT_ID } from "./clients.ts";
import { randomBase64url, randomUUID, sha256Hex } from "./crypto.ts";
import { SIGNING_ALGORITHM, getActiveSigningKey, getAllPublicKeys } from "./signing-keys.ts";

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * One-generation rotation grace window (hub#685). A refresh of the immediately-
 * previous (just-rotated) token within this window is a benign concurrent/retried
 * refresh — converge the client onto the live tip instead of revoking the family.
 * Anything older, or any replay past the window, still revokes the family.
 */
export const REFRESH_GRACE_MS = 30_000;

/**
 * NIP-01 pubkey shape: 32 bytes, lowercase hex. Byte-identical to the vault
 * worker's `parsePrincipalPubkey` (`workers/vault/src/auth.ts`) and the hub
 * emitter (`src/account-mcp-backend.ts` / `src/nostr-event.ts`). A mint-side
 * mismatch would ship a claim the vault fails-soft on, which is indistinguishable
 * from never having stamped it.
 */
export const NOSTR_PUBKEY_RE = /^[0-9a-f]{64}$/;

/** The account-MCP (or future NIP-98) principal the hop-token mint attributes. */
export interface AttributionPrincipal {
  /** `"nostr"` for a verified NIP-98 event; anything else is cookie / Bearer / OAuth. */
  authKind: string;
  /** Verified event pubkey. Ignored unless `authKind === "nostr"`. */
  pubkey?: string;
}

/**
 * The attribution claim carried on a vault hop token (cloud#278 / hub#937).
 *
 * Emitted ONLY for a NIP-98-authenticated principal. A password / cookie /
 * OAuth Bearer connection has no signing key, and stamping one would fabricate
 * attribution. A malformed pubkey is dropped rather than shipped — the vault
 * fails soft on a bad claim and we should not make it exercise that path.
 *
 * Nested under `permissions` because `@openparachute/scope-guard` returns a
 * FIXED claim surface and drops every other claim; `permissions` is its
 * documented verbatim passthrough.
 *
 * Contract: parachute-vault `docs/contracts/nostr-principal-attribution.md`.
 */
export function principalAttributionClaims(
  principal: AttributionPrincipal,
): { permissions: { principal_pubkey: string } } | null {
  if (principal.authKind !== "nostr") return null;
  const pubkey = principal.pubkey;
  if (typeof pubkey !== "string" || !NOSTR_PUBKEY_RE.test(pubkey)) return null;
  return { permissions: { principal_pubkey: pubkey } };
}

export interface SignAccessTokenOpts {
  sub: string;
  scopes: string[];
  audience: string;
  clientId: string;
  issuer: string;
  vaultScope?: string[];
  jti?: string;
  ttlSeconds?: number;
  now?: () => Date;
  /**
   * Optional `permissions` claim. Scope-guard passes this object through
   * verbatim; every other new top-level claim is dropped. Merge, never
   * replace, if a future mint also carries `scoped_tags` — the vault reads
   * an absent `scoped_tags` as UNSCOPED, so clobbering it would widen the
   * token. Today the only producer is {@link principalAttributionClaims}.
   */
  permissions?: Record<string, unknown>;
  /**
   * Optional `email_verified` claim: whether the subject's address was proven
   * when the token was minted. The account token carries it so the
   * `/account/*` gate can refuse one minted before a legacy-account claim
   * (account-api.ts requireAccount).
   */
  emailVerified?: boolean;
  /**
   * Optional top-level `key` claim (the write stamp, Parachute 0.9.1): the named key's `{name, kind}`, which the
   * 0.9 vault reads as `via key:<name>` and the kind its revisions record (core `write-stamp.ts` parseKeyClaim).
   * Top-level on purpose, as on the box: a vault that doesn't know it ignores it (scope-guard drops every claim
   * outside its fixed surface), so an older vault keeps serving the key as before.
   */
  key?: { name: string; kind: "person" | "agent" | "app" | "service" };
  /**
   * Optional top-level `key_label` beside `key` (T-476 picks, "changes say who"): the key's plain name for a person to
   * read, here the name the person approved on the consent page (the OAuth client's `client_name`). Display only: the
   * vault keeps it with the key's writes and names the writer by it (core write-stamp.ts parseKeyLabel, GET
   * /api/writers); nothing decides access by it. Ignored without `key`.
   */
  keyLabel?: string;
  /**
   * Optional `auth_time` (OIDC Core §2): when the person last proved who they are, as opposed to when this token was
   * minted. The account token carries it (account-token.ts): the session's sign-in time, or now for a key's signature.
   * The few account actions that leave a standing way in or give a vault away read it (account-api.ts requireRecentSignIn).
   */
  authTime?: Date;
}

export interface SignedAccessToken {
  token: string;
  jti: string;
  expiresAt: string;
  /** The signing key's id (JWT header `kid`). App keys record it so JWKS keeps that key while they live. */
  kid: string;
}

/**
 * T-668: the top-level `person` claim, the account this token signs in as: a vault writes a `parachute/notification`
 * for it (core notifications.ts; the vault reads it with core write-stamp.ts parsePersonClaim, which refuses one that
 * isn't `sub`). Stamped `person: sub` whenever `sub` is a user, as the box's hub does (parachute-core hub jwt-sign.ts);
 * a subject that isn't a user (a service principal) gets none. Never a caller's value.
 */
async function subjectIsUser(db: D1Database, sub: string): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 FROM users WHERE id = ?").bind(sub).first());
}

/**
 * Is `sub` someone other than the owner of the vault this token is for (T-476, the fresh-eyes review's finding 2)?
 * Then the token says so in a top-level `member: true`, and the vault lets its holder read and write at its level but
 * not shape the vault: no new type or field, no description (core type-write.ts; the vault reads the claim with core
 * write-stamp.ts parseMemberClaim). Decided here, the one place every access token is signed, from the vault's row
 * alone, so no mint path (OAuth, a refresh, the account door's forward, a guest from another door) can leave it out
 * and no caller can set or clear it. A vault with no row is nobody's: its token is a member's too.
 * Only a vault token (`aud` = `vault.<name>`) carries it; the account token reaches no vault by itself.
 */
async function subjectIsMember(db: D1Database, sub: string, audience: string): Promise<boolean> {
  if (!audience.startsWith("vault.")) return false;
  const row = await db
    .prepare("SELECT owner_user_id AS owner FROM vaults WHERE name = ?")
    .bind(audience.slice("vault.".length).toLowerCase())
    .first<{ owner: string | null }>();
  return !row || row.owner !== sub;
}

/**
 * Key name for a non-owner member's `parachute-web` token (T-576). Every hosted web app browser shares the reserved
 * `parachute-web` client id (clients.ts WEB_CLIENT_ID, PR #498); if a member's vault writes also carried
 * `via = key:parachute-web`, the owner's web app would match `isSelf("parachute-web", via)` and attribute the
 * member's edits to "You, here" instead of the member's name from `/account/vaults/<v>/names`. Every Cloud user id
 * is a UUID (users.ts randomUUID()), which fits KEY_NAME_RE, never collides with `parachute-web` or an owner's app
 * key (account-keys.ts forbids UUID names), keeps one stable writer per collaborator across refreshes, and matches
 * the app's UUID fallback even if `/api/writers` is unavailable.
 */
function memberWebKeyName(sub: string): string {
  if (sub !== WEB_CLIENT_ID && !/^parachute-web-\d+$/.test(sub) && KEY_NAME_RE.test(sub)) return sub;
  const safe = sub.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
  return `${WEB_CLIENT_ID}-m-${safe || "user"}`;
}

export async function signAccessToken(db: D1Database, opts: SignAccessTokenOpts): Promise<SignedAccessToken> {
  const key = await getActiveSigningKey(db);
  const priv = await importPKCS8(key.privateKeyPem, SIGNING_ALGORITHM);
  const jti = opts.jti ?? randomBase64url(16);
  const nowMs = (opts.now?.() ?? new Date()).getTime();
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + (opts.ttlSeconds ?? ACCESS_TOKEN_TTL_SECONDS);
  const member = await subjectIsMember(db, opts.sub, opts.audience);
  const person = await subjectIsUser(db, opts.sub);
  const stampKey =
    // keyed on the key, not the client: an account-door hop carries the caller's parachute-web key under its own client id
    member && opts.key?.name === WEB_CLIENT_ID
      ? { ...opts.key, name: memberWebKeyName(opts.sub) }
      : opts.key;
  const token = await new SignJWT({
    scope: opts.scopes.join(" "),
    client_id: opts.clientId,
    vault_scope: opts.vaultScope ?? [],
    ...(member ? { member: true } : {}),
    ...(person ? { person: opts.sub } : {}),
    ...(opts.permissions !== undefined ? { permissions: opts.permissions } : {}),
    ...(opts.emailVerified !== undefined ? { email_verified: opts.emailVerified } : {}),
    ...(opts.authTime !== undefined ? { auth_time: Math.floor(opts.authTime.getTime() / 1000) } : {}),
    ...(stampKey !== undefined ? { key: stampKey } : {}),
    ...(stampKey !== undefined && opts.keyLabel ? { key_label: opts.keyLabel } : {}),
  })
    .setProtectedHeader({ alg: SIGNING_ALGORITHM, kid: key.kid })
    .setSubject(opts.sub)
    .setIssuer(opts.issuer)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setAudience(opts.audience)
    .setJti(jti)
    .sign(priv);
  return { token, jti, expiresAt: new Date(exp * 1000).toISOString(), kid: key.kid };
}

export class RefreshTokenInsertError extends Error {
  override name = "RefreshTokenInsertError";
  override cause: unknown;
  constructor(message: string, cause: unknown) {
    super(message);
    this.cause = cause;
  }
}

export interface RefreshTokenRow {
  jti: string;
  userId: string | null;
  subject: string | null;
  clientId: string;
  scopes: string[];
  familyId: string;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  createdVia: string;
  permissions: string | null;
  rotatedTo: string | null;
}

interface TokenRowDb {
  jti: string;
  user_id: string | null;
  subject: string | null;
  client_id: string;
  scopes: string;
  family_id: string | null;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  created_via: string;
  permissions: string | null;
  rotated_to: string | null;
}

function rowToRefreshToken(row: TokenRowDb): RefreshTokenRow {
  return {
    jti: row.jti,
    userId: row.user_id,
    subject: row.subject,
    clientId: row.client_id,
    scopes: row.scopes.split(" ").filter((s) => s.length > 0),
    familyId: row.family_id ?? row.jti,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    createdVia: row.created_via ?? "oauth_refresh",
    permissions: row.permissions,
    rotatedTo: row.rotated_to ?? null,
  };
}

export interface PreparedRefreshToken {
  /** Opaque plaintext to return to the client. NOT recoverable from the DB. */
  token: string;
  refreshTokenHash: string;
  familyId: string;
  expiresAt: string;
  /** The INSERT — run directly (initial issuance) or inside a batch (rotation). */
  stmt: D1PreparedStatement;
}

export interface PrepareRefreshTokenOpts {
  jti: string;
  userId: string;
  clientId: string;
  scopes: string[];
  familyId?: string;
  now?: () => Date;
}

/**
 * Build (but do not execute) the refresh-token INSERT. Returns the plaintext +
 * the prepared statement so the caller runs it standalone (auth-code grant) or
 * atomically in a batch alongside revoke-old + link (rotation).
 */
export async function prepareRefreshToken(
  db: D1Database,
  opts: PrepareRefreshTokenOpts,
): Promise<PreparedRefreshToken> {
  const token = randomBase64url(32);
  const refreshTokenHash = await sha256Hex(token);
  const now = opts.now?.() ?? new Date();
  const expiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS).toISOString();
  const familyId = opts.familyId ?? randomUUID();
  const stmt = db
    .prepare(
      `INSERT INTO tokens (jti, user_id, client_id, scopes, refresh_token_hash, family_id, expires_at, created_at, created_via)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'oauth_refresh')`,
    )
    .bind(
      opts.jti,
      opts.userId,
      opts.clientId,
      opts.scopes.join(" "),
      refreshTokenHash,
      familyId,
      expiresAt,
      now.toISOString(),
    );
  return { token, refreshTokenHash, familyId, expiresAt, stmt };
}

/** Initial issuance: build + run the INSERT. */
export async function signRefreshToken(
  db: D1Database,
  opts: PrepareRefreshTokenOpts,
): Promise<{ token: string; refreshTokenHash: string; familyId: string; expiresAt: string }> {
  const prepared = await prepareRefreshToken(db, opts);
  try {
    await prepared.stmt.run();
  } catch (err) {
    throw new RefreshTokenInsertError(
      `failed to insert refresh token row: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
  const { token, refreshTokenHash, familyId, expiresAt } = prepared;
  return { token, refreshTokenHash, familyId, expiresAt };
}

export async function findRefreshToken(db: D1Database, plaintext: string): Promise<RefreshTokenRow | null> {
  const refreshTokenHash = await sha256Hex(plaintext);
  const row = await db
    .prepare("SELECT * FROM tokens WHERE refresh_token_hash = ? LIMIT 1")
    .bind(refreshTokenHash)
    .first<TokenRowDb>();
  return row ? rowToRefreshToken(row) : null;
}

export async function findTokenRowByJti(db: D1Database, jti: string): Promise<RefreshTokenRow | null> {
  const row = await db.prepare("SELECT * FROM tokens WHERE jti = ? LIMIT 1").bind(jti).first<TokenRowDb>();
  return row ? rowToRefreshToken(row) : null;
}

/** Revoke every un-revoked row in a family (RFC 6819 §5.2.2.3 theft signal). */
export async function revokeFamily(db: D1Database, familyId: string, now: Date): Promise<number> {
  const res = await db
    .prepare("UPDATE tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL")
    .bind(now.toISOString(), familyId)
    .run();
  return res.meta.changes ?? 0;
}

/**
 * Build (but do not execute) the statement that kills EVERY live credential
 * this client holds for this user — the token-side half of a re-consent
 * (cloud#211). Returned unexecuted so the caller can put it in the same D1
 * batch as the grant write; there is no correct order for two separate
 * statements here (see `recordGrant`), so they must not be two statements.
 *
 * SCOPE OF THE BLAST, precisely:
 *
 *   - `user_id = ? AND client_id = ?` — one user's grant to one client. Another
 *     user's tokens for the same client, and the same user's tokens for every
 *     OTHER client, are untouched. This is what makes it safe to run on a
 *     surface the user drives themselves.
 *   - It is written per (user, client) rather than per `family_id` on purpose.
 *     A single (user, client) pair can hold SEVERAL live families at once —
 *     one per authorization the client ever completed, e.g. a second device
 *     that connected separately. Revoking only the newest family would leave
 *     the older device happily minting the wider scope, which is the whole bug.
 *   - No `refresh_token_hash IS NOT NULL` filter, and that is deliberate: the
 *     access token and its refresh token SHARE one row and one `jti`
 *     (oauth-token.ts), so this revokes both halves. The outstanding wide
 *     ACCESS token is dead immediately and shows up in the revocation list
 *     (`listActiveRevocations`), rather than living out its 15 minutes.
 *   - `revoked_at IS NULL` keeps it idempotent and keeps `changes` honest: a
 *     re-run reports 0 rather than re-stamping already-dead rows with a newer
 *     timestamp.
 */
export function prepareRevokeClientTokens(
  db: D1Database,
  userId: string,
  clientId: string,
  now: Date,
): D1PreparedStatement {
  const nowIso = now.toISOString();
  return db
    .prepare(
      "UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL AND expires_at > ?",
    )
    .bind(nowIso, userId, clientId, nowIso);
}

/** The live (un-revoked, un-expired) refresh rows in a family as of `now`. */
export async function liveFamilyRefreshRows(
  db: D1Database,
  familyId: string,
  now: Date,
): Promise<RefreshTokenRow[]> {
  const res = await db
    .prepare(
      "SELECT * FROM tokens WHERE family_id = ? AND revoked_at IS NULL AND refresh_token_hash IS NOT NULL AND expires_at > ?",
    )
    .bind(familyId, now.toISOString())
    .all<TokenRowDb>();
  return (res.results ?? []).map(rowToRefreshToken);
}

/** Snapshot of revoked-and-not-yet-expired jtis for the revocation-list doc. */
export async function listActiveRevocations(db: D1Database, now: Date): Promise<string[]> {
  const res = await db
    .prepare("SELECT jti FROM tokens WHERE revoked_at IS NOT NULL AND expires_at > ? ORDER BY jti")
    .bind(now.toISOString())
    .all<{ jti: string }>();
  return (res.results ?? []).map((r) => r.jti);
}

export interface ValidatedAccessToken {
  payload: JWTPayload;
  kid: string;
}

/**
 * Verify a JWT against the kid in its header (active + recently-retired keys),
 * enforce `exp` (jose), optionally pin `iss`, and honor `revoked_at` for
 * registry-backed tokens. Used by the conformance corpus to assert revocation
 * takes effect and to inspect claims.
 */
export async function validateAccessToken(
  db: D1Database,
  token: string,
  expectedIssuer?: string | readonly string[],
): Promise<ValidatedAccessToken> {
  const header = decodeProtectedHeader(token);
  const kid = header.kid;
  if (!kid) throw new Error("validateAccessToken: token missing kid header");
  const match = (await getAllPublicKeys(db)).find((k) => k.kid === kid);
  if (!match) throw new Error(`validateAccessToken: unknown or expired kid ${kid}`);
  const pub = await importSPKI(match.publicKeyPem, SIGNING_ALGORITHM);
  const issuerOption =
    expectedIssuer === undefined ? undefined : { issuer: expectedIssuer as string | string[] };
  const { payload } = await jwtVerify(token, pub, issuerOption);
  if (typeof payload.jti === "string") {
    const row = await findTokenRowByJti(db, payload.jti);
    if (row?.revokedAt) throw new Error("validateAccessToken: token has been revoked");
  }
  return { payload, kid };
}
