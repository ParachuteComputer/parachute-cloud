/**
 * /oauth/authorize — the auth-code entrypoint (GET) + the login/consent form
 * posts (POST). Reproduces the hub's flow, minus the multi-user vault-assignment
 * matrix (the cloud has no per-user vault ownership table; isolation is
 * structural). PKCE S256 is mandatory; a pending client auto-approves on a valid
 * session (single-consent); prior grants skip consent; resource/`vault=` bind the
 * consent + minted scopes to a named vault.
 */
import { isGuestSession } from "./door-gate.ts";
import {
  ACCOUNT_VAULTS_UNNARROWED,
  composedVaultCreateScope,
  composedVaultScope,
  composedWildcardVaultsScope,
  parseAccountVaultsScope,
} from "@openparachute/door-contract";
import { isS256Challenge, issueGrantedAuthCode } from "./auth-codes.ts";
import {
  narrowResourceVaultScopes,
  narrowVaultScopes,
  resolveResourceVault,
  VAULT_VERBS,
  unnamedVaultVerbs,
  widenUnnamedVaultVerb,
} from "./audience.ts";
import { type OAuthClient, RESERVED_CLIENT_IDS, approveClient, getClient, isOwnWebClient, isOwnWebReturn, requireRegisteredRedirectUri } from "./clients.ts";
import {
  earlierSameAppReach,
  findSupersededConnections,
  isVouchedClient,
  retireSupersededConnections,
} from "./oauth-connections.ts";
import { findGrant, GrantWriteConflictError, grantReachesVaults, isCoveredByGrant, recordGrant } from "./grants.ts";
import { listActiveVaultsForOwner, namedVaultsInScopes, unreachableNamedVaults, userOwnsVault } from "./vaults.ts";
import { aiLevelHere, sharedHereFor } from "./vault-words.ts";
import { aiLevel, doorMembershipsFor, doorVaultRef } from "./door-shares.ts";
import {
  SESSION_COOKIE,
  buildSessionCookie,
  createSessionIfProofHolds,
  findActiveSession,
  parseSessionCookie,
} from "./sessions.ts";
import { getUserByEmail, getUserById, needsRehash, rehashPasswordIfUnchanged, verifyPassword } from "./users.ts";
import { isTotpEnrolled } from "./two-factor.ts";
import { buildPendingLoginCookie, createPendingLogin } from "./pending-login.ts";
import { attemptLogin, clearLoginFailures, clientIp, loginKey } from "./rate-limit.ts";
import { ensureCsrfToken, verifyCsrfToken } from "./csrf.ts";
import { type AuthorizeParams, type ReplacesNote, type SharedOnConsent, describeScopes, isVaultAdminScope, renderConsent, renderError, renderLogin, renderRedirectBridge } from "./ui.ts";
import {
  NO_STORE_HEADERS,
  type OAuthDeps,
  consentIssuedByHost,
  frontDoorOrigin,
  findNonRequestableScopes,
  htmlResponse,
  isCrossOrigin,
  isSameOriginRequest,
  carryOauthRedirect,
  oauthErrorRedirect,
  oauthRedirectTag,
  tagOauthRedirect,
  redirectResponse,
  resolveBoundOrigins,
} from "./oauth-shared.ts";

const VAULT_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * The scope a sign-in gets when it asks for nothing Parachute grants (T-307).
 * RFC 6749 §3.3: a client that omits `scope` gets the server's default, or
 * the request fails. Before this, such a request (an app that sends no scope
 * and no `resource`) showed "<app> wants access to your Parachute account"
 * and minted an empty-scope `aud: "hub"` token that every vault refuses, so
 * the person approved something that could never work. The default is what a
 * connector is for: read and write one vault, the one `resource` names, else
 * the one picked on the consent page (where the owner can also lower it to
 * read). Generic OIDC scopes alone ask for nothing here either and are
 * replaced the same way; any other requested scope is left as it was.
 */
const DEFAULT_CONNECT_SCOPES = ["vault:read", "vault:write"];
const GENERIC_OIDC_SCOPES = new Set(["openid", "profile", "email", "offline_access"]);

/**
 * Which default (/code-review of #382): the account MCP door's own scope when
 * `resource` is that door (`/mcp` or `/account/mcp`; T-573), else the scope the app
 * registered at DCR (RFC 7591 `scope`: what it means to ask for), else
 * {@link DEFAULT_CONNECT_SCOPES}; narrowed to the `resource` vault when bound.
 */
function applyDefaultScope(
  params: AuthorizeParams,
  boundVault: string | null,
  client: Pick<OAuthClient, "scopes">,
  deps: OAuthDeps,
): void {
  const requested = params.scope.split(" ").filter((s) => s.length > 0);
  const accountDoor = !boundVault && isAccountMcpResource(params.resource, deps);
  // At the account door, `account:vaults` beside generic OIDC scopes (a connector that adds `openid offline_access`
  // to what the door's document lists) is the account request: the OIDC words ask Parachute for nothing, and kept they
  // would trip the "account:vaults cannot be combined" refusal (parachute-hub narrowRootMcpScopes keeps only it too).
  if (accountDoor && requested.includes(ACCOUNT_VAULTS_UNNARROWED) && requested.every((s) => s === ACCOUNT_VAULTS_UNNARROWED || GENERIC_OIDC_SCOPES.has(s))) {
    params.scope = ACCOUNT_VAULTS_UNNARROWED;
    return;
  }
  if (requested.some((s) => !GENERIC_OIDC_SCOPES.has(s))) return;
  if (accountDoor) {
    params.scope = ACCOUNT_VAULTS_UNNARROWED;
    return;
  }
  // The registered scope lends only its ACCESS LEVEL (read/write/admin of
  // `vault:<verb>` or `vault:<any>:<verb>`): a vault it names must not steer
  // the default away from the `resource` vault or the person's pick (Codex r1
  // on #385). An app that registered only account:vaults, with no vault
  // resource, gets the account consent.
  const verbs = new Set<string>();
  for (const s of client.scopes) {
    const parts = s.split(":");
    const verb = parts[parts.length - 1];
    if (parts[0] === "vault" && (parts.length === 2 || parts.length === 3) && verb && VAULT_VERBS.has(verb)) verbs.add(verb);
  }
  if (!boundVault && verbs.size === 0 && client.scopes.includes(ACCOUNT_VAULTS_UNNARROWED)) {
    params.scope = ACCOUNT_VAULTS_UNNARROWED;
    return;
  }
  const base = verbs.size > 0 ? ["read", "write", "admin"].filter((v) => verbs.has(v)).map((v) => `vault:${v}`) : DEFAULT_CONNECT_SCOPES;
  params.scope = (boundVault ? narrowResourceVaultScopes(base, boundVault) : base).join(" ");
}

/**
 * `resource` names the account MCP door: `<front door or a bound origin>/mcp` (the default since T-573, every vault a
 * connection reaches) or its older alias `/account/mcp`. A vault-specific resource (`/vault/<name>/mcp`) is never
 * this: it binds a vault (resolveResourceVault) before this is asked.
 */
function isAccountMcpResource(resource: string | null, deps: OAuthDeps): boolean {
  if (!resource) return false;
  let u: URL;
  try {
    u = new URL(resource);
  } catch {
    return false;
  }
  const path = u.pathname.replace(/\/$/, "");
  if (path !== "/mcp" && path !== "/account/mcp") return false;
  return u.origin === frontDoorOrigin(deps) || resolveBoundOrigins(deps).includes(u.origin);
}

function htmlError(title: string, message: string, status: number, action?: { href: string; label: string }): Response {
  return htmlResponse(renderError({ title, message, ...(action ? { action } : {}) }), status);
}

