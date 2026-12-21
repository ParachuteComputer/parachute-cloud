/**
 * What one door says to another, signed (T-476, sharing, second slice: one person, two doors).
 *
 * A door already signs its tokens with a key it publishes at `/.well-known/jwks.json`. With the same key it signs two
 * short statements another door can check against that published key:
 *
 *   - **A sign-in statement** (`typ: door-statement+jwt`): "this signed-in person is account `sub` here, and proved
 *     the address `email`". Made for ONE other door (`aud`, that door's issuer) and good for two minutes. A door set to
 *     trust this issuer (env TRUSTED_ISSUERS, "Let people sign in with Parachute Cloud") matches it to a member and
 *     mints that member its own token (door-guests.ts).
 *   - **An invite notice** (`typ: door-invite+jwt`): "an invite is open here for the address with this hash". Sent by
 *     a door that can't mail to the door it trusts, so the invite shows in the person's account there (door-shares.ts).
 *
 * The rules a check holds, each with a test (test/door-statements.test.ts):
 *   - the signature verifies against the signer's published keys, RS256 only, the key named by `kid`;
 *   - `typ` is exactly the kind asked for, so neither kind passes for the other, and none of this worker's access
 *     tokens (no `typ`, and an `aud` that is never a door's address) passes for a statement, nor a statement (no
 *     `scope`, `aud` a URL) for an access token;
 *   - `iss` is a signer the caller allows, `aud` is this door's own issuer, exactly;
 *   - it is fresh: `iat` and `exp` present, not expired, issued at most five minutes ago (30 s of clock skew);
 *   - it is spent once: its `jti` is recorded, and a second use is refused.
 *
 * Nothing here holds or makes a key for a person. The signer's word covers the address and the account, no more.
 */
import { SignJWT, decodeProtectedHeader, importJWK, importPKCS8, jwtVerify, type JWTPayload } from "jose";
import { randomBase64url, sha256Hex } from "./crypto.ts";
import type { OAuthDeps } from "./oauth-shared.ts";
import { isInternalHost } from "./safe-fetch.ts";
import { SIGNING_ALGORITHM, getActiveSigningKey } from "./signing-keys.ts";

export const STATEMENT_TYP = "door-statement+jwt";
export const INVITE_NOTICE_TYP = "door-invite+jwt";
/** How long a sign-in statement is good for: one server-to-server hop. */
export const STATEMENT_TTL_SECONDS = 120;
/** The oldest a statement may be whatever its `exp` says. */
const MAX_AGE_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 30;
const JWKS_TTL_MS = 5 * 60 * 1000;
const JWKS_REFETCH_FLOOR_MS = 30 * 1000;
const JWKS_MAX_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 5000;

export class DoorStatementError extends Error {
  constructor(
    public readonly code: "malformed" | "untrusted_issuer" | "unknown_key" | "bad_signature" | "wrong_audience" | "stale" | "replayed" | "unreachable",
    message: string,
  ) {
    super(message);
    this.name = "DoorStatementError";
  }
}

/**
 * A door's address as an origin, or null when it isn't one we'd call: `https://host` with nothing else (no port,
 * path, query, fragment or sign-in), a name and not a number (no IP literal, no `localhost`), and not a name only a
 * private network or a cloud's metadata service answers (safe-fetch.ts isInternalHost). Where the door echoes
 * its mail for a run (dev, test, staging: `exposeDevLinks`), plain `http://localhost` and `http://127.0.0.1` pass too,
 * so two local doors can be walked.
 */
export function doorOrigin(raw: unknown, deps: Pick<OAuthDeps, "exposeDevLinks">): string | null {
  if (typeof raw !== "string" || raw.length > 255) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
  if (raw.replace(/\/$/, "") !== u.origin) return null;
  const host = u.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1";
  if (local) return deps.exposeDevLinks && (u.protocol === "http:" || u.protocol === "https:") ? u.origin : null;
  if (u.protocol !== "https:" || u.port !== "") return null;
  if (host.startsWith("[") || /^[0-9.]+$/.test(host) || !host.includes(".") || host.endsWith(".")) return null;
  if (isInternalHost(host)) return null;
  return u.origin;
}

/** How this worker reaches another door: the test seam when bound (env DOOR_FETCH), else the network. */
export function doorFetch(deps: OAuthDeps): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return deps.doorFetch ?? ((input, init) => fetch(input, init));
}

