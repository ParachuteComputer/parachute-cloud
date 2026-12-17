/**
 * T-668 3.1: the vault's notification outbox (push-outbox.ts), end to end under workerd.
 *
 * Gate G1: the record and its outbox entry (`push:due:*` in the DO's own key-value storage, no new SQLite table)
 * commit together and roll back together. Then the drain: what it hands the sender, what it deletes, what it retries,
 * what it drops; the alarm (`armAt`) never moves an earlier alarm later; an import empties the outbox.
 *
 * The sender is a stand-in set on the DO (`testPushSender`): the real one is identity's `Push` entrypoint over a
 * service binding, which the test pool has no second worker for (identity's own suite covers that side).
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { toTar } from "../src/export.ts";
import { clearOutbox, enqueueNotification, LEGACY_OUTBOX_PREFIX, OUTBOX_PREFIX, resetKeyCounterForTest, RETRY_DELAYS_MS, type OutboxEntry, type PushSender } from "../src/push-outbox.ts";
import { base, freshVault, mintToken, OP } from "./helpers.ts";

const NT = "parachute/notification";

const stub = (v: string) => env.VAULT.get(env.VAULT.idFromName(v));
const inDO = <T>(v: string, fn: (inst: any) => Promise<T>) => runInDurableObject<DurableObject, T>(stub(v) as never, fn as never);

function personToken(v: string, sub: string): Promise<string> {
  return mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write`, vaultScope: [v], sub });
}

async function rest(v: string, token: string, method: string, path: string, body?: unknown): Promise<Response> {
  return SELF.fetch(`${base(v)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function notify(v: string, token: string, metadata: Record<string, unknown>, content = "the ferns by the window"): Promise<any> {
  const res = await rest(v, token, "POST", "/api/notes", { content, tags: [NT], metadata });
  const body = (await res.json()) as any;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body;
}

const outbox = (v: string) => inDO(v, async (inst) => [...(await inst.ctx.storage.list({ prefix: OUTBOX_PREFIX })).entries()] as [string, OutboxEntry][]);

/** A vault made and signed in, with the outbox drain held (so a test sees the entry a write leaves). */
async function heldVault(prefix: string): Promise<{ v: string; t: string }> {
  const v = freshVault(prefix);
  const t = await personToken(v, "user-alice");
  const res = await rest(v, t, "POST", "/api/notes", { content: "first", path: "first" });
  expect(res.status).toBe(201);
  await inDO(v, async (inst) => {
    inst.pushDraining = true; // the in-flight guard: a write's own drain steps aside
    inst.testPushSender = null;
  });
  return { v, t };
}

interface Capture extends PushSender {
  calls: { vault: string; events: any[] }[];
  answer: (events: any[]) => Promise<{ pushing: boolean; results: { id: string; kind: string; retry: boolean }[] }>;
}
function capture(): Capture {
  const c: Capture = {
    calls: [],
    answer: async (events) => ({ pushing: true, results: events.map((e) => ({ id: e.id, kind: e.kind, retry: false })) }),
    async deliver(req) {
      c.calls.push(req as never);
      return c.answer(req.events as any[]);
    },
  };
  return c;
}

const keyAt = (ms: number, n: number | string = "999999") => `${OUTBOX_PREFIX}${String(ms).padStart(15, "0")}:${n}`;

/** Move the outbox's only entry to `next` (its key says when it is due, so the key moves with it). */
const moveOnly = (v: string, patch: Partial<OutboxEntry>) => inDO(v, async (inst) => {
  const [[key, e]] = [...(await inst.ctx.storage.list({ prefix: OUTBOX_PREFIX })).entries()] as [string, OutboxEntry][];
  const moved = { ...e, ...patch };
  await inst.ctx.storage.delete(key);
  await inst.ctx.storage.put(keyAt(moved.next), moved);
});

/** Put `n` entries due at `at` straight into storage, keyed as `prefix` keys them (records not needed: never due). */
const putMany = (v: string, n: number, at: number, key: (i: number) => string) => inDO(v, async (inst) => {
  for (let i = 0; i < n; i += 128) {
    const page: Record<string, OutboxEntry> = {};
    for (let j = i; j < Math.min(n, i + 128); j++) page[key(j)] = { kind: "notice", id: `future-${j}`, for: "user-alice", due: at, attempts: 0, next: at };
    await inst.ctx.storage.put(page);
  }
});

