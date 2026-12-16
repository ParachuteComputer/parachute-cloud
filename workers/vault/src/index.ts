/**
 * Edge router for the Vault DO.
 *
 * Two routing mechanisms (design §3, §3.4):
 *   - production: hostname `<name>.<VAULT_BASE_DOMAIN>` → DO idFromName(<name>).
 *     A wildcard cert + Workers route point every subdomain here.
 *   - dev: path fallback `/vault/<name>/*` — workers.dev has no wildcard
 *     subdomains, so the dev deploy routes by path alone.
 *
 * Either way the vault NAME is the DO key, and requests are canonicalized to
 * `/vault/<name>/...` before forwarding so the DO sees exactly the wire-contract
 * path shape (clients — the notes PWA + REST — use `/vault/{name}/...` unchanged).
 *
 * CORS is wildcard on every response (`Access-Control-Allow-Origin: *`) so
 * static sites on any origin can call the API; writes still require a token.
 */
// FIRST, before anything reaches the engine's notes.ts (core 854ab8b1). notes → links → wikilinks → links is a cycle
// since core #301 (notes.ts imports links.ts for getLinkCounts). Entered through notes, wikilinks.ts runs before
// links.ts has and reads its `linkOps.WIKILINK_RELATIONSHIP` as undefined, so every body link is written with no
// relationship (NOT NULL: a 500 on any record with a [[wikilink]]). Entered through wikilinks, links.ts finishes
// first. A box enters the engine elsewhere and never sees it. Drop this once core reads the constant from a module
// outside the cycle. Without it test/link-resolution-parity.test.ts and long-wikilink.test.ts go red (500s).
import "@openparachute/core/src/wikilinks.js";
import type { Env } from "./env.js";
import { handleDiscovery, rootMcpWwwAuthenticate } from "./discovery.js";
import { KEY_IN_URL_MESSAGE, deriveVaultFromToken, extractApiKey, keyInUrl } from "./auth.js";
import { routerFailureKind } from "./health.js";
import type { VaultDO } from "./vault-do.js";

export { VaultDO } from "./vault-do.js";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name",
  // As a box exposes them (core start-vault.ts), plus Cloud's X-Next-Cursor: a browser app reads the warnings on a
  // misspelt parameter (T-797) and the /api/notes Deprecation + Link.
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, X-Next-Cursor, Deprecation, Link, X-Parachute-Warnings",
};

function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS_HEADERS)) out.headers.set(k, v);
  return out;
}

function json(data: unknown, status = 200): Response {
  return withCors(Response.json(data, { status }));
}

/** A client asking to upgrade to a WebSocket (the live-query WS binding). */
function isWebSocketUpgrade(request: Request): boolean {
  return (request.headers.get("Upgrade") ?? "").toLowerCase() === "websocket";
}

/**
 * A top-level browser visit to the bare vault address: GET of exactly the
 * vault root, asking for HTML, carrying no credential in any form auth.ts
 * reads (any Authorization header, X-API-Key) or that auth.ts refuses (`?key=`, T-576). API clients send JSON
 * or no Accept at all and keep the landing's 401 / JSON answer.
 */
function isBrowserNavigationToLanding(request: Request, rel: string): boolean {
  if (request.method !== "GET" || (rel !== "" && rel !== "/")) return false;
  if (!(request.headers.get("Accept") ?? "").toLowerCase().includes("text/html")) return false;
  return !request.headers.has("Authorization") && extractApiKey(request) === null && !keyInUrl(request);
}

/**
 * The shape a vault's name can have at the edge (T-576, Mythos 1.6): lowercase letters, digits, `-` and `_`, 1 to 63
 * characters (a DNS label), starting with a letter or digit. A superset of what identity lets anyone create
 * (vaults.ts VAULT_SLUG_RE) so every vault ever made stays addressable. Checked BEFORE `idFromName`: any other name
 * could never be a vault, so it never wakes (or bills) a Durable Object.
 */
const VAULT_ADDRESS_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export function isVaultAddress(name: string): boolean {
  return VAULT_ADDRESS_RE.test(name);
}

/** The answer for a name no vault can have: the same 404 as an address that names no vault at all. */
function notAddressable(): Response {
  return json({ error: "vault not addressable" }, 404);
}

