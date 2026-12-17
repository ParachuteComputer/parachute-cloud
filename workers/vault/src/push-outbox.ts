/**
 * The vault's notification outbox on Cloud (T-668 3.1, plan §4.1): one key per entry in the DO's key-value storage,
 * `push:due:<next>:<written>:<n>`, so the vault's SQLite keeps the tables it had (CR:116; the box keeps a table instead).
 *
 * KEYED BY WHEN IT IS NEXT DUE (T-668 S2-F1). The key starts with the entry's `next` (zero-padded ms), so the DO's
 * ordered key list is the queue: the first key is the earliest entry ({@link earliestDue} reads one key), and the
 * drain reads only keys up to now ({@link drainOutbox}). A retry moves its entry to a new key at its new time. Before
 * this, keys were by write time (`push:out:<time>:<n>`) and the drain looked at the first 1,000 only, so 1,000 future
 * reminders held back every push behind them. A vault still holding keys of that kind has them moved into due order
 * by its next drain ({@link migrateLegacy}); until then {@link earliestDue} reads them as due now, so the vault wakes.
 *
 * WRITTEN INSIDE THE RECORD'S WRITE (Gate G1). The engine calls the store's `onNotification` synchronously inside the
 * write's `transactionSync` (core store.ts); {@link enqueueNotification} puts the entry there with the DO's `put`,
 * which a SQLite-backed object applies to the same database inside the open transaction, so the record and its entry
 * commit together or roll back together (test/push-outbox.test.ts proves both directions under workerd). One path
 * only: the synchronous `ctx.storage.kv` API is not in the test runtime, so it is not used.
 *
 * AN ENTRY HOLDS NO WORDS: `{kind, id, for, due, attempts, next}`. The record is read when the entry is sent; an
 * entry whose record is gone, or a notice already read, is dropped. Imports, restores and seed packs never send: the
 * engine reports no event for them, and a restore empties the outbox ({@link clearOutbox}).
 *
 * SENT BY THE DRAIN ({@link drainOutbox}), which the DO runs right after a write commits (behind one in-flight guard)
 * and on every alarm wake; the alarm is armed for the earliest entry (`armAt` in vault-do.ts), so a reminder with a
 * `deliver_at` and a retry wake the vault when they come due. A failed hand-over is retried at 1, 5 and 30 minutes and
 * 2 hours, and dropped after 24 hours (the push's own TTL).
 */
import type { NotificationEvent } from "@openparachute/core/src/notifications.js";
import type { Note } from "@openparachute/core/src/types.js";

/** The outbox: keys in the order their entries come due. */
export const OUTBOX_PREFIX = "push:due:";
/** Keys written before T-668 S2-F1, in write order; moved into {@link OUTBOX_PREFIX} by the next drain. */
export const LEGACY_OUTBOX_PREFIX = "push:out:";
/** Keys read, moved or deleted per storage call. */
const PAGE = 128;
/** Retry delays after a failed hand-over (plan §4.1 item 4). */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;
/** An entry this long past its due time is dropped: the push's own TTL. */
export const OUTBOX_GIVE_UP_MS = 24 * 60 * 60_000;
/** At most this many entries per hand-over (the identity worker's MAX_EVENTS_PER_CALL). */
export const DRAIN_BATCH = 25;
/** Characters of the body handed over; the sender cuts to 200 for a preview. */
const BODY_HANDOVER_CHARS = 400;

export interface OutboxEntry {
  kind: "notice" | "read";
  /** The notification record's id. */
  id: string;
  /** The account it is for (the engine's `for`). */
  for: string;
  /** When it is due, ms: `deliver_at` for a reminder, else the time of the write. */
  due: number;
  attempts: number;
  /** When to try next, ms (due, then the retry times). */
  next: number;
}

/** What the drain hands the sender: the identity worker's `Push.deliver` (push-entrypoint.ts), or a test's stand-in. */
export interface PushSender {
  deliver(req: { vault: string; events: unknown[] }): Promise<{ pushing: boolean; results: { id: string; kind: string; retry: boolean }[] }>;
}

/** The storage the outbox needs: the DO's own. */
export interface OutboxStorage {
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  list<T = unknown>(options?: { prefix?: string; start?: string; end?: string; limit?: number }): Promise<Map<string, T>>;
  delete(keys: string[]): Promise<number>;
}

let counter = 0;

const pad = (ms: number): string => String(Math.max(0, Math.floor(ms))).padStart(15, "0");

/**
 * The entry's key: when it is next due, then when it was written, then a counter, so keys sort in due order (and in
 * write order within one due time). Never a caller's value. The write time keeps keys apart across a restart, when
 * the counter starts again at 0: two reminders for the same minute, queued by two lives of the object, never share a
 * key (a shared key would overwrite one).
 */