/** Run the drain once, now, as the alarm does. */
const drain = (v: string) => inDO(v, async (inst) => {
  inst.pushDraining = false;
  const next = await inst.drainPushOutbox(v);
  inst.pushDraining = true;
  return next as number | null;
});

describe("Gate G1: the record and its outbox entry commit and roll back together", () => {
  it("a notification's write leaves exactly one entry, words-free, in the DO's key-value storage (no new table)", async () => {
    const { v, t } = await heldVault("pob-g1c");
    const tablesBefore = await inDO(v, async (inst) => inst.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").toArray().map((r: any) => r.name));
    const made = await notify(v, t, { title: "Water the plants" });
    const entries = await outbox(v);
    expect(entries.length).toBe(1);
    const [key, entry] = entries[0]!;
    expect(key.startsWith(OUTBOX_PREFIX)).toBe(true);
    expect(entry).toMatchObject({ kind: "notice", id: made.id, for: "user-alice", attempts: 0 });
    expect(Object.keys(entry).sort()).toEqual(["attempts", "due", "for", "id", "kind", "next"]);
    expect(JSON.stringify(entry)).not.toContain("Water");
    expect(JSON.stringify(entry)).not.toContain("ferns");
    const tablesAfter = await inDO(v, async (inst) => inst.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").toArray().map((r: any) => r.name));
    expect(tablesAfter).toEqual(tablesBefore);
  });

  it("a write that fails after its entry was put leaves neither the record nor the entry", async () => {
    const { v, t } = await heldVault("pob-g1r");
    await inDO(v, async (inst) => {
      const store = inst.store;
      const orig = store.onNotification;
      store.onNotification = (ev: unknown) => {
        orig(ev); // the entry is put …
        throw new Error("fail after the entry"); // … and then the write fails, inside the same transaction
      };
    });
    const res = await rest(v, t, "POST", "/api/notes", { content: "x", path: "Doomed", tags: [NT], metadata: { title: "Doomed" } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await outbox(v)).toEqual([]);
    const list = (await (await rest(v, OP, "GET", `/api/notes?tag=${encodeURIComponent(NT)}`)).json()) as any;
    expect(JSON.stringify(list)).not.toContain("Doomed");
  });

  it("a refused notification (no person) leaves no entry", async () => {
    const { v } = await heldVault("pob-g1n");
    const res = await rest(v, OP, "POST", "/api/notes", { content: "x", path: "Ops/n", tags: [NT], metadata: { title: "x" } });
    expect(res.status).toBe(403);
    expect(await outbox(v)).toEqual([]);
  });

  it("an ordinary note leaves no entry", async () => {
    const { v, t } = await heldVault("pob-g1o");
    expect((await rest(v, t, "POST", "/api/notes", { content: "plain", path: "plain" })).status).toBe(201);
    expect(await outbox(v)).toEqual([]);
  });
});

describe("the drain", () => {
  it("hands the sender the notice read from its record, then deletes the entry", async () => {
    const { v, t } = await heldVault("pob-d1");
    const made = await notify(v, t, { title: "Research finished", group: "research", priority: "high", target: "first" });
    const c = capture();
    await inDO(v, async (inst) => void (inst.testPushSender = c));
    expect(await drain(v)).toBeNull();
    expect(c.calls.length).toBe(1);
    expect(c.calls[0]!.vault).toBe(v);
    const [ev] = c.calls[0]!.events;
    expect(ev).toMatchObject({ kind: "notice", id: made.id, for: "user-alice", title: "Research finished", body: "the ferns by the window", group: "research", priority: "high" });
    const first = (await (await rest(v, OP, "GET", "/api/notes/first")).json()) as any;
    expect(ev.target).toBe(first.id);
    expect(await outbox(v)).toEqual([]);
  });

  it("a write's own drain sends at once, with no alarm wake", async () => {
    const v = freshVault("pob-now");
    const t = await personToken(v, "user-alice");
    expect((await rest(v, t, "POST", "/api/notes", { content: "first", path: "first" })).status).toBe(201);
    const c = capture();
    await inDO(v, async (inst) => {
      inst.testPushSender = c;
      inst.alarm = async () => {}; // only the write's own drain may send here
    });
    const made = await notify(v, t, { title: "Now" });
    // the drain runs in the write's waitUntil; a later call into the same object waits behind it
    for (let i = 0; i < 40 && c.calls.length === 0; i++) await inDO(v, async () => {});
    expect(c.calls.length).toBe(1);
    expect(c.calls[0]!.events[0]).toMatchObject({ kind: "notice", id: made.id });
    expect(await outbox(v)).toEqual([]);
  });

  it("a retry the sender asks for moves the entry to its next try and arms the alarm; past the last retry it goes", async () => {
    const { v, t } = await heldVault("pob-retry");
    const made = await notify(v, t, { title: "Try again" });
    const c = capture();
    c.answer = async (events) => ({ pushing: true, results: events.map((e) => ({ id: e.id, kind: e.kind, retry: true })) });
    await inDO(v, async (inst) => {
      inst.testPushSender = c;
      await inst.ctx.storage.deleteAlarm();
    });
    const before = Date.now();
    const next = await drain(v);
    let [[key, entry]] = await outbox(v);
    expect(entry).toMatchObject({ id: made.id, attempts: 1 });
    expect(entry!.next).toBeGreaterThanOrEqual(before + RETRY_DELAYS_MS[0]);
    expect(key.startsWith(keyAt(entry!.next, ""))).toBe(true); // re-keyed at its new time
    expect(next).toBe(entry!.next);
    // a sender that can't be reached is a retry too
    c.answer = async () => {
      throw new Error("unreachable");
    };
    await moveOnly(v, { next: Date.now() });
    await drain(v);
    [[, entry]] = await outbox(v);
    expect(entry!.attempts).toBe(2);
    // after the fourth retry, the entry is dropped
    await moveOnly(v, { attempts: RETRY_DELAYS_MS.length, next: Date.now() });
    expect(await drain(v)).toBeNull();
    expect(await outbox(v)).toEqual([]);
  });

  it("a sender that answers pushing:false (no keys) empties the outbox", async () => {
    const { v, t } = await heldVault("pob-off");
    await notify(v, t, { title: "Nobody home" });
    const c = capture();
    c.answer = async () => ({ pushing: false, results: [] });
    await inDO(v, async (inst) => void (inst.testPushSender = c));
    await drain(v);
    expect(c.calls.length).toBe(1);
    expect(await outbox(v)).toEqual([]);
  });

  it("an entry whose record is gone, a low-priority notice, and a notice read before it went out are dropped unsent", async () => {
    const { v, t } = await heldVault("pob-drop");
    const gone = await notify(v, t, { title: "Gone" });
    expect((await rest(v, t, "DELETE", `/api/notes/${gone.id}`)).status).toBeLessThan(300);
    await notify(v, t, { title: "Quiet", priority: "low" });
    const seen = await notify(v, t, { title: "Seen" });
    expect((await rest(v, t, "PATCH", `/api/notes/${seen.id}`, { metadata: { read_at: new Date().toISOString() }, force: true })).status).toBe(200);
    const c = capture();
    await inDO(v, async (inst) => void (inst.testPushSender = c));
    await drain(v);
    // only the read event for "Seen" goes out (it clears that notice on other devices)
    const sent = c.calls.flatMap((x) => x.events);
    expect(sent.map((e) => `${e.kind}:${e.id}`)).toEqual([`read:${seen.id}`]);
    expect(sent[0]).not.toHaveProperty("title");
    expect(sent[0]).not.toHaveProperty("body");
    expect(await outbox(v)).toEqual([]);
  });

  it("with no sender bound, the outbox is emptied and nothing is held", async () => {
    const { v, t } = await heldVault("pob-none");
    await notify(v, t, { title: "No binding" });
    await drain(v); // testPushSender = null, as a worker with no PUSH binding
    expect(await outbox(v)).toEqual([]);
  });
});

describe("due order (T-668 S2-F1): entries due later never hold back one due now", () => {
  const MONTH = 30 * 24 * 60 * 60_000;

  it("1,200 reminders a month out, then one notice now: the next drain sends it, and the alarm is armed for the month", async () => {
    const { v, t } = await heldVault("pob-starve");
    const written = Date.now() - 60_000;
    const later = written + MONTH;
    // queued a minute ago through the outbox's own enqueue, as a write a minute ago would have
    await inDO(v, async (inst) => {
      for (let i = 0; i < 1200; i++) {
        enqueueNotification(inst.ctx.storage, { kind: "notice", id: `future-${i}`, for: "user-alice", deliverAt: new Date(later).toISOString() } as never, written);
      }
      await inst.ctx.storage.get("flush"); // the puts above are queued; a read waits behind them
    });
    expect((await outbox(v)).length).toBe(1200);
    const made = await notify(v, t, { title: "Now, not next month" });
    const c = capture();
    await inDO(v, async (inst) => void (inst.testPushSender = c));
    expect(await drain(v)).toBe(later);
    expect(c.calls.length).toBe(1);
    expect(c.calls[0]!.events.map((e) => e.id)).toEqual([made.id]);
    const left = await outbox(v);
    expect(left.length).toBe(1200);
    expect(left.every(([, e]) => e.next === later)).toBe(true);
  });

  it("a retry moves to its new time and never holds back an entry due before it", async () => {
    const { v, t } = await heldVault("pob-retry-order");
    const a = await notify(v, t, { title: "A, refused once" });
    const c = capture();
    c.answer = async (events) => ({ pushing: true, results: events.map((e) => ({ id: e.id, kind: e.kind, retry: e.id === a.id })) });
    await inDO(v, async (inst) => void (inst.testPushSender = c));
    await drain(v);
    const [[aKey, aEntry]] = await outbox(v);
    expect(aEntry).toMatchObject({ id: a.id, attempts: 1 });
    expect(aKey.startsWith(keyAt(aEntry.next, ""))).toBe(true);
    const b = await notify(v, t, { title: "B, due now" });
    const next = await drain(v);
    expect(c.calls.length).toBe(2);
    expect(c.calls[1]!.events.map((e) => e.id)).toEqual([b.id]); // A is not due yet, B goes past it
    expect(next).toBe(aEntry.next);
    expect((await outbox(v)).map(([, e]) => e.id)).toEqual([a.id]);
  });

  it("keys written before (by write time, `push:out:`) move into due order on the next drain; a notice behind 1,100 of them still goes", async () => {
    const { v, t } = await heldVault("pob-legacy");
    const made = await notify(v, t, { title: "Queued before the upgrade" });
    const later = Date.now() + MONTH;
    const writtenAt = (ms: number, n: number) => `${LEGACY_OUTBOX_PREFIX}${String(ms).padStart(15, "0")}:${String(n).padStart(6, "0")}`;
    // the old layout: 1,100 future reminders written first, the notice due now written after them
    const t0 = Date.now() - 60_000;
    await putMany(v, 1100, later, (i) => writtenAt(t0, i));
    await inDO(v, async (inst) => {
      const [[key, e]] = [...(await inst.ctx.storage.list({ prefix: OUTBOX_PREFIX })).entries()] as [string, OutboxEntry][];
      await inst.ctx.storage.delete(key);
      await inst.ctx.storage.put(writtenAt(t0 + 1, 0), e);
    });
    // before the drain, the vault reads as due now, so its alarm wakes it to move them
    expect(await inDO(v, async (inst) => {
      await inst.ctx.storage.deleteAlarm();
      inst.pushDraining = false;
      await inst.rearmFromPending(v, false, 0);
      inst.pushDraining = true;
      return inst.ctx.storage.getAlarm();
    })).toBeLessThanOrEqual(Date.now());
    const c = capture();
    await inDO(v, async (inst) => void (inst.testPushSender = c));
    expect(await drain(v)).toBe(later);
    expect(c.calls.length).toBe(1);
    expect(c.calls[0]!.events.map((e) => e.id)).toEqual([made.id]);
    expect(await inDO(v, async (inst) => (await inst.ctx.storage.list({ prefix: LEGACY_OUTBOX_PREFIX })).size)).toBe(0);
    const left = await outbox(v);
    expect(left.length).toBe(1100);
    expect(left.every(([k, e]) => k.startsWith(keyAt(later, "")) && e.next === later)).toBe(true);
  });

  it("two reminders for the same time, queued by two lives of the object (the counter starts again), are two entries", async () => {
    const { v } = await heldVault("pob-restart");
    const at = new Date(Date.now() + MONTH).toISOString();
    await inDO(v, async (inst) => {
      resetKeyCounterForTest();
      enqueueNotification(inst.ctx.storage, { kind: "notice", id: "first-life", for: "user-alice", deliverAt: at } as never, Date.now() - 60_000);
      resetKeyCounterForTest(); // evicted, then woken in a fresh isolate
      enqueueNotification(inst.ctx.storage, { kind: "notice", id: "second-life", for: "user-alice", deliverAt: at } as never);
      await inst.ctx.storage.get("flush");
    });
    expect((await outbox(v)).map(([, e]) => e.id)).toEqual(["first-life", "second-life"]);
  });

  it("an import empties both kinds of key, however many there are", async () => {
    const { v } = await heldVault("pob-clear");
    const later = Date.now() + MONTH;
    await putMany(v, 300, later, (i) => keyAt(later, String(i).padStart(6, "0")));
    await putMany(v, 300, later, (i) => `${LEGACY_OUTBOX_PREFIX}${String(Date.now()).padStart(15, "0")}:${String(i).padStart(6, "0")}`);
    expect(await inDO(v, async (inst) => clearOutbox(inst.ctx.storage))).toBe(600);
    expect(await outbox(v)).toEqual([]);
    expect(await inDO(v, async (inst) => (await inst.ctx.storage.list({ prefix: LEGACY_OUTBOX_PREFIX })).size)).toBe(0);
  });
});

describe("armAt: the outbox's alarm keeps every other alarm", () => {
  it("a reminder due later never moves an earlier alarm; an earlier one moves a later alarm forward", async () => {
    const { v, t } = await heldVault("pob-arm");
    const soon = Date.now() + 60_000;
    await inDO(v, async (inst) => inst.ctx.storage.setAlarm(soon));
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
    await notify(v, t, { title: "Later", deliver_at: inAnHour });
    const [[, entry]] = await outbox(v);
    expect(entry!.due).toBe(Date.parse(inAnHour));
    expect(await inDO(v, async (inst) => inst.ctx.storage.getAlarm())).toBe(soon);
    // the end-of-wake re-arm takes the outbox's earliest entry (no other work left)
    await inDO(v, async (inst) => inst.ctx.storage.setAlarm(Date.now() + 3 * 3_600_000));
    await inDO(v, async (inst) => inst.armAt(Date.parse(inAnHour)));
    expect(await inDO(v, async (inst) => inst.ctx.storage.getAlarm())).toBe(Date.parse(inAnHour));
    // and a reminder is not sent before it is due
    const c = capture();
    await inDO(v, async (inst) => void (inst.testPushSender = c));
    expect(await drain(v)).toBe(Date.parse(inAnHour));
    expect(c.calls.length).toBe(0);
    expect((await outbox(v)).length).toBe(1);
  });

  it("the alarm wake drains the outbox before its other work", async () => {
    const { v, t } = await heldVault("pob-alarm");
    const made = await notify(v, t, { title: "On the alarm" });
    const c = capture();
    await inDO(v, async (inst) => {
      inst.testPushSender = c;
      inst.pushDraining = false;
      await inst.alarm();
    });
    expect(c.calls.flatMap((x) => x.events).map((e) => e.id)).toEqual([made.id]);
    expect(await outbox(v)).toEqual([]);
  });
});

describe("the end-of-wake re-arm", () => {
  it("reads the outbox as it is when the wake ends: an entry queued during the wake keeps its alarm", async () => {
    const { v } = await heldVault("pob-rearm");
    const at = Date.now() + 3_600_000;
    const alarm = await inDO(v, async (inst) => {
      inst.pushDraining = false;
      inst.testPushSender = capture();
      await inst.ctx.storage.deleteAlarm();
      const real = inst.drainPushOutbox.bind(inst);
      // a write lands while the wake is busy after its drain (a transcription, the embeddings)
      inst.drainPushOutbox = async (name: string) => {
        const r = await real(name);
        await inst.ctx.storage.put(keyAt(at), { kind: "notice", id: "later", for: "user-alice", due: at, attempts: 0, next: at });
        return r;
      };
      await inst.alarm();
      return inst.ctx.storage.getAlarm();
    });
    expect(alarm).toBe(at);
  });
});

describe("the hand-over in flight", () => {
  it("while a write's own drain runs, the re-arm waits a few seconds instead of firing at once again and again", async () => {
    const { v, t } = await heldVault("pob-spin");
    await notify(v, t, { title: "Due now" });
    const alarm = await inDO(v, async (inst) => {
      await inst.ctx.storage.deleteAlarm();
      inst.pushDraining = true; // the write's drain is waiting on the sender
      await inst.rearmFromPending(v, false, 0);
      return inst.ctx.storage.getAlarm();
    });
    expect(alarm).toBeGreaterThanOrEqual(Date.now() + 3_000);
  });

  for (const [what, during] of [
    ["destroyed", (inst: any) => void (inst.destroyed = true)],
    ["imported (an import ran and ended)", (inst: any) => void inst.importGeneration++],
  ] as const) {
    it(`a vault ${what} during the hand-over gets no retry written back, and what was handed isn't sent again`, async () => {
      const { v, t } = await heldVault("pob-gone");
      await notify(v, t, { title: "Then the vault changed" });
      const left = await inDO(v, async (inst) => {
        inst.testPushSender = {
          async deliver(req: { events: any[] }) {
            during(inst);
            return { pushing: true, results: req.events.map((e) => ({ id: e.id, kind: e.kind, retry: true })) };
          },
        };
        inst.pushDraining = false;
        await inst.drainPushOutbox(v);
        inst.destroyed = false;
        return [...(await inst.ctx.storage.list({ prefix: OUTBOX_PREFIX })).values()] as OutboxEntry[];
      });
      expect(left).toEqual([]);
    });
  }
});

describe("an import never sends what the replaced vault had queued", () => {
  it("a refused import leaves the vault, and its queued reminders, as they were", async () => {
    const { v, t } = await heldVault("pob-impno");
    await notify(v, t, { title: "Tomorrow", deliver_at: new Date(Date.now() + 86_400_000).toISOString() });
    await inDO(v, async (inst) => void (inst.pushDraining = false));
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin`, vaultScope: [v], clientId: FIRST_PARTY_CLIENT_ID });
    const res = await SELF.fetch(`${base(v)}/api/internal/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/x-tar", "x-parachute-import-id": "imp-bad" },
      body: toTar([{ name: "notes/a.md", bytes: new TextEncoder().encode("no vault.yaml here\n") }]),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await outbox(v)).length).toBe(1);
  });

  it("the outbox is empty after an import", async () => {
    const { v, t } = await heldVault("pob-imp");
    await notify(v, t, { title: "Before the import" });
    expect((await outbox(v)).length).toBe(1);
    await inDO(v, async (inst) => void (inst.pushDraining = false));
    const enc = new TextEncoder();
    const tar = toTar([
      { name: ".parachute/vault.yaml", bytes: enc.encode("name: imp\nexport_format_version: 1\n") },
      { name: "notes/a.md", bytes: enc.encode(`---\nid: imp-a\npath: a\ncreated_at: "2026-10-01T00:00:00.000Z"\nupdated_at: "2026-10-01T00:00:00.000Z"\n---\nhello\n`) },
    ]);
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin`, vaultScope: [v], clientId: FIRST_PARTY_CLIENT_ID });
    const res = await SELF.fetch(`${base(v)}/api/internal/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/x-tar", "x-parachute-import-id": "imp-1" },
      body: tar,
    });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    expect(await outbox(v)).toEqual([]);
  });
});