/**
 * The consent couldn't turn into a code because the grant changed meanwhile:
 * a Disconnect removed it before the code existed, another consent for the
 * same app replaced it, or the conditional write kept missing. The person
 * starts again from the app; nothing was issued.
 */
function grantChangedWhileApproving(): Response {
  return htmlError(
    "Connect again",
    "This app's access to your vaults changed while you were approving it (it may have been disconnected). Nothing was connected. Go back to the app and connect again.",
    409,
  );
}

/**
 * Record the consent and issue its code, or the 409 page if the grant changed
 * under us. Both writes land only while `sessionId` (the session the consent
 * was checked against) still exists: a legacy-account claim deletes every
 * session, grant and code, and a consent from the planter's session already
 * in flight must not write a fresh grant and code after it.
 */
async function recordGrantAndRedirect(
  db: D1Database,
  params: AuthorizeParams,
  scopes: string[],
  userId: string,
  client: OAuthClient,
  sessionId: string,
  deps: OAuthDeps,
  replaceEarlier: boolean,
): Promise<Response> {
  const now = deps.now?.() ?? new Date();
  try {
    await recordGrant(db, userId, client.clientId, scopes, now, sessionId);
  } catch (err) {
    if (err instanceof GrantWriteConflictError) return grantChangedWhileApproving();
    throw err;
  }
  // A reconnect replaces the same app's earlier connection (T-307: claude.ai
  // registers a new client every time), when the person left the Allow page's
  // replace box ticked (an unticked box is a second install they keep). This
  // runs at consent, after the new grant is written: the earlier connection
  // is gone before the app redeems its new code, so an app that then fails
  // its token exchange has to be connected again. A failure to tidy the old
  // one never refuses the connection just approved.
  try {
    const superseded = replaceEarlier ? await findSupersededConnections(db, userId, client, scopes) : [];
    if (superseded.length > 0) await retireSupersededConnections(db, userId, client.clientId, superseded, now);
  } catch (err) {
    console.error(`event=connection_supersede_failed user=${userId} client=${client.clientId} error=${err instanceof Error ? err.name : "unknown"}`);
  }
  return (
    (await issueAuthCodeRedirect(db, { ...params, scope: scopes.join(" ") }, scopes, userId, sessionId, deps)) ??
    grantChangedWhileApproving()
  );
}

/** The per-vault consent fields: `vault_level:<vault>` = none | read | write, one per vault. */
const VAULT_LEVEL_FIELD = "vault_level:";
const CONSENT_LEVELS = new Set(["none", "read", "write"]);

/**
 * Compose the account-door grant from the per-vault consent fields. Every input is untrusted and re-checked here,
 * fail-closed, and every refusal gives no code:
 *   - a level other than none / read / write (admin among them) → 400;
 *   - a field posted twice → 400 (no "last one wins");
 *   - a vault the person doesn't own now (including a name holding ':' or shaped like a level, which no vault is
 *     called) → `invalid_scope` back to the app;
 *   - every vault at none → 400: there is nothing to connect.
 * The account id is the session's, never a form value. A vault not posted is none.
 */
async function perVaultConsentScopes(
  db: D1Database,
  form: FormData,
  userId: string,
  params: AuthorizeParams,
  cap: "read" | "write",
): Promise<string[] | Response> {
  const owned = new Set((await listActiveVaultsForOwner(db, userId)).map((v) => v.name));
  const chosen: Array<[string, "read" | "write"]> = [];
  const unowned: string[] = [];
  const seen = new Set<string>();
  for (const key of form.keys()) {
    if (!key.startsWith(VAULT_LEVEL_FIELD) || seen.has(key)) continue;
    seen.add(key);
    const values = form.getAll(key);
    const level = values.length === 1 && typeof values[0] === "string" ? values[0] : "";
    if (!CONSENT_LEVELS.has(level)) {
      return htmlError("Invalid request", "Choose none, read, or read & write for each vault.", 400);
    }
    const vault = key.slice(VAULT_LEVEL_FIELD.length);
    if (!owned.has(vault)) {
      unowned.push(vault);
      continue;
    }
    if (level !== "none") chosen.push([vault, cap === "read" ? "read" : (level as "read" | "write")]);
  }
  if (unowned.length > 0) {
    return oauthErrorRedirect(params.redirectUri, "invalid_scope", `you do not own ${unowned.length > 1 ? "these vaults" : "the vault"}: ${unowned.join(", ")}`, params.state);
  }
  if (chosen.length === 0) {
    return htmlError("Vault required", "Give this app read or read & write on at least one vault.", 400);
  }
  return chosen.map(([v, level]) => composedVaultScope(userId, v, level));
}

/**
 * The account-vaults request scopes in the set (Wave A). Called only AFTER the
 * wall gate ({@link findNonRequestableScopes}) has rejected every non-requestable
 * `account:*` scope, so the sole `account:` scopes that can survive to here are
 * the requestable account-vaults forms — the un-narrowed `account:vaults` and the
 * blanket `account:<id>:vaults`. The 4-part narrowed form is non-requestable and
 * never reaches this list. Shared by the authorize gate and the consent submit so
 * both agree on what an account-vaults request is.
 */
/** A named vault at read or write: what the app's own web client asks for a vault (never admin). */
const OWN_VAULT_ASK = /^vault:[a-z0-9][a-z0-9-]*:(read|write)$/;
const sameScopes = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join(" ") === [...b].sort().join(" ");

function accountVaultsRequestScopes(scopes: readonly string[]): string[] {
  return scopes.filter((s) => s.startsWith("account:"));
}

/**
 * Refuse an account-vaults request that (1) mixes with any non-account scope
 * (two audiences can't share one grant) or (2) names — in a 3-part
 * `account:<id>:vaults` — a DIFFERENT account than the signed-in owner (a
 * cross-account request; consent always re-keys to `session.userId`, but a
 * mismatched id is refused loudly rather than silently rewritten). Returns an
 * `invalid_scope` error redirect, or null to pass. Runs at BOTH the authorize
 * gate and the consent submit (defense-in-depth). `accountScopes` is the output
 * of {@link accountVaultsRequestScopes}, non-empty.
 */
function denyMixedOrForeignAccountVaults(
  accountScopes: readonly string[],
  allScopes: readonly string[],
  userId: string,
  params: AuthorizeParams,
): Response | null {
  if (allScopes.some((s) => !s.startsWith("account:"))) {
    return oauthErrorRedirect(params.redirectUri, "invalid_scope", "account:vaults cannot be combined with other scopes", params.state);
  }
  for (const s of accountScopes) {
    const parsed = parseAccountVaultsScope(s); // null for the 2-part un-narrowed form
    if (parsed && parsed.id !== userId) {
      return oauthErrorRedirect(params.redirectUri, "invalid_scope", "account:vaults names a different account", params.state);
    }
  }
  return null;
}

/**
 * Vault-ownership gate: a user may only authorize a vault they OWN, or (T-476, sharing by email) one shared with them,
 * at no more than their level and never admin, and only for Parachute's own web app (`client`: clients.ts
 * isOwnWebClient); another app reaches a shared vault in a later slice. Returns an `invalid_scope` error
 * redirect naming the unreachable vault(s), or null when every named vault in `scopes` is reachable (or none is
 * named). Called before consent for already-named vaults and at consent submit once the pick has been resolved.
 */
async function denyUnownedVaults(
  db: D1Database,
  userId: string,
  scopes: readonly string[],
  params: AuthorizeParams,
  client: OAuthClient,
  deps: OAuthDeps,
): Promise<Response | null> {
  const members = isOwnWebClient(client);
  const unowned = await unreachableNamedVaults(db, userId, scopes, { members });
  if (unowned.length === 0) return null;
  return oauthErrorRedirect(
    params.redirectUri,
    "invalid_scope",
    `you do not own ${unowned.length > 1 ? "these vaults" : "the vault"}: ${unowned.join(", ")}`,
    params.state,
  );
}

