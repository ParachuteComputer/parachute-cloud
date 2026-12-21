/**
 * POST /oauth/register — RFC 7591 Dynamic Client Registration.
 *
 * `token_endpoint_auth_method: "none"` (public/PKCE) and `"client_secret_post"`
 * (confidential) are supported; another method is refused, never replaced.
 * Anonymous, and it stores a row: so the body, the list of return addresses,
 * each address and the scope are bounded, and registrations are counted per
 * sender (rate-limit.ts checkAndBumpRegister). New rows land `pending`; a same-origin request
 * carrying a valid operator session auto-approves (`approved` + `same_hub`). All
 * other registrations stay `pending` and are auto-approved later by the
 * single-consent authorize flow. Response is the RFC 7591 client-information
 * shape (201).
 *
 * SIMPLIFICATION vs hub (documented): the hub also has an operator-bearer
 * (`hub:admin`) path and a first-client wizard window. The cloud Identity Worker
 * has no operator token of its own and no install wizard, so those paths are
 * omitted; the session path + single-consent authorize cover approval.
 *
 * A return to a Parachute page never gets a client of its own (T-576): it is
 * answered with the reserved web client, `parachute-web` (clients.ts).
 */
import {
  type ClientStatus,
  type RegisteredClient,
  RESERVED_CLIENT_IDS,
  ensureWebClient,
  isValidRedirectUri,
  redirectsAreFirstParty,
  registerClient,
  touchesFirstPartyOrigin,
} from "./clients.ts";
import { findActiveSession, parseSessionCookie } from "./sessions.ts";
import { readCapped } from "./door-statements.ts";
import { checkAndBumpRegister, doorNoticeSender } from "./rate-limit.ts";
import { type OAuthDeps, isSameOriginRequest, jsonResponse, noStore, resolveBoundOrigins } from "./oauth-shared.ts";

/** The largest registration read, and what one may hold. Real ones are under 2 KB, with a handful of addresses. */
export const MAX_REGISTER_BYTES = 16 * 1024;
/** How far a body over that is still read before it is refused: answered half-sent, local workerd restarts the worker and
 *  the next request gets a 503. Past this it is dropped unread. */
const REGISTER_READ_BYTES = 256 * 1024;
export const MAX_REDIRECT_URIS = 20;
export const MAX_REDIRECT_URI_LENGTH = 2048;
export const MAX_SCOPE_LENGTH = 2048;
/** RFC 7591 §2's names for what this issuer does (oauth-metadata.ts advertises the same). */
const AUTH_METHODS = new Set(["none", "client_secret_post"]);

/**
 * Characters that change how a name SHOWS without being visible letters:
 * controls, format characters (bidi overrides and isolates, zero-width
 * joiners/spaces, BOM), line/paragraph separators and the Hangul fillers that
 * render blank.
 */
const UNSAFE_NAME_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0]/u;

/** Longest `client_name` accepted (it is shown on the Allow screen and in Connections). */
export const MAX_CLIENT_NAME_LENGTH = 100;

/**
 * Exact names of Parachute software that people run THEMSELVES and that
 * registers from its own origin, so it can't pass the first-party test:
 *   - "Parachute Hub (agent connector)": a self-hosted hub connecting an agent
 *     to a cloud vault (parachute-core packages/hub/src/oauth-client.ts),
 *     redirect `<hub origin>/oauth/agent-grant/callback`;
 *   - "Parachute Notes": the Notes app mounted on a self-hosted hub adding a
 *     cloud vault (parachute-app src/lib/vault/discovery.ts), redirect
 *     `<hub origin>/…/oauth/callback`.
 * Exact match only, so a look-alike ("Parachute Notes (official)") is still
 * refused. These still show as unverified, with their origin, on the Allow
 * screen: that line, not the name, is what a person checks.
 */
const SELF_HOSTED_PARACHUTE_NAMES = new Set(["Parachute Hub (agent connector)", "Parachute Notes"]);

/**
 * Common look-alikes of the letters in "parachute" (Cyrillic, Greek, a few
 * Latin extensions) folded to ASCII. Not the full Unicode confusables table
 * (UTS #39); enough that a one-letter swap doesn't slip through.
 */