/** Subdomains that are NOT tenant vaults (reserved for platform services). */
const RESERVED_SUBDOMAINS = new Set(["id", "www", "api", "app", "admin", "notes", "cloud"]);

/**
 * Resolve the vault name + the path relative to the vault root.
 *   - `/vault/<name>/...`            → name from path (works on any host).
 *   - `<name>.<domain>` + bare path  → name from subdomain, whole path is rel.
 *
 * The name is LOWERCASED to the canonical form: vault names are created
 * lowercase (identity `vaults.ts`) and tokens are minted with a lowercase
 * `aud=vault.<name>`, so `/vault/MyVault/…` must resolve to the SAME DO as
 * `/vault/myvault/…` — otherwise a mixed-case URL silently lands on a new empty
 * DO (owner self-lockout) whose token would also fail the aud check. Exported
 * for the router unit test.
 */
export function resolveVault(url: URL, env: { VAULT_BASE_DOMAIN?: string }): { name: string; rel: string } | null {
  const pathMatch = /^\/vault\/([^/]+)(\/.*|)$/.exec(url.pathname);
  if (pathMatch) {
    let name: string;
    try {
      name = decodeURIComponent(pathMatch[1]!).toLowerCase();
    } catch {
      return { name: "", rel: pathMatch[2] || "" }; // a malformed escape: not a vault name (isVaultAddress refuses it)
    }
    return { name, rel: pathMatch[2] || "" };
  }

  // Hostnames are already lowercased by URL parsing; fold again defensively.
  const host = url.hostname.toLowerCase();
  const base = env.VAULT_BASE_DOMAIN?.toLowerCase();
  if (base && host.endsWith(`.${base}`)) {
    const sub = host.slice(0, host.length - base.length - 1);
    if (sub && !sub.includes(".") && !RESERVED_SUBDOMAINS.has(sub)) {
      return { name: sub, rel: url.pathname === "/" ? "" : url.pathname };
    }
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    // Server-level (vault-agnostic) liveness + first-contact auth discovery.
    if (url.pathname === "/health") {
      return json({ status: "ok" });
    }
    if (url.pathname === "/auth/status") {
      // Cloud vaults have no owner password / local tokens — auth is the
      // Identity Worker (hub-JWT / DCR). Report the shape first-contact clients
      // (the Notes PWA connect flow) branch on.
      const resolved = resolveVault(url, env);
      return json({
        hasOwnerPassword: false,
        totpEnrolled: false,
        hasTokens: null,
        authServer: env.ISSUER_ORIGIN,
        vaults: resolved && isVaultAddress(resolved.name) ? [resolved.name] : [],
      });
    }

    // OAuth discovery — PUBLIC (no auth), wildcard CORS. Served at the router so
    // the DO never wakes to answer metadata. Handles both RFC path shapes
    // (insertion + append) and both addressing modes (path + subdomain), §3.1.
    const discovery = handleDiscovery(url, request, env);
    if (discovery) return discovery;

    const resolved = resolveVault(url, env);
    if (!resolved) {
      // Canonical root `/mcp` — token-derived vault dispatch (U1). Reached ONLY
      // when the request names no vault by URL: an apex/zone host (`u.` today,
      // `my.` when Phase A's zone routes land) with no `/vault/<name>` path and
      // no tenant subdomain. We derive the target vault from the TOKEN, then
      // forward to the SAME per-vault DO the URL-addressed `/vault/<name>/mcp`
      // uses — the DO re-runs its strict `aud=vault.<name>` check, so a bad
      // derivation fails INSIDE the DO rather than bypassing it (defense in
      // depth). A subdomain or `/vault/<name>` request resolves a vault above
      // and never reaches here, so every per-vault route (incl. the subdomain
      // `/mcp`) is byte-untouched.
      if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
        const derived = await deriveVaultFromToken(request, env);
        // A token naming a vault no name can have is as unroutable as one naming none (no DO wakes for it).
        if ("error" in derived || !isVaultAddress(derived.vaultName)) {
          // No / invalid / unnameable token → 401 whose WWW-Authenticate names
          // the ROOT PRM, so a spec-following MCP client discovers the issuer
          // and requests the un-narrowed scopes its consent picker narrows to a
          // chosen vault.
          return withCors(
            Response.json(
              // A key in the address is told so, here as at a vault's own door (T-576).
              { error: "Unauthorized", message: keyInUrl(request) ? KEY_IN_URL_MESSAGE : "API key required" },
              { status: 401, headers: { "WWW-Authenticate": rootMcpWwwAuthenticate(request) } },
            ),
          );
        }
        // Rewrite to the wire-contract per-vault path + forward to the derived
        // vault's DO exactly as resolveVault would have for the URL-addressed
        // twin (`url.pathname` already starts with `/mcp`).
        const rootCanonical = new URL(url);
        rootCanonical.pathname = `/vault/${derived.vaultName}${url.pathname}`;
        const rootId = env.VAULT.idFromName(derived.vaultName);
        const rootStub = env.VAULT.get(rootId);
        try {
          const response = await forwardToVault(rootStub, rootCanonical.toString(), request);
          if (response.status === 401) {
            // The DO correctly challenges its rewritten per-vault URL. The
            // caller entered through the root resource, though, so preserve the
            // root discovery contract and avoid reflecting the untrusted routing
            // hint back as a vault-name oracle in WWW-Authenticate.
            const headers = new Headers(response.headers);
            headers.set("WWW-Authenticate", rootMcpWwwAuthenticate(request));
            return withCors(new Response(response.body, { status: response.status, statusText: response.statusText, headers }));
          }
          return withCors(response);
        } catch (err) {
          console.error(`[router ${request.method} ${url.pathname}]`, err);
          noteRouterFailure(rootStub, err, ctx);
          return json({ error: "Internal server error" }, 500);
        }
      }
      return notAddressable();
    }
    if (!isVaultAddress(resolved.name)) {
      await request.body?.cancel().catch(() => {});
      return notAddressable();
    }

    // A person opening a vault's address in a browser (the app showed it as
    // "your vault will live at …/vault/<name>", so it is bookmarked) goes to
    // the app page for that vault instead of the landing's JSON 401. Answered
    // HERE, before any DO wakes, so it is the same for an open, a closed and a
    // never-created vault: a stranger learns nothing about the name. Any
    // credential, a non-HTML Accept, or any deeper path keeps the wire contract.
    if (isBrowserNavigationToLanding(request, resolved.rel)) {
      const appOrigin = env.CONSOLE_PUBLIC_ORIGIN ?? env.ISSUER_ORIGIN;
      return withCors(
        new Response(null, {
          status: 302,
          headers: { Location: `${appOrigin}/v/${encodeURIComponent(resolved.name)}`, Vary: "Accept, Authorization" },
        }),
      );
    }

    // Canonicalize to `/vault/<name><rel>` so the DO sees the wire-contract path.
    const canonical = new URL(url);
    canonical.pathname = `/vault/${resolved.name}${resolved.rel}`;
    const id = env.VAULT.idFromName(resolved.name);
    const stub = env.VAULT.get(id);
    try {
      const res = await forwardToVault(stub, canonical.toString(), request);
      // A WebSocket upgrade returns a 101 carrying a `webSocket` handle.
      // `withCors` does `new Response(res.body, res)`, which CANNOT reconstruct a
      // 101 (the status is protected) nor carry the `webSocket` — it would break
      // the handshake. Forward the upgrade response UNMODIFIED (the live-query WS
      // binding — the hibernation transport). CORS is irrelevant on a 101: the
      // browser WebSocket handshake isn't CORS-gated, and auth is a first socket
      // message (see docs/live-query-ws.md). Every other path is withCors'd
      // exactly as before — SSE and all REST unchanged.
      if (isWebSocketUpgrade(request)) return res;
      return withCors(res);
    } catch (err) {
      console.error(`[router ${request.method} ${url.pathname}]`, err);
      noteRouterFailure(stub, err, ctx);
      return json({ error: "Internal server error" }, 500);
    }
  },
};

