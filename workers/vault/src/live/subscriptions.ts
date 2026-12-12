/**
 * Live-query subscriptions on Cloud: the Durable Object's adapter over the engine's live code
 * (`@openparachute/core/src/live/`, T-700 C-4). The engine decides what each change means to each subscriber
 * (upsert, remove or nothing; the lean shape; tag scope, read again at every event; held ids; grants) and frames
 * it; this file only wires the DO's own hook registry into the engine's {@link LiveHub} and renders frames for
 * Cloud's two transports:
 *
 *   - WebSocket (hibernatable, `vault-do.ts`): the engine's frames go out as they are (`createWsLiveSink`).
 *   - SSE (`subscribe.ts`): each frame `{type, ...data}` becomes `event: <type>\ndata: <data>\n\n`, the bytes the
 *     SSE route always sent.
 *
 * One DO is one vault, so the vault name is a constant and every write and every open stream for the vault meet
 * in this object (no cross-process dispatch).
 *
 * What stays Cloud's: a typed key's grant is checked against the key's own name before each event
 * (`grants.ts` `grantInForce`: a grant filed for another key under the same id never opens to it), and SSE skips
 * `attachment.transcribed` (a WebSocket event since T-701 W5; the SSE wire never carried it).
 */
import type { Store } from "@openparachute/core/src/types.js";
import type { AttachmentTranscribedEvent, HookEvent, HookRegistry, NoteHookPayload } from "@openparachute/core/src/hooks.js";
import {
  LiveHub,
  WS_CLOSE,
  type DispatchContext,
  type LiveSink,
  type LiveSubscriptionHandle,
  type RegisterLiveSubscriptionArgs,
} from "@openparachute/core/src/live/index.js";
import { NO_PRIVATE_TAGS } from "../cloud-scope.js";
import { grantInForce } from "../grants.js";

export type SubscriptionHandle = LiveSubscriptionHandle;

/** SSE wire frame: `event: <name>\ndata: <json>\n\n`. The one place SSE bytes are formatted. */
export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Events the SSE wire carries. `attachment.transcribed` is WebSocket-only (T-701 W5). */
const SSE_EVENTS = new Set(["snapshot", "upsert", "remove"]);

/** A {@link LiveSink} over an SSE stream: an engine frame `{type, ...data}` is written as `event: type` / `data: data`. */
export function sseLiveSink(push: (frame: string) => boolean, onClose: () => void): LiveSink {
  return {
    send(frame: string): boolean {
      const { type, ...data } = JSON.parse(frame) as Record<string, unknown>;
      if (!SSE_EVENTS.has(String(type))) return true;
      return push(sseFrame(String(type), data));
    },
    close(): void {
      onClose();
    },
  };
}

export interface RegisterArgs extends Omit<RegisterLiveSubscriptionArgs, "vaultName"> {
  /** The key the grant was given to (T-476): the grant must still be that key's. */
  keyName?: string | null;
  /** The account the stream was opened for (the token's subject): a member's cut or a handover closes that account's alone. */
  actor?: string | null;
  /** The token's `jti`: revoking that key closes the stream at once. */
  jti?: string | null;
}

export class SubscriptionManager {
  private readonly hub: LiveHub;
  private hooksRegistered = false;
  private unregisters: Array<() => void> = [];
  /** Subscriptions under a typed key's grant, with the key's name (closed when the grant stops being that key's). */
  private readonly keyed = new Map<SubscriptionHandle, { grant: string; keyName: string | null }>();
  /** Who each subscription was opened for (closed when the vault bars that account or revokes that key). */
  private readonly owners = new Map<SubscriptionHandle, { actor: string | null; jti: string | null }>();
  private readonly resolveVault: () => string;

  constructor(
    private readonly registry: HookRegistry,
    opts: { resolveVault: () => string; maxPerVault?: number },
  ) {
    this.hub = new LiveHub({ maxPerVault: opts.maxPerVault });
    this.resolveVault = opts.resolveVault;
  }

  hasCapacity(): boolean {
    return this.hub.hasCapacity(this.resolveVault());
  }

  get size(): number {
    return this.hub.size;
  }