const LOOKALIKES: Record<string, string> = {
  // Cyrillic
  "\u0420": "p", "\u0440": "p", "\u0410": "a", "\u0430": "a", "\u0433": "r", "\u0421": "c", "\u0441": "c",
  "\u041d": "h", "\u04bb": "h", "\u04ba": "h", "\u0422": "t", "\u0442": "t", "\u0415": "e", "\u0435": "e",
  "\u0454": "e", "\u0404": "e",
  // Greek (lunate sigma ϲ/Ϲ is mapped before NFKD turns it into ς/Σ)
  "\u03f2": "c", "\u03f9": "c", "\u03a1": "p", "\u03c1": "p", "\u0391": "a", "\u03b1": "a", "\u03c2": "c", "\u0397": "h", "\u03c5": "u",
  "\u03a4": "t", "\u03c4": "t", "\u0395": "e", "\u03b5": "e",
  // Latin and Armenian extras
  "\u0251": "a", "\u0570": "h", "\u057d": "u",
  // T-419 review: more Cyrillic (и), Greek η, Latin ɛ ʈ ʋ, small capitals, Lisu, Canadian syllabics, symbols
  "\u0438": "u", "\u03b7": "h", "\u025b": "e", "\u0288": "t", "\u028b": "u",
  "\u1d00": "a", "\u1d04": "c", "\u1d07": "e", "\u029c": "h", "\u1d18": "p", "\u0280": "r", "\u1d1b": "t", "\u1d1c": "u",
  "\ua4d1": "p", "\u146d": "p", "@": "a", "\u20ac": "e",
};

/**
 * "parachute" with some letters swapped for ones the table doesn't know: at least five of the nine must be the real
 * ASCII letter, the rest any other letter. Catches a look-alike from a script the table lacks. A name with no ASCII
 * letters isn't caught; the consent page's redirect origin and "Unverified" label are the defence there.
 */
function nearParachute(folded: string[]): boolean {
  const target = "parachute";
  for (let i = 0; i + target.length <= folded.length; i++) {
    let real = 0;
    let ok = true;
    for (let j = 0; j < target.length; j++) {
      const c = folded[i + j]!;
      if (c === target[j]) real++;
      else if (/[a-z0-9]/.test(c)) { ok = false; break; }
    }
    if (ok && real >= 5) return true;
  }
  return false;
}

/**
 * Does a self-chosen name read as Parachute? Case-, width-, accent- and
 * punctuation-blind, with common look-alike letters folded: NFKD splits
 * fullwidth/compatibility letters and splits accents off their letters, then
 * every non-letter/digit is dropped — accents included ("P.a.r.a chuté" →
 * "parachute").
 */
export function looksLikeParachute(name: string): boolean {
  // Map look-alikes before NFKD (which rewrites some, e.g. ϲ → ς) and before
  // AND after lowercasing (a capital look-alike, Greek Η, lowercases to a
  // different letter, η, than the one it imitates).
  const fold = (ch: string) => LOOKALIKES[ch] ?? ch;
  const folded = name
    .replace(/./gu, fold)
    .normalize("NFKD")
    .replace(/./gu, fold)
    .toLowerCase()
    .replace(/./gu, fold)
    .replace(/[^\p{L}\p{N}]/gu, "");
  return folded.includes("parachute") || nearParachute(Array.from(folded));
}

interface RegisterRequestBody {
  client_id?: unknown;
  redirect_uris?: string[];
  scope?: string;
  client_name?: string;
  token_endpoint_auth_method?: string;
  grant_types?: unknown;
  response_types?: unknown;
}

/** Every answer is `no-store`: a confidential client's carries its secret, once. */
export async function handleRegister(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  return noStore(await registerAnswer(db, req, deps));
}

