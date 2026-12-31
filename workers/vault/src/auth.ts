/**
 * Cloud vault auth — a pure Identity-Worker resource server.
 *
 * Mirrors parachute-vault/src/auth.ts (authenticateVaultRequest) but validates
 * against the Identity Worker instead of the hub:
 *   - credential order: Bearer → X-API-Key (auth.ts:287). Never `?key=` (T-576, Mythos 1.2): a key in the
 *     address lands in logs, history and referrers, so a request carrying one is refused 401 ({@link keyInUrl}).
 *   - VAULT_AUTH_TOKEN operator bearer → admin (test seam), honoured only off production
 *     ({@link operatorTokenHonoured}) and logged on every use (`event=operator_auth`, the object's id, never the name).
 *   - JWT → @openparachute/scope-guard against ISSUER_ORIGIN's JWKS, `aud`
 *     strict-pinned to `vault.<name>`, broad `vault:<verb>` scopes rejected,
 *     `vault_scope` per-user pin enforced, verb resolved read/write/admin.
 *
 * scope-guard is pure jose+fetch → Workers-compatible. JWKS + the revocation
 * list are fetched from ISSUER_ORIGIN (the Identity Worker serves both). The
 * per-isolate JWKS cache lives in scope-guard's module-global map; revocation
 * is fail-closed with a last-good cache. Cross-isolate Cache-API seeding of
 * those caches (design §5 cold-isolate caveat) is a deferred hardening.
 */
import {
  createScopeGuard,
  enforceVaultScope,
  looksLikeJwt,
  HubJwtError,
  type HubJwtClaims,
  type JwksGetter,
} from "@openparachute/scope-guard";
import { createLocalJWKSet, decodeJwt } from "jose";
import type { Env } from "./env.js";
import { APP_KEY_CLIENT_ID } from "./app-keys.js";
import { keyVia, parseActsForClaim, parseKeyClaim, parseKeyLabel, parseMemberClaim, parsePersonClaim, rememberKeyKind, StampClaimError, type StampKey } from "@openparachute/core/src/write-stamp.js";
import { MalformedSkillsPinError, parseSkillsPin } from "@openparachute/core/src/skills-rev.js";
import { GRANT_FEATURES, GRANT_ID_RE } from "@openparachute/core/src/grants.js";
import { json } from "@openparachute/core/src/rest/json.js";

export const SCOPE_READ = "vault:read";
export const SCOPE_WRITE = "vault:write";
export const SCOPE_ADMIN = "vault:admin";

/**
 * The `client_id` claim the Identity Worker mints on ITS OWN first-party
 * tokens (workers/identity/src/vault-call.ts FIRST_PARTY_CLIENT_ID — keep the
 * two constants identical). Load-bearing for the internal config seam
 * (vault-do.ts handleInternalConfig): a vault OWNER can legitimately mint
 * `vault:<name>:admin` through the public OAuth flow, so scope alone can't
 * distinguish platform from tenant — but DCR client ids are server-generated
 * UUIDs, so no OAuth client can ever carry this id. Only the issuer's
 * internal mint (and the VAULT_AUTH_TOKEN operator bearer) may touch
 * platform-owned config like the plan storage cap.
 */
export const FIRST_PARTY_CLIENT_ID = "parachute-console";

export type VaultVerb = "read" | "write" | "admin";
const VERB_RANK: Record<VaultVerb, number> = { read: 0, write: 1, admin: 2 };

export interface AuthResult {
  /**
   * The token's holder is a member of this vault, which another account owns (T-476; the token's top-level `member`
   * claim, signed by identity for every subject that isn't the vault's owner: tokens.ts signAccessToken; read with
   * core write-stamp.ts parseMemberClaim). A member reads and writes at its level and may not shape the vault: no new
   * type or field, no description (core type-write.ts).
   */
  member?: boolean;
  /**
   * COARSE two-level summary (bun token-store back-compat shape): "full" =
   * the token can write, "read" = read-only. It deliberately collapses
   * write and admin — NEVER use it to authorize an admin-tier operation
   * (that collapse was the cloud#134 A.1 gap). Admin gating goes through
   * `hasScopeForVault(auth.scopes, vaultName, "admin")` on the real scope
   * list, which preserves the read < write < admin ladder.
   */
  permission: "full" | "read";
  scopes: string[];
  /**
   * null = unscoped. A token's own `permissions.scoped_tags` claim is parsed (cloud#278) and refused; a scope reaches
   * a handler only from the key's grant (T-476 typed keys, grants.ts), and the engine's REST handlers enforce it
   * (core `rest/scope.ts`), as do MCP (core `mcp-scope.ts`), live queries (core `live/`) and storage.
   */
  scoped_tags: string[] | null;
  /** The folders the key's grant holds it to beside its types (`grants.paths`); null/absent: anywhere. */
  scoped_paths?: string[] | null;
  /** `permissions.needs` beside `grant`, sorted: what the token says its grant uses. `narrowToGrant` holds it to the grant row. */
  grant_needs?: string[] | null;
  actor: string | null;
  via: string | null;
  /**
   * The on-behalf-of prefix (`permissions.acts_for`), given only by the vault's owner at mint (identity
   * account-keys.ts): a write may then name who it is for, stamped `by <prefix>:<id>` (core write-stamp.ts
   * resolveBy; rest/write-stamp.ts). Absent or null: a supplied on-behalf-of is refused.
   */
  acts_for?: string | null;
  /**
   * The grant this token is under (`permissions.grant`, core docs/SPEC-1.0-grants.md §7.2, T-476 typed keys): only
   * its id, never its rules. The vault reads the grant from its own table on every request (grants.ts) and narrows
   * this result to it, or refuses the request when the grant has ended. Null for a credential with no grant.
   */
  grant?: string | null;
  /**
   * Shared-vault working-rules pin (`permissions.skills_pin`, T-641 C3): `"none"` (hide all skills) or a 64-char
   * lowercase SHA-256 hex digest (hide all skills unless live `skillsRev` matches). Null/undefined = unpinned.
   */
  skills_pin?: string | null;
  /** The named key this token is (the `key` claim, or the 0.8 shape's `permissions.app_key`), or null. */
  keyName?: string | null;
  /**
   * The key that writes, with its kind (the `key` claim, or an 0.8-shape app key as kind app), and its plain name (the
   * token's `key_label`, core write-stamp.ts parseKeyLabel; display only). The DO hands both to its own store before
   * the request's writes (vault-do.ts authenticate → store.rememberWriter), so each vault keeps its own writers' names:
   * a key name is unique only per account, and several vaults share an isolate.
   */
  writer?: { key: StampKey; label: string | null } | null;
  /**
   * The validated JWT's `client_id` claim (null for the operator bearer or a
   * token without one). The internal config seam gates on
   * {@link FIRST_PARTY_CLIENT_ID}; everything else ignores it.
   */
  clientId: string | null;
  /**
   * The JWT's `exp` (epoch SECONDS), or null for the operator bearer / a token
   * with no exp. Surfaced so the WS live-query binding can sweep-close a socket
   * whose token has expired (a hibernatable socket carries no standing timer, so
   * expiry is enforced on the next DO wake — see `docs/live-query-ws.md`).
   */
  exp: number | null;
  /**
   * The JWT's `jti`, or null (operator bearer / no jti). Surfaced so the WS
   * sweep can check an already-authed socket's token against the revocation list
   * (auth-time validation already fail-closes on revocation; this catches a
   * revocation that lands AFTER the socket authed).
   */
  jti: string | null;
  /**
   * The JWT's `iat` (epoch SECONDS), or null/absent (operator bearer / no iat). A handover's owner cut (T-446,
   * app-keys.ts `refuses`) refuses the previous owner's tokens issued at or before the cut.
   */
  iat?: number | null;
  /**
   * T-668 3.1: the account this credential signed in as, for the engine's standing (core notifications.ts). Only a
   * caller with a person may write a `parachute/notification` (it is written `for` them, by the engine) or mark one
   * read. On Cloud every token identity signs has an account as its subject (tokens.ts signAccessToken), so the
   * person is the verified `sub`, never the write stamp's `by` (an on-behalf-of key chooses that, mcp.ts forBy). A
   * `person` claim, if a token carries one, must name that same subject (core write-stamp.ts parsePersonClaim), or
   * the token is refused. The operator bearer has none.
   */
  person?: string | null;
}

