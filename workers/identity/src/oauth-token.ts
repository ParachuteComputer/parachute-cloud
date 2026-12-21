/**
 * POST /oauth/token — `authorization_code` + `refresh_token` grants only.
 * Direct port of the hub's token endpoint: same error discriminators, same
 * success shape `{access_token, token_type:"Bearer", expires_in:900,
 * refresh_token, scope, services}`, and the same refresh-rotation semantics
 * (one-generation 30s grace, replay → family revocation). Plus the optional
 * `vault` field of app-client's TokenResponse contract when the scopes name
 * exactly one vault (see `singleVaultName`).
 *
 * DIVERGENCE (documented): `vault_scope` is always `[]` (the "unrestricted"
 * sentinel the hub uses for admins). The cloud has no per-user vault-assignment
 * matrix — isolation is structural (one DO per vault), not claim-narrowed within
 * one issuer — so the claim is emitted for wire-shape parity but carries no
 * per-user pin. `aud` + `scope` remain the real gates.
 */
import { noteTokenOutcome } from "./health-counters.ts";
import {
  AuthCodeExpiredError,
  AuthCodeNotFoundError,
  AuthCodePkceMismatchError,
  AuthCodeRedirectMismatchError,
  AuthCodeUsedError,
  familyIdForCode,
  redeemAuthCode,
} from "./auth-codes.ts";
import {
  ACCOUNT_VAULTS_UNNARROWED,
  parseAccountScope,
  parseComposedAccountScope,
} from "@openparachute/door-contract";
import { inferAudience } from "./audience.ts";
import { type OAuthClient, getClient, isOwnWebClient, isRetiredWebLookalike, verifyClientSecret } from "./clients.ts";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_GRACE_MS,
  type RefreshTokenRow,
  findRefreshToken,
  liveFamilyRefreshRows,
  prepareRefreshToken,
  signAccessToken,
  signRefreshToken,
} from "./tokens.ts";
import { type OAuthDeps, buildServicesCatalog, jsonResponse, noStore, resolveBoundOrigins } from "./oauth-shared.ts";
import { getUserById } from "./users.ts";
import { tellVaultsTokensEnded } from "./oauth-connections.ts";
import { endedFamilyTokens } from "./vault-revoke-push.ts";
import { namedVaultsInScopes, unreachableNamedVaults } from "./vaults.ts";
import { APP_KEY_CLIENT_ID, APP_KEY_NAME_RE } from "./account-keys.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import { CONSOLE_CLIENT_ID } from "./drip.ts";
import { parseKeyLabel } from "@openparachute/core/src/write-stamp.js";

/**
 * A registration of its own that returns only to Parachute's pages (clients.ts isRetiredWebLookalike, T-576): refused
 * as `invalid_client`, on which Parachute's app forgets it and registers again, as the reserved web client.
 */
function retiredWebClient(): Response {
  return jsonResponse(
    { error: "invalid_client", error_description: "this registration is retired: a return to a Parachute page belongs to Parachute's own app; register again" },
    401,
  );
}

/** Clients whose tokens have their own rules for the write stamp, never an approved app's key (below). */
const OWN_STAMP_CLIENTS = new Set([CONSOLE_CLIENT_ID, ACCOUNT_TOKEN_CLIENT_ID, APP_KEY_CLIENT_ID]);

/**
 * An approved OAuth app is a named key (T-476 picks, "changes say who"; the box's hub does the same, core
 * oauth-handlers.ts appKeyClaims): its access token carries `key: {name: <client_id>, kind: "app"}`, so the vault
 * stamps its writes `via key:<client_id>` instead of the bare `mcp`/`api`, and `key_label`, the name the person
 * approved on the consent page (the client's `client_name`, cleaned and cut to 64 as core's parseKeyLabel does), so the vault can say who wrote in
 * words (GET /api/writers). Both are labels: no vault rule reads an OAuth app's key name for access (a typed key's
 * grant needs `permissions.grant`, which OAuth never signs). Not for the console's first-party id, the account token
 * or app keys, which mint elsewhere with their own stamp. A client id that isn't a key name (core KEY_NAME_RE; DCR
 * ids are UUIDs and fit) gets neither. Never kind "person" here: which client counts as the person's own app is a
 * separate decision.
 */