/** Call another door: never follows a redirect, gives up after five seconds. */
export async function callDoor(deps: OAuthDeps, url: string, init: RequestInit = {}): Promise<Response> {
  return doorFetch(deps)(url, { ...init, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

/**
 * Read another door's answer as JSON, up to `max` bytes: a declared length over the bound is refused unread, and the
 * body is read in pieces and dropped the moment it passes the bound. Null for anything that isn't JSON within it.
 * Nothing another door sends is read without a bound.
 */
export async function readDoorJson(res: Response | Request, max: number): Promise<unknown> {
  const bytes = await readCapped(res, max);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

/** A body's bytes, up to `max`; null when it has none or is longer (it is then dropped unread, or mid-read). */
export async function readCapped(res: Response | Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (!res.body || (Number.isFinite(declared) && declared > max)) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
  } catch {
    return null;
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.byteLength;
  }
  return all;
}

// --- signing ---------------------------------------------------------------------------------------------------------

async function signDoorJwt(
  db: D1Database,
  deps: OAuthDeps,
  p: { typ: string; audience: string; subject?: string; ttlSeconds: number; claims: Record<string, unknown> },
): Promise<string> {
  const key = await getActiveSigningKey(db);
  const priv = await importPKCS8(key.privateKeyPem, SIGNING_ALGORITHM);
  const iat = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
  let jwt = new SignJWT(p.claims)
    .setProtectedHeader({ alg: SIGNING_ALGORITHM, kid: key.kid, typ: p.typ })
    .setIssuer(deps.issuer)
    .setAudience(p.audience)
    .setIssuedAt(iat)
    .setExpirationTime(iat + p.ttlSeconds)
    .setJti(randomBase64url(16));
  if (p.subject !== undefined) jwt = jwt.setSubject(p.subject);
  return jwt.sign(priv);
}

/**
 * This door's word for one of its own accounts, to one other door: the account's id and its proven address, and
 * nothing else about them. The caller has already established who is asking (a live, verified account); an unverified
 * address is never stated.
 */
export async function signSignInStatement(
  db: D1Database,
  deps: OAuthDeps,
  who: { id: string; email: string; emailVerified: boolean },
  audience: string,
): Promise<string> {
  if (!who.emailVerified) throw new Error("signSignInStatement: the address isn't proven");
  return signDoorJwt(db, deps, {
    typ: STATEMENT_TYP,
    audience,
    subject: who.id,
    ttlSeconds: STATEMENT_TTL_SECONDS,
    claims: { email: who.email.trim().toLowerCase(), email_verified: true },
  });
}

export interface InviteNotice {
  invite_id: string;
  email_hash: string;
  vault: string;
  from: string | null;
  name: string;
  can: "read" | "write";
  expires_at: string;
}

/** The hash an invite notice carries in place of the address: the receiving door matches it to an account's own. */
export function inviteEmailHash(email: string): Promise<string> {
  return sha256Hex(`parachute-door-invite:${email.trim().toLowerCase()}`);
}

/** This door's notice of one open invite, for the door it trusts. Ten minutes: it is delivered at once or not at all. */
export function signInviteNotice(db: D1Database, deps: OAuthDeps, notice: InviteNotice, audience: string): Promise<string> {
  return signDoorJwt(db, deps, { typ: INVITE_NOTICE_TYP, audience, ttlSeconds: 600, claims: { invite: notice } });
}

// --- checking --------------------------------------------------------------------------------------------------------

type Jwk = { kid?: unknown; kty?: unknown; n?: unknown; e?: unknown; alg?: unknown; use?: unknown };
type SignerEntry = { keys: Jwk[] | null; at: number; triedAt: number };
/**
 * Two caches of at most {@link JWKS_CACHE_MAX} signers each (the oldest goes first). `provenSigners` holds only a signer
 * whose published key has verified a statement here. Everyone else, a signer whose keys couldn't be fetched among them
 * (remembered for a minute, so one host is asked at most once a minute however often it is named), stays in
 * `unprovenSigners`: naming a door that didn't sign pushes out only other unproven ones, never the keys of a door in
 * use. (Someone who really runs more doors than the cache holds can still turn it over; the cost is one more fetch of a
 * door's keys.)
 */
const provenSigners = new Map<string, SignerEntry>();
const unprovenSigners = new Map<string, SignerEntry>();
const JWKS_CACHE_MAX = 64;
const JWKS_FAILURE_TTL_MS = 60 * 1000;
function put(cache: Map<string, SignerEntry>, issuer: string, entry: SignerEntry): void {
  cache.delete(issuer);
  cache.set(issuer, entry);
  while (cache.size > JWKS_CACHE_MAX) cache.delete(cache.keys().next().value as string);
}
function remember(issuer: string, keys: Jwk[] | null, at: number, triedAt = at): void {
  if (keys !== null && provenSigners.has(issuer)) return put(provenSigners, issuer, { keys, at, triedAt });
  provenSigners.delete(issuer);
  put(unprovenSigners, issuer, { keys, at, triedAt });
}
/** A statement verified against this signer's published key: its keys move to the proven cache. */
function markProven(issuer: string): void {
  const entry = unprovenSigners.get(issuer);
  if (!entry) return;
  unprovenSigners.delete(issuer);
  put(provenSigners, issuer, entry);
}

/** For tests: forget every fetched key set. */
export function clearDoorJwksCache(): void {
  provenSigners.clear();
  unprovenSigners.clear();
}

async function fetchJwks(deps: OAuthDeps, issuer: string): Promise<Jwk[]> {
  let res: Response;
  try {
    res = await callDoor(deps, `${issuer}/.well-known/jwks.json`, { headers: { accept: "application/json" } });
  } catch {
    throw new DoorStatementError("unreachable", "the signer's keys couldn't be fetched");
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    throw new DoorStatementError("unreachable", "the signer's keys couldn't be fetched");
  }
  const body = (await readDoorJson(res, JWKS_MAX_BYTES)) as { keys?: unknown } | null;
  if (!body || typeof body !== "object") throw new DoorStatementError("unreachable", "the signer's keys aren't JSON, or are too large");
  return Array.isArray(body.keys) ? (body.keys.filter((k) => k && typeof k === "object") as Jwk[]).slice(0, 16) : [];
}

/** The signer's published key named `kid`. Cached five minutes; an unknown kid fetches again, at most every 30 s. */
async function signerKey(deps: OAuthDeps, issuer: string, kid: string, nowMs: number): Promise<Jwk> {
  const find = (keys: Jwk[]) => keys.find((k) => k.kid === kid && k.kty === "RSA" && typeof k.n === "string" && typeof k.e === "string");
  const cached = provenSigners.get(issuer) ?? unprovenSigners.get(issuer);
  if (cached && cached.keys === null && nowMs - cached.at < JWKS_FAILURE_TTL_MS) throw new DoorStatementError("unreachable", "the signer's keys couldn't be fetched");
  if (cached?.keys && nowMs - cached.at < JWKS_TTL_MS) {
    const hit = find(cached.keys);
    if (hit) return hit;
    // Asked again at most every 30 s, counted from the last try whether or not it worked.
    if (nowMs - cached.triedAt < JWKS_REFETCH_FLOOR_MS) throw new DoorStatementError("unknown_key", "the signer doesn't publish that key");
  }
  let keys: Jwk[];
  try {
    keys = await fetchJwks(deps, issuer);
  } catch (e) {
    // Keys already held stay good for their five minutes (a failed look for a key they don't hold takes nothing
    // away, and doesn't make them any newer: only the time of the try moves); only a signer with none is remembered
    // as unreachable, for a minute.
    if (cached?.keys && nowMs - cached.at < JWKS_TTL_MS) {
      remember(issuer, cached.keys, cached.at, nowMs);
      throw new DoorStatementError("unknown_key", "the signer doesn't publish that key");
    }
    remember(issuer, null, nowMs);
    throw e;
  }
  remember(issuer, keys, nowMs);
  const hit = find(keys);
  if (!hit) throw new DoorStatementError("unknown_key", "the signer doesn't publish that key");
  return hit;
}

/**
 * Check a door's signed statement of kind `typ`, addressed to this door, and spend it. `allowed` says which signers
 * are taken: a fixed list (the issuers this door trusts), or `"any"` door with a callable address (an invite notice:
 * its signer is only ever shown as where the invite lives, never trusted for more). Throws {@link DoorStatementError}.
 */
export async function verifyDoorJwt(
  db: D1Database,
  deps: OAuthDeps,
  token: unknown,
  opts: { typ: string; allowed: readonly string[] | "any" },
): Promise<{ issuer: string; payload: JWTPayload }> {
  if (typeof token !== "string" || token.length > 8192 || token.split(".").length !== 3) throw new DoorStatementError("malformed", "not a signed statement");
  let header: ReturnType<typeof decodeProtectedHeader>;
  let unverified: { iss?: unknown };
  try {
    header = decodeProtectedHeader(token);
    unverified = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))) as { iss?: unknown };
  } catch {
    throw new DoorStatementError("malformed", "not a signed statement");
  }
  if (header.alg !== SIGNING_ALGORITHM || header.typ !== opts.typ || typeof header.kid !== "string" || header.kid.length > 128) {
    throw new DoorStatementError("malformed", "not a statement of this kind");
  }
  // Which signer: named before the signature is checked only to pick whose keys to check it against.
  const claimed = typeof unverified.iss === "string" ? unverified.iss : "";
  const issuer = opts.allowed === "any" ? doorOrigin(claimed, deps) : opts.allowed.includes(claimed) ? claimed : null;
  if (!issuer || issuer === deps.issuer) throw new DoorStatementError("untrusted_issuer", "this door doesn't take that signer's word");

  const now = deps.now?.() ?? new Date();
  const jwk = await signerKey(deps, issuer, header.kid, now.getTime());
  let payload: JWTPayload;
  try {
    const key = await importJWK({ kty: "RSA", n: jwk.n as string, e: jwk.e as string }, SIGNING_ALGORITHM);
    ({ payload } = await jwtVerify(token, key, {
      algorithms: [SIGNING_ALGORITHM],
      typ: opts.typ,
      issuer,
      audience: deps.issuer,
      clockTolerance: CLOCK_SKEW_SECONDS,
      maxTokenAge: MAX_AGE_SECONDS,
      requiredClaims: ["iat", "exp", "jti", "aud", "iss"],
      currentDate: now,
    }));
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    if (code === "ERR_JWT_EXPIRED" || /iat|"exp"|timestamp/i.test((e as Error).message ?? "")) throw new DoorStatementError("stale", "the statement is out of date");
    if (code === "ERR_JWT_CLAIM_VALIDATION_FAILED" && (e as { claim?: string }).claim === "aud") throw new DoorStatementError("wrong_audience", "the statement is for another door");
    throw new DoorStatementError("bad_signature", "the statement doesn't verify");
  }
  markProven(issuer);
  // One audience only: a statement listing several doors is good at none.
  if (typeof payload.aud !== "string" || typeof payload.jti !== "string" || payload.jti.length < 8 || payload.jti.length > 128) {
    throw new DoorStatementError("malformed", "not a statement of this kind");
  }
  // Spend it. Rows past their date go first, then a plain INSERT whose PRIMARY KEY conflict is the replay.
  const stamp = now.toISOString();
  await db.prepare("DELETE FROM door_statements_seen WHERE expires_at <= ?").bind(stamp).run();
  try {
    await db
      .prepare("INSERT INTO door_statements_seen (id, expires_at) VALUES (?, ?)")
      .bind(await sha256Hex(`${issuer} ${payload.jti}`), new Date(((payload.exp ?? 0) + 2 * CLOCK_SKEW_SECONDS) * 1000).toISOString())
      .run();
  } catch {
    throw new DoorStatementError("replayed", "the statement was used already");
  }
  return { issuer, payload };
}

export interface SignInStatement {
  issuer: string;
  subject: string;
  email: string;
}

/** A sign-in statement from an issuer this door trusts, checked and spent: who it says is signing in. */
export async function verifySignInStatement(db: D1Database, deps: OAuthDeps, token: unknown): Promise<SignInStatement> {
  const trusted = deps.trustedIssuers ?? [];
  if (trusted.length === 0) throw new DoorStatementError("untrusted_issuer", "this door takes no other door's word");
  const { issuer, payload } = await verifyDoorJwt(db, deps, token, { typ: STATEMENT_TYP, allowed: trusted });
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 128 || payload.email_verified !== true || !email || email.length > 254 || "scope" in payload) {
    throw new DoorStatementError("malformed", "the statement names nobody");
  }
  return { issuer, subject: payload.sub, email };
}