function entryKey(next: number, now = Date.now()): string {
  counter = (counter + 1) % 1_000_000;
  return `${OUTBOX_PREFIX}${pad(next)}:${pad(now)}:${String(counter).padStart(6, "0")}`;
}

/** Tests only: the counter as a fresh isolate starts it. */
export function resetKeyCounterForTest(): void {
  counter = 0;
}

/**
 * The store's `onNotification`: one entry, inside the write's transaction (above). Synchronous, as the engine calls
 * it; a throw here rolls the write back (the engine's contract). The `put` is applied inside the open transaction; a
 * failure it reports later, after the commit, is not seen here (the outbox is best-effort past that point, and the
 * record itself is the inbox). Returns the entry's due time, for the caller to arm the alarm once the write commits.
 */
export function enqueueNotification(storage: OutboxStorage, ev: NotificationEvent, now = Date.now()): number {
  let due = now;
  if (ev.kind === "notice") {
    const at = Date.parse(ev.deliverAt);
    if (Number.isFinite(at) && at > now) due = at;
  }
  const entry: OutboxEntry = { kind: ev.kind, id: ev.id, for: ev.for, due, attempts: 0, next: due };
  const key = entryKey(due, now);
  void storage.put(key, entry).catch(() => {});
  return due;
}

/** The entries due by `now` (all of them when omitted), earliest first, at most `limit`. */
export async function listOutbox(storage: OutboxStorage, limit = 1000, now?: number): Promise<Map<string, OutboxEntry>> {
  // `push:due:<pad(now+1)>` sorts after every key due at or before now, and before every key due later.
  const end = now === undefined ? undefined : `${OUTBOX_PREFIX}${pad(now + 1)}`;
  return storage.list<OutboxEntry>({ prefix: OUTBOX_PREFIX, limit, ...(end ? { end } : {}) });
}

/**
 * Move every write-ordered key left from before T-668 S2-F1 to its due-ordered key, a page at a time. Each page's
 * put and delete are issued together, so the DO commits them as one write: an entry is never in both places or in
 * neither. Returns how many moved.
 */
export async function migrateLegacy(storage: OutboxStorage): Promise<number> {
  let moved = 0;
  for (;;) {
    const page = await storage.list<OutboxEntry>({ prefix: LEGACY_OUTBOX_PREFIX, limit: PAGE });
    if (page.size === 0) return moved;
    const put: Record<string, OutboxEntry> = {};
    for (const e of page.values()) {
      // An entry without a usable time is due now: the drain sends or drops it.
      const next = Number.isFinite(e?.next) ? e.next : 0;
      put[entryKey(next)] = { ...e, next };
    }
    await Promise.all([storage.put(put), storage.delete([...page.keys()])]);
    moved += page.size;
  }
}

/** The earliest time an entry comes due, or null for an empty outbox. Keys not yet moved into due order read as due
 *  at once (0), so the vault wakes and its drain moves them. */
export async function earliestDue(storage: OutboxStorage): Promise<number | null> {
  if ((await storage.list({ prefix: LEGACY_OUTBOX_PREFIX, limit: 1 })).size > 0) return 0;
  const [first] = (await listOutbox(storage, 1)).values();
  return first ? first.next : null;
}

/** Empty the outbox, both key kinds, however many entries it holds: a restored or imported vault never sends what
 *  was queued in it. */
export async function clearOutbox(storage: OutboxStorage): Promise<number> {
  let n = 0;
  for (const prefix of [LEGACY_OUTBOX_PREFIX, OUTBOX_PREFIX]) {
    for (;;) {
      const keys = [...(await storage.list({ prefix, limit: PAGE })).keys()];
      if (keys.length === 0) break;
      n += await storage.delete(keys);
    }
  }
  return n;
}

export interface DrainDeps {
  storage: OutboxStorage;
  vaultName: string;
  /** Read a record by id (the drain reads words at send time). */
  getNote(id: string): Promise<Note | null>;
  /** Resolve a `target` (an id or a path) to the target record's id. */
  resolveTarget(ref: string): Promise<string | null>;
  /** The sender; null when this vault has none bound (then nothing is sent and the outbox is emptied). */
  sender: PushSender | null;
  now?: () => number;
  /** False once the vault was destroyed, or an import took it, during the hand-over: then no entry is written back
   *  (the entries handed over are deleted, so nothing already sent goes again). */
  stillHere?: () => boolean;
}