function oauthAppKey(client: OAuthClient, deps: OAuthDeps): { key?: { name: string; kind: "app" | "person" }; keyLabel?: string } {
  if (OWN_STAMP_CLIENTS.has(client.clientId) || !APP_KEY_NAME_RE.test(client.clientId)) return {};
  // Cleaned and cut exactly as the vault reads it (core write-stamp.ts parseKeyLabel), so what is signed is what shows.
  const label = parseKeyLabel({ key_label: client.clientName });
  // Parachute's own web app (T-476 picks, "fewer Allows"): the reserved client `parachute-web` (clients.ts
  // isOwnWebClient: by its id, never by a redirect shape a stranger's registration could copy, T-576; the rule that
  // lets it skip the consent page, oauth-authorize.ts ownWebApp) writes as the person: kind "person". Only here: account keys are app or agent
  // (account-keys.ts), so on this door kind "person" means the person's own Parachute app and nothing else, and the
  // app may trust a record whose last write says so (an applet's Allow kept for the person's other devices).
  // For a non-owner member's vault token, tokens.ts signAccessToken swaps `key.name` from `parachute-web` to the
  // member's subject id so the owner's web app never misattributes a collaborator's writes as "You, here" (T-576).
  const kind = isOwnWebClient(client) ? "person" : "app";
  return { key: { name: client.clientId, kind }, ...(label ? { keyLabel: label } : {}) };
}

/**
 * The optional top-level `vault` field of the token response — app-client's
 * `TokenResponse.vault?: string` extension. Notes' OAuthCallback reads it to
 * (a) name the connected vault in the UI (falling back to the raw issuer
 * origin without it — the E2E papercut this fixes) and (b) pick the per-vault
 * `services["vault:<name>"]` catalog entry. Emitted when the granted scopes
 * name exactly one vault — always true for cloud tokens, which are narrowed
 * to a single vault (aud=vault.<name>); omitted otherwise, matching the
 * field's optionality in the contract.
 */
function singleVaultName(scopes: readonly string[]): string | undefined {
  const named = namedVaultsInScopes(scopes);
  return named.length === 1 ? named[0] : undefined;
}

/**
 * Token-mint ownership gate (defense-in-depth). A vault-audience access token is
 * signed only for a subject that owns every named vault in its scope. The
 * authorize flow already refuses to ISSUE an unowned auth code; this closes any
 * path (future code, a pre-ownership refresh token) that reaches signing with a
 * vault the subject doesn't own. Returns a 400 `invalid_scope`, or null to pass.
 */
async function denyUnownedVaultMint(
  db: D1Database,
  userId: string,
  scopes: readonly string[],
  /** The minting client: Parachute's own web app may reach a vault shared with the subject (T-476), at its level. */
  client: OAuthClient,
  deps: OAuthDeps,
  /** Refresh rotation only: a soft-deleted vault (T-700 F3) the subject owns, or is a member of, still passes, so a
   *  connected app keeps its refresh token through the undo window (the vault answers 410 `vault_deleted` meanwhile)
   *  and resumes on undo. A fresh authorization or code redemption is still refused. */
  opts: { softDeletedOwned?: boolean } = {},
): Promise<Response | null> {
  const members = isOwnWebClient(client);
  const unowned = await unreachableNamedVaults(db, userId, scopes, { members, softDeletedOwned: opts.softDeletedOwned });
  if (unowned.length === 0) return null;
  return jsonResponse(
    { error: "invalid_scope", error_description: `subject does not own vault(s): ${unowned.join(", ")}` },
    400,
  );
}

