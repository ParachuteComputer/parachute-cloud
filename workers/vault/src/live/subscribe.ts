/**
 * Live-query SSE subscribe route in the DO: `GET /vault/<name>/api/subscribe` without `Upgrade: websocket`. One
 * `event: snapshot` of the matching (scoped) records, then live `upsert` / `remove` events, `:` keepalives every
 * ~25s. Auth and scope are resolved by the caller (the DO's fetch); the query, the snapshot and every live decision
 * are the engine's (`@openparachute/core/src/live/`, T-700 C-4), the same code the WebSocket path runs:
 *
 *   - the query is `validateWsSubscribeQuery` (same refusals as the WebSocket upgrade, plus `include_body` /
 *     `include_content` and `snapshot=full|none`);
 *   - the snapshot is `prepareLiveSubscription`: at most 5,000 records (`truncated: true` past that),
 *     `snapshot=none` reads nothing on a whole-vault key and only ids on a narrowed one.
 *
 * SSE sends the snapshot as ONE event (the WebSocket's chunks joined), so its bytes stay `{"notes":[...]}` for an
 * ordinary snapshot; a cut one adds `"truncated":true`, a `snapshot=none` one is `{"mode":"none","notes":[]}`.
 *
 * MAX_STREAM_LIFETIME: an open SSE stream pins the DO awake and bills duration. After ~15 min the stream closes
 * cleanly; the client reconnects and re-snapshots. The WebSocket path is the one that hibernates.
 */
import type { Store } from "@openparachute/core/src/types.js";
import type { TagScopeCtx } from "@openparachute/core/src/rest/host.js";
import { prepareLiveSubscription, subscriptionCapResponse, validateWsSubscribeQuery } from "@openparachute/core/src/live/index.js";
import { json } from "@openparachute/core/src/rest/json.js";
import { scopeFolders } from "@openparachute/core/src/rest/scope.js";
import { NO_PRIVATE_TAGS } from "../cloud-scope.js";
import { sseFrame, sseLiveSink, type SubscriptionHandle, type SubscriptionManager } from "./subscriptions.js";

/** Keepalive interval — `:` comment every ~25s to defeat idle-proxy timeouts. */
const KEEPALIVE_MS = 25_000;

/** Max wall-clock a single stream stays open before a clean server close (the client re-snapshots on reconnect). */
const MAX_STREAM_LIFETIME_MS = 15 * 60_000;

/** The WebSocket snapshot frames as the one SSE snapshot event's data. */
export function sseSnapshotData(frames: string[]): Record<string, unknown> {
  const notes: unknown[] = [];
  let truncated = false;
  let none = false;
  for (const f of frames) {
    const frame = JSON.parse(f) as { notes?: unknown[]; truncated?: boolean; mode?: string };
    if (frame.mode === "none") none = true;
    if (frame.truncated) truncated = true;
    if (frame.notes) notes.push(...frame.notes);
  }
  return { ...(none ? { mode: "none" } : {}), notes, ...(truncated ? { truncated: true } : {}) };
}