export interface DrainResult {
  handed: number;
  dropped: number;
  retried: number;
  /** When the earliest remaining entry comes due, or null for none. */
  next: number | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** The event for one entry, read from its record now; null when the record is gone or no longer wants a push. */
async function eventFor(entry: OutboxEntry, deps: DrainDeps): Promise<Record<string, unknown> | null> {
  const note = await deps.getNote(entry.id);
  if (!note || !note.types?.includes("parachute/notification")) return null;
  const m = note.metadata ?? {};
  if (m.for !== entry.for) return null;
  const group = str(m.group);
  const source = str(note.createdVia);
  if (entry.kind === "read") {
    const readAt = Date.parse(String(m.read_at ?? ""));
    return { kind: "read", id: note.id, for: entry.for, ts: Number.isFinite(readAt) ? readAt : entry.due, source, group };
  }
  // Read before it went out (on another device, or before its deliver_at): nothing to show.
  if (m.read_at !== undefined && m.read_at !== null) return null;
  const priority = m.priority === "low" || m.priority === "high" ? m.priority : "normal";
  if (priority === "low") return null; // inbox only, no push
  const target = str(m.target);
  return {
    kind: "notice",
    id: note.id,
    for: entry.for,
    ts: entry.due,
    source,
    title: str(m.title),
    body: note.content ? Array.from(note.content).slice(0, BODY_HANDOVER_CHARS).join("") : null,
    target: target ? await deps.resolveTarget(target) : null,
    group,
    priority,
  };
}

/**
 * Hand every due entry (up to {@link DRAIN_BATCH}) to the sender, and delete exactly the entries it handled. An entry
 * the sender asks to retry moves to its next retry time, or goes after its fourth retry or 24 hours. A sender that
 * can't be reached counts as a retry for every entry handed to it.
 */
export async function drainOutbox(deps: DrainDeps): Promise<DrainResult> {
  const now = deps.now?.() ?? Date.now();
  await migrateLegacy(deps.storage);
  // Only keys due by now are read, earliest first: entries due later, however many, are never in the way.
  const due = [...(await listOutbox(deps.storage, DRAIN_BATCH, now)).entries()];
  const out: DrainResult = { handed: 0, dropped: 0, retried: 0, next: null };
  const drop: string[] = [];
  const handed: { key: string; entry: OutboxEntry; ev: Record<string, unknown> }[] = [];
  for (const [key, entry] of due) {
    if (!deps.sender) {
      drop.push(key);
      out.dropped++;
      continue;
    }
    let ev: Record<string, unknown> | null = null;
    try {
      ev = await eventFor(entry, deps);
    } catch {
      ev = null;
    }
    if (ev) handed.push({ key, entry, ev });
    else {
      drop.push(key);
      out.dropped++;
    }
  }
  if (handed.length > 0 && deps.sender) {
    let answer: Awaited<ReturnType<PushSender["deliver"]>> | null = null;
    try {
      answer = await deps.sender.deliver({ vault: deps.vaultName, events: handed.map((h) => h.ev) });
    } catch (e) {
      console.warn(`event=push_handover_failed error=${e instanceof Error ? e.name : "unknown"} entries=${handed.length}`);
      answer = null;
    }
    if (deps.stillHere && !deps.stillHere()) {
      await deps.storage.delete(handed.map((h) => h.key)).catch(() => 0);
      return { ...out, handed: handed.length, next: null };
    }
    const retry = new Set<string>();
    if (answer === null) for (const h of handed) retry.add(`${h.entry.kind}:${h.entry.id}`);
    else if (answer.pushing) for (const r of answer.results ?? []) if (r.retry) retry.add(`${r.kind}:${r.id}`);
    const later: Record<string, OutboxEntry> = {};
    for (const h of handed) {
      out.handed++;
      if (!retry.has(`${h.entry.kind}:${h.entry.id}`)) {
        drop.push(h.key);
        continue;
      }
      const attempts = h.entry.attempts + 1;
      const delay = RETRY_DELAYS_MS[attempts - 1];
      if (delay === undefined || now - h.entry.due >= OUTBOX_GIVE_UP_MS) {
        drop.push(h.key);
        out.dropped++;
        continue;
      }
      // A retry moves to the key of its new time; its old key is deleted in the same write, below.
      later[entryKey(now + delay, now)] = { ...h.entry, attempts, next: now + delay };
      drop.push(h.key);
      out.retried++;
    }
    // Issued together, so a retry's new key and its old key's delete commit as one write.
    if (Object.keys(later).length > 0) {
      await Promise.all([deps.storage.put(later), deps.storage.delete(drop.splice(0, drop.length))]);
    }
  }
  // At most DRAIN_BATCH keys: one call.
  if (drop.length > 0) await deps.storage.delete(drop);
  out.next = await earliestDue(deps.storage);
  return out;
}