/**
 * Closed-account mint gate, applied in BOTH mint paths (code redemption and
 * refresh rotation). A subject whose account carries the deletion tombstone
 * (`users.deleted_at`, migration 0023) or is SUSPENDED (`users.suspended_at`,
 * migration 0011) — or whose row is gone — gets no new token.
 *
 * On `refresh_token` from Parachute's own app (`parachute-web`), a tombstoned
 * account answers `400 account_deleted` (T-751 Step 3, §5.2) so the App can
 * tell account deletion from an ordinary expired or revoked grant. Every other
 * client, suspended accounts and `authorization_code` redemptions keep
 * `400 invalid_grant` (RFC 6749 §5.2).
 *
 * This is what makes "deleting an account severs auth immediately" true at
 * the token endpoint. The delete request also drops the account's unredeemed
 * codes and revokes its refresh tokens (account-delete.ts step 3), but each of
 * those writes only logs on failure; without this read, one transient D1
 * error left an in-flight code redeemable, or a refresh token minting, for
 * the whole 24-hour window. Undo clears `deleted_at`, so a restored account
 * mints again; whatever the delete did revoke stays revoked.
 */
async function denyClosedAccountMint(
  db: D1Database,
  userId: string,
  opts: { ownAppRefresh?: boolean } = {},
): Promise<Response | null> {
  const user = await getUserById(db, userId);
  if (user && user.deletedAt === null && user.suspendedAt === null) return null;
  if (opts.ownAppRefresh === true && (!user || user.deletedAt !== null)) {
    return jsonResponse({ error: "account_deleted", error_description: "account has been deleted" }, 400);
  }
  return jsonResponse({ error: "invalid_grant", error_description: "account is closed" }, 400);
}

/**
 * T-751 Step 3 (§5.2): check whether a refresh token's account is tombstoned or
 * deleted BEFORE the `row.revokedAt` branch in `handleTokenRefresh`. Account
 * deletion revokes all token rows in the same request as writing `deleted_at`,
 * so checking revocation first would mask `account_deleted` as `invalid_grant`.
 * Suspended accounts (`suspended_at` without `deleted_at`) return null here and
 * fall through to `denyClosedAccountMint`'s `invalid_grant`.
 */
async function denyDeletedAccountRefresh(db: D1Database, client: OAuthClient, userId: string): Promise<Response | null> {
  // Only Parachute's own app learns the reason; every other client keeps RFC 6749's `invalid_grant`.
  if (!isOwnWebClient(client)) return null;
  const user = await getUserById(db, userId);
  if (user && user.deletedAt === null) return null;
  return jsonResponse({ error: "account_deleted", error_description: "account has been deleted" }, 400);
}

/** A `400 invalid_scope` refusal — the single shape every account-mint gate uses. */
function invalidScope(description: string): Response {
  return jsonResponse({ error: "invalid_scope", error_description: description }, 400);
}

