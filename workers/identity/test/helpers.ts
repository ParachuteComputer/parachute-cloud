/**
 * Conformance-corpus helpers: deps, PKCE, request builders, and the
 * mint/rotate/inspect primitives the token + rotation tests share. Everything
 * runs against the real D1 (`env.DB`) inside workerd.
 */
import { env } from "cloudflare:test";
import { expect } from "vitest";
import { randomBase64url, sha256Base64url, sha256Hex } from "../src/crypto.ts";
import { ensureWebClient, registerClient } from "../src/clients.ts";
import { issueAuthCode } from "../src/auth-codes.ts";
import { createUser } from "../src/users.ts";
import { namedVaultsInScopes } from "../src/vaults.ts";
import { SESSION_COOKIE, createSession } from "../src/sessions.ts";
import { handleToken } from "../src/oauth-token.ts";
import type { OAuthDeps } from "../src/oauth-shared.ts";
import { billingMode } from "../src/billing-config.ts";

export const ISSUER = env.ISSUER;
/**
 * The canonical HUMAN origin (my.parachute.computer — VAULT_PUBLIC_ORIGIN in the
 * committed prod [vars]). my.-canonical Phase 1: in PRODUCTION the legacy cloud.
 * console front door 301/302s the human GET ceremony pages (/login, /console, /)
 * to here, so a test that RENDERS those pages under a PRODUCTION-shaped env must
 * drive them on THIS serving origin (my. is never CONSOLE_REDIRECT_HOST, so it
 * serves them in EVERY env). The redirect itself is pinned in
 * canonical-redirect.test.ts.
 */
export const CANONICAL_ORIGIN = (env.VAULT_PUBLIC_ORIGIN ?? env.ISSUER).replace(/\/$/, "");
export const VAULT_BASE = env.VAULT_BASE_DOMAIN;
export const REDIRECT_URI = "https://app.example/cb";
export const CSRF = "test-csrf-token";

export function db(): D1Database {
  return env.DB;
}

export function deps(now?: () => Date): OAuthDeps {
  return {
    issuer: ISSUER,
    vaultBaseDomain: VAULT_BASE,
    // APP_ORIGIN unset in the test env ⇒ the graceful default (the legacy Notes
    // PWA), mirroring resolveAppOrigin. The APP_ORIGIN-set path is exercised by
    // passing a widened env to app.fetch (see the deep-link tests).
    appOrigin: "https://notes.parachute.computer",
    boundOrigins: () => [ISSUER],
    now,
    rateLimiter: env.RATE_LIMITER,
    // The money switch, from the project's BILLING_MODE binding (vitest.config.ts)
    // — so hand-built deps agree with depsForEnv in the same project.
    billingMode: billingMode(env),
  };
}

export async function makePkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomBase64url(32);
  const challenge = await sha256Base64url(verifier);
  return { verifier, challenge };
}

export function form(fields: Record<string, string>): URLSearchParams {
  return new URLSearchParams(fields);
}