/**
 * Count a platform failure of the vault's Durable Object (CPU or memory
 * limit, reset on a code update, overload) in that vault's own health
 * counters (T-411, health.ts), after the response. An exception the object's
 * own code threw is already counted inside it, so only platform kinds go
 * here. Best-effort: the object may still be resetting; a lost count is
 * acceptable, a broken response is not.
 */
function noteRouterFailure(stub: DurableObjectStub, err: unknown, ctx: ExecutionContext | undefined): void {
  const kind = routerFailureKind(err);
  if (!kind) return;
  const p = (stub as unknown as DurableObjectStub<VaultDO>).recordRouterFailure(kind).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(p);
}

/**
 * Hand a request to its vault's DO with a body the router controls, and finish with the caller's body before the
 * DO's answer leaves here. The engine refuses an oversized JSON body after reading only up to its cap (core K-2), so
 * the DO can answer 413 with part of a streamed body still unsent. Piped straight through, the router would go on
 * reading the caller's stream after the answer is out: "Can't read from request stream after response has been
 * sent", which local workerd answers by restarting the worker. And a body left half-read holds the connection, so
 * the next request waits behind it. So once the DO has answered 413, the rest of the caller's body is read and thrown
 * away (at most {@link ROUTER_DRAIN_BYTES} more, for at most {@link ROUTER_DRAIN_MS}), then cancelled; any other
 * early answer cancels it at once. A body the DO read to its end is already done.
 */