/**
 * Account-scope mint gate (defense-in-depth), applied in BOTH the code-redemption
 * and refresh-rotation mint paths — because `vault_scope` is inert for account
 * tokens and the SCOPE STRING is the only carrier, the token path is where the
 * account grant is finally trusted. Every account-namespaced scope in the set is
 * checked (non-`account:` scopes — the vault/service families — are governed
 * elsewhere and pass through untouched). The refusals, in order:
 *
 *   1. NON-CANONICAL CASING. The `account:` prefix is detected CASE-INSENSITIVELY,
 *      but only the exact lowercase `account:` is legitimate (the parsers
 *      exact-match lowercase and `aud` is pinned exact). A `Account:`/`ACCOUNT:`
 *      variant is inert today but never legitimate → refuse it outright rather
 *      than let it pass as a dud (fail-closed; eliminates the dud-token path).
 *   2. UN-NARROWED `account:vaults` — must never reach signing. Consent binds the
 *      id AND the vault set; a bare `account:vaults` means that narrowing was
 *      bypassed → refuse.
 *   3. DENY-UNKNOWN. The `<id>` is extracted via `parseComposedAccountScope` (the
 *      SUPERSET recognizer: composed vault/module forms + the legacy Wave A
 *      `account:<id>:vaults[:<vault>]` forms) OR `parseAccountScope` (the
 *      admin/read family). If NEITHER recognizes the scope, it is an
 *      account-namespaced form no parser understands → refuse. This closes the
 *      #765-2 hole: a 5-part composed scope used to null in both legacy parsers,
 *      so its `<id>` was NEVER checked and it skipped the gate. Never skip-on-null.
 *   4. FOREIGN-ID. The recognized `<id>` MUST equal the token subject. The consent
 *      submit keys every account scope to `session.userId` and the auth code's
 *      `userId` is that same subject, so a divergence means a cross-account mint
 *      ("a bearer for A carrying account:B:*") — refused STRUCTURALLY, not by
 *      trusting consent discipline. Covers the vaults family and the composed
 *      families; a foreign admin/read scope is caught here too (the admin/read
 *      family is then refused outright regardless of id by the next check).
 *   5. ADMIN/READ FAMILY. The cookie-only `account:<id>:{admin,read}` family never
 *      legitimately traverses `/oauth/token` — it is non-requestable at both
 *      authorize gates, and the cookie mint (`POST /account/token`) signs it
 *      DIRECTLY via `signAccessToken`, not through this endpoint. Refuse it here
 *      outright: a bearer that somehow carried it cannot mint. Pure
 *      defense-in-depth on the crown-jewels gate — no legitimate mint carries it.
 *   6. CEILING refusals — structural at mint, reserved capabilities with no consent
 *      path yet, fail-closed until their own phase lands:
 *        - a `wildcard-vaults` grant at verb `admin` (all owned vaults, admin);
 *        - a 5-part per-`vault` grant at verb `admin`
 *          (both reserved for the separate tier-3 owner-elected path);
 *        - ANY `module` grant (no module consent exists yet).
 *      The read/write composed forms + `vault-create` are NOT ceilinged — they are
 *      additive capabilities a later consent phase will legitimately mint.
 *
 * Returns a 400 `invalid_scope`, or null to pass. Additive over NEW forms: the
 * legacy Wave A vaults family (`account:<sub>:vaults[:<vault>]`) parses cleanly,
 * matches `sub`, and hits no ceiling, so a deployed Wave A token mints identically.
 */
function denyForeignAccountMint(sub: string, scopes: readonly string[]): Response | null {
  for (const s of scopes) {
    // Detect the account namespace CASE-INSENSITIVELY (every scope `inferAudience`
    // maps to `aud="account"` is `account:`-prefixed); non-account scopes are
    // governed elsewhere and pass through untouched.
    const lower = s.toLowerCase();
    if (!lower.startsWith("account:")) continue;
    // ...but only the canonical lowercase `account:` prefix is legitimate. A
    // mixed-case account prefix (`Account:`/`ACCOUNT:`) is a dud today — refuse it
    // outright rather than skip it (fail-closed).
    if (!s.startsWith("account:")) {
      return invalidScope(`non-canonical account scope casing: ${s}`);
    }
    if (s === ACCOUNT_VAULTS_UNNARROWED) {
      return invalidScope("account:vaults must be narrowed at consent before minting");
    }
    const composed = parseComposedAccountScope(s);
    const legacyAccount = parseAccountScope(s);
    const id = composed?.id ?? legacyAccount?.id ?? null;
    if (id === null) {
      // DENY-UNKNOWN — an account-namespaced form no parser recognizes.
      return invalidScope(`unrecognized account scope: ${s}`);
    }
    if (id !== sub) {
      return invalidScope(`account scope subject mismatch: ${s}`);
    }
    // The cookie-only admin/read account family is never minted through this
    // endpoint (non-requestable + cookie mint signs directly) — refuse outright.
    if (legacyAccount) {
      return invalidScope(`account admin/read scope is not mintable via /oauth/token: ${s}`);
    }
    if (composed) {
      if (composed.kind === "wildcard-vaults" && composed.verb === "admin") {
        return invalidScope(`account wildcard admin is not mintable: ${s}`);
      }
      if (composed.kind === "vault" && composed.verb === "admin") {
        return invalidScope(`account per-vault admin is not mintable: ${s}`);
      }
      if (composed.kind === "module") {
        return invalidScope(`account module scopes are not mintable yet: ${s}`);
      }
    }
  }
  return null;
}

