/**
 * Live-query subscription registry — the DO backend of vault's live-query fan-out
 * (`parachute-vault/src/subscriptions.ts`). A second consumer of core's
 * post-commit hook dispatcher, alongside the durable webhook sink; a
 * subscription is ephemeral (connection-scoped, drives a live UI).
 *
 * ## Two transports, one contract (WS-hibernation migration, 2026-07-04)
 *
 * The manager is transport-agnostic: it emits abstract `(event, data)` tuples
 * and a {@link SubscriptionSink} renders them for its wire.
 *   - {@link SseSink} renders `event:`/`data:` frames — bytes UNCHANGED from the
 *     original SSE contract (surface-client parses them identically).
 *   - {@link WsSink} renders a WebSocket message `{ type: event, ...data }` — the
 *     SSE `event:` name folds into a `type` discriminator; the inner payload
 *     (`note` / `id` / `notes`) serializes byte-for-byte identically to the SSE
 *     `data:` body. That parity is pinned by the shared frame-corpus fixture.
 * Both share ONE {@link SubscriptionManager}; the WS binding adds hibernation on
 * the cloud (an idle-but-open socket evicts the DO → ~$0 idle), invisible on the
 * wire. See `docs/live-query-ws.md`.
 *
 * ## The single-writer simplification (design §3)
 *
 * In bun, one process-wide manager fans out over MANY vaults, resolving each
 * event's vault from the store handle (`getVaultNameForStore`). In the cloud,
 * ONE DO === one vault === one process, so the manager is per-DO and bound to
 * the DO's OWN hook registry (`store.hooks`, not a module singleton). We keep the
 * vault-keyed structure (minimal divergence from the proven fan-out) but the
 * injected `resolveVault` is a constant `() => <this vault>`. The distributed
 * hazard bun engineers around simply doesn't exist here.
 *
 * ## Security: scope intersection (load-bearing, unchanged from bun)
 *
 * Every `upsert` passes BOTH the subscription predicate AND
 * `noteWithinTagScope` — the same check the REST notes path uses (core
 * `rest/scope.ts`). A typed key's scope comes from its grant (T-476); an
 * unscoped connection passes everything.
 * A `remove` for an out-of-scope note is suppressed (never leak a UUID a token
 * could not have held).
 */
import type { Note, Store } from "@openparachute/core/src/types.js";
import type { DeletedNoteRef, HookEvent, HookRegistry, NoteHookPayload } from "@openparachute/core/src/hooks.js";
import { noteVisibleWithSkillsPin, scrubNoteTagsByScope } from "@openparachute/core/src/rest/scope.js";
import { tagScopeFor } from "../cloud-scope.js";
import type { LiveMatcher } from "@openparachute/core/src/live-match.js";

/** Default per-vault concurrent-subscription cap. Over it → 503. */
export const DEFAULT_MAX_SUBSCRIPTIONS_PER_VAULT = 100;

/**
 * Default bound on a single subscription's pending (unflushed) event buffer.
 * Past this, the stream is closed — it reconnects and re-snapshots rather than
 * the DO growing memory unbounded. Only enforced for flush-tracking sinks (SSE);
 * the WS transport delegates outgoing-buffer bounds to the runtime.
 */
export const DEFAULT_MAX_BUFFERED_EVENTS = 1000;

/**
 * The abstract sink an event is rendered to. The manager calls `send(event,
 * data)`; each transport formats for its wire. Returns `false` when the sink is
 * gone (the manager then drops the subscription).
 */
export interface SubscriptionSink {
  send(event: string, data: unknown): boolean;
  close(): void;
}