export async function handleSubscribe(
  req: Request,
  store: Store,
  tagScope: TagScopeCtx,
  manager: SubscriptionManager,
  /** A typed key's grant (T-476) and the key's name: the stream closes once the grant is no longer that key's in force. */
  grant?: { id: string; keyName: string | null },
  /** Who the stream is opened for: the vault closes it when that account is barred (a member's cut, a handover) or
   *  that key is revoked. */
  who?: { actor: string | null; jti: string | null },
): Promise<Response> {
  if (req.method !== "GET") {
    return json({ error: "Method not allowed", message: "subscribe is GET-only" }, 405);
  }
  const validated = validateWsSubscribeQuery(new URL(req.url));
  if ("error" in validated) return validated.error;
  // A scope that names nothing sees nothing; the engine reads an empty list as the whole vault, so it is refused here.
  if (tagScope.raw !== null && tagScope.raw.length === 0) {
    return json({ error: "Forbidden", error_type: "tag_scope_violation", message: "This key's scope names no type." }, 403);
  }

  let prepared;
  try {
    prepared = await prepareLiveSubscription({
      store,
      queryOpts: validated.queryOpts,
      includeContent: validated.includeContent,
      snapshotNone: validated.snapshotNone,
      tagScopeRaw: tagScope.raw,
      scopedPaths: scopeFolders(tagScope.allowed),
      skillsPin: tagScope.skillsPin ?? null,
      privateTags: NO_PRIVATE_TAGS,
    });
  } catch (e: any) {
    if (e && e.name === "QueryError") {
      return json({ error: e.message, code: e.code ?? "INVALID_QUERY" }, 400);
    }
    throw e;
  }

  // Cap check BEFORE opening a stream (a real 503); register re-checks for the rare interleave.
  if (!manager.hasCapacity()) return subscriptionCapResponse();

  // ---- Build the SSE stream ----
  let handle: SubscriptionHandle | null = null;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let lifetime: ReturnType<typeof setTimeout> | null = null;

  const queue: string[] = [];
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cancelled = false;
  const encoder = new TextEncoder();

  const clearTimers = () => {
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = null;
    }
    if (lifetime) {
      clearTimeout(lifetime);
      lifetime = null;
    }
  };

  const flushQueue = () => {
    if (!controllerRef || cancelled) return;
    while (queue.length > 0) {
      const frame = queue.shift()!;
      try {
        controllerRef.enqueue(encoder.encode(frame));
      } catch {
        cancelled = true;
        return;
      }
      handle?.flushed();
    }
  };

  // SSE sink over the stream queue. `send(event, data)` and the `:` keepalive
  // comment both route through this same push → the emitted bytes are identical
  // to the pre-WS-migration SSE contract (surface-client parses them unchanged).
  const push = (frame: string): boolean => {
    if (cancelled) return false;
    queue.push(frame);
    flushQueue();
    return true;
  };
  const sink = sseLiveSink(push, () => {
    // The hub can drop a stream itself (a failed write, a full buffer): close the handle too, so the manager forgets
    // the stream's grant (idempotent; the hub has already let the subscription go).
    handle?.close();
    if (cancelled) return;
    cancelled = true;
    clearTimers();
    try {
      controllerRef?.close();
    } catch {
      /* already closed */
    }
  });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      // 1. Snapshot first (flushed on this tick, before any live event).
      queue.push(sseFrame("snapshot", sseSnapshotData(prepared.frames)));

      // 2. Register the live subscription synchronously (hook dispatch is
      //    deferred to a microtask, so no live event can slip in front).
      handle = manager.register({
        matcher: prepared.matcher,
        tagScopeAllowed: prepared.tagScopeAllowed,
        tagScopeRaw: tagScope.raw,
        skillsPin: tagScope.skillsPin ?? null,
        heldIds: prepared.heldIds,
        lean: prepared.lean,
        ...(grant ? { grant: grant.id, keyName: grant.keyName } : {}),
        actor: who?.actor ?? null,
        jti: who?.jti ?? null,
        sink,
      });
      if (!handle) {
        flushQueue();
        try {
          controller.close();
        } catch {
          /* noop */
        }
        cancelled = true;
        return;
      }

      flushQueue();

      // 3. Keepalive comments + the stream-lifetime cap.
      keepalive = setInterval(() => {
        if (cancelled) return;
        push(":\n\n"); // the keepalive comment
      }, KEEPALIVE_MS);
      lifetime = setTimeout(() => {
        // Clean close → client reconnects + re-snapshots (no-replay contract).
        handle?.close();
      }, MAX_STREAM_LIFETIME_MS);
    },
    pull() {
      flushQueue();
    },
    cancel() {
      cancelled = true;
      clearTimers();
      handle?.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
