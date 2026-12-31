/**
 * Live-query WebSocket binding — the hibernatable transport for
 * `GET /vault/<name>/api/subscribe` with an `Upgrade: websocket` header
 * (WS-hibernation migration, 2026-07-04; decision
 * `Decisions/2026-07-04-live-query-ws-hibernation`, contract
 * `docs/live-query-ws.md`).
 *
 * This module is Cloud's own half: the versioned per-socket attachment (what
 * survives eviction), its size guard, the 4503 close code, and the revocation
 * tracker for the sweep. The query, snapshot framing, first-message parsing and
 * every fan-out decision are the engine's (`@openparachute/core/src/live/`,
 * T-700 C-4). The DO integration (accept, rehydrate, sweep, handlers) lives in
 * `vault-do.ts`: it needs `this.ctx`.
 *
 * ## Why an attachment, not DO storage
 * A hibernated DO loses ALL in-memory state; only `serializeAttachment` (≤16 KB)
 * survives per socket. We store the RAW query string (not the parsed/expanded
 * matcher) so rehydration re-runs the SAME `parse + buildLiveMatcher` path the
 * live subscription was born from — one format, no drift. Single-DO-per-vault
 * makes write → wake → rehydrate(awaited) → apply-write → hook → dispatch clean
 * by construction.
 *
 * ## First-message auth (design fork 2, ratified)
 * Browsers can't set headers on a WebSocket and the hub ws-bridge drops
 * subprotocols, so auth is the FIRST socket message (`{"type":"auth","token"}`).
 * The socket is accepted pre-auth (bounded by the per-vault cap + a
 * pending-socket sweep) and no data flows until auth succeeds. Close codes are
 * visible to browser JS: 4400 protocol, 4401 unauthorized/expired/revoked,
 * 4403 scope, 4408 auth-timeout.
 */
import { defaultRevocationFetcher, REVOCATION_CACHE_TTL_MS } from "@openparachute/scope-guard";
import type { RevocationFetcher } from "@openparachute/scope-guard";
import { WS_CLOSE as ENGINE_WS_CLOSE } from "@openparachute/core/src/live/index.js";

/** Attachment schema version — bumped on any breaking shape change; a mismatch
 *  on rehydration closes the socket (4400) rather than mis-parsing stale state. */
export const WS_ATTACHMENT_VERSION = 1 as const;

/** Serialized-attachment size guard. Under workerd's 16,384-byte
 *  `serializeAttachment` hard limit, with headroom for the auth fields added at
 *  ready-time (all small — the dominant term is the raw query string `q`). */
export const MAX_ATTACHMENT_BYTES = 15_000;

/** The engine's close codes (4400 protocol, 4401 unauthorized, 4403 scope, 4408 auth timeout), and Cloud's 4503. */
export const WS_CLOSE = {
  ...ENGINE_WS_CLOSE,
  /** The vault is busy (an import is replaying into it); reconnect later. */
  UNAVAILABLE: 4503,
} as const;

/**
 * Per-socket state that survives hibernation/eviction (`serializeAttachment`).
 * Versioned; store the RAW query string, never the parsed matcher.
 */
export interface WsAttachment {
  v: typeof WS_ATTACHMENT_VERSION;
  state: "pending" | "ready";
  /** RAW query string incl. leading `?` (e.g. `?tag=watch&include_body=false`). Rehydration and auth-time both
   *  reconstruct a URL from it and re-run the engine's `validateWsSubscribeQuery`, so the lean shape
   *  (`include_body=false` / `include_content=false`) is kept across every wake with the query itself. */
  q: string;
  /** Granted scopes for the vault (ready only) — the re-auth narrow check. */
  scopeRaw: string[] | null;
  /** JWT `exp` (epoch SECONDS) or null (operator bearer / no exp). */
  exp: number | null;
  /** JWT `jti` or null — the sweep's revocation check. */
  jti: string | null;
  /** JWT `iat` (epoch SECONDS) or null/absent — the sweep's handover-cut check (T-446). */
  iat?: number | null;
  actor: string | null;
  via: string | null;
  clientId: string | null;
  /** A typed key's grant id and key name (T-476), and the types and folders it is held to: a rehydrated socket keeps its scope. */
  grant?: string | null;
  keyName?: string | null;
  scoped?: string[] | null;
  scopedPaths?: string[] | null;
  /** T-641 C3: `permissions.skills_pin` frozen for this socket across hibernation & re-auth. */
  skillsPin?: string | null;
  /** epoch ms the socket was accepted (the pending-auth deadline base). */
  connectedAt: number;
  /** Opaque per-socket id (logging / debugging). */
  subId: string;
  /** The vault the socket was opened on (T-576): a vault not yet made is made by the socket's first good auth message,
   *  and nothing else in the object knows its name by then. Absent on sockets accepted before. */
  vault?: string;
}