interface Subscription {
  readonly vaultName: string;
  readonly matcher: LiveMatcher;
  readonly tagScopeAllowed: Set<string> | null;
  readonly tagScopeRaw: string[] | null;
  readonly skillsPin: string | null;
  readonly held: Set<string> | null;
  /** The grant a typed key's subscription is under (T-476): its id, and whether it is in force now. */
  readonly grant?: { id: string; inForce: () => boolean };
  readonly sink: SubscriptionSink;
  /** SSE tracks unflushed frames to bound DO memory; WS delegates to the runtime. */
  readonly tracksFlush: boolean;
  /** Whether this sub counts against the per-vault manager cap (SSE) — the WS
   *  transport enforces its own cap via `getWebSockets().length` at upgrade. */
  readonly countsTowardCap: boolean;
  buffered: number;
  readonly maxBuffered: number;
  closed: boolean;
}

/** SSE wire frame: `event: <name>\ndata: <json>\n\n`. The ONE place SSE bytes
 *  are formatted (route + tests + SseSink all route through it). */
export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** WebSocket message: `{ type: <event>, ...data }`. The SSE `event:` name folds
 *  into `type`; the inner payload serializes identically to the SSE `data:`
 *  body. The ONE place WS bytes are formatted. */
export function wsFrame(event: string, data: unknown): string {
  const body = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  return JSON.stringify({ type: event, ...body });
}

/** SSE sink: renders `(event, data)` to an SSE frame and hands it to `push`
 *  (the route's stream-queue writer). `push` returns false when the stream is
 *  gone. `comment()` emits a raw `:` keepalive (SSE-only; not part of the
 *  abstract contract). Bytes are byte-identical to the pre-migration SSE path. */
export class SseSink implements SubscriptionSink {
  constructor(
    private readonly push: (frame: string) => boolean,
    private readonly onClose: () => void,
  ) {}
  send(event: string, data: unknown): boolean {
    return this.push(sseFrame(event, data));
  }
  comment(text = ""): boolean {
    return this.push(`:${text}\n\n`);
  }
  close(): void {
    this.onClose();
  }
}

/** WebSocket sink: renders `(event, data)` to a `{ type, ...data }` message and
 *  sends it on the (hibernatable) socket. `sendRaw` is for pre-formatted frames
 *  (chunked snapshots the DO builds directly). A send on a dead socket returns
 *  false → the manager drops the sub. */
export class WsSink implements SubscriptionSink {
  constructor(private readonly ws: WebSocket) {}
  send(event: string, data: unknown): boolean {
    return this.sendRaw(wsFrame(event, data));
  }
  sendRaw(frame: string): boolean {
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }
  close(): void {
    try {
      this.ws.close(1011, "subscription closed");
    } catch {
      /* already closing/closed */
    }
  }
}

export interface AttachmentTranscribedEvent {
  vault: string;
  note_id: string;
  note_path: string | null;
  attachment_id: string;
  path: string;
  mime_type: string;
  status: "done" | "failed";
  transcribe_diarize: "wanted" | "done" | null;
  audio_seconds: number | null;
}

export interface SubscriptionHandle {
  flushed: () => void;
  close: () => void;
}

export class SubscriptionManager {
  private subs = new Set<Subscription>();
  private perVaultCount = new Map<string, number>();
  private hooksRegistered = false;
  private unregisters: Array<() => void> = [];
  private readonly maxPerVault: number;
  private readonly resolveVault: (store: Store) => string | undefined;

  constructor(
    private readonly registry: HookRegistry,
    opts: { resolveVault: (store: Store) => string | undefined; maxPerVault?: number },
  ) {
    this.maxPerVault = opts.maxPerVault ?? DEFAULT_MAX_SUBSCRIPTIONS_PER_VAULT;
    this.resolveVault = opts.resolveVault;
  }

  countForVault(vaultName: string): number {
    return this.perVaultCount.get(vaultName) ?? 0;
  }

  get maxSubscriptionsPerVault(): number {
    return this.maxPerVault;
  }

  hasCapacity(vaultName: string): boolean {
    return this.countForVault(vaultName) < this.maxPerVault;
  }

  get size(): number {
    return this.subs.size;
  }