/**
 * Result of authenticating a raw token (the transport-agnostic core of
 * {@link authenticateVaultRequest}). The WS binding maps a failure onto a close
 * code (unauthorized → 4401, vault_scope_mismatch and insufficient_scope → 4403); the request path
 * maps it onto the exact 401/403 response bodies (below).
 */
export type TokenAuthResult =
  | { ok: true; auth: AuthResult }
  | { ok: false; reason: "unauthorized"; message: string }
  | { ok: false; reason: "vault_scope_mismatch"; vaultScope: string[] }
  | { ok: false; reason: "insufficient_scope"; scopes: string[] };

function isVerb(s: string): s is VaultVerb {
  return s === "read" || s === "write" || s === "admin";
}

function decompose(scope: string): { vault: string | null; verb: VaultVerb } | null {
  const parts = scope.split(":");
  if (parts.length === 2 && parts[0] === "vault" && isVerb(parts[1]!)) {
    return { vault: null, verb: parts[1]! as VaultVerb };
  }
  if (parts.length === 3 && parts[0] === "vault" && parts[1]!.length > 0 && isVerb(parts[2]!)) {
    return { vault: parts[1]!, verb: parts[2]! as VaultVerb };
  }
  return null;
}

/** Ported from scopes.ts:hasScopeForVault. */
export function hasScopeForVault(granted: string[], vaultName: string, verb: VaultVerb): boolean {
  const reqRank = VERB_RANK[verb];
  for (const s of granted) {
    const d = decompose(s);
    if (!d) continue;
    if (d.vault !== null && d.vault !== vaultName) continue;
    if (VERB_RANK[d.verb] >= reqRank) return true;
  }
  return false;
}

/** Ported from scopes.ts:findBroadVaultScopes. */
function findBroadVaultScopes(granted: string[]): string[] {
  return granted.filter((s) => {
    const d = decompose(s);
    return d && d.vault === null;
  });
}

/**
 * Distinct vault names NAMED by narrowed `vault:<name>:<verb>` scopes in the
 * granted list. Broad `vault:<verb>` scopes name no vault (a legacy/operator
 * shape) and are skipped. Used by {@link deriveVaultFromToken} for the canonical
 * root `/mcp` endpoint (U1) — one of three agreeing sources (scope / `aud` /
 * single-element `vault_scope`) the derivation cross-checks. A cloud token
 * carries scopes for exactly one vault, so this returns a single-element list in
 * practice; a length ≠ 1 signals a malformed/multi-vault scope set the
 * derivation treats as a disagreement. Mirrors parachute-vault/src/scopes.ts's
 * `narrowedVaultNames`.
 */
export function narrowedVaultNames(granted: string[]): string[] {
  const names = new Set<string>();
  for (const s of granted) {
    const d = decompose(s);
    if (d && d.vault !== null) names.add(d.vault);
  }
  return [...names];
}

/** Ported from scopes.ts:verbForMethod. */
export function verbForMethod(method: string): VaultVerb {
  const m = method.toUpperCase();
  return m === "GET" || m === "HEAD" || m === "OPTIONS" ? "read" : "write";
}

/**
 * ADMIN-ONLY REST operations — the tag-schema/taxonomy mutation carve-out,
 * ported verbatim from parachute-vault/src/routing.ts `isTagSchemaMutation`
 * (the vault 0.7.1 write/admin re-tier). These operations define a tag's
 * SCHEMA or restructure the tag graph across every note carrying it —
 * structure, not content — the same distinction that keeps create-note/
 * update-note/delete-note at `write` while moving these to `admin`.
 *
 * The list is an EXPLICIT enumeration (no default-allow-into-admin): exactly
 * these four operations require `vault:admin`; everything else keeps the
 * generic verbForMethod tier. `apiPath` is the path after `/api` (the DO
 * dispatcher's `apiPath`), matching bun's `apiSubpath` shape:
 *
 *   - PUT    /tags/:name          (update-tag)
 *   - DELETE /tags/:name          (delete-tag)
 *   - POST   /tags/merge          (merge-tags)
 *   - POST   /tags/:name/rename   (rename-tag)
 *   - POST   /tags/:name/migrate  (migrate-field)
 *   - POST   /tags/:name/promote  (promote a tag to a type; the box gates it here too)
 *
 * Deliberately does NOT match POST /tags/:name/conformance (2 path segments,
 * not 1 — a read-only preview, see bun's `isReadOnlyPost`) or plain
 * GET /tags[/:name] (read, unaffected). Before this carve-out, cloud REST
 * gated these at the collapsed write tier ("permission: full"), so a
 * `vault:<name>:write` token could mutate tag schemas — the exact gap
 * vault PR #580 closed on the self-hosted door (cloud#134 item A.1).
 */