function buildParams(get: (k: string) => string | null): AuthorizeParams | { error: string } {
  const req = (k: string) => {
    const v = get(k);
    return v && v.length > 0 ? v : null;
  };
  const clientId = req("client_id");
  const redirectUri = req("redirect_uri");
  const responseType = req("response_type");
  const codeChallenge = req("code_challenge");
  const codeChallengeMethod = req("code_challenge_method");
  if (!clientId) return { error: "missing client_id" };
  if (!redirectUri) return { error: "missing redirect_uri" };
  if (!responseType) return { error: "missing response_type" };
  if (!codeChallenge) return { error: "missing code_challenge" };
  if (!codeChallengeMethod) return { error: "missing code_challenge_method" };
  return {
    clientId,
    redirectUri,
    responseType,
    scope: get("scope") ?? "",
    codeChallenge,
    codeChallengeMethod,
    state: get("state"),
    resource: get("resource"),
    vault: get("vault"),
  };
}

function paramsFromQuery(url: URL): AuthorizeParams | { error: string } {
  return buildParams((k) => url.searchParams.get(k));
}

function paramsFromForm(form: FormData): AuthorizeParams | { error: string } {
  return buildParams((k) => {
    const v = form.get(k);
    return typeof v === "string" ? v : null;
  });
}

/**
 * Authorize params carried on a NON-authorize form POST (the magic-link send
 * from the authorize login page — auth-handlers.ts), or null when the form
 * carries none / an incomplete set. Same field vocabulary as the login/consent
 * round-trip (ui.ts hiddenParams); incomplete → null rather than an error
 * because for that caller the params are an optional rider, not the request.
 */
export function authorizeParamsFromForm(form: FormData): AuthorizeParams | null {
  const parsed = paramsFromForm(form);
  return "error" in parsed ? null : parsed;
}

/**
 * The redirect carrying a fresh code, or null when the grant no longer holds
 * these scopes — a Disconnect committed after the caller read or wrote it
 * (see {@link issueGrantedAuthCode}). Every authorize path records or checks a
 * grant before it lands here, so null means "disconnected meanwhile" (or the
 * session was deleted meanwhile, e.g. by a legacy-account claim).
 */
async function issueAuthCodeRedirect(
  db: D1Database,
  params: AuthorizeParams,
  scopes: string[],
  userId: string,
  sessionId: string,
  deps: OAuthDeps,
): Promise<Response | null> {
  const code = await issueGrantedAuthCode(db, {
    whileSession: sessionId,
    clientId: params.clientId,
    userId,
    redirectUri: params.redirectUri,
    scopes,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: params.codeChallengeMethod,
    now: deps.now,
  });
  if (!code) return null;
  const u = new URL(params.redirectUri);
  u.searchParams.set("code", code.code);
  if (params.state) u.searchParams.set("state", params.state);
  // RFC 9207: which issuer answered, so a client that started a sign-in with another hub refuses this code instead of
  // posting it to that hub (an authorization-server mix-up; T-476 Fable review: with the account page skipped for
  // Parachute's own web app, a stranger's hub could otherwise relay a sign-in here and take the code with no tap).
  u.searchParams.set("iss", deps.issuer);
  return tagOauthRedirect(redirectResponse(u.toString(), NO_STORE_HEADERS), null);
}

/**
 * Fetch Metadata (W3C): "document" when the browser says this request is a top-level page load (`Sec-Fetch-Mode:
 * navigate` and `Sec-Fetch-Dest: document`), "other" when it says anything else (a script's fetch() sends `cors`,
 * `same-origin` or `no-cors` and `empty`; a frame sends `iframe`), "none" when it sends neither header (no browser, or
 * one older than Fetch Metadata: Chrome 80, Firefox 90, Safari 16.4).
 */
export function documentNavigation(req: Request): "document" | "other" | "none" {
  const mode = req.headers.get("sec-fetch-mode");
  const dest = req.headers.get("sec-fetch-dest");
  if (mode === null && dest === null) return "none";
  return mode === "navigate" && dest === "document" ? "document" : "other";
}

/**
 * What no code is ever issued for: a response type other than `code`, or PKCE that isn't S256 with a well-formed
 * challenge. Asked when the page is drawn and again when it is answered, because the answer is a form anyone signed in
 * can write themselves. The caller has already matched `redirectUri` to the client.
 */
function refuseUnsupportedRequest(params: AuthorizeParams): Response | null {
  if (params.responseType !== "code") {
    return oauthErrorRedirect(params.redirectUri, "unsupported_response_type", "only response_type=code is supported", params.state);
  }
  if (params.codeChallengeMethod !== "S256") {
    return oauthErrorRedirect(params.redirectUri, "invalid_request", "PKCE S256 is required", params.state);
  }
  if (!isS256Challenge(params.codeChallenge)) {
    return oauthErrorRedirect(params.redirectUri, "invalid_request", "code_challenge must be a base64url SHA-256 (43 characters)", params.state);
  }
  return null;
}

const appPaused = () => htmlError("Unavailable", "This app is paused. Try again later.", 503);

/**
 * The shared authorize core. `params` is mutated in place by resource-narrowing
 * so the login round-trip + consent render see the narrowed scope. `req` carries
 * only the cookies (session + csrf).
 */