  register(args: RegisterArgs): SubscriptionHandle | null {
    const { keyName, actor, jti, ...rest } = args;
    const vaultName = this.resolveVault();
    if ((rest.countsTowardCap ?? true) && !this.hub.hasCapacity(vaultName)) return null;
    this.ensureHooks();
    const inner = this.hub.register({ ...rest, vaultName });
    if (!inner) return null;
    const handle: SubscriptionHandle = {
      flushed: inner.flushed,
      close: (code, reason) => {
        this.keyed.delete(handle);
        this.owners.delete(handle);
        inner.close(code, reason);
      },
    };
    if (rest.grant) this.keyed.set(handle, { grant: rest.grant, keyName: keyName ?? null });
    if (actor || jti) this.owners.set(handle, { actor: actor ?? null, jti: jti ?? null });
    return handle;
  }

  /**
   * Close every subscription opened for `actor` now (4401), leaving everyone else's open: a member's cut or a
   * handover bars one account, and only that account's streams end (R4-P2-04; each reconnects through the door that
   * now refuses it). A WebSocket the DO registers here without an actor is closed by its own sweep instead.
   */
  closeActor(actor: string, reason: string): void {
    for (const [handle, o] of [...this.owners]) if (o.actor === actor) handle.close(WS_CLOSE.UNAUTHORIZED, reason);
  }

  /** Close every subscription opened with the key `jti` now (4401): a revoked key's SSE streams end with its sockets. */
  closeJti(jti: string, reason: string): void {
    for (const [handle, o] of [...this.owners]) if (o.jti === jti) handle.close(WS_CLOSE.UNAUTHORIZED, reason);
  }

  /** Close every subscription under grant `id` now (T-476: ending a typed key closes its live streams at once). */
  closeGrant(id: string): void {
    for (const [handle, k] of [...this.keyed]) if (k.grant === id) handle.close(WS_CLOSE.UNAUTHORIZED, "grant ended");
    this.hub.closeGrant(this.resolveVault(), id);
  }

  /** Fan an `attachment.transcribed` event (T-701 §4.3) out to the subscribers whose grant, scope and query cover its note. */
  async dispatchAttachmentTranscribed(payload: AttachmentTranscribedEvent, store: Store): Promise<void> {
    if (this.hub.size === 0) return;
    this.closeGrantsNotTheKeys(store);
    await this.hub.dispatchAttachmentTranscribed(payload, store, this.context());
  }

  /**
   * Close every subscription (each sink closes; an SSE client reconnects and re-snapshots, a WS client re-opens and
   * re-authenticates) while keeping the hooks for the next ones (shutdown). A handover or a member's cut closes one
   * account's streams instead ({@link closeActor}).
   */
  closeAll(): void {
    this.keyed.clear();
    this.owners.clear();
    this.hub.closeAll();
  }

  shutdown(): void {
    this.detachHooks();
    this.closeAll();
  }

  /**
   * Unregister the hook callbacks WITHOUT closing any sink: a hibernation eviction in tests (the vitest pool can't
   * evict a SQLite DO, and its store persists, so a fresh manager must first detach the stale one's hooks).
   */
  detachHooks(): void {
    for (const u of this.unregisters) u();
    this.unregisters = [];
    this.hooksRegistered = false;
  }

  private context(): DispatchContext {
    return { vaultName: this.resolveVault(), privateTags: NO_PRIVATE_TAGS };
  }

  /** A grant that ended, or is no longer the key's, closes its subscriptions before an event reaches them. */
  private closeGrantsNotTheKeys(store: Store): void {
    for (const [handle, k] of [...this.keyed]) {
      if (grantInForce(store, k.grant, k.keyName) === null) handle.close(WS_CLOSE.UNAUTHORIZED, "grant ended");
    }
  }

  private ensureHooks(): void {
    if (this.hooksRegistered) return;
    this.hooksRegistered = true;
    const onNoteEvent = (event: HookEvent) => (payload: NoteHookPayload, store: Store) => {
      if (this.hub.size === 0) return;
      this.closeGrantsNotTheKeys(store);
      this.hub.dispatchNoteEvent(event, payload, store, this.context());
    };
    // NO `when`: a subscription must see every event to see a record leave its set.
    this.unregisters.push(
      this.registry.onNote({ name: "live-subscribe:created", event: "created", handler: onNoteEvent("created") }),
      this.registry.onNote({ name: "live-subscribe:updated", event: "updated", handler: onNoteEvent("updated") }),
      this.registry.onNote({ name: "live-subscribe:deleted", event: "deleted", handler: onNoteEvent("deleted") }),
    );
  }
}