export function tokenReq(fields: Record<string, string>): Request {
  return new Request(`${ISSUER}/oauth/token`, {
    method: "POST",
    body: form(fields),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
}

export function revokeReq(fields: Record<string, string>): Request {
  return new Request(`${ISSUER}/oauth/revoke`, {
    method: "POST",
    body: form(fields),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
}

/**
 * The Fetch Metadata a browser sends on a page it opens itself (a typed address, a link, a redirect, a form): what the
 * authorize page reads before Parachute's own web app is let in without a page (oauth-authorize.ts documentNavigation).
 */
export const NAVIGATION: Record<string, string> = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

/**
 * GET /oauth/authorize with query params + an optional session cookie, as a browser's page load
 * ({@link NAVIGATION}); pass `fetchMeta` to send other Fetch Metadata, or `{}` for none.
 */
export function authorizeGetReq(query: Record<string, string>, sessionId?: string, fetchMeta: Record<string, string> = NAVIGATION): Request {
  const url = new URL(`${ISSUER}/oauth/authorize`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers: Record<string, string> = { ...fetchMeta };
  if (sessionId) headers.cookie = `${SESSION_COOKIE}=${sessionId}`;
  return new Request(url.toString(), { headers });
}

/** POST /oauth/authorize consent (approve/deny), same-origin + CSRF + session. */
export function consentReq(
  fields: Record<string, string>,
  opts: { sessionId: string; decision?: string },
): Request {
  const body = form({
    __action: "consent",
    __csrf: CSRF,
    decision: opts.decision ?? "approve",
    ...fields,
  });
  return new Request(`${ISSUER}/oauth/authorize`, {
    method: "POST",
    body,
    headers: {
      ...NAVIGATION,
      "content-type": "application/x-www-form-urlencoded",
      origin: ISSUER,
      cookie: `${SESSION_COOKIE}=${opts.sessionId}; parachute_id_csrf=${CSRF}`,
    },
  });
}

/** POST /oauth/authorize login submit. */
export function loginReq(fields: Record<string, string>, opts: { email: string; password: string } ): Request {
  const body = form({ __action: "login", __csrf: CSRF, email: opts.email, password: opts.password, ...fields });
  return new Request(`${ISSUER}/oauth/authorize`, {
    method: "POST",
    body,
    headers: {
      ...NAVIGATION,
      "content-type": "application/x-www-form-urlencoded",
      origin: ISSUER,
      cookie: `parachute_id_csrf=${CSRF}`,
    },
  });
}

export function registerReq(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ISSUER}/oauth/register`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });
}

export async function seedUser(email = "owner@example.com", password = "correct horse"): Promise<{ id: string }> {
  // Signs up under the project's money switch, exactly like the real signup
  // paths. VERIFIED, like every account the real sign-up paths make since
  // T-318 night (both create the row only once the address is proven). An
  // unverified password row is the legacy pre-fix shape; signup-verify.test.ts
  // builds that one explicitly.
  const user = await createUser(env.DB, email, password, new Date(), { billingMode: billingMode(env), emailVerified: true });
  return { id: user.id };
}

/**
 * The whole password sign-up as a browser does it: POST /signup (which only
 * emails a link now), then open that link in the SAME browser (the
 * `parachute_id_signup` binding cookie rides along, so the chosen password is
 * kept). The link comes from the dev echo header the test env turns on.
 * Returns the verify response: 302 → /console with the session cookie.
 */
export async function passwordSignup(
  fetcher: { fetch(req: Request, env: never): Response | Promise<Response> },
  email: string,
  password: string,
  opts: { env?: unknown; ip?: string } = {},
): Promise<Response> {
  const e = (opts.env ?? env) as never;
  const res = await fetcher.fetch(
    new Request(`${ISSUER}/signup`, {
      method: "POST",
      body: new URLSearchParams({ __csrf: CSRF, email, password }),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ISSUER,
        cookie: `parachute_id_csrf=${CSRF}`,
        ...(opts.ip ? { "cf-connecting-ip": opts.ip } : {}),
      },
    }),
    e,
  );
  const link = res.headers.get("x-parachute-dev-magic-link");
  if (!link) throw new Error(`passwordSignup: no link for ${email} (status ${res.status})`);
  const binding = (res.headers as unknown as { getSetCookie(): string[] })
    .getSetCookie()
    .map((c) => /^parachute_id_signup=([^;]*)/.exec(c)?.[1])
    .find(Boolean);
  return fetcher.fetch(new Request(link, { headers: { cookie: `parachute_id_signup=${binding}` } }), e);
}

/**
 * Grant `ownerUserId` ownership of vault `name` directly (bypassing the
 * slug/reserved validation in createVault — tests exercise arbitrary names).
 * Idempotent. Ownership is now a precondition for minting a `vault:<name>:*`
 * token, so the mint helpers + authorize tests seed it for the user.
 *
 * Also stamps a `vault_id` (mirroring what `createVault` itself does since
 * migration 0020) so tests exercising the id see the same shape a real
 * creation would — `crypto.randomUUID()` directly rather than importing the
 * app's `randomUUID` wrapper, to keep this file dependency-light.
 */
export async function seedVault(name: string, ownerUserId: string): Promise<void> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO vaults (name, owner_user_id, created_at, vault_id) VALUES (?, ?, ?, ?)",
  )
    .bind(name.toLowerCase(), ownerUserId, new Date().toISOString(), crypto.randomUUID())
    .run();
}

export async function seedApprovedClient(
  opts: { redirectUris?: string[]; confidential?: boolean; clientName?: string } = {},
): Promise<{ clientId: string; clientSecret: string | null }> {
  const reg = await registerClient(env.DB, {
    redirectUris: opts.redirectUris ?? [REDIRECT_URI],
    status: "approved",
    confidential: opts.confidential,
    clientName: opts.clientName,
  });
  return { clientId: reg.client.clientId, clientSecret: reg.clientSecret };
}

/**
 * Parachute's own web app: the reserved `parachute-web` client (clients.ts WEB_CLIENT_ID), holding `redirectUris`
 * (default: the issuer's own `/oauth/callback`). The only client that skips the consent page (T-576).
 */
export async function seedOwnWebClient(redirectUris: string[] = [`${ISSUER}/oauth/callback`]): Promise<{ clientId: string }> {
  const c = await ensureWebClient(env.DB, redirectUris);
  return { clientId: c.clientId };
}

export async function seedSession(userId: string): Promise<string> {
  const s = await createSession(env.DB, userId);
  return s.id;
}

export interface TokenPair {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
  services: Record<string, { url: string; version: string }>;
  /** app-client TokenResponse extension: present when scopes name exactly one vault. */
  vault?: string;
}

/**
 * Mint the initial access+refresh pair by issuing a code directly (bypassing the
 * consent UI) and redeeming it at /oauth/token — the token-endpoint conformance
 * path. `now` threads the deterministic clock through issuance + redemption.
 */
export async function mintInitialPair(
  clientId: string,
  userId: string,
  opts: { scope?: string; extra?: Record<string, string>; now?: () => Date } = {},
): Promise<TokenPair> {
  const scope = opts.scope ?? "vault:default:read";
  // Minting now requires the subject to own each named vault in the scope; a
  // legitimate mint implies ownership, so seed it for the user.
  for (const vname of namedVaultsInScopes(scope.split(" "))) await seedVault(vname, userId);
  const { verifier, challenge } = await makePkce();
  const code = await issueAuthCode(env.DB, {
    clientId,
    userId,
    redirectUri: REDIRECT_URI,
    scopes: scope.split(" "),
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    now: opts.now,
  });
  const res = await handleToken(
    env.DB,
    tokenReq({
      grant_type: "authorization_code",
      code: code.code,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      ...(opts.extra ?? {}),
    }),
    deps(opts.now),
  );
  if (res.status !== 200) throw new Error(`mintInitialPair: token endpoint returned ${res.status}`);
  return (await res.json()) as TokenPair;
}

export async function refreshAt(clientId: string, refreshToken: string, at: Date): Promise<Response> {
  return handleToken(
    env.DB,
    tokenReq({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
    deps(() => at),
  );
}

export async function familyIdFor(refreshPlaintext: string): Promise<string> {
  const hash = await sha256Hex(refreshPlaintext);
  const row = await env.DB.prepare("SELECT family_id FROM tokens WHERE refresh_token_hash = ?")
    .bind(hash)
    .first<{ family_id: string }>();
  if (!row) throw new Error("no token row for refresh plaintext");
  return row.family_id;
}

export async function liveRefreshCount(familyId: string): Promise<number> {
  const r = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM tokens WHERE family_id = ? AND revoked_at IS NULL AND refresh_token_hash IS NOT NULL",
  )
    .bind(familyId)
    .first<{ n: number }>();
  return r?.n ?? -1;
}

/** Decode a JWT payload without verifying (claims inspection in assertions). */
export function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1] ?? "";
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(b64)) as Record<string, unknown>;
}

/**
 * Extract the cross-origin redirect target from a rendered same-origin bridge
 * page (ui.ts `renderRedirectBridge` — the `form-action 'self'` fix: a
 * form-POST response that must end at a cross-origin URL renders this 200
 * HTML page instead of a direct 30x). Parses the JSON-encoded argument out of
 * the inline `location.replace(...)` call, which round-trips the exact URL
 * (including any `<`-escaping) back to a plain string. `null` when the
 * page isn't a bridge page.
 */
export function bridgeTarget(html: string): string | null {
  const m = html.match(/location\.replace\((.*)\);<\/script>/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!) as string;
  } catch {
    return null;
  }
}

/**
 * One way to refuse (T-476, the engine's mcp-refusal.ts): an account-door tools/call refusal is a normal result,
 * `isError: true`, with `structuredContent {error_type, message, ...fields}` and one text block that is that object as
 * JSON; never a JSON-RPC error. Asserts the whole shape and the type, and returns the refusal for the test's own checks.
 */
export function refused(body: any, error_type: string): Record<string, any> {
  expect(body?.error).toBeUndefined();
  expect(body?.result?.isError).toBe(true);
  const sc = body.result.structuredContent;
  expect(sc?.error_type).toBe(error_type);
  expect(typeof sc.message).toBe("string");
  expect(sc.message).not.toMatch(/^(MCP error|\[)/);
  expect(body.result.content).toHaveLength(1);
  expect(JSON.parse(body.result.content[0].text)).toEqual(sc);
  return sc;
}
