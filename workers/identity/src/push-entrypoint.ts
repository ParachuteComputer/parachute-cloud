/**
 * The `Push` entrypoint (T-668 3.1, plan §4.1 item 5): the vault worker's outbox drain hands its due notification
 * events here over a service binding (vault wrangler.toml `[[services]] binding = "PUSH"`, `entrypoint = "Push"`),
 * one call per alarm wake. Reachable only through a binding: a named entrypoint answers no public route.
 *
 * Each event is checked again here at send time (push-send.ts deliverVaultEvent): the person still reaches the vault,
 * mutes, devices, detail. The answer says, per event, whether the vault should try again (`retry`: nothing went out
 * and a push service was unreachable); everything else is done with, sent or not. With no VAPID keys configured this
 * door doesn't push: `pushing: false`, and the vault drops what it queued.
 *
 * Words cross the binding (the record's title and first words, read at send time) and are never logged here.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { deliverVaultEvent, pushConfig, type EventSummary, type VaultPushEvent } from "./push-send.ts";

export interface PushDeliverRequest {
  /** The vault's name, as the vault DO knows itself. */
  vault: string;
  events: VaultPushEvent[];
}

export interface PushDeliverAnswer {
  pushing: boolean;
  results: EventSummary[];
}

/** At most this many events per call: one alarm wake's batch. */
export const MAX_EVENTS_PER_CALL = 25;

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);

/** One event as it crossed the binding, held to its shape (a bad one is dropped, never sent). */
export function readEvent(raw: unknown): VaultPushEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.kind !== "notice" && o.kind !== "read") return null;
  const id = str(o.id, 128);
  const person = str(o.for, 128);
  const ts = typeof o.ts === "number" && Number.isFinite(o.ts) && o.ts > 0 ? o.ts : null;
  if (!id || !person || ts === null) return null;
  return {
    kind: o.kind,
    id,
    for: person,
    ts,
    source: str(o.source, 512),
    title: str(o.title, 4096),
    body: str(o.body, 65536),
    target: str(o.target, 256),
    group: str(o.group, 256),
    priority: o.priority === "low" || o.priority === "high" ? o.priority : "normal",
  };
}

/** The work behind the entrypoint, apart from it so the workerd tests call it with their own D1 and network. */
export async function deliverBatch(env: Env, req: PushDeliverRequest, net?: typeof fetch, now?: () => number): Promise<PushDeliverAnswer> {
  const cfg = pushConfig(env);
  if (!cfg) return { pushing: false, results: [] };
  const vault = str(req?.vault, 128);
  const events = Array.isArray(req?.events) ? req.events.slice(0, MAX_EVENTS_PER_CALL) : [];
  if (!vault) return { pushing: true, results: [] };
  const results: EventSummary[] = [];
  // One after another, in the order handed over (the outbox's due order): a `read` must not overtake its notice.
  for (const raw of events) {
    const ev = readEvent(raw);
    if (!ev) continue;
    try {
      results.push(await deliverVaultEvent({ db: env.DB, cfg, fetch: net, now }, vault, ev));
    } catch (e) {
      // A D1 or crypto fault: ask the vault to try again. The error's kind only, never its words or the event's.
      console.error(`event=push_deliver_failed error=${e instanceof Error ? e.name : "unknown"}`);
      results.push({ id: ev.id, kind: ev.kind, sent: 0, refused: 0, unreachable: 0, passed: 0, retry: true });
    }
  }
  const sent = results.reduce((n, r) => n + r.sent, 0);
  console.log(`event=push_deliver events=${results.length} sent=${sent} retry=${results.filter((r) => r.retry).length}`);
  return { pushing: true, results };
}

export class Push extends WorkerEntrypoint<Env> {
  async deliver(req: PushDeliverRequest): Promise<PushDeliverAnswer> {
    return deliverBatch(this.env, req);
  }
}