/** Build the initial PENDING attachment from the raw query string, guarding the
 *  serialized size. `tooLarge` → the upgrade is refused with 400. */
export function buildPendingAttachment(rawQuery: string, vault?: string): { attachment: WsAttachment } | { tooLarge: true } {
  const attachment: WsAttachment = {
    v: WS_ATTACHMENT_VERSION,
    state: "pending",
    q: rawQuery,
    scopeRaw: null,
    exp: null,
    jti: null,
    actor: null,
    via: null,
    clientId: null,
    connectedAt: Date.now(),
    subId: crypto.randomUUID(),
    ...(vault ? { vault } : {}),
  };
  if (attachmentBytes(attachment) > MAX_ATTACHMENT_BYTES) return { tooLarge: true };
  return { attachment };
}

/** Serialized byte length of an attachment (the `serializeAttachment` payload). */
export function attachmentBytes(att: WsAttachment): number {
  return new TextEncoder().encode(JSON.stringify(att)).byteLength;
}

/**
 * Parse + version-check a deserialized attachment. Returns null when it's
 * absent, the wrong shape, or a version mismatch — the caller closes 4400
 * (never mis-parse stale state into a live subscription).
 */
export function parseAttachment(raw: unknown): WsAttachment | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  if (a.v !== WS_ATTACHMENT_VERSION) return null;
  if (a.state !== "pending" && a.state !== "ready") return null;
  if (typeof a.q !== "string") return null;
  if (typeof a.connectedAt !== "number") return null;
  if (
    "scopedPaths" in a &&
    a.scopedPaths !== undefined &&
    a.scopedPaths !== null &&
    (!Array.isArray(a.scopedPaths) || a.scopedPaths.some((p) => typeof p !== "string"))
  ) {
    return null;
  }
  return a as unknown as WsAttachment;
}

/**
 * Best-effort revocation tracker for the sweep — reuses scope-guard's revocation
 * wire (`<origin>/.well-known/parachute-revocation.json`) + its 60s TTL, with a
 * per-origin single-flight cache. Posture DIFFERS from auth-time on purpose: an
 * already-authed socket passed full validation (incl. fail-closed revocation) at
 * auth time, so here we close ONLY on a CONFIRMED revocation (a good list that
 * contains the jti). A revocation-list outage leaves the socket open until its
 * `exp` (the exp-sweep's bound), rather than mass-closing live sockets on a
 * transient hub blip — fail-OPEN for already-authed connections.
 */
export class RevocationTracker {
  private cache = new Map<string, { jtis: Set<string>; fetchedAt: number; good: boolean }>();
  private inFlight = new Map<string, Promise<void>>();
  constructor(
    private readonly fetcher: RevocationFetcher = defaultRevocationFetcher,
    private readonly ttlMs: number = REVOCATION_CACHE_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  private async refresh(origin: string): Promise<void> {
    let flight = this.inFlight.get(origin);
    if (flight) return flight;
    flight = (async () => {
      try {
        const body = await this.fetcher(origin);
        this.cache.set(origin, { jtis: new Set(body.jtis ?? []), fetchedAt: this.now(), good: true });
      } catch {
        const prev = this.cache.get(origin);
        if (prev) prev.fetchedAt = this.now(); // keep last-good; retry next TTL
        else this.cache.set(origin, { jtis: new Set(), fetchedAt: this.now(), good: false });
      } finally {
        this.inFlight.delete(origin);
      }
    })();
    this.inFlight.set(origin, flight);
    return flight;
  }

  /** True only when a CONFIRMED-good revocation list contains `jti`. */
  async isRevoked(origin: string, jti: string): Promise<boolean> {
    const st = this.cache.get(origin);
    if (!st || this.now() - st.fetchedAt > this.ttlMs) await this.refresh(origin);
    const cur = this.cache.get(origin);
    return !!cur && cur.good && cur.jtis.has(jti);
  }
}