  register(args: {
    vaultName: string;
    matcher: LiveMatcher;
    tagScopeAllowed: Set<string> | null;
    tagScopeRaw: string[] | null;
    skillsPin?: string | null;
    heldIds?: string[];
    /** A typed key's grant (T-476): the subscription closes on the first event after the grant is no longer in force. */
    grant?: { id: string; inForce: () => boolean };
    sink: SubscriptionSink;
    maxBuffered?: number;
    /** SSE (default true) tracks unflushed frames; WS passes false. */
    tracksFlush?: boolean;
    /** SSE (default true) counts against the per-vault manager cap; WS passes
     *  false — the WS transport caps via `getWebSockets().length` at upgrade. */
    countsTowardCap?: boolean;
  }): SubscriptionHandle | null {
    const countsTowardCap = args.countsTowardCap ?? true;
    const current = this.countForVault(args.vaultName);
    if (countsTowardCap && current >= this.maxPerVault) return null;

    this.ensureHooks();

    const sub: Subscription = {
      vaultName: args.vaultName,
      matcher: args.matcher,
      tagScopeAllowed: args.tagScopeAllowed,
      tagScopeRaw: args.tagScopeRaw,
      skillsPin: args.skillsPin ?? null,
      held: args.tagScopeRaw === null && !args.skillsPin ? null : new Set(args.heldIds ?? []),
      ...(args.grant ? { grant: args.grant } : {}),
      sink: args.sink,
      tracksFlush: args.tracksFlush ?? true,
      countsTowardCap,
      buffered: 0,
      maxBuffered: args.maxBuffered ?? DEFAULT_MAX_BUFFERED_EVENTS,
      closed: false,
    };
    this.subs.add(sub);
    if (countsTowardCap) this.perVaultCount.set(args.vaultName, current + 1);

    return {
      flushed: () => {
        if (sub.buffered > 0) sub.buffered--;
      },
      close: () => this.remove(sub),
    };
  }

  private remove(sub: Subscription): void {
    if (sub.closed) return;
    sub.closed = true;
    this.subs.delete(sub);
    if (sub.countsTowardCap) {
      const n = this.perVaultCount.get(sub.vaultName) ?? 0;
      if (n <= 1) this.perVaultCount.delete(sub.vaultName);
      else this.perVaultCount.set(sub.vaultName, n - 1);
    }
    try {
      sub.sink.close();
    } catch {
      /* sink may already be torn down */
    }
  }

  private emit(sub: Subscription, event: string, data: unknown): void {
    if (sub.closed) return;
    if (sub.tracksFlush && sub.buffered >= sub.maxBuffered) {
      this.remove(sub);
      return;
    }
    const ok = sub.sink.send(event, data);
    if (!ok) {
      this.remove(sub);
      return;
    }
    if (sub.tracksFlush) sub.buffered++;
  }

  private ensureHooks(): void {
    if (this.hooksRegistered) return;
    this.hooksRegistered = true;
    const onNoteEvent = (event: HookEvent) => (payload: NoteHookPayload, store: Store) => {
      this.dispatch(event, payload, store);
    };
    // NO `when` — a subscription must see all events to detect set-exit.
    this.unregisters.push(
      this.registry.onNote({ name: "live-subscribe:created", event: "created", handler: onNoteEvent("created") }),
      this.registry.onNote({ name: "live-subscribe:updated", event: "updated", handler: onNoteEvent("updated") }),
      this.registry.onNote({ name: "live-subscribe:deleted", event: "deleted", handler: onNoteEvent("deleted") }),
    );
  }