const ROUTER_DRAIN_BYTES = 16 * 1024 * 1024;
const ROUTER_DRAIN_MS = 2000;
export async function forwardToVault(stub: { fetch(req: Request): Promise<Response> }, url: string, request: Request): Promise<Response> {
  if (!request.body) return stub.fetch(new Request(url, request));
  const header = request.headers.get("content-length");
  const declared = header !== null && /^\d+$/.test(header.trim()) ? Number(header) : NaN;
  // A body of known length stays one (the DO and the engine read Content-Length to refuse early).
  const pass: TransformStream<Uint8Array, Uint8Array> = Number.isSafeInteger(declared)
    ? new FixedLengthStream(declared)
    : new TransformStream<Uint8Array, Uint8Array>();
  const reader = request.body.getReader();
  const writer = pass.writable.getWriter();
  let answered!: () => void;
  const answeredP = new Promise<"answered">((resolve) => (answered = () => resolve("answered")));
  let finished = false;
  // The pump's read still waiting when the DO answered: the drain takes it over (a reader has one read at a time).
  let inflight: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  // Caller → DO. The answer ends every wait: a caller that stalls mid-body, or a write the DO will never read. A
  // write or close left behind settles quietly.
  const pump = (async (): Promise<void> => {
    try {
      for (;;) {
        inflight = reader.read();
        const step = await Promise.race([inflight, answeredP]);
        if (step === "answered") return;
        inflight = null;
        if (step.done) {
          finished = true;
          await Promise.race([writer.close().catch(() => {}), answeredP]);
          return;
        }
        const wrote = writer.write(step.value).then(() => "written" as const, () => "broken" as const);
        const next = await Promise.race([wrote, answeredP]);
        if (next !== "written") return;
      }
    } catch {
      // the caller's body broke: nothing more to hand the DO
    }
  })();
  let status = 0;
  try {
    const res = await stub.fetch(new Request(url, { method: request.method, headers: request.headers, body: pass.readable, redirect: request.redirect }));
    status = res.status;
    return res;
  } finally {
    answered();
    await pump;
    // Only the engine's body cap (413, after sign-in) drains; any other early answer (a refusal before sign-in among
    // them) cancels at once, so whoever is refused never holds the refusal open (the DO's own dropUnreadBody already
    // drained a small declared body).
    if (!finished && status === 413) {
      // The writer is left as it is: erroring it (abort) is reported as an uncaught error on the DO's side of the hop.
      let seen = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), ROUTER_DRAIN_MS)));
      try {
        while (seen <= ROUTER_DRAIN_BYTES) {
          const read = inflight ?? reader.read();
          inflight = null;
          const step = await Promise.race([read, late]);
          if (step === "late" || step.done) break;
          seen += step.value?.byteLength ?? 0;
        }
      } catch {
        // a broken body has nothing left to read
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (!finished) await reader.cancel().catch(() => {});
  }
}