async function authorizeCore(
  db: D1Database,
  req: Request,
  params: AuthorizeParams,
  deps: OAuthDeps,
): Promise<Response> {
  const client = await getClient(db, params.clientId);
  if (!client) {
    return htmlError("Unknown application", `No client is registered for client_id ${params.clientId}.`, 400);
  }

  // RFC 8707 resource binding: narrow the scope to the named vault BEFORE any
  // consent/mint so the whole flow sees the narrowed set.
  const boundVault = resolveResourceVault(params.resource, {
    boundOrigins: resolveBoundOrigins(deps),
    vaultBaseDomain: deps.vaultBaseDomain,
    vaultOrigin: deps.vaultOrigin,
  });
  if (boundVault) {
    params.scope = narrowResourceVaultScopes(params.scope.split(" ").filter((s) => s.length > 0), boundVault).join(" ");
  }
  applyDefaultScope(params, boundVault, client, deps);

  // Validate redirect_uri BEFORE redirecting any protocol error to it (RFC
  // 6749 §4.1.2.1 — an unvalidated redirect_uri error is shown, never redirected).
  try {
    requireRegisteredRedirectUri(client, params.redirectUri);
    // The reserved web client returns only to a page that is first party now (T-576; clients.ts isOwnWebReturn).
    if (isOwnWebClient(client) && !isOwnWebReturn(params.redirectUri, resolveBoundOrigins(deps))) throw new Error("retired return");
  } catch {
    return htmlError("Redirect mismatch", "The redirect_uri does not match any URI registered for this app.", 400);
  }
  const unsupported = refuseUnsupportedRequest(params);
  if (unsupported) return unsupported;

  const sessionId = parseSessionCookie(req.headers.get("cookie"));
  let session = sessionId ? await findActiveSession(db, sessionId, deps.now?.() ?? new Date()) : null;
  // A single-owner door's guest has no browser session (door-gate.ts); if one existed, it approves nothing here.
  if (session && (await isGuestSession(db, deps, session.userId))) session = null;

  // Pending client: single-consent — a session auto-approves it, else login.
  if (client.status !== "approved") {
    // One of Parachute's own clients is never approved by a sign-in: an operator who set it pending stopped it (T-576).
    if (RESERVED_CLIENT_IDS.has(client.clientId)) return appPaused();
    if (!session) return renderLoginPage(req, params, undefined, client.clientName);
    await approveClient(db, client.clientId);
  }

  // Operator-only scope gate.
  const requestedScopes = params.scope.split(" ").filter((s) => s.length > 0);
  const blocked = findNonRequestableScopes(requestedScopes);
  if (blocked.length > 0) {
    return oauthErrorRedirect(
      params.redirectUri,
      "invalid_scope",
      `requested scopes are not available via the public authorization endpoint: ${blocked.join(", ")}`,
      params.state,
    );
  }

  if (!session) return renderLoginPage(req, params, undefined, client.clientName);
  // Both consent surfaces below label an app Parachute can't vouch for (T-419).
  const unverified = !isVouchedClient(client);
  // Parachute's own web app (T-476 picks, "fewer Allows"): the reserved client `parachute-web` (clients.ts
  // isOwnWebClient), whose every return is Cloud's own `/oauth/callback`. Its code can only land on Cloud's own page,
  // which redeems it only with the PKCE secret and state it kept, so the page that asks "may this app see your
  // vaults?" guards nothing for it. By its id, never by its redirect shape alone (T-576, Mythos 1.1): a client that
  // registered itself with Cloud's callback before registration stopped minting those gets the page. Not the installed
  // app's loopback client (cloud #425): any program on the device can hold that port. test/own-app-signin.test.ts
  // holds the rule.
  const ownWebApp = isOwnWebClient(client);
  // And never for a script (T-576, Mythos phase 2 P0-1): a browser's Fetch Metadata says `navigate` + `document` for a
  // page it opens itself (a typed address, a link, a redirect, a form) and something else for a script's fetch() (`cors`,
  // `same-origin`, `no-cors`; `empty`) or a frame, so XSS on a Parachute page can't collect a code this way. Every
  // current browser sends it on every request; a request with none is no browser's script (a program holding the
  // cookie already holds the session, as the door contracts' own sign-in does) and is answered as before. Defence in
  // depth only: a script that opens a window navigates it as a page.
  if (ownWebApp && documentNavigation(req) === "other") {
    return htmlError("Open this page in your browser", "Parachute's sign-in opens as a page, not from a script.", 403);
  }

  // Account-vaults (Wave A) — a wholly separate consent surface from the vault
  // picker. Refuse a mixed/foreign-id request, then ALWAYS render consent (never
  // skip-consent — the owner re-elects the vault set every time) with a checkbox
  // per owned vault. Returns before the vault-picker/verb-selector path below.
  const accountVaultsScopes = accountVaultsRequestScopes(requestedScopes);
  if (accountVaultsScopes.length > 0) {
    const refused = denyMixedOrForeignAccountVaults(accountVaultsScopes, requestedScopes, session.userId, params);
    if (refused) return refused;
    // Its first sign-in on a device, or a later one: the account page's own defaults (any vault, read & write, may
    // create vaults), without the page, when it holds no account grant yet or exactly those. An account grant the person
    // narrowed on an earlier account page is never widened silently: they see the page. No earlier connection is replaced.
    if (ownWebApp) {
      const defaults = [composedWildcardVaultsScope(session.userId, "write"), composedVaultCreateScope(session.userId)];
      const prior = await findGrant(db, session.userId, client.clientId);
      // Only the account family counts: a single-vault grant with no account scopes yet (or vault scopes a later
      // sign-in added beside it below) narrows nothing; a narrowed account grant still shows the page.
      const priorAccount = prior?.scopes.filter((s) => s.startsWith(`account:${session.userId}:`)) ?? [];
      if (priorAccount.length === 0 || sameScopes(priorAccount, defaults)) {
        return recordGrantAndRedirect(db, params, defaults, session.userId, client, session.id, deps, false);
      }
    }
    const csrf = ensureCsrfToken(req);
    const extra: Record<string, string> = csrf.setCookie ? { "set-cookie": csrf.setCookie } : {};
    const consentUser = await getUserById(db, session.userId);
    const ownedVaults = (await listActiveVaultsForOwner(db, session.userId)).map((v) => v.name);
    // The one-vault page (T-799) grants that vault alone unless its box is ticked; "Any vault" also reaches vaults
    // shared with the person (account-mcp.ts sharedTarget / doorTarget, the same sharedHereFor / doorMembershipsFor),
    // so a member keeps the page that offers it, and every page names those vaults and what the AI may do in each.
    const sharedVaults: SharedOnConsent[] = [
      ...(await sharedHereFor(db, session.userId)).map((m) => ({ name: m.vault, aiWrite: aiLevelHere(m) === "write" })),
      ...(await doorMembershipsFor(db, deps, session.userId)).map((m) => ({ name: doorVaultRef(m), aiWrite: aiLevel(m) === "write" })),
    ];
    // The vaults are chosen on this page, so name the same app's earlier
    // connections and say which choices replace them (Codex r1/r2 on #383).
    const earlier = await earlierSameAppReach(db, session.userId, client);
    const replaces: ReplacesNote | null =
      earlier.vaults.length > 0 || earlier.accountWide ? { kind: "if-chosen", ...earlier, account: true } : null;
    const alreadyConnected = grantReachesVaults((await findGrant(db, session.userId, client.clientId))?.scopes ?? []);
    return htmlResponse(
      renderConsent({
        params,
        csrfToken: csrf.token,
        clientName: client.clientName ?? client.clientId,
        scopeDescriptions: describeScopes(requestedScopes),
        lockedVault: null,
        needsVaultPick: false,
        ownedVaults: [],
        verbSelector: null,
        accountVaults: { ownedVaults, sharedVaults },
        alreadyConnected,
        replaces,
        issuerHost: consentIssuedByHost(req, params.resource, deps),
        email: consentUser?.email ?? "",
        notYouNext: authorizeResumePath(params),
        unverified,
      }),
      200,
      extra,
    );
  }

  // Ownership gate for ALREADY-named vaults (resource-bound or directly-scoped)
  // — refuse before consent so the user never approves a vault they can't get.
  // The unnamed `vault:<verb>` + pick case is gated at consent submit; the token
  // endpoint re-checks as defense-in-depth.
  const ownershipDenied = await denyUnownedVaults(db, session.userId, requestedScopes, params, client, deps);
  if (ownershipDenied) return ownershipDenied;

  // Skip-consent when a prior grant covers the request. Unnamed vault verbs
  // always render consent (the vault choice isn't recorded literally).
  const hasUnnamedVault = unnamedVaultVerbs(requestedScopes).length > 0;
  // The app's own web client asking for one of the person's vaults (owned: checked just above), read or write, while
  // its grant already reaches every vault at write: the vault it just made, or another one. The same as Allow on the
  // page with its box for other connections left unticked (no other device's Parachute is replaced), without the page.
  if (ownWebApp && !hasUnnamedVault && requestedScopes.length > 0 && requestedScopes.every((s) => OWN_VAULT_ASK.test(s))) {
    const prior = await findGrant(db, session.userId, client.clientId);
    // T-476: or only vaults shared with the person, at their level (checked just above): the same app, the same page
    // it would show, for vaults they were let into by their owner.
    const sharedOnly = (await Promise.all(namedVaultsInScopes(requestedScopes).map((n) => userOwnsVault(db, session.userId, n)))).every((owned) => !owned);
    if (prior?.scopes.includes(composedWildcardVaultsScope(session.userId, "write")) || sharedOnly) {
      return recordGrantAndRedirect(db, params, requestedScopes, session.userId, client, session.id, deps, false);
    }
  }
  if (!hasUnnamedVault && (await isCoveredByGrant(db, session.userId, client.clientId, requestedScopes))) {
    const redirect = await issueAuthCodeRedirect(db, params, requestedScopes, session.userId, session.id, deps);
    if (redirect) return redirect;
    // Disconnected between the grant read and the code insert: ask again.
  }

  const lockedVault = params.vault && VAULT_NAME_RE.test(params.vault) ? params.vault : null;
  const needsVaultPick = hasUnnamedVault && !lockedVault;
  const csrf = ensureCsrfToken(req);
  const extra: Record<string, string> = csrf.setCookie ? { "set-cookie": csrf.setCookie } : {};
  // The session is already proven live (findActiveSession JOINs users WHERE
  // suspended_at IS NULL AND deleted_at IS NULL), so the user row always
  // resolves here — `?? ""` is defensive only, matching the codebase's
  // convention elsewhere.
  const consentUser = await getUserById(db, session.userId);
  // Only the unnamed-verb pick branch needs the owner's vault list (the dropdown
  // that replaced the free-text input); every other branch skips the extra read.
  const ownedVaults = needsVaultPick ? (await listActiveVaultsForOwner(db, session.userId)).map((v) => v.name) : [];
  // hub#689 port — the owner-elected read/write/admin selector. Offered only on
  // the unnamed-verb pick branch when the owner has at least one pickable
  // (owned) vault AND the client requested an upgradeable unnamed
  // `vault:read`/`vault:write` verb. Ownership === admin authority in the cloud,
  // so every pickable vault is one the owner holds admin on (the hub's render
  // precondition). An already-admin unnamed request (`vault:admin`) yields an
  // empty upgradeable set → no selector (it is already the top level).
  const upgradeableVerbs = unnamedVaultVerbs(requestedScopes).filter((v) => v === "read" || v === "write");
  const askedAdmin = requestedScopes.some(isVaultAdminScope);
  // When the selector is drawn it is the one admin control (T-476): its admin choice is the person's, and an admin the
  // app asked for is withheld unless they choose it there. Otherwise an asked-for admin is the unticked box.
  const verbSelector =
    needsVaultPick && ownedVaults.length > 0 && upgradeableVerbs.length > 0 ? { requestedVerbs: upgradeableVerbs, askedAdmin } : null;
  // Say before Allow what this replaces of the same app's earlier connection:
  // exactly, when the vault is already named; conditionally, when it is
  // picked below (Codex r2 on #383). An account-wide earlier connection is
  // never replaced by a single-vault pick, so it is not mentioned there.
  let replaces: ReplacesNote | null = null;
  if (needsVaultPick) {
    const earlier = await earlierSameAppReach(db, session.userId, client);
    if (earlier.vaults.length > 0) replaces = { kind: "if-chosen", vaults: earlier.vaults, accountWide: false, account: false };
  } else {
    // A `vault=` hint names the vault the unnamed verbs narrow to at submit.
    const effective = lockedVault && hasUnnamedVault ? narrowVaultScopes(requestedScopes, lockedVault) : requestedScopes;
    const superseded = await findSupersededConnections(db, session.userId, client, effective);
    const vaults = [...new Set(superseded.flatMap((x) => (x.vaults === "all" ? [] : x.vaults)))].sort();
    if (superseded.length > 0) replaces = { kind: "exact", vaults: vaults.length > 0 ? vaults : ["every vault"] };
  }
  // The same client_id already holds a grant: say Allow changes that connection (T-592 F6).
  const alreadyConnected = grantReachesVaults((await findGrant(db, session.userId, client.clientId))?.scopes ?? []);
  return htmlResponse(
    renderConsent({
      params,
      csrfToken: csrf.token,
      clientName: client.clientName ?? client.clientId,
      scopeDescriptions: describeScopes(requestedScopes),
      lockedVault,
      needsVaultPick,
      ownedVaults,
      verbSelector,
      accountVaults: null,
      // Admin the app asked for is a box the person ticks, never a line Allow grants (T-476).
      adminChoice: askedAdmin && verbSelector === null,
      alreadyConnected,
      replaces,
      // The "issued by <host>" trust line — the DOOR the user came through (the
      // bound request/resource origin, e.g. my.parachute.computer for a my./mcp
      // connect), else the issuer. Bound-gated in consentIssuedByHost, so never
      // an arbitrary host; DISPLAY ONLY — iss/aud/JWKS unchanged (#42 + the
      // my.-origin consent-face fix).
      issuerHost: consentIssuedByHost(req, params.resource, deps),
      // Auth redesign §3 move 1: "Signed in as {email} · Not you?" — the
      // ceremony now names the account approving the grant. `notYouNext`
      // reconstructs THIS exact pending authorize URL, so a "Not you?"
      // logout lands back here (no session → the login page, params intact)
      // and the connector request resumes without any new machinery.
      email: consentUser?.email ?? "",
      notYouNext: authorizeResumePath(params),
      unverified,
    }),
    200,
    extra,
  );
}