  private dispatch(event: HookEvent, payload: NoteHookPayload, store: Store): void {
    const vaultName = this.resolveVault(store);
    if (!vaultName) return;
    if (this.subs.size === 0) return;

    for (const sub of this.subs) {
      if (sub.closed) continue;
      if (sub.vaultName !== vaultName) continue;
      // A typed key's grant ended some way this vault wasn't told about directly: close on this event (T-476).
      if (sub.grant && !sub.grant.inForce()) {
        this.remove(sub);
        continue;
      }

      if (event === "deleted") {
        const ref = payload as DeletedNoteRef;
        // A narrowed subscription can't tell a hidden record's delete from a visible one's (the event has only its
        // id), so it is told only for a record it already holds: naming any other id would show a hidden record existed.
        if (sub.tagScopeRaw !== null || sub.skillsPin) {
          if (sub.held?.has(ref.id)) {
            this.emit(sub, "remove", { id: ref.id });
            sub.held.delete(ref.id);
          }
          continue;
        }
        this.emit(sub, "remove", { id: ref.id });
        continue;
      }

      const note = payload as Note;
      // A typed key's scope is read from the hierarchy now, at every event (a subtype moved after it subscribed is
      // seen, or dropped, at once: the box's expandTokenTagScopeNow).
      const allowed = sub.tagScopeRaw === null ? sub.tagScopeAllowed : tagScopeFor(store, sub.tagScopeRaw).allowed;
      const inScope = noteVisibleWithSkillsPin(store.db as never, note, allowed, sub.tagScopeRaw, sub.skillsPin);
      const matches = sub.matcher.match(note) && inScope;

      if (matches) {
        sub.held?.add(note.id);
        this.emit(sub, "upsert", { note: scrubNoteTagsByScope(note, allowed, sub.tagScopeRaw) });
      } else if (event === "updated" && (inScope || sub.held?.has(note.id))) {
        sub.held?.delete(note.id);
        this.emit(sub, "remove", { id: note.id });
      }
    }
  }

  /**
   * Broadcast an `attachment.transcribed` event (T-701 §4.3) to matching live WebSocket subscribers,
   * enforcing grant validity, tag scope, `skills_pin`, and the subscription's query matcher so
   * out-of-scope subscribers never see it.
   */
  broadcastAttachmentTranscribed(store: Store, note: Note, payload: AttachmentTranscribedEvent): void {
    const vaultName = this.resolveVault(store);
    if (!vaultName || this.subs.size === 0) return;

    for (const sub of this.subs) {
      if (sub.closed) continue;
      if (sub.vaultName !== vaultName) continue;
      if (!(sub.sink instanceof WsSink)) continue;
      if (sub.grant && !sub.grant.inForce()) {
        this.remove(sub);
        continue;
      }
      const allowed = sub.tagScopeRaw === null ? sub.tagScopeAllowed : tagScopeFor(store, sub.tagScopeRaw).allowed;
      const inScope = noteVisibleWithSkillsPin(store.db as never, note, allowed, sub.tagScopeRaw, sub.skillsPin);
      if (!inScope || !sub.matcher.match(note)) continue;
      this.emit(sub, "attachment.transcribed", payload);
    }
  }

  /**
   * Close every live subscription (each sink closes; an SSE client reconnects and re-snapshots, a WS client re-opens
   * and re-authenticates) while keeping the hooks for the next ones. A handover (T-446) uses it so a stream the
   * previous owner opened before the handover doesn't keep receiving the new owner's writes.
   */
  /** Close every subscription under grant `id` now (T-476: ending a typed key closes its live sockets at once). */
  closeGrant(id: string): void {
    for (const sub of Array.from(this.subs)) if (sub.grant?.id === id) this.remove(sub);
  }

  closeAll(): void {
    for (const sub of Array.from(this.subs)) this.remove(sub);
  }

  shutdown(): void {
    this.detachHooks();
    for (const sub of Array.from(this.subs)) this.remove(sub);
  }

  /**
   * Unregister the post-commit hook callbacks WITHOUT closing any sink. Used to
   * simulate a hibernation eviction in tests: in production the DO teardown
   * discards the whole manager (and the store's hook registry with it), but in
   * the vitest harness the store persists, so a fresh manager must first detach
   * the stale one's hooks or they'd double-dispatch to abandoned subs. Distinct
   * from {@link shutdown}, which ALSO closes every sink (a real teardown).
   */
  detachHooks(): void {
    for (const u of this.unregisters) u();
    this.unregisters = [];
    this.hooksRegistered = false;
  }
}

/** Serialize a snapshot SSE frame (exported for the SSE route + tests). */
export function snapshotFrame(notes: Note[]): string {
  return sseFrame("snapshot", { notes });
}