async function registerAnswer(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  let body: RegisterRequestBody;
  const bytes = await readCapped(req, REGISTER_READ_BYTES);
  if (bytes ? bytes.byteLength > MAX_REGISTER_BYTES : req.body) {
    return jsonResponse({ error: "invalid_client_metadata", error_description: `body must be at most ${MAX_REGISTER_BYTES} bytes` }, 413);
  }
  try {
    body = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array())) as RegisterRequestBody;
  } catch {
    return jsonResponse({ error: "invalid_client_metadata", error_description: "body must be JSON" }, 400);
  }
  // A stranger's wrong-shape body is a 400, never a TypeError 500: this door
  // is anonymous and every 5xx counts toward the operator page (ops.ts).
  const invalid = (what: string) =>
    jsonResponse({ error: "invalid_client_metadata", error_description: what }, 400);
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return invalid("body must be a JSON object");
  }
  for (const field of ["scope", "client_name", "token_endpoint_auth_method"] as const) {
    if (body[field] !== undefined && typeof body[field] !== "string") return invalid(`${field} must be a string`);
  }
  if ((body.scope ?? "").length > MAX_SCOPE_LENGTH) return invalid(`scope must be at most ${MAX_SCOPE_LENGTH} characters`);
  // A name that shows nothing (spaces, or marks with no letter under them) would leave the Allow page asking for nobody. Leaving it out is fine: the page then
  // shows the client id. (U+2800 is the braille blank, a symbol that draws nothing.)
  if (body.client_name !== undefined && !/[\p{L}\p{N}\p{P}\p{S}]/u.test(body.client_name.replace(/\u2800/g, ""))) return invalid("client_name must not be blank");
  if (body.token_endpoint_auth_method !== undefined && !AUTH_METHODS.has(body.token_endpoint_auth_method)) {
    return invalid(`token_endpoint_auth_method must be one of: ${[...AUTH_METHODS].join(", ")}`);
  }
  // The code flow is the only one here, so an app that lists what it uses must list it. A type this issuer doesn't have
  // beside it (some editors list the device flow for every server) is left out of the registration, and the answer says
  // which types were registered (RFC 7591 §3.2.1).
  for (const [field, needed] of [["grant_types", "authorization_code"], ["response_types", "code"]] as const) {
    const listed = body[field];
    if (listed === undefined || listed === null) continue;
    if (!Array.isArray(listed) || !listed.every((x) => typeof x === "string")) return invalid(`${field} must be a list of strings`);
    if (!listed.includes(needed)) return invalid(`${field} must include "${needed}"`);
  }
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (redirectUris.length === 0) {
    return jsonResponse(
      { error: "invalid_redirect_uri", error_description: "redirect_uris is required and must be non-empty" },
      400,
    );
  }
  if (redirectUris.length > MAX_REDIRECT_URIS) {
    return jsonResponse({ error: "invalid_redirect_uri", error_description: `at most ${MAX_REDIRECT_URIS} redirect_uris` }, 400);
  }
  for (const uri of redirectUris) {
    if (typeof uri === "string" && uri.length > MAX_REDIRECT_URI_LENGTH) {
      return jsonResponse(
        { error: "invalid_redirect_uri", error_description: `a redirect_uri must be at most ${MAX_REDIRECT_URI_LENGTH} characters` },
        400,
      );
    }
    if (typeof uri !== "string" || !isValidRedirectUri(uri)) {
      return jsonResponse(
        // Never stringify a non-string: `{"toString": 1}` throws (a 500).
        { error: "invalid_redirect_uri", error_description: `invalid redirect_uri "${typeof uri === "string" ? uri : typeof uri}": use https, http on this device (localhost, 127.0.0.1 or [::1]) or a reverse-domain scheme, with no fragment` },
        400,
      );
    }
  }

  // A registration never claims one of Parachute's own ids (T-576, Mythos 1.1).
  if (typeof body.client_id === "string" && RESERVED_CLIENT_IDS.has(body.client_id)) {
    return invalid("client_id is reserved: a registration can't name one of Parachute's own clients");
  }

  const boundOrigins = resolveBoundOrigins(deps);
  // A return to a Parachute page (the issuer, app., my.) belongs to Parachute's own web app alone (T-576, Mythos 1.1):
  // no registration mints a client of its own that lands there. Cloud's own `/oauth/callback`, public, is answered
  // with the reserved web client (clients.ts WEB_CLIENT_ID): the app Cloud serves registers once per device and keeps
  // working, and whoever else sends it gets nothing they could not already name, a client whose code lands only on
  // Cloud's own page. Any other path on those origins, a mix with another origin, or a secret is refused.
  if (touchesFirstPartyOrigin(redirectUris, boundOrigins)) {
    const method = body.token_endpoint_auth_method;
    if (!redirectsAreFirstParty(redirectUris, boundOrigins) || (method !== undefined && method !== "none")) {
      return jsonResponse(
        { error: "invalid_redirect_uri", error_description: "a return to a Parachute page is reserved for Parachute's own app" },
        400,
      );
    }
    const web = await ensureWebClient(db, redirectUris, deps.now);
    return jsonResponse(
      {
        client_id: web.clientId,
        redirect_uris: web.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        client_id_issued_at: Math.floor(new Date(web.registeredAt).getTime() / 1000),
        status: web.status,
        same_hub: false,
        client_name: web.clientName,
      },
      201,
    );
  }

  // Reserve Parachute's name (T-419, audit L3-03 F2): a stranger could register
  // "Parachute Console (official)" and the Allow screen would say so. Only
  // Parachute's own web app, answered above with its reserved client, carries
  // it. Not the auto-approve below: its session + Origin check is a browser fence, and any
  // account holder can send that Origin header from curl. Clients registered
  // before this rule are not touched.
  const clientName = body.client_name;
  if (clientName !== undefined) {
    if (clientName.length > MAX_CLIENT_NAME_LENGTH) {
      return invalid(`client_name must be at most ${MAX_CLIENT_NAME_LENGTH} characters`);
    }
    // Control, format and direction-override characters can make a name SHOW
    // as something its characters don't spell ("\u202Eetuhcarap" displays as
    // "parachute").
    if (UNSAFE_NAME_CHARS.test(clientName)) {
      return invalid("client_name must not contain control, format or text-direction characters");
    }
    // (Returns to a Parachute page were answered above: no client registered here may carry the name.)
    if (looksLikeParachute(clientName) && !SELF_HOSTED_PARACHUTE_NAMES.has(clientName)) {
      return invalid("client_name is reserved: an app registered here can't be named Parachute");
    }
  }

  // Counted here: a registration that will store a row, past every check of what it says. Parachute's own app was
  // answered above and stores none, so a full bucket or a limiter outage never keeps a person's device from signing in.
  const fence = await checkAndBumpRegister(deps.rateLimiter, doorNoticeSender(req), deps.now?.() ?? new Date());
  if (!fence.allowed) {
    return jsonResponse({ error: "rate_limited", error_description: "too many registrations; try again later" }, 429, {
      "retry-after": String(fence.retryAfterSeconds),
    });
  }

  let status: ClientStatus = "pending";
  let sameHub = false;
  const sessionId = parseSessionCookie(req.headers.get("cookie"));
  const session = sessionId ? await findActiveSession(db, sessionId, deps.now?.() ?? new Date()) : null;
  if (session && isSameOriginRequest(req, boundOrigins)) {
    status = "approved";
    sameHub = true;
  }

  const confidential = body.token_endpoint_auth_method === "client_secret_post";
  const scopes = (body.scope ?? "").split(" ").filter((s) => s.length > 0);
  let registered: RegisteredClient;
  try {
    registered = await registerClient(db, {
      redirectUris,
      scopes,
      clientName: body.client_name,
      confidential,
      status,
      sameHub,
      now: deps.now,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResponse({ error: "invalid_client_metadata", error_description: msg }, 400);
  }

  const respBody: Record<string, unknown> = {
    client_id: registered.client.clientId,
    redirect_uris: registered.client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: confidential ? "client_secret_post" : "none",
    client_id_issued_at: Math.floor(new Date(registered.client.registeredAt).getTime() / 1000),
    status: registered.client.status,
    same_hub: registered.client.sameHub,
  };
  if (registered.client.scopes.length > 0) respBody.scope = registered.client.scopes.join(" ");
  if (registered.client.clientName) respBody.client_name = registered.client.clientName;
  if (registered.clientSecret) respBody.client_secret = registered.clientSecret;
  return jsonResponse(respBody, 201);
}