export function isTagSchemaMutation(method: string, apiPath: string): boolean {
  const m = method.toUpperCase();
  return (
    ((m === "PUT" || m === "DELETE") && /^\/tags\/[^/]+$/.test(apiPath)) ||
    (m === "POST" && (apiPath === "/tags/merge" || /^\/tags\/[^/]+\/(rename|migrate|promote)$/.test(apiPath)))
  );
}

/**
 * ADMIN-ONLY REST operation — seed-pack application (POST /packs/:name).
 * Found by adversarial review of cloud#134 A.1: `handleApplyPack` (vault-do.ts)
 * reaches core's `applySeedPack` → `upsertTagRecord(name, {fields,
 * parent_names, description})` for every tag a pack declares — the EXACT
 * mutation `PUT /api/tags/:name` requires `vault:admin` for via
 * {@link isTagSchemaMutation} above. Before this, a pack route dispatched
 * after the generic write/admin gate at plain `write`, so a write-tier token
 * could `POST /api/packs/<any-pack-with-a-tag>` and silently overwrite an
 * owner's curated tag schema — the tag-schema carve-out closed the front door
 * (`PUT /tags/:name`) but left this side door open. `apiPath` is the path
 * after `/api` (the DO dispatcher's `apiPath`, matching {@link isTagSchemaMutation}'s
 * convention) — anything under `/packs/` is a pack-apply; the pack name itself
 * (single path segment, URI-decoded by `handleApplyPack`) doesn't matter here.
 */
export function isPackApply(method: string, apiPath: string): boolean {
  return method.toUpperCase() === "POST" && apiPath.startsWith("/packs/");
}

// RFC 7235: the auth-scheme token is case-insensitive (`Bearer`/`bearer`/
// `BEARER`, ...) — only the scheme is matched case-insensitively, the token
// itself is passed through verbatim. Mirrors parachute-vault/src/auth.ts's
// BEARER_PREFIX (V1.4/C1.3 contracts-brief parity).
const BEARER_PREFIX = /^Bearer\s+/i;

/**
 * Bearer → X-API-Key (parachute-vault/src/auth.ts:287, less its `?key=`). Cloud's credentials are JWTs and the
 * operator bearer; neither is ever read from the address (T-576, Mythos 1.2): nothing of Parachute's sends one there
 * (attachment downloads spend their own single-use ticket at `/tickets/<id>`), and a key there lands in logs and
 * history. {@link keyInUrl} refuses one.
 */
export function extractApiKey(req: Request): string | null {
  const authHeader = req.headers.get("authorization");
  if (authHeader && BEARER_PREFIX.test(authHeader)) return authHeader.replace(BEARER_PREFIX, "");
  const xApiKey = req.headers.get("x-api-key");
  if (xApiKey) return xApiKey;
  return null;
}

/**
 * A credential sent in the address (`?key=<anything>`): refused 401 wherever a credential is required (T-576). The
 * public page of a published record (view.ts) needs none, and reads `?key=` as no credential: it shows what anyone
 * sees.
 */
export function keyInUrl(req: Request): boolean {
  return !!new URL(req.url).searchParams.get("key");
}

/** The refusal for {@link keyInUrl}: the same 401 as any other credential this door can't take, saying how to send it. */
export const KEY_IN_URL_MESSAGE = "a key in the address (?key=) is not accepted: send it as Authorization: Bearer <key>";

/**
 * Whether this deployment honours the VAULT_AUTH_TOKEN operator bearer: only on test, staging and local development.
 * Nothing in production uses it (the identity worker reaches a vault's internal routes with its own first-party JWT,
 * `client_id=parachute-console`), so a server-wide admin key that never expires is refused there even if the secret
 * is set. An unset ENVIRONMENT counts as production.
 */
