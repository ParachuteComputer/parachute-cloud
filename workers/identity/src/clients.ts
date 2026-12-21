/**
 * OAuth client registry (RFC 7591 DCR + the lookup side of authorize/token).
 * Port of the hub's `clients.ts` on D1.
 *
 * Public clients (PKCE-only): no secret, `client_secret_hash` NULL.
 * Confidential clients (`client_secret_post`): a random secret is minted, its
 * SHA-256 hex stored, the plaintext returned once.
 */
import { randomBase64url, randomUUID, sha256Hex, timingSafeEqualString } from "./crypto.ts";

export type ClientStatus = "pending" | "approved";

export interface OAuthClient {
  clientId: string;
  clientSecretHash: string | null;
  redirectUris: string[];
  scopes: string[];
  clientName: string | null;
  registeredAt: string;
  status: ClientStatus;
  sameHub: boolean;
}

interface Row {
  client_id: string;
  client_secret_hash: string | null;
  redirect_uris: string;
  scopes: string;
  client_name: string | null;
  registered_at: string;
  status: string;
  same_hub: number;
}

function rowToClient(r: Row): OAuthClient {
  return {
    clientId: r.client_id,
    clientSecretHash: r.client_secret_hash,
    redirectUris: JSON.parse(r.redirect_uris) as string[],
    scopes: r.scopes.split(" ").filter((s) => s.length > 0),
    clientName: r.client_name,
    registeredAt: r.registered_at,
    status: r.status === "approved" ? "approved" : "pending",
    sameHub: r.same_hub === 1,
  };
}

export class InvalidRedirectUriError extends Error {
  constructor(uri: string) {
    super(`redirect_uri "${uri}" is not registered for this client`);
    this.name = "InvalidRedirectUriError";
  }
}

export interface RegisterClientOpts {
  redirectUris: string[];
  scopes?: string[];
  clientName?: string;
  confidential?: boolean;
  clientId?: string;
  status?: ClientStatus;
  sameHub?: boolean;
  now?: () => Date;
}

export interface RegisteredClient {
  client: OAuthClient;
  /** Plaintext secret for confidential clients. NOT recoverable from the DB. */
  clientSecret: string | null;
}