function renderLoginPage(req: Request, params: AuthorizeParams, error?: string, clientName?: string | null): Response {
  const csrf = ensureCsrfToken(req);
  const extra: Record<string, string> = csrf.setCookie ? { "set-cookie": csrf.setCookie } : {};
  // Errors on this page today only come from the password submit path, so an
  // error render opens the password disclosure (magic-send errors re-render via
  // auth-handlers.ts with showPassword: false).
  return htmlResponse(renderLogin({ params, csrfToken: csrf.token, error, showPassword: Boolean(error), clientName }), 200, extra);
}

/**
 * The origin where a person's sign-in session lives, when that is NOT the
 * issuer origin — `APP_ORIGIN` (my.parachute.computer in production), but only
 * when it is a DIFFERENT origin from the issuer AND a bound origin of this same
 * worker (so the consent POST from there passes the same-origin gate, and we
 * never send anyone to a host this worker doesn't serve — e.g. the legacy
 * Notes PWA default when APP_ORIGIN is unset). Null when the issuer IS the
 * home origin (staging: single-origin), so the authorize flow runs in place.
 */
export function authorizeHomeOrigin(deps: OAuthDeps): string | null {
  const home = deps.appOrigin.replace(/\/$/, "");
  if (home === deps.issuer) return null;
  return resolveBoundOrigins(deps).includes(home) ? home : null;
}

/**
 * ONE-PASS CONNECT (T-318). The OAuth issuer is `cloud.parachute.computer`
 * (every registered connector, the AS metadata, `iss`, JWKS — fixed forever),
 * but people sign in on `my.parachute.computer`. Both are Custom Domains of
 * THIS worker, yet the session cookie is host-only, so an authorize request
 * rendered on cloud. saw no session and asked for a SECOND email sign-in in the
 * middle of connecting Claude.
 *
 * So a browser GET of `/oauth/authorize` on the ISSUER host is sent (302, path +
 * query byte-identical) to the same path on the home origin, where the session
 * lives. Sign-in (only if truly signed out) and consent then run there; the
 * consent POST is same-origin on my. (a bound origin); the auth code lands in
 * the shared D1; the client's redirect carries the same `code` + `state`; and
 * the token exchange stays at `cloud./oauth/token`. Nothing a client can
 * observe about the issuer changes — only where the human pages render.
 *
 * Scope: GET only. A POST to cloud./oauth/authorize (a login/consent form that
 * was rendered on cloud. before this deploy) is still served in place — a 302
 * would turn it into a GET and drop the body. Requests on any other host (my.,
 * app., workers.dev) are served in place.
 *
 * `enabled` is the caller's production gate (index.ts): the cloud./my. split
 * exists only in production, while the handler-integration suite drives the
 * authorize pages on the ISSUER host under the committed production [vars]
 * with ENVIRONMENT="test" — the same gate `cloudFrontDoorRedirect` uses.
 * Staging is single-origin (APP_ORIGIN == ISSUER), so it is a no-op there
 * regardless.
 */
export function authorizeHomeRedirect(req: Request, deps: OAuthDeps, enabled: boolean): Response | null {
  if (!enabled) return null;
  const home = authorizeHomeOrigin(deps);
  if (!home) return null;
  const url = new URL(req.url);
  if (url.origin !== deps.issuer) return null;
  return redirectResponse(`${home}${url.pathname}${url.search}`, { "cache-control": "no-store" });
}