export function operatorTokenHonoured(env: Pick<Env, "ENVIRONMENT">): boolean {
  return env.ENVIRONMENT === "test" || env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "development";
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Parse the ADDITIVE `ALLOWED_ISSUERS` set (comma-separated origins) into a
 * normalized array — trailing slashes stripped (matching `hubOrigin`'s own
 * normalization), blanks dropped. Returns `undefined` when unset/empty so the
 * guard is built WITHOUT the `allowedIssuers` option, byte-identical to the
 * single-ISSUER_ORIGIN behavior that predated this seam.
 */
function parseAllowedIssuers(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const set = raw
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter((s) => s.length > 0);
  return set.length > 0 ? set : undefined;
}

// One guard per isolate, keyed by (issuer, test-jwks, allowed-issuer-set).
// scope-guard's JWKS cache is module-global, so reuse maximizes cache hits
// across requests in a warm isolate. A deployed isolate serves one fixed env, so
// the allowed-set component is constant in production; folding it into the key
// keeps the cache correct if the set ever varies (and lets the auth-matrix tests
// exercise distinct sets within one isolate).
let cachedGuard: { key: string; guard: ReturnType<typeof createScopeGuard> } | undefined;

function getGuard(env: Env) {
  const issuer = (env.ISSUER_ORIGIN ?? "").replace(/\/$/, "");
  // TEST_JWKS is honored ONLY under ENVIRONMENT="test". Gating on presence alone
  // would make a stray production var a silent auth bypass (the private key is
  // in git) — so a prod deploy that never sets ENVIRONMENT ignores TEST_JWKS and
  // always fetches real keys from ISSUER_ORIGIN.
  const testMode = !!env.TEST_JWKS && env.ENVIRONMENT === "test";
  // ADDITIVE iss set (P0.1). scope-guard unions this with `hubOrigin`; the
  // signature verify runs FIRST regardless of `iss` (validate.ts), so a wider
  // set never weakens the gate — a foreign-key token 401s no matter its `iss`.
  // When undefined, the `allowedIssuers` option is omitted entirely below, so
  // the createScopeGuard call is identical to before this var existed.
  const allowedExtra = parseAllowedIssuers(env.ALLOWED_ISSUERS);
  const key = `${issuer}::${testMode ? "test" : "prod"}::${allowedExtra?.join(",") ?? ""}`;
  if (cachedGuard && cachedGuard.key === key) return cachedGuard.guard;
  // Re-evaluated per validate by scope-guard; the isolate's env is fixed so the
  // captured array is stable (and the cache key above tracks it if it isn't).
  const allowedIssuers = allowedExtra ? { allowedIssuers: () => allowedExtra } : {};
  const guard = testMode
    ? createScopeGuard({
        hubOrigin: issuer,
        ...allowedIssuers,
        // Static key set + empty revocation list — the auth matrix runs without
        // a live Identity Worker. createLocalJWKSet lacks jose's remote `.reload`
        // escape hatch; scope-guard's forced-reload no-ops when it's absent.
        jwksGetter: createLocalJWKSet(JSON.parse(env.TEST_JWKS!)) as unknown as JwksGetter,
        revocationFetcher: async () => ({ generated_at: new Date().toISOString(), jtis: [] }),
      })
    : createScopeGuard({ hubOrigin: issuer, jwksOrigin: issuer, ...allowedIssuers });
  cachedGuard = { key, guard };
  return guard;
}

function unauthorized(message: string): { error: Response } {
  return { error: Response.json({ error: "Unauthorized", message }, { status: 401 }) };
}

/** NIP-01 pubkey shape: 32 bytes, lowercase hex. */
const NOSTR_PUBKEY_RE = /^[0-9a-f]{64}$/;

/**
 * Write-attribution `via` label for a NIP-98-signed principal.
 *
 * `nostr:<64-hex>` joins the open-ended `via` vocabulary (`mcp` ·
 * `surface:<name>` · `agent:<id>` · `operator` · `api`) with the same
 * `<class>:<id>` shape as `agent:<id>`, so `created_via` / `last_updated_via`
 * stay plain exact-match strings.
 */
export function nostrVia(pubkey: string): string {
  return `nostr:${pubkey}`;
}

/**
 * Write-attribution for an app key (door/0.9, T-430): identity stamps the key's name in `permissions.app_key` when it
 * mints one (account-keys.ts), so the key's writes say which app made them: `created_via` / `last_updated_via`
 * `key:<name>`. Only on a token of the app-key client id, and only a name in the key-name rule; anything else is
 * no name (the generic credential class).
 */
export const APP_KEY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export function parseAppKeyName(clientId: string | null | undefined, permissions: Record<string, unknown> | undefined): string | null {
  if (clientId !== APP_KEY_CLIENT_ID || !permissions) return null;
  const raw = permissions.app_key;
  return typeof raw === "string" && APP_KEY_NAME_RE.test(raw) ? raw : null;
}

/**
 * Read the signing pubkey out of a validated hub JWT's `permissions` claim.
 *
 * Wire contract: `permissions: { principal_pubkey: "<64 lowercase hex>" }`,
 * stamped ONLY on tokens minted for a NIP-98-authenticated caller. Full
 * contract: parachute-vault `docs/contracts/nostr-principal-attribution.md`.
 *
 * DOOR PARITY (cloud#277): this is a byte-for-byte port of the bun vault's
 * `src/auth.ts`. `@openparachute/core` is shared verbatim between the two
 * doors (`package.json` `file:../../../parachute-core/packages/vault/core`), so core's
 * `query-notes` manifest advertises `created_via = nostr:<hex>` to cloud
 * clients too. Without this, cloud would advertise a filter value it could
 * never produce.
 *
 * Why it rides inside `permissions`: `@openparachute/scope-guard` returns a
 * FIXED claim surface and drops every other claim; `permissions` is its
 * documented verbatim passthrough.
 *
 * FAIL-SOFT: a missing / malformed / wrong-case / non-hex value returns null
 * and the caller falls back to the generic credential class. Attribution is a
 * label, not an access decision — the opposite of a `scoped_tags` misread,
 * which must fail closed.
 */
export function parsePrincipalPubkey(
  permissions: Record<string, unknown> | undefined,
): string | null {
  if (!permissions) return null;
  if (!("principal_pubkey" in permissions)) return null;
  const raw = permissions.principal_pubkey;
  if (typeof raw === "string" && NOSTR_PUBKEY_RE.test(raw)) return raw;
  // PRESENT but unreadable. Fail soft (see above) — but never SILENTLY: the
  // symptom of a dropped claim (`created_via` back to `mcp`) is byte-identical
  // to the symptom of the hub never having stamped it, which is the very bug
  // this feature exists to fix. One warn per distinct bad value keeps the two
  // distinguishable in the worker log. A pubkey is public by construction, so
  // logging the value leaks nothing. Parity with the bun door.
  const seen = typeof raw === "string" ? raw : `<${typeof raw}>`;
  if (!warnedBadPubkeys.has(seen)) {
    warnedBadPubkeys.add(seen);
    console.warn(
      "[attribution] hub JWT permissions.principal_pubkey present but not 64 lowercase hex — " +
        `ignoring, falling back to the generic credential class (saw: ${JSON.stringify(seen)})`,
    );
  }
  return null;
}

/** Dedupe key set for the warn above — bounded in practice by the number of
 *  DISTINCT malformed values a misconfigured issuer emits (one). */
const warnedBadPubkeys = new Set<string>();

/** A present-but-unreadable `permissions.scoped_tags`. Caller REJECTS (401). */
export class MalformedScopedTagsError extends Error {
  override name = "MalformedScopedTagsError";
}

/**
 * Read the tag-scope allowlist out of a validated JWT's `permissions` claim
 * (cloud#278, second half). Port of the bun vault's
 * `parseScopedTagsFromPermissions` (`parachute-vault/src/auth.ts`), with the
 * same three outcomes and the same strict FAIL-CLOSED invariant — tag-scoping
 * is always a RESTRICTION, so a misread must NEVER widen access:
 *
 *   1. Claim absent (no `permissions`, or no `scoped_tags` key), or explicitly
 *      `null`/`undefined` → `null` = UNSCOPED = full vault. This is today's
 *      shape for every cloud-issued token (identity signs only `principal_pubkey`,
 *      `app_key` and `acts_for` there, never `scoped_tags`), so this is the byte-identical path.
 *   2. A non-empty array of non-empty strings → that array. The token IS
 *      tag-scoped.
 *   3. Present but MALFORMED — a string, number, object, an array holding a
 *      non-string / empty string, or the empty array `[]` → throws. We do NOT
 *      coerce: `null` would widen a token meant to be scoped up to full vault,
 *      and `[]` is read as "unscoped" by the enforcement helpers in
 *      core `rest/scope.ts`, so it would widen too.
 *
 * DELIBERATELY the opposite of {@link parsePrincipalPubkey}, which fails SOFT:
 * that claim only labels a write, this one bounds what a token may see.
 */
export function parseScopedTagsFromPermissions(
  permissions: Record<string, unknown> | undefined,
): string[] | null {
  if (!permissions || !("scoped_tags" in permissions)) return null;
  const raw = permissions.scoped_tags;
  if (raw === null || raw === undefined) return null; // explicit "unscoped"
  if (
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.every((t) => typeof t === "string" && t.length > 0)
  ) {
    return raw as string[];
  }
  // Present but malformed (incl. `[]`): fail closed — never widen.
  throw new MalformedScopedTagsError(
    "JWT permissions.scoped_tags is present but not a non-empty array of tag names",
  );
}

/**
 * Refine the credential-class `via` for a write that arrived on the MCP
 * channel. `mcp` wins over the generic classes, but NOT over a class that
 * already names a principal or channel of its own:
 *
 *   - `operator` — the operator bearer's credential class IS its channel.
 *   - `nostr:<pubkey>` — the NIP-98 signer. Every caller through the hub's
 *     `/mcp` door is on the `mcp` channel, so `mcp` cannot distinguish two
 *     agents sharing one hub user; the key can.
 *
 * `undefined` is accepted alongside `null`: `AuthResult.via` is declared
 * `string | null`, but call sites that build the object without the key must
 * degrade to `mcp` rather than throw.
 */
export function refineMcpVia(via: string | null | undefined): string {
  if (via === "operator") return "operator";
  if (typeof via === "string" && via.startsWith("nostr:")) return via;
  if (typeof via === "string" && via.startsWith("key:")) return via; // an app key's own name (door/0.9)
  return "mcp";
}

/**
 * The `permissions` keys this vault knows: `principal_pubkey` (attribution) and `app_key` (the key's own name, which
 * door/0.9's identity worker signs into every app key: a label, never a narrowing), and `scoped_tags` and `acts_for`,
 * which have their own handling below (scoped_tags is refused by name; acts_for is enforced, the on-behalf-of
 * stamp). Any other key is refused (`authenticateVaultToken`). A door that starts enforcing a new key adds it here
 * in the same change: `grant` (T-476, typed keys) is read below and enforced by the vault's grants table
 * (grants.ts), and `needs` names the grant features (such as `paths`) the vault must understand to serve it.
 */
const KNOWN_PERMISSION_KEYS = new Set(["scoped_tags", "principal_pubkey", "acts_for", "app_key", "grant", "needs", "skills_pin"]);

/**
 * `permissions.needs`: the features of the token's grant this vault must understand, sorted, never empty. A name this
 * vault doesn't know, duplicates, or anything else that can't be read fails closed (401); so does `needs` with no grant.
 */
function parseNeedsFromPermissions(permissions: Record<string, unknown> | undefined): string[] | null {
  if (!permissions || !("needs" in permissions)) return null;
  const raw = permissions.needs;
  const known: readonly unknown[] = GRANT_FEATURES;
  if (
    !("grant" in permissions) ||
    !Array.isArray(raw) ||
    raw.length === 0 ||
    new Set(raw).size !== raw.length ||
    !raw.every((n) => known.includes(n))
  ) {
    throw new MalformedScopedTagsError("JWT permissions.needs is present but names nothing this vault can hold a grant to");
  }
  return [...(raw as string[])].sort();
}

function unknownPermissionKeys(permissions: Record<string, unknown> | undefined): string[] {
  if (!permissions) return [];
  return Object.keys(permissions).filter((k) => !KNOWN_PERMISSION_KEYS.has(k));
}

/**
 * Authenticate a RAW token against `vaultName` (Bearer/X-API-Key value,
 * or a WS first-message auth token). Transport-agnostic: the request path
 * ({@link authenticateVaultRequest}) and the WS binding both call this and map
 * the result onto their own error surface. Never touches the `Request` — a
 * WebSocket first-message auth has no header to read.
 */
export async function authenticateVaultToken(
  token: string,
  env: Env,
  vaultName: string,
): Promise<TokenAuthResult> {
  // Server-wide operator bearer (mirrors VAULT_AUTH_TOKEN). No exp — the sweep
  // treats a null-exp socket as non-expiring (test seam). Off production, and every use is logged (T-576).
  const operator = env.VAULT_AUTH_TOKEN?.trim();
  if (operator && operator.length > 0 && constantTimeEquals(token, operator)) {
    const honoured = operatorTokenHonoured(env);
    // An audit line per use, in the logs' own `key=value` form (health.ts logServerError): the operator bearer, which
    // vault's object (its id; the logs never carry a vault's name), whether it was let in, and where.
    console.log(
      `event=operator_auth outcome=${honoured ? "allowed" : "refused"} vault_id=${env.VAULT?.idFromName(vaultName).toString() ?? "unknown"} environment=${env.ENVIRONMENT ?? "unset"}`,
    );
    if (!honoured) return { ok: false, reason: "unauthorized", message: "Invalid API key" };
    return {
      ok: true,
      auth: {
        permission: "full",
        scopes: [SCOPE_ADMIN, SCOPE_WRITE, SCOPE_READ],
        // Not a hardcode with a claim behind it (cloud#278): the operator
        // bearer is an opaque server-wide secret, not a JWT — there is no
        // `permissions` claim to read a tag scope out of, and the operator is
        // unscoped by definition. The JWT branch below is the one that parses.
        scoped_tags: null,
        skills_pin: null,
        actor: "operator",
        via: "operator",
        clientId: null,
        exp: null,
        jti: null,
      },
    };
  }

  if (!looksLikeJwt(token)) return { ok: false, reason: "unauthorized", message: "Invalid API key" };

  let claims: HubJwtClaims;
  try {
    claims = await getGuard(env).validateHubJwt(token, { expectedAudience: `vault.${vaultName}` });
  } catch (err) {
    if (err instanceof HubJwtError) {
      if (err.code === "revoked") return { ok: false, reason: "unauthorized", message: "token has been revoked" };
      if (err.code === "revocation_unavailable") {
        return { ok: false, reason: "unauthorized", message: "token cannot be validated: revocation list unavailable" };
      }
      return { ok: false, reason: "unauthorized", message: err.message };
    }
    return { ok: false, reason: "unauthorized", message: err instanceof Error ? err.message : "JWT validation failed" };
  }

  const broad = findBroadVaultScopes(claims.scopes);
  if (broad.length > 0) {
    return {
      ok: false,
      reason: "unauthorized",
      message: `token carries broad vault scope(s): ${broad.join(" ")}. Cloud tokens must use resource-narrowed scopes (vault:<name>:<verb>).`,
    };
  }

  // Per-user vault pin (defense in depth after the audience strict-check).
  if (!enforceVaultScope(claims, vaultName)) {
    return { ok: false, reason: "vault_scope_mismatch", vaultScope: claims.vaultScope };
  }

  // The read gate (T-456). The audience names this vault, but a token grants only what its scopes name: one with no
  // `vault:<this vault>:<verb>` (no scope, non-vault scopes, another vault's, an unknown verb) grants nothing here.
  // Refused for every door at once (REST, MCP, export, the live streams), rather than at each door: before this,
  // `permission` below summarised "no write scope" as "read" and the REST gate only checked writes, so such a token
  // read the whole vault. The request path answers with the box's REST refusal (403 insufficient_scope, the method's scope).
  if (!hasScopeForVault(claims.scopes, vaultName, "read")) {
    return { ok: false, reason: "insufficient_scope", scopes: claims.scopes };
  }

  const permission: "full" | "read" =
    hasScopeForVault(claims.scopes, vaultName, "write") ? "full" : "read";

  // A PERMISSION THIS VAULT DOESN'T KNOW (core docs/SPEC-1.0-grants.md §7.2, T-476): refused, never ignored. A field
  // in `permissions` narrows what the token may do; served without enforcing it, the token would reach the whole
  // vault while its holder believes it limited (a typed key's `grant` minted by a newer identity worker, after a
  // rollback of this one). The box refuses the same way (core packages/vault/src/auth.ts ENFORCED_PERMISSION_KEYS).
  const unknown = unknownPermissionKeys(claims.permissions);
  if (unknown.length > 0) {
    console.warn(`[auth] JWT rejected: permission key(s) this vault doesn't enforce: ${unknown.join(", ")}`);
    return {
      ok: false,
      reason: "unauthorized",
      message: `token carries permission key(s) this vault doesn't enforce: ${unknown.join(", ")}`,
    };
  }

  // TAG SCOPE (cloud#278). Read the claim for real instead of hardcoding
  // `null`. Both non-unscoped outcomes REJECT:
  //
  //   - MALFORMED → 401, byte-parity with the bun vault (`auth.ts`
  //     MalformedScopedTagsError → 401 "token has a malformed tag-scope claim").
  //   - WELL-FORMED → 401 too, the cloud-specific half. Cloud's scopes come
  //     from a key's grant (T-476, grants.ts: the grant names its types), never
  //     from a claim the token carries, so a claim scope is refused rather than
  //     trusted or ignored.
  //
  // This is DEFENSE IN DEPTH, not a live hole. `ALLOWED_ISSUERS` widens which
  // `iss` values are accepted, but `getGuard` passes `jwksOrigin: issuer`, so
  // keys are still fetched from ISSUER_ORIGIN alone and a hub-signed token
  // cannot verify here (`test/allowed-issuers.test.ts` pins that a matching
  // `iss` never rescues a token signed by a key the JWKS doesn't carry; prod's
  // ISSUER_ORIGIN is the cloud identity worker, `wrangler.toml`). So the
  // well-formed branch is unreachable in any current deployment — only one that
  // pointed ISSUER_ORIGIN at a hub could reach it. A loud 401 is the fail-closed
  // answer for it.
  let scopedTags: string[] | null;
  try {
    scopedTags = parseScopedTagsFromPermissions(claims.permissions);
  } catch (err) {
    if (err instanceof MalformedScopedTagsError) {
      console.warn(`[auth] JWT rejected: ${err.message}`);
      return { ok: false, reason: "unauthorized", message: "token has a malformed tag-scope claim" };
    }
    throw err;
  }
  if (scopedTags !== null) {
    console.warn(
      `[auth] JWT rejected: permissions.scoped_tags is set (${scopedTags.length} tag(s)) but the ` +
        "cloud vault runtime cannot enforce a tag scope — refusing rather than serving the full vault",
    );
    return {
      ok: false,
      reason: "unauthorized",
      message: "token is tag-scoped, which this vault does not support",
    };
  }

  // T-641 C3: parse `permissions.skills_pin` fail-closed. Absent/undefined → null (unpinned);
  // `"none"` or 64-char lowercase hex → kept and enforced across every read/write/export/live surface;
  // malformed → 401 (never widen to unpinned).
  let skillsPin: string | null;
  try {
    skillsPin = parseSkillsPin(claims.permissions);
  } catch (err) {
    if (err instanceof MalformedSkillsPinError) {
      console.warn(`[auth] JWT rejected: ${err.message}`);
      return { ok: false, reason: "unauthorized", message: err.message };
    }
    throw err;
  }


  // Write-attribution axis 2 — the NIP-98 signing pubkey, when present.
  // Fail-soft; see `parsePrincipalPubkey`.
  const principalPubkey = parsePrincipalPubkey(claims.permissions);
  const appKeyName = parseAppKeyName(claims.clientId, claims.permissions);

  // The write stamp (Parachute 0.9.1, core write-stamp.ts, as the box reads it): the named key (a top-level claim,
  // which scope-guard doesn't pass on, so read from the payload whose signature the guard just checked) and the
  // on-behalf-of prefix in `permissions.acts_for`. Fail closed on a present-but-malformed claim, and on acts_for
  // without a key claim (only a named key may act for others): a stamp the vault can't read must not become a
  // generic one. The 0.8 shape (`permissions.app_key` alone) still names the key and can't act for anyone.
  let stampKey: ReturnType<typeof parseKeyClaim>;
  let actsFor: string | null;
  let keyLabel: string | null = null;
  let person: string | null = null;
  // The signature is already verified (validateHubJwt above): decoded once here, for the stamp and for exp/iat below.
  let payload: Record<string, unknown> = {};
  try {
    payload = decodeJwt(token) as Record<string, unknown>;
    stampKey = parseKeyClaim(payload);
    // The key's plain name, signed beside it (an approved OAuth app's name, identity oauth-token.ts oauthAppKey; core
    // write-stamp.ts parseKeyLabel cleans it): kept with the key's writes for GET /api/writers, shown only, never
    // refused or used to decide anything. Handed to the vault's own store by the DO (AuthResult.writer).
    keyLabel = parseKeyLabel(payload);
    actsFor = parseActsForClaim(claims.permissions, stampKey);
    // T-668 3.1: who a notification is for. A `person` claim must name the subject (fail closed on anything else);
    // without one, the subject itself, which on Cloud is always an account.
    person = parsePersonClaim(payload) ?? (typeof claims.sub === "string" && claims.sub.length > 0 && claims.sub.length <= 128 ? claims.sub : null);
  } catch (err) {
    if (err instanceof StampClaimError) {
      console.warn(`[auth] JWT rejected: ${err.message}`);
      return { ok: false, reason: "unauthorized", message: `token has a malformed write-stamp claim: ${err.message}` };
    }
    throw err;
  }
  // TYPED KEYS (T-476, core #140): `permissions.grant` names the grant the vault keeps for this key; the vault reads
  // its rules from its own table on every request (vault-do.ts authenticate → grants.ts). Fail closed on anything
  // this vault can't hold: a malformed id, a grant without a named key (the grant is the key's own), or a grant
  // beside the on-behalf-of permission (a typed key never acts for others: identity refuses that mint too).
  const keyName = stampKey?.name ?? appKeyName;
  let grant: string | null = null;
  if (claims.permissions && "grant" in claims.permissions) {
    const g = claims.permissions.grant;
    if (typeof g !== "string" || !GRANT_ID_RE.test(g) || keyName === null || actsFor !== null) {
      console.warn("[auth] JWT rejected: permissions.grant is malformed, names no key, or comes with acts_for");
      return { ok: false, reason: "unauthorized", message: "token has a grant this vault can't hold" };
    }
    grant = g;
  }
  let grantNeedsClaim: string[] | null;
  try {
    grantNeedsClaim = parseNeedsFromPermissions(claims.permissions);
  } catch (err) {
    if (err instanceof MalformedScopedTagsError) {
      console.warn(`[auth] JWT rejected: ${err.message}`);
      return { ok: false, reason: "unauthorized", message: err.message };
    }
    throw err;
  }
  // T-576 (P2-1, core #231): a member reads and writes and may not shape the vault, and the member checks run only for
  // callers without admin, so a token that says both would skip them. Identity never signs one (a member's grant caps at
  // read and write); a token that says both is a mint bug or a forgery, and is refused here before any handler reads it.
  const member = parseMemberClaim(payload, vaultName);
  if (member && hasScopeForVault(claims.scopes, vaultName, "admin")) {
    console.warn("[auth] JWT rejected: token carries both a member claim and admin scope for this vault");
    return { ok: false, reason: "unauthorized", message: "token is a member of this vault and also carries its admin scope; a member token never carries admin" };
  }
  if (stampKey !== null) rememberKeyKind(stampKey);
  // A key of the 0.8 shape (T-430: identity's `permissions.app_key` on an app-key token, no key claim) is an app key.
  else if (appKeyName !== null) rememberKeyKind({ name: appKeyName, kind: "app" });

  // The signature is already verified (validateHubJwt above); decoding the
  // payload for `exp` is safe. `jti` is surfaced by scope-guard's claims.
  const exp = typeof payload.exp === "number" ? payload.exp : null;
  const iat = typeof payload.iat === "number" ? payload.iat : null;

  return {
    ok: true,
    auth: {
      permission,
      scopes: claims.scopes,
      // Always `null` HERE by construction — the only way to reach this line is
      // for the parse above to have returned null (unscoped). Written as the
      // parsed variable rather than the literal so the seam is real: when cloud
      // grows tag-scope enforcement, the refusal above is deleted and this line
      // already carries the allowlist.
      scoped_tags: scopedTags,
      actor: claims.sub && claims.sub.length > 0 ? claims.sub : null,
      // VIA: the NIP-98 signing pubkey when the issuer stamped one, else the
      // generic `api` credential class the request path refines. `actor` is
      // untouched — it stays the hub USER id, so two agents sharing one hub
      // user keep one `created_by` and are told apart by `*_via`. (cloud#277)
      via: stampKey !== null
        ? keyVia(stampKey.name)
        : principalPubkey !== null ? nostrVia(principalPubkey) : appKeyName !== null ? keyVia(appKeyName) : "api",
      acts_for: actsFor,
      member,
      grant,
      grant_needs: grantNeedsClaim,
      skills_pin: skillsPin,
      keyName,
      writer: stampKey !== null
        ? { key: stampKey, label: keyLabel }
        : appKeyName !== null ? { key: { name: appKeyName, kind: "app" }, label: null } : null,
      clientId: claims.clientId ?? null,
      exp,
      jti: claims.jti ?? null,
      iat,
      person,
    },
  };
}

/**
 * Authenticate a request against `vaultName`. Returns an AuthResult or a
 * `{ error: Response }` shaped exactly like the bun vault's. A thin wrapper over
 * {@link authenticateVaultToken} — the credential-order extraction plus the
 * failure → response mapping (byte-identical bodies to before the WS-binding
 * refactor).
 */
export async function authenticateVaultRequest(
  req: Request,
  env: Env,
  vaultName: string,
): Promise<{ error: Response } | AuthResult> {
  // A key in the address is refused, even beside a header (T-576): it has already been written to logs on the way in,
  // and a request that works that way teaches the caller to keep sending it.
  if (keyInUrl(req)) return unauthorized(KEY_IN_URL_MESSAGE);
  const key = extractApiKey(req);
  if (!key) return unauthorized("API key required");

  const result = await authenticateVaultToken(key, env, vaultName);
  if (result.ok) return result.auth;

  if (result.reason === "vault_scope_mismatch") {
    return {
      // Byte for byte a box's (core packages/vault/src/auth.ts: no `docs`); it also answers the MCP door.
      error: Response.json(
        {
          error: "Forbidden",
          error_type: "vault_scope_mismatch",
          message: `token's vault_scope (${result.vaultScope.join(", ")}) does not include the requested vault '${vaultName}'`,
          required_vault: vaultName,
        },
        { status: 403 },
      ),
    };
  }
  // The refusal names the scope the request needed at least: on REST the method's, as the box's generic REST gate
  // does (routing.ts; a scopeless POST needs write). MCP is always a POST but opens on read, so it names read. (The
  // box's admin-only routes name admin there; this names the method's verb. Only the scope named differs, and no
  // mint path makes such a token.)
  if (result.reason === "insufficient_scope") {
    // The MCP door itself (the DO sees /vault/<v>/mcp; the router rewrites a root /mcp there), never a REST path with a
    // segment named mcp (a note id, a type).
    const mcp = /^(\/vault\/[^/]+)?\/mcp(\/|$)/.test(new URL(req.url).pathname);
    // On MCP without `docs` or `hint`, as a box's MCP door answers it; on REST with them, as a box's route gate does (T-797).
    return { error: insufficientScope(mcp ? "read" : verbForMethod(req.method), vaultName, result.scopes, { docs: !mcp }) };
  }
  return unauthorized(result.message);
}

/**
 * The highest verb a scope set grants for `vaultName` (VERB_RANK, or -1 for
 * none). Used by the WS binding's re-auth check: a token refresh on an open
 * socket may narrow-or-equal the granted verb, never widen it.
 */
export function vaultVerbRank(scopes: string[], vaultName: string): number {
  if (hasScopeForVault(scopes, vaultName, "admin")) return VERB_RANK.admin;
  if (hasScopeForVault(scopes, vaultName, "write")) return VERB_RANK.write;
  if (hasScopeForVault(scopes, vaultName, "read")) return VERB_RANK.read;
  return -1;
}

/**
 * Insufficient-scope 403 envelope (parachute-vault HTTP_API.md, T-797 M6/H4). On REST it names its fix page in `docs`
 * and what to do next in `hint`, as a box's route gate does (core routing.ts); `docs: false` gives the bare body a
 * box's MCP door sends.
 */
export function insufficientScope(
  requiredVerb: VaultVerb,
  vaultName: string,
  granted: string[],
  { typeWriteShort = false, hint: withHint = true, docs = true }: { typeWriteShort?: boolean; hint?: boolean; docs?: boolean } = {},
): Response {
  const broad = `vault:${requiredVerb}`;
  const body: Record<string, unknown> = {
    error: "Forbidden",
    error_type: "insufficient_scope",
    message: `This endpoint requires the '${broad}' scope (or 'vault:${vaultName}:${requiredVerb}').`,
    required_scope: broad,
    granted_scopes: granted,
  };
  if (!docs) return Response.json(body, { status: 403 });
  if (withHint) {
    body.hint =
      requiredVerb === "admin"
        ? "this needs an admin key for this vault; ask the vault's owner for one, or for the change"
        : typeWriteShort
          ? "this needs a write key for this vault: it may define a type and add fields; changing an existing field's rules needs admin"
          : `this needs a key with ${requiredVerb} on this vault; ask the vault's owner for one`;
  }
  return json(body, 403);
}

/**
 * Outcome of deriving a target vault from a request's bearer at the canonical
 * root `/mcp` endpoint (U1). `vaultName` on success; a coarse `error` otherwise.
 * Both failure reasons collapse to the SAME 401 + root-PRM challenge at the edge
 * router — the distinction is for logging/tests, never leaked to the client.
 * `no_bearer` = no credential presented; `not_derivable` = a credential that
 * names no single vault (non-JWT operator/legacy bearer, malformed JWT, or a JWT
 * whose scope / `aud` / `vault_scope` sources name zero or conflicting vaults).
 * Signature/issuer/expiry/revocation are authorization facts and are enforced by
 * the destination DO after routing. Mirrors parachute-vault/src/auth.ts's
 * `VaultDerivation`.
 */
export type VaultDerivation = { vaultName: string } | { error: "no_bearer" | "not_derivable" };

/**
 * Derive the target vault from a request's bearer WITHOUT authorizing the
 * request. The edge router re-dispatches the derived name through the full
 * per-vault DO, which re-validates the token WITH the audience pin
 * (`vault.<name>`) — so a bad derivation FAILS the inner check rather than
 * bypassing it (derive-then-redispatch, defense in depth). This function only
 * reads the claims well enough to name the vault; it is never the gate.
 *
 * This routing step deliberately decodes without authenticating. The destination
 * DO is the authorization boundary and runs the complete trust kernel there:
 * signature, issuer, exact `aud=vault.<name>`, expiry, jti/revocation, and scope.
 * A forged token can therefore select and wake a DO but cannot enter it. That is
 * not a new resource primitive: the public URL-addressed
 * `/vault/<arbitrary-name>/mcp` route already lets an unauthenticated caller wake
 * the same DO and receive the same 401. Keeping validation in one place also
 * avoids a second edge-router trust-kernel invocation diverging from the DO.
 * Non-JWT credentials (the operator `VAULT_AUTH_TOKEN`) name no vault →
 * `not_derivable`; they keep working at the URL-addressed surface.
 *
 * Three independent sources can name a vault: a narrowed `vault:<name>:<verb>`
 * scope, an `aud` of the form `vault.<name>`, and a single-element `vault_scope`
 * claim. On an issuer-minted token these AGREE. We collect every name any source
 * provides and require EXACTLY ONE distinct name: zero (nothing named a vault)
 * and two-or-more (the sources disagree) both fail closed with `not_derivable`.
 * We never pick a winner from a precedence order. Mirrors
 * parachute-vault/src/auth.ts's `deriveVaultFromToken`.
 */
export async function deriveVaultFromToken(req: Request, _env: Env): Promise<VaultDerivation> {
  if (keyInUrl(req)) return { error: "not_derivable" };
  const key = extractApiKey(req);
  if (!key) return { error: "no_bearer" };
  if (!looksLikeJwt(key)) return { error: "not_derivable" };
  let raw: ReturnType<typeof decodeJwt>;
  try {
    raw = decodeJwt(key);
  } catch {
    return { error: "not_derivable" };
  }
  const named = new Set<string>();
  const scopeRaw = typeof raw.scope === "string" ? raw.scope.trim().split(/\s+/).filter(Boolean) : [];
  for (const name of narrowedVaultNames(scopeRaw)) named.add(name);
  const auds =
    typeof raw.aud === "string"
      ? [raw.aud]
      : Array.isArray(raw.aud)
        ? raw.aud.filter((aud): aud is string => typeof aud === "string")
        : [];
  for (const aud of auds) {
    const match = aud.match(/^vault\.(.+)$/);
    if (match) named.add(match[1]!);
  }
  const vaultScope = Array.isArray(raw.vault_scope)
    ? raw.vault_scope.filter((name): name is string => typeof name === "string")
    : [];
  if (vaultScope.length === 1) named.add(vaultScope[0]!);
  if (named.size !== 1) return { error: "not_derivable" };
  return { vaultName: [...named][0]! };
}