function extractClientCredentials(
  req: Request,
  form: FormData,
): { headerClientId: string | null; clientSecret: string | null } {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Basic ")) {
    try {
      const decoded = atob(auth.slice("Basic ".length));
      const idx = decoded.indexOf(":");
      if (idx >= 0) return { headerClientId: decoded.slice(0, idx), clientSecret: decoded.slice(idx + 1) };
    } catch {
      // fall through to form
    }
  }
  const secret = form.get("client_secret");
  return { headerClientId: null, clientSecret: typeof secret === "string" && secret ? secret : null };
}

function clientAuthFailure(description: string): Response {
  return jsonResponse({ error: "invalid_client", error_description: description }, 401);
}

async function authenticateClient(
  client: OAuthClient,
  req: Request,
  form: FormData,
  bodyClientId: string,
): Promise<Response | null> {
  if (!client.clientSecretHash) return null; // public client: PKCE binds it
  const { headerClientId, clientSecret } = extractClientCredentials(req, form);
  if (!clientSecret) return clientAuthFailure("client_secret required for confidential client");
  if (headerClientId !== null && headerClientId !== bodyClientId) {
    return clientAuthFailure("authorization header client_id does not match request body");
  }
  if (!(await verifyClientSecret(client, clientSecret))) return clientAuthFailure("client_secret mismatch");
  return null;
}

export function pendingClientJson(clientId: string, issuer: string): Response {
  const base = issuer.replace(/\/$/, "");
  return jsonResponse(
    {
      error: "invalid_client",
      error_description: "client is registered but has not been approved by the hub operator (#74)",
      approve_url: `${base}/admin/approve-client/${encodeURIComponent(clientId)}`,
    },
    401,
  );
}