export async function handleAuthorizeGet(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const parsed = paramsFromQuery(new URL(req.url));
  if ("error" in parsed) return htmlError("Invalid authorization request", parsed.error, 400);
  return authorizeCore(db, req, parsed, deps);
}

/**
 * Chrome enforces `form-action 'self'` against a form POST's ULTIMATE
 * redirect destination, not just the form's action (oauth-shared.ts —
 * {@link isCrossOrigin}, ui.ts `renderRedirectBridge`). Every response this
 * endpoint can produce for a POST funnels through here: the consent
 * approve/deny/error redirects (all target the CLIENT's redirect_uri —
 * cross-origin by definition) and, via `handleLoginSubmit`'s downstream
 * `authorizeCore` call, the rarer skip-consent-on-login case (a prior grant
 * already covers this client, so login lands straight on the code redirect
 * instead of the consent page). A same-origin response (the rendered login/
 * consent HTML, or `/login/2fa`) passes through unchanged — only a 30x whose
 * Location is cross-origin gets bridged. The GET path (`handleAuthorizeGet`)
 * never routes through here and keeps its direct redirects (proven safe —
 * GET-triggered navigations are unconstrained by `form-action`).
 *
 * This is also THE post-consent contract fix (auth redesign §5, task #34):
 * when actually bridging, the client's display name (already resolved for
 * the consent render) rides into `renderRedirectBridge` so the page names
 * who you're being returned to and carries the 3-second watchdog instead of
 * a bare "Redirecting…" spinner — the exact dead end a connector client can
 * leave a disposable tab in after its own server already exchanged the code.
 * The lookup only runs when actually bridging (cross-origin 3xx) — the
 * common case (a same-origin render, or an error) never pays for it.
 */
/** @cloudflare/workers-types doesn't type getSetCookie(), but workerd supports it (the test/*.ts convention — auth.test.ts, console.test.ts, account-session.test.ts). */
function getSetCookies(headers: Headers): string[] {
  return (headers as unknown as { getSetCookie(): string[] }).getSetCookie();
}

async function bridgeIfCrossOrigin(res: Response, issuer: string, db: D1Database, clientId: string): Promise<Response> {
  if (res.status < 300 || res.status >= 400) return res;
  const location = res.headers.get("location");
  if (!location || !isCrossOrigin(location, issuer)) return res;
  const client = clientId ? await getClient(db, clientId) : null;
  // `handleLoginSubmit` can layer a fresh session `set-cookie` onto a response
  // that turns out to need bridging (the skip-consent-on-login case) —
  // htmlResponse builds an entirely NEW Response, so any cookie must be
  // carried over explicitly or the mint is silently dropped. `getSetCookie()`
  // (not `.get()`, which comma-JOINS multiple Set-Cookie values — invalid for
  // cookies, whose own values can legitimately contain commas, e.g. an
  // `Expires=Wed, 21 Oct...` attribute) + `.append()` preserves each as its
  // own header line, correct for 0, 1, or N cookies.
  const target = new URL(location, issuer);
  // A Deny, or a request that couldn't be completed, goes back with `error=` (RFC 6749 §4.1.2.1): the page must not say
  // "You're connected" then (T-799). Decided by the code that built the redirect; a redirect without its tag (none
  // today) falls back to the URL's `error=`, so a missing tag never turns a refusal into "connected".
  const tag = oauthRedirectTag(res);
  const error = tag === undefined ? target.searchParams.get("error") : tag;
  const outcome = error === null ? "connected" : error === "access_denied" ? "denied" : "failed";
  const bridged = htmlResponse(
    renderRedirectBridge(target.toString(), { clientName: client?.clientName ?? undefined, outcome }),
    200,
  );
  for (const cookie of getSetCookies(res.headers)) bridged.headers.append("set-cookie", cookie);
  return bridged;
}

export async function handleAuthorizePost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const form = await req.formData();
  const action = String(form.get("__action") ?? "");
  const res =
    action === "login"
      ? await handleLoginSubmit(db, req, form, deps)
      : action === "consent"
        ? await handleConsentSubmit(db, req, form, deps)
        : htmlError("Invalid request", "unknown form action", 400);
  return bridgeIfCrossOrigin(res, deps.issuer, db, String(form.get("client_id") ?? ""));
}

async function handleLoginSubmit(db: D1Database, req: Request, form: FormData, deps: OAuthDeps): Promise<Response> {
  const params = paramsFromForm(form);
  if ("error" in params) return htmlError("Invalid authorization request", params.error, 400);
  if (!verifyCsrfToken(req, form)) return htmlError("Invalid request", "CSRF token mismatch.", 403);
  if (!isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return htmlError("Invalid request", "Cross-origin sign-in rejected.", 403);
  }
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");
  const now = deps.now?.() ?? new Date();
  // Keep naming the connecting app on an error re-render.
  const clientName = (await getClient(db, params.clientId))?.clientName ?? null;
  // Same brute-force fence as the console /login (this is the other public
  // login-submit path): reserve the guess atomically BEFORE the expensive
  // password verify; refused when locked or the limiter is down (T-419).
  const key = loginKey(clientIp(req), email);
  if ((await attemptLogin(deps.rateLimiter, key, now)).locked) {
    return renderLoginPage(req, params, "Too many attempts. Please wait a few minutes and try again.", clientName);
  }
  const user = email ? await getUserByEmail(db, email) : null;
  // SUSPENDED or DELETED accounts get the same wrong-password message here
  // too (this is the other public login-submit path) — never a session,
  // never an oracle.
  if (!user || !(await verifyPassword(user, password)) || user.suspendedAt || user.deletedAt) {
    return renderLoginPage(req, params, "Incorrect email or password.", clientName);
  }
  await clearLoginFailures(deps.rateLimiter, key);
  // Transparent KDF upgrade: a verified-correct password stored under the
  // legacy sha256 verifier is re-hashed to the current format (users.ts, #28).
  // Conditional on the verifier just matched (see console.ts handleLoginPost).
  const passwordHash = needsRehash(user)
    ? await rehashPasswordIfUnchanged(db, user.id, user.passwordHash, password)
    : user.passwordHash;

  // 2FA gate: a password login here must NOT bypass an enrolled second factor.
  // Stash a pending login whose `next` resumes THIS authorize request (with the
  // session the /login/2fa handler mints), and send the user to the code prompt.
  if (await isTotpEnrolled(db, user.id)) {
    const token = await createPendingLogin(db, user.id, authorizeResumePath(params), now);
    return redirectResponse("/login/2fa", { "set-cookie": buildPendingLoginCookie(token) });
  }

  // Only if the row still holds the verifier just matched: a legacy-account
  // claim that landed during the check leaves this sign-in nothing.
  const session = await createSessionIfProofHolds(db, user.id, { passwordHash }, now);
  if (!session) return renderLoginPage(req, params, "Incorrect email or password.", clientName);
  // Re-enter the flow WITH the session cookie; attach it to the response.
  // With the browser's own Fetch Metadata, so a script's sign-in post is held to the same rule as its GET (T-576).
  const carrier = new Request(`${deps.issuer}/oauth/authorize`, {
    headers: {
      cookie: `${SESSION_COOKIE}=${session.id}`,
      ...Object.fromEntries(["sec-fetch-mode", "sec-fetch-dest"].flatMap((h) => (req.headers.has(h) ? [[h, req.headers.get(h)!]] : []))),
    },
  });
  const res = await authorizeCore(db, carrier, params, deps);
  const headers = new Headers(res.headers);
  headers.append("set-cookie", buildSessionCookie(session.id));
  return carryOauthRedirect(res, new Response(res.body, { status: res.status, headers }));
}