export async function registerClient(db: D1Database, opts: RegisterClientOpts): Promise<RegisteredClient> {
  if (opts.redirectUris.length === 0) {
    throw new Error("registerClient: at least one redirect_uri is required");
  }
  for (const uri of opts.redirectUris) {
    if (!isValidRedirectUri(uri)) throw new Error(`registerClient: invalid redirect_uri "${uri}"`);
  }
  const clientId = opts.clientId ?? randomUUID();
  const clientSecret = opts.confidential ? randomBase64url(32) : null;
  const clientSecretHash = clientSecret ? await sha256Hex(clientSecret) : null;
  const registeredAt = (opts.now?.() ?? new Date()).toISOString();
  const scopes = (opts.scopes ?? []).join(" ");
  const status: ClientStatus = opts.status ?? "approved";
  const sameHub = opts.sameHub ?? false;
  await db
    .prepare(
      `INSERT INTO clients
       (client_id, client_secret_hash, redirect_uris, scopes, client_name, registered_at, status, same_hub)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      clientId,
      clientSecretHash,
      JSON.stringify(opts.redirectUris),
      scopes,
      opts.clientName ?? null,
      registeredAt,
      status,
      sameHub ? 1 : 0,
    )
    .run();
  return {
    client: {
      clientId,
      clientSecretHash,
      redirectUris: opts.redirectUris,
      scopes: opts.scopes ?? [],
      clientName: opts.clientName ?? null,
      registeredAt,
      status,
      sameHub,
    },
    clientSecret,
  };
}

export async function getClient(db: D1Database, clientId: string): Promise<OAuthClient | null> {
  const row = await db.prepare("SELECT * FROM clients WHERE client_id = ?").bind(clientId).first<Row>();
  return row ? rowToClient(row) : null;
}

/** Promote a `pending` client to `approved`. Idempotent. */
export async function approveClient(db: D1Database, clientId: string): Promise<void> {
  await db.prepare("UPDATE clients SET status = 'approved' WHERE client_id = ?").bind(clientId).run();
}

/** RFC 8252/6749 exact-match — no wildcards, no loose comparison. */
export function requireRegisteredRedirectUri(client: OAuthClient, candidate: string): string {
  if (!client.redirectUris.includes(candidate)) throw new InvalidRedirectUriError(candidate);
  return candidate;
}

export async function verifyClientSecret(client: OAuthClient, presented: string): Promise<boolean> {
  if (!client.clientSecretHash) return false;
  const presentedHash = await sha256Hex(presented);
  return timingSafeEqualString(client.clientSecretHash, presentedHash);
}

/**
 * Dotless private-use schemes accepted anyway, because a real MCP client
 * registers them: xAI's Grok Bot sends `cursor://anysphere.cursor-mcp/oauth/
 * callback` next to its https callback (T-307). Add one only with evidence of
 * a client that uses it.
 */
const KNOWN_NATIVE_SCHEMES = new Set(["cursor"]);

/** `com.example.app`: names joined by single periods, each starting with a letter or digit (the first with a letter). */
const REVERSE_DOMAIN_SCHEME = /^[a-z][a-z0-9+-]*(\.[a-z0-9][a-z0-9+-]*)+$/;

/**
 * A native app's private-use URI scheme redirect (RFC 8252 §7.1), held to
 * what OAuth 2.1 (draft-13 §2.3.1) asks of one: a reverse-domain scheme, so
 * one of two or more names joined by periods (`a.` is not one), or a dotless
 * scheme a known MCP client uses ({@link KNOWN_NATIVE_SCHEMES}). Browser-internal and network schemes have no
 * period and are not known clients, so they stay refused. Something after the
 * scheme. PKCE S256 is mandatory
 * at authorize, which is what keeps another app claiming the same scheme from
 * spending an intercepted code (RFC 8252 §8.1).
 */
function isPrivateUseRedirect(u: URL): boolean {
  const scheme = u.protocol.slice(0, -1);
  if (!REVERSE_DOMAIN_SCHEME.test(scheme) && !KNOWN_NATIVE_SCHEMES.has(scheme)) return false;
  return u.host !== "" || (u.pathname !== "" && u.pathname !== "/");
}

/** A redirect URI that is not http(s): a native app's private-use scheme, shown on the consent page. */
export function isNativeAppRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol !== "http:" && u.protocol !== "https:";
  } catch {
    return false;
  }
}

/**
 * The one callback path a Parachute page uses: the Notes app's PKCE return
 * (parachute-app `src/lib/vault/oauth.ts` REDIRECT_PATH, served at the root of
 * app./my.). An allowlist, not a denylist: bound origins also carry the vault
 * worker's tenant routes (my.parachute.computer `/vault/*`) and the MCP door
 * (`/mcp*`), and any
 * other path — encoded, doubled slashes, a future route — is simply not it.
 */
const FIRST_PARTY_CALLBACK_PATH = "/oauth/callback";

/**
 * True when every redirect URI is a first-party Parachute page: an http(s)
 * URL on the issuer or a BOUND_ORIGINS member (`firstPartyOrigins`) at exactly
 * {@link FIRST_PARTY_CALLBACK_PATH}. A private-use scheme has no web origin,
 * so never counts. Used to decide whether a registration may carry a
 * Parachute-like name (oauth-register.ts) and to find a retired self-registered
 * lookalike ({@link isRetiredWebLookalike}); never to vouch for a client
 * (oauth-connections.ts `isVouchedClient` goes by reserved id).
 */
export function redirectsAreFirstParty(redirectUris: readonly string[], firstPartyOrigins: readonly string[]): boolean {
  if (redirectUris.length === 0) return false;
  return redirectUris.every((uri) => {
    try {
      const u = new URL(uri);
      return (
        (u.protocol === "https:" || u.protocol === "http:") &&
        firstPartyOrigins.includes(u.origin) &&
        u.pathname === FIRST_PARTY_CALLBACK_PATH &&
        // exactly the page, nothing after it (T-576): `?n=1`, `?n=2`… would each be a new return to keep
        uri === `${u.origin}${FIRST_PARTY_CALLBACK_PATH}`
      );
    } catch {
      return false;
    }
  });
}

/**
 * Parachute's own web app (the app Cloud serves at my./app.), by its reserved client id (T-576, Mythos 1.1). It is the
 * one client that skips the consent page, is stamped `kind: "person"` and may reach a vault shared with the person.
 * That used to follow from the redirect shape alone ({@link redirectsAreFirstParty}); but registration is open, so a
 * stranger could register a client with Cloud's own callback and be treated as Parachute. Now the id decides, and
 * registration never mints another client that returns to a Parachute page: such a registration is answered with this
 * client (oauth-register.ts), whose only returns are Cloud's own `/oauth/callback` pages. The app registers one per
 * device today, so this keeps its sign-in working without a change to it.
 */
export const WEB_CLIENT_ID = "parachute-web";

/** The name every Parachute page shows for {@link WEB_CLIENT_ID}. */
export const WEB_CLIENT_NAME = "Parachute";

/**
 * Client ids Parachute keeps for itself. A registration may never name one, and none is ever a retired look-alike.
 * (Kept here as literals so this module imports nothing; test/own-app-signin.test.ts holds them to the constants
 * account-descriptor.ts APP_CLIENT_ID, drip.ts CONSOLE_CLIENT_ID, account-token.ts ACCOUNT_TOKEN_CLIENT_ID and
 * account-keys.ts APP_KEY_CLIENT_ID.)
 */
export const RESERVED_CLIENT_IDS: ReadonlySet<string> = new Set([WEB_CLIENT_ID, "parachute-app", "parachute-console", "parachute-account", "parachute-app-key"]);

/**
 * True only for {@link WEB_CLIENT_ID}: the id decides, never the redirect shape. Its row holds only first-party
 * callbacks (ensureWebClient), and authorize sends a code only to one that is first party now
 * ({@link isOwnWebReturn}), so a BOUND_ORIGINS entry retired later neither demotes the client nor receives a code.
 */
export function isOwnWebClient(client: Pick<OAuthClient, "clientId">): boolean {
  return client.clientId === WEB_CLIENT_ID;
}

/** A return address the reserved web client may use today: one of this deployment's first-party callbacks. */
export function isOwnWebReturn(redirectUri: string, firstPartyOrigins: readonly string[]): boolean {
  return redirectsAreFirstParty([redirectUri], firstPartyOrigins);
}

/**
 * A client that registered itself with returns only to Parachute's own pages, before registration stopped minting
 * those (T-576): what Parachute's web app did once per device. Never first party (it gets the consent page), and its
 * tokens are refused at the token endpoint with `invalid_client`, which makes the app forget it and register again,
 * landing on {@link WEB_CLIENT_ID}. So each device moves over once, and no second kind of "own app" client lingers.
 */
export function isRetiredWebLookalike(client: Pick<OAuthClient, "clientId" | "redirectUris">, firstPartyOrigins: readonly string[]): boolean {
  return !RESERVED_CLIENT_IDS.has(client.clientId) && redirectsAreFirstParty(client.redirectUris, firstPartyOrigins);
}

/** True when any http(s) redirect URI is on a first-party origin (the issuer or a BOUND_ORIGINS member), at any path. */
export function touchesFirstPartyOrigin(redirectUris: readonly string[], firstPartyOrigins: readonly string[]): boolean {
  return redirectUris.some((uri) => {
    try {
      const u = new URL(uri);
      return (u.protocol === "https:" || u.protocol === "http:") && firstPartyOrigins.includes(u.origin);
    } catch {
      return false;
    }
  });
}

/**
 * The reserved web client, made if missing (public, approved, named Parachute) and holding every return in
 * `redirectUris`, each already checked to be exactly a first-party callback by the caller, so the list is bounded by
 * this deployment's origins. An existing row's status is left as the operator set it (a registration never
 * re-approves a client someone suspended).
 */
export async function ensureWebClient(db: D1Database, redirectUris: readonly string[], now?: () => Date): Promise<OAuthClient> {
  await db
    .prepare(
      `INSERT INTO clients (client_id, client_secret_hash, redirect_uris, scopes, client_name, registered_at, status, same_hub)
       VALUES (?, NULL, '[]', '', ?, ?, 'approved', 0)
       ON CONFLICT(client_id) DO NOTHING`,
    )
    .bind(WEB_CLIENT_ID, WEB_CLIENT_NAME, (now?.() ?? new Date()).toISOString())
    .run();
  // One statement per return, each adding it only if absent: two first registrations on different origins can't
  // erase each other's return (a read-merge-write could).
  for (const uri of redirectUris) {
    await db
      .prepare(
        `UPDATE clients SET redirect_uris = json_insert(redirect_uris, '$[#]', ?1)
          WHERE client_id = ?2 AND NOT EXISTS (SELECT 1 FROM json_each(clients.redirect_uris) WHERE value = ?1)`,
      )
      .bind(uri, WEB_CLIENT_ID)
      .run();
  }
  return (await getClient(db, WEB_CLIENT_ID))!;
}

/** Where a plain-http return may go: the app's own listener on this device (RFC 8252 §7.3), never over a network. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Light validation — refuses obviously-wrong shapes (relative paths,
 * javascript:/data: URIs, embedded control chars, userinfo, a fragment
 * (RFC 6749 §3.1.2)). https, http to this device only ({@link LOOPBACK_HOSTS}),
 * or a native app's private-use scheme ({@link isPrivateUseRedirect}).
 * Registration-time hygiene; exact-match against the registered set is
 * `requireRegisteredRedirectUri`.
 */
export function isValidRedirectUri(uri: string): boolean {
  if (uri.includes("#")) return false;
  for (let i = 0; i < uri.length; i++) {
    const c = uri.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return false;
  }
  try {
    const u = new URL(uri);
    if (u.protocol === "javascript:" || u.protocol === "data:") return false;
    if (u.username !== "" || u.password !== "") return false;
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:") return LOOPBACK_HOSTS.has(u.hostname);
    return isPrivateUseRedirect(u);
  } catch {
    return false;
  }
}