function mapAuthCodeError(err: unknown): Response {
  if (err instanceof AuthCodeNotFoundError) {
    return jsonResponse({ error: "invalid_grant", error_description: "code not found" }, 400);
  }
  if (err instanceof AuthCodeExpiredError) {
    return jsonResponse({ error: "invalid_grant", error_description: "code expired" }, 400);
  }
  if (err instanceof AuthCodeUsedError) {
    return jsonResponse({ error: "invalid_grant", error_description: "code already redeemed" }, 400);
  }
  if (err instanceof AuthCodePkceMismatchError) {
    return jsonResponse({ error: "invalid_grant", error_description: "code_verifier mismatch" }, 400);
  }
  if (err instanceof AuthCodeRedirectMismatchError) {
    return jsonResponse({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return jsonResponse({ error: "server_error", error_description: msg }, 500);
}

/** Every answer of the token endpoint, a refusal too, is `no-store` (RFC 6749 §5.1). */
export async function handleToken(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  return noStore(await tokenAnswer(db, req, deps));
}

async function tokenAnswer(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  // A malformed/non-form body must map to a 400 here, not throw into the
  // framework's bare 500 — a thrown handler skips the route-level CORS wrapper,
  // so the browser couldn't even read the error (#35).
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonResponse(
      { error: "invalid_request", error_description: "request body must be application/x-www-form-urlencoded" },
      400,
    );
  }
  const grantType = String(form.get("grant_type") ?? "");
  if (grantType === "authorization_code" || grantType === "refresh_token") {
    const res =
      grantType === "authorization_code"
        ? await handleTokenAuthorizationCode(db, req, form, deps)
        : await handleTokenRefresh(db, req, form, deps);
    // Health counters (T-411): grant, connector class and outcome, written by
    // the fetch wrapper after the response (health-counters.ts).
    noteTokenOutcome(req, grantType, String(form.get("client_id") ?? ""), res);
    return res;
  }
  return jsonResponse(
    { error: "unsupported_grant_type", error_description: `grant_type "${grantType}" is not supported` },
    400,
  );
}

async function handleTokenAuthorizationCode(
  db: D1Database,
  req: Request,
  form: FormData,
  deps: OAuthDeps,
): Promise<Response> {
  const code = String(form.get("code") ?? "");
  const clientId = String(form.get("client_id") ?? "");
  const redirectUri = String(form.get("redirect_uri") ?? "");
  const codeVerifier = String(form.get("code_verifier") ?? "");
  if (!code || !clientId || !redirectUri || !codeVerifier) {
    return jsonResponse({ error: "invalid_request", error_description: "missing required parameter" }, 400);
  }
  const client = await getClient(db, clientId);
  if (!client) return jsonResponse({ error: "invalid_client", error_description: "unknown client_id" }, 401);
  if (isRetiredWebLookalike(client, resolveBoundOrigins(deps))) return retiredWebClient();
  if (client.status !== "approved") return pendingClientJson(client.clientId, deps.issuer);
  const authFailure = await authenticateClient(client, req, form, clientId);
  if (authFailure) return authFailure;
  let redeemed: Awaited<ReturnType<typeof redeemAuthCode>>;
  try {
    redeemed = await redeemAuthCode(db, { code, clientId, redirectUri, codeVerifier, now: deps.now });
  } catch (err) {
    // A spent code sent again with its verifier: two parties hold the whole secret, and one of them has the tokens it
    // gave. Those are revoked (RFC 6749 §4.1.2). Without the verifier the sender only saw the code, never got a token
    // for it, and can't use it to sign the app out. A second exchange that lands while the first is still being answered
    // is refused too, but finds no token to revoke yet: it looks the same as one app sending its request twice.
    if (err instanceof AuthCodeUsedError && err.replayed) {
      await revokeFamilyOf(db, deps, null, await familyIdForCode(code), null, deps.now?.() ?? new Date());
    }
    return mapAuthCodeError(err);
  }
  const closedDenied = await denyClosedAccountMint(db, redeemed.userId);
  if (closedDenied) return closedDenied;
  const ownershipDenied = await denyUnownedVaultMint(db, redeemed.userId, redeemed.scopes, client, deps);
  if (ownershipDenied) return ownershipDenied;
  const foreignAccountDenied = denyForeignAccountMint(redeemed.userId, redeemed.scopes);
  if (foreignAccountDenied) return foreignAccountDenied;
  const audience = inferAudience(redeemed.scopes);
  const access = await signAccessToken(db, {
    sub: redeemed.userId,
    scopes: redeemed.scopes,
    audience,
    clientId: redeemed.clientId,
    issuer: deps.issuer,
    vaultScope: [],
    now: deps.now,
    ...oauthAppKey(client, deps),
  });
  // Access + refresh share `jti` (revocation acts on the shared jti/family).
  const refresh = await signRefreshToken(db, {
    jti: access.jti,
    userId: redeemed.userId,
    clientId: redeemed.clientId,
    scopes: redeemed.scopes,
    familyId: await familyIdForCode(code),
    now: deps.now,
  });
  // Fence against Disconnect (Codex T-318, P1): a Disconnect that commits
  // between the code's redemption and the token insert deletes the code
  // (redeemed or not) but finds no token to revoke yet. If the code is gone
  // now, revoke what we just inserted and refuse. A Disconnect after this
  // check finds the token live and revokes it itself.
  const stillGranted = await db.prepare("SELECT 1 AS ok FROM auth_codes WHERE code = ?").bind(code).first();
  if (!stillGranted) {
    await db
      .prepare("UPDATE tokens SET revoked_at = ? WHERE jti = ?")
      .bind((deps.now?.() ?? new Date()).toISOString(), access.jti)
      .run();
    return jsonResponse({ error: "invalid_grant", error_description: "authorization was revoked" }, 400);
  }
  const vault = singleVaultName(redeemed.scopes);
  return jsonResponse({
    access_token: access.token,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refresh.token,
    scope: redeemed.scopes.join(" "),
    services: buildServicesCatalog(redeemed.scopes, deps),
    ...(vault ? { vault } : {}),
  });
}

async function handleTokenRefresh(
  db: D1Database,
  req: Request,
  form: FormData,
  deps: OAuthDeps,
): Promise<Response> {
  const refreshToken = String(form.get("refresh_token") ?? "");
  const clientId = String(form.get("client_id") ?? "");
  if (!refreshToken || !clientId) {
    return jsonResponse({ error: "invalid_request", error_description: "missing required parameter" }, 400);
  }
  const client = await getClient(db, clientId);
  if (!client) return jsonResponse({ error: "invalid_client", error_description: "unknown client_id" }, 401);
  if (isRetiredWebLookalike(client, resolveBoundOrigins(deps))) return retiredWebClient();
  if (client.status !== "approved") return pendingClientJson(client.clientId, deps.issuer);
  const authFailure = await authenticateClient(client, req, form, clientId);
  if (authFailure) return authFailure;
  const row = await findRefreshToken(db, refreshToken);
  if (!row) return jsonResponse({ error: "invalid_grant", error_description: "refresh_token not found" }, 400);
  if (row.clientId !== clientId) {
    return jsonResponse({ error: "invalid_grant", error_description: "client_id mismatch" }, 400);
  }
  if (!row.userId) {
    return jsonResponse(
      { error: "invalid_grant", error_description: "refresh_token has no associated user" },
      400,
    );
  }
  const now = deps.now?.() ?? new Date();
  const deletedDenied = await denyDeletedAccountRefresh(db, client, row.userId);
  if (deletedDenied) return deletedDenied;
  if (row.revokedAt) {
    // Replay of an already-rotated token. One-generation grace (hub#685):
    //   (a) WINDOW — revoked within the last REFRESH_GRACE_MS, and
    //   (b) IMMEDIATE-PREDECESSOR — this row's `rotated_to` IS the family's
    //       single live tip.
    // Both hold → benign concurrent/retried refresh: rotate the tip, no family
    // revocation. Anything else → theft: revoke the whole family.
    const live = await liveFamilyRefreshRows(db, row.familyId, now);
    const revokedAtMs = new Date(row.revokedAt).getTime();
    const withinWindow = now.getTime() - revokedAtMs <= REFRESH_GRACE_MS && now.getTime() >= revokedAtMs;
    const tip = live.length === 1 ? live[0]! : null;
    const isImmediatePredecessor = tip !== null && row.rotatedTo !== null && row.rotatedTo === tip.jti;
    if (withinWindow && isImmediatePredecessor && tip) {
      return rotateAndRespond(db, client, tip, deps, now);
    }
    await revokeFamilyOf(db, deps, row.userId, row.familyId, row.jti, now);
    return jsonResponse({ error: "invalid_grant", error_description: "refresh_token revoked" }, 400);
  }
  if (now.getTime() > new Date(row.expiresAt).getTime()) {
    return jsonResponse({ error: "invalid_grant", error_description: "refresh_token expired" }, 400);
  }
  return rotateAndRespond(db, client, row, deps, now);
}

/**
 * A replayed refresh token or a spent code sent again with its verifier (theft): the whole family ends, and each vault
 * its live access tokens reached is told (T-668 C-2), so it refuses them now and ends their streams and tickets, rather
 * than at the revocation list's next read. Every row minted within an access token's life, rotated ones too: a stolen
 * access token may be any of them. `userId` null: read from the family's own rows (a code's family). The push is best
 * effort; the refusal answers whatever it says.
 */
async function revokeFamilyOf(db: D1Database, deps: OAuthDeps, userId: string | null, familyId: string, replayedJti: string | null, now: Date): Promise<void> {
  await db
    .prepare("UPDATE tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL")
    .bind(now.toISOString(), familyId)
    .run();
  try {
    // The replayed row too, by its jti: a row from before family ids has none, and is its own family.
    const live = await endedFamilyTokens(db, familyId, now, replayedJti);
    const who =
      userId ??
      (await db.prepare("SELECT user_id FROM tokens WHERE family_id = ? AND user_id IS NOT NULL LIMIT 1").bind(familyId).first<{ user_id: string }>())?.user_id ??
      null;
    if (who) await tellVaultsTokensEnded(db, deps, who, null, live, "family_revoke");
  } catch (e) {
    console.warn(`event=family_revoke_push_failed error=${e instanceof Error ? e.name : "unknown"}`);
  }
}

/**
 * Rotate a single live refresh row: mint a new access+refresh pair bound to the
 * same family, then atomically (D1 batch) revoke the old row, insert the new
 * refresh row, and link old→new (`rotated_to`). The JWT is signed BEFORE the
 * batch (signing is async; the batch is the atomic unit).
 */
async function rotateAndRespond(
  db: D1Database,
  /** The refreshing client, already checked to be the row's (`row.clientId === client.clientId`). */
  client: OAuthClient,
  row: RefreshTokenRow,
  deps: OAuthDeps,
  now: Date,
): Promise<Response> {
  const refreshUserId = row.userId ?? "";
  const closedDenied = await denyClosedAccountMint(db, refreshUserId, { ownAppRefresh: isOwnWebClient(client) });
  if (closedDenied) return closedDenied;
  const ownershipDenied = await denyUnownedVaultMint(db, refreshUserId, row.scopes, client, deps, { softDeletedOwned: true });
  if (ownershipDenied) return ownershipDenied;
  const foreignAccountDenied = denyForeignAccountMint(refreshUserId, row.scopes);
  if (foreignAccountDenied) return foreignAccountDenied;
  const audience = inferAudience(row.scopes);
  const access = await signAccessToken(db, {
    sub: refreshUserId,
    scopes: row.scopes,
    audience,
    clientId: row.clientId,
    issuer: deps.issuer,
    vaultScope: [],
    now: deps.now,
    // The same key and name on every rotation, so the app's writes keep one writer.
    ...oauthAppKey(client, deps),
  });
  const prepared = await prepareRefreshToken(db, {
    jti: access.jti,
    userId: refreshUserId,
    clientId: row.clientId,
    scopes: row.scopes,
    familyId: row.familyId,
    now: deps.now,
  });
  let results: D1Result[];
  try {
    results = await db.batch([
      // Conditional: only a STILL-LIVE predecessor rotates. The row was read
      // live before this batch, but a disconnect (oauth-connections.ts) or a
      // concurrent rotation may have revoked it since.
      db
        .prepare("UPDATE tokens SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL")
        .bind(now.toISOString(), row.jti),
      prepared.stmt,
      // Only the winning rotation links its successor: a loser (predecessor
      // already revoked) must not overwrite the winner's rotated_to.
      db
        .prepare("UPDATE tokens SET rotated_to = ? WHERE jti = ? AND rotated_to IS NULL")
        .bind(access.jti, row.jti),
    ]);
  } catch (err) {
    // Concurrent rotation collided on the jti PK (or any INSERT-time error).
    // Clean invalid_grant per RFC 6749 §5.2 — the batch rolled back.
    return jsonResponse({ error: "invalid_grant", error_description: "refresh_token rotation conflict" }, 400);
  }
  if ((results[0]?.meta.changes ?? 0) !== 1) {
    // The predecessor was revoked between our read and our write (Codex T-318
    // review: an in-flight refresh must not outlive a Disconnect). Kill the
    // replacement we just inserted and refuse, so no live token survives.
    await db.prepare("UPDATE tokens SET revoked_at = ? WHERE jti = ?").bind(now.toISOString(), access.jti).run();
    const deletedDenied = await denyDeletedAccountRefresh(db, client, refreshUserId);
    if (deletedDenied) return deletedDenied;
    return jsonResponse({ error: "invalid_grant", error_description: "refresh_token revoked" }, 400);
  }
  const vault = singleVaultName(row.scopes);
  return jsonResponse({
    access_token: access.token,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: prepared.token,
    scope: row.scopes.join(" "),
    services: buildServicesCatalog(row.scopes, deps),
    ...(vault ? { vault } : {}),
  });
}