/**
 * Reconstruct the pending GET /oauth/authorize request from parsed params, as
 * an ORIGIN-RELATIVE path (`/oauth/authorize?…`) — the resume handle for flows
 * that leave this page and come back with a session: the post-2FA `next`
 * (pending_logins), the magic-link / sign-in-code `next` (magic_links,
 * migration 0017 — auth-handlers.ts stores it server-side at send time), and
 * the consent page's "Not you?" logout `next`.
 *
 * Relative on purpose (T-318 one-pass connect): the authorize pages now render
 * on the home origin (my.) while the issuer is cloud. A resume target pinned
 * to the issuer would (a) land on a host where the just-minted session cookie
 * doesn't exist, and (b) turn every form POST that ends in it (/auth/code,
 * /login/2fa, /logout) into a cross-origin 302, which Chrome's
 * `form-action 'self'` silently blocks. Relative resumes on whichever origin
 * the person signed in on — the one where their session now lives.
 * `safeNext` accepts a relative path, so no new trust is introduced.
 */
export function authorizeResumePath(params: AuthorizeParams): string {
  const q = new URLSearchParams();
  q.set("client_id", params.clientId);
  q.set("redirect_uri", params.redirectUri);
  q.set("response_type", params.responseType);
  q.set("scope", params.scope);
  q.set("code_challenge", params.codeChallenge);
  q.set("code_challenge_method", params.codeChallengeMethod);
  if (params.state !== null) q.set("state", params.state);
  if (params.resource !== null) q.set("resource", params.resource);
  if (params.vault !== null) q.set("vault", params.vault);
  return `/oauth/authorize?${q.toString()}`;
}

async function handleConsentSubmit(db: D1Database, req: Request, form: FormData, deps: OAuthDeps): Promise<Response> {
  const params = paramsFromForm(form);
  if ("error" in params) return htmlError("Invalid authorization request", params.error, 400);
  if (!verifyCsrfToken(req, form)) return htmlError("Invalid request", "CSRF token mismatch.", 403);
  if (!isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return htmlError("Invalid request", "Cross-origin consent submission rejected.", 403);
  }
  // Allow is a person's click on this page: a form post, which a browser sends as `navigate` + `document`. A script's
  // fetch() of it (XSS on a Parachute page that read the page's CSRF token) is refused (T-576), for every app.
  if (documentNavigation(req) === "other") {
    return htmlError("Open this page in your browser", "Allow is answered from the page, not from a script.", 403);
  }
  const sessionId = parseSessionCookie(req.headers.get("cookie"));
  let session = sessionId ? await findActiveSession(db, sessionId, deps.now?.() ?? new Date()) : null;
  // A single-owner door's guest has no browser session (door-gate.ts); if one existed, it approves nothing here.
  if (session && (await isGuestSession(db, deps, session.userId))) session = null;
  if (!session) {
    return htmlError(
      "Signed out",
      "You were signed out before allowing the connection. Sign in, then go back to your AI app and connect again.",
      401,
      { href: "/login", label: "Sign in" },
    );
  }
  const client = await getClient(db, params.clientId);
  if (!client) return htmlError("Unknown application", "The client is not registered.", 400);
  try {
    requireRegisteredRedirectUri(client, params.redirectUri);
    // The reserved web client returns only to a page that is first party now (T-576; clients.ts isOwnWebReturn).
    if (isOwnWebClient(client) && !isOwnWebReturn(params.redirectUri, resolveBoundOrigins(deps))) throw new Error("retired return");
  } catch {
    return htmlError("Redirect mismatch", "The redirect_uri does not match any URI registered for this app.", 400);
  }

  if (String(form.get("decision") ?? "") !== "approve") {
    return oauthErrorRedirect(params.redirectUri, "access_denied", "user denied the request", params.state);
  }
  // Nothing below is written for an app that is paused or a request no code is issued for. The page approves a new app
  // before it is drawn, so one that isn't approved here was stopped since (or never had its page opened).
  if (client.status !== "approved") return appPaused();
  const unsupported = refuseUnsupportedRequest(params);
  if (unsupported) return unsupported;
  // The Allow page's replace box (ui.ts replacesBox): ticked by default; absent or unticked replaces nothing.
  const replaceEarlier = form.get("replace_earlier") !== null;

  const boundVault = resolveResourceVault(params.resource, {
    boundOrigins: resolveBoundOrigins(deps),
    vaultBaseDomain: deps.vaultBaseDomain,
    vaultOrigin: deps.vaultOrigin,
  });
  if (boundVault) {
    params.scope = narrowResourceVaultScopes(params.scope.split(" ").filter((s) => s.length > 0), boundVault).join(" ");
  }
  applyDefaultScope(params, boundVault, client, deps);

  let scopes = params.scope.split(" ").filter((s) => s.length > 0);
  const blocked = findNonRequestableScopes(scopes);
  if (blocked.length > 0) {
    return oauthErrorRedirect(
      params.redirectUri,
      "invalid_scope",
      `requested scopes are not available via the public authorization endpoint: ${blocked.join(", ")}`,
      params.state,
    );
  }

  // Account-vaults (MCP Phase 2 PR3) — the COMPOSED consent surface. The screen
  // is the SOLE author of the composed scopes (they are non-requestable); this
  // submit COMPOSES the grant from the form and EMITS the composed forms PR2
  // enforces. Every input is UNTRUSTED and RE-VALIDATED server-side, fail-closed:
  //   - the account id is ALWAYS `session.userId` — never a form value — so a
  //     forged/foreign id can never key a scope to another account;
  //   - the access verb is whitelisted to {read, write} ONLY — anything else,
  //     INCLUDING "admin" (the ceiling), is a 400 (belt-and-suspenders: the
  //     door-contract builders also throw on a bad slot, but we reject explicitly);
  //   - every named vault (specific mode) is re-checked against OWNERSHIP.
  // NEW consents emit composed forms; legacy grants + refresh rows keep their
  // frozen legacy semantics (PR2 handles both). recordGrant family-replaces the
  // whole vault family (legacy + composed) so a re-consent replaces, never widens.
  const accountVaultsScopes = accountVaultsRequestScopes(scopes);
  if (accountVaultsScopes.length > 0) {
    const refused = denyMixedOrForeignAccountVaults(accountVaultsScopes, scopes, session.userId, params);
    if (refused) return refused;

    // Single-vault simplified consent (T-799): names the one vault (`single_vault`), offers `access_verb`
    // (read | write only, never admin), `vault_create` (optional checkbox), and `include_future_vaults`
    // (optional checkbox, unchecked by default → strictly that one vault; checked → wildcard).
    // Re-verifies ownership against active vaults server-side; refuses ambiguous mixed forms fail-closed.
    if (form.has("single_vault")) {
      const hasMultiFields =
        form.has("account_vault_levels") ||
        form.has("vault_mode") ||
        form.has("vault_include") ||
        [...form.keys()].some((k) => k.startsWith(VAULT_LEVEL_FIELD));
      if (hasMultiFields) {
        return htmlError("Invalid request", "Ambiguous vault selection.", 400);
      }
      const singleVaultValues = form.getAll("single_vault");
      const singleVault =
        singleVaultValues.length === 1 && typeof singleVaultValues[0] === "string" ? singleVaultValues[0] : "";
      if (!singleVault) {
        return htmlError("Invalid request", "Choose a valid vault.", 400);
      }
      const verbValues = form.getAll("access_verb");
      const verb = verbValues.length === 1 && typeof verbValues[0] === "string" ? verbValues[0] : "";
      if (verb !== "read" && verb !== "write") {
        return htmlError("Invalid request", "Choose a valid access level (read or read & write).", 400);
      }
      const includeFutureValues = form.getAll("include_future_vaults");
      if (includeFutureValues.length > 1 || (includeFutureValues.length === 1 && includeFutureValues[0] !== "1")) {
        return htmlError("Invalid request", "Invalid future-vaults option.", 400);
      }
      const includeFuture = includeFutureValues.length === 1;
      const owned = (await listActiveVaultsForOwner(db, session.userId)).map((v) => v.name);
      if (!new Set(owned).has(singleVault)) {
        return oauthErrorRedirect(
          params.redirectUri,
          "invalid_scope",
          `you do not own the vault: ${singleVault}`,
          params.state,
        );
      }
      const composedScopes: string[] = [
        includeFuture
          ? composedWildcardVaultsScope(session.userId, verb)
          : composedVaultScope(session.userId, singleVault, verb),
      ];
      if (form.get("vault_create") !== null) {
        composedScopes.push(composedVaultCreateScope(session.userId));
      }
      return recordGrantAndRedirect(db, params, composedScopes, session.userId, client, session.id, deps, replaceEarlier);
    }

    // Per-vault levels (0.9.1 "one multi-vault door"): each vault at none, read or write, chosen on this page.
    // Taken when the form says so (`account_vault_levels=1`) and the person did not pick "Any vault".
    const postedVerb = form.get("access_verb");
    if (postedVerb !== null && postedVerb !== "read" && postedVerb !== "write") {
      return htmlError("Invalid request", "Choose a valid access level (read or read & write).", 400);
    }
    // "Any vault" with a vault's level changed from the page's default (read): the person set levels per vault but
    // left the mode on every vault, so neither reading is safe to guess (review r2). Ask again; no code.
    if (form.get("account_vault_levels") === "1" && String(form.get("vault_mode") ?? "") === "wildcard") {
      const changed = [...form.keys()].some((k) => k.startsWith(VAULT_LEVEL_FIELD) && form.getAll(k).some((v) => v !== "read"));
      if (changed) {
        return htmlError("Choose how to connect", "You set a level for each vault but left “Any vault” picked. Go back and pick “Only the vaults you choose” to use those levels, or set them all back to Read.", 400);
      }
    }
    if (form.get("account_vault_levels") === "1" && String(form.get("vault_mode") ?? "") !== "wildcard") {
      // The page's "Read only" radio caps every vault at read (review r1: a person who picked it must never grant
      // write through a select left at a higher level). A form without the radio (the door contract's) is uncapped.
      const cap = postedVerb === "read" ? "read" : "write";
      const chosen = await perVaultConsentScopes(db, form, session.userId, params, cap);
      if (chosen instanceof Response) return chosen;
      if (form.get("vault_create") !== null) chosen.push(composedVaultCreateScope(session.userId));
      return recordGrantAndRedirect(db, params, chosen, session.userId, client, session.id, deps, replaceEarlier);
    }

    // Access level — fail-closed verb whitelist. NEVER admin, never anything else.
    const verb = String(form.get("access_verb") ?? "");
    if (verb !== "read" && verb !== "write") {
      return htmlError("Invalid request", "Choose a valid access level (read or read & write).", 400);
    }

    const owned = (await listActiveVaultsForOwner(db, session.userId)).map((v) => v.name);
    const ownedSet = new Set(owned);
    const composedScopes: string[] = [];

    // Vault set — the MODE radio decides, not the box count. "specific" with every
    // box checked emits the fixed 5-part set, NOT the wildcard.
    const mode = String(form.get("vault_mode") ?? "");
    if (mode === "specific") {
      const included = [
        ...new Set(form.getAll("vault_include").filter((v): v is string => typeof v === "string")),
      ];
      if (included.length === 0) {
        return htmlError("Vault required", "Select at least one vault, or choose “Any vault.”", 400);
      }
      const unowned = included.filter((v) => !ownedSet.has(v));
      if (unowned.length > 0) {
        return oauthErrorRedirect(
          params.redirectUri,
          "invalid_scope",
          `you do not own ${unowned.length > 1 ? "these vaults" : "the vault"}: ${unowned.join(", ")}`,
          params.state,
        );
      }
      for (const v of included) composedScopes.push(composedVaultScope(session.userId, v, verb));
    } else if (mode === "wildcard") {
      composedScopes.push(composedWildcardVaultsScope(session.userId, verb));
    } else {
      return htmlError("Invalid request", "Choose which vaults to include.", 400);
    }

    // Create new vaults — a checkbox, checked by default unless the person owns no vault and their AI may only read
    // the vaults shared with them (ui.ts renderAccountVaultsBlock); present ⇒ grant it.
    if (form.get("vault_create") !== null) {
      composedScopes.push(composedVaultCreateScope(session.userId));
    }

    return recordGrantAndRedirect(db, params, composedScopes, session.userId, client, session.id, deps, replaceEarlier);
  }

  // Admin is granted only when its box was ticked (T-476 claudereal: an AI connector asks for every scope it can, and
  // Allow gave it the vault's admin). The page says it drew the box (`admin_choice_shown`); a form without it (a
  // script, an older page) keeps the old meaning, as the box's `granted_scope_present` does. The level selector's own
  // admin choice (`verb_select=admin`) is applied after this, so electing it there still grants it.
  if (form.get("admin_choice_shown") === "1" && form.get("grant_admin") === null) {
    scopes = scopes.filter((s) => !isVaultAdminScope(s));
    if (scopes.length === 0) {
      // The person clicked Allow: the bridge must not tell them they denied it (any tag but access_denied reads "failed").
      const res = oauthErrorRedirect(params.redirectUri, "access_denied", "No permissions were granted: admin was not ticked.", params.state);
      return tagOauthRedirect(res, "nothing_granted");
    }
  }

  // Narrow unnamed vault verbs to the picked vault (form pick or `vault=` hint).
  if (unnamedVaultVerbs(scopes).length > 0) {
    const picked = String(form.get("vault_pick") ?? "") || (params.vault ?? "");
    if (!picked || !VAULT_NAME_RE.test(picked)) {
      return htmlError(
        "Make a vault first",
        "A connection needs a vault to read and write. Make one, then go back to your AI app and connect again.",
        400,
        { href: "/console", label: "Make your first vault" },
      );
    }
    // hub#689 port — owner-elected verb widening. `verb_select` is an UNTRUSTED
    // hint from the consent radio; re-level the unnamed read/write verb(s) to the
    // elected level ONLY after re-deriving, server-side, that this user OWNS the
    // picked vault (ownership === admin authority in the cloud). The ownership
    // gate below (`denyUnownedVaults`) and the token-mint re-check remain the
    // backstops, so a forged `verb_select=admin` on an unowned vault is refused
    // regardless. Absent/invalid `verb_select` ⇒ scopes untouched (byte-identical
    // to the pre-selector behavior).
    const electedVerb = String(form.get("verb_select") ?? "").trim();
    if (
      (electedVerb === "read" || electedVerb === "write" || electedVerb === "admin") &&
      (await userOwnsVault(db, session.userId, picked))
    ) {
      // The selector is the one admin control when drawn (T-476): an admin the app asked for counts only if the person
      // chose "Full admin" there, which the widening below puts back.
      // Every admin scope, named ones too (`vault:read vault:<name>:admin` draws the selector and no box).
      scopes = widenUnnamedVaultVerb(scopes.filter((s) => !isVaultAdminScope(s)), electedVerb);
    }
    scopes = narrowVaultScopes(scopes, picked);
  }

  // Ownership gate — now that any pick is resolved, every named vault must be
  // owned before we record consent or issue a code.
  const ownershipDenied = await denyUnownedVaults(db, session.userId, scopes, params, client, deps);
  if (ownershipDenied) return ownershipDenied;

  return recordGrantAndRedirect(db, params, scopes, session.userId, client, session.id, deps, replaceEarlier);
}
