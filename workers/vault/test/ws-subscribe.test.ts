/**
 * Live-query WebSocket binding — end-to-end through the DO (WS-hibernation
 * migration; contract docs/live-query-ws.md). Exercises the real hibernatable
 * transport: first-message auth, chunked snapshot, single-writer live push,
 * close codes, the per-vault cap, scope intersection, contract-parity against the
 * SSE `data:` bytes, the sweep-close of an expired socket, and — the load-bearing
 * one — a SIMULATED EVICTION: drop the in-memory manager while ctx keeps the
 * accepted sockets, deliver a REST write, and prove the push still arrives with
 * no missed event and no spurious re-snapshot.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { base, createNote, freshVault, mintToken, op, OP } from "./helpers.ts";
import { MAX_WS_SUBSCRIPTIONS } from "@openparachute/core/src/live/index.js";
import { WS_CLOSE } from "../src/live/ws-subscribe.ts";
import { SubscriptionManager } from "../src/live/subscriptions.ts";

// ---------------------------------------------------------------------------
// WS client helpers (the vitest-pool-workers WebSocket-over-fetch shape).
// ---------------------------------------------------------------------------

function doStub(vault: string): DurableObjectStub {
  return env.VAULT.get(env.VAULT.idFromName(vault)) as unknown as DurableObjectStub;
}

interface WsHandle {
  ws: WebSocket;
  send(obj: unknown): void;
  nextMessage(timeoutMs?: number): Promise<any>;
  /** Read snapshot frame(s) until `done:true`, returning the concatenated notes. */
  readSnapshot(timeoutMs?: number): Promise<any[]>;
  waitClose(timeoutMs?: number): Promise<{ code: number; reason: string }>;
  /** Assert NO message arrives within `ms` (a negative control). */
  expectSilence(ms: number): Promise<void>;
  close(): void;
}

async function openWs(vault: string, query = ""): Promise<Response> {
  return SELF.fetch(`${base(vault)}/api/subscribe${query}`, { headers: { Upgrade: "websocket" } });
}

function attach(res: Response): WsHandle {
  const ws = res.webSocket;
  if (!ws) throw new Error(`no webSocket on the upgrade response (status ${res.status})`);
  ws.accept();
  const queue: any[] = [];
  const waiters: Array<(m: any) => void> = [];
  let closeInfo: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(c: { code: number; reason: string }) => void> = [];

  ws.addEventListener("message", (e: any) => {
    let m: any;
    try {
      m = JSON.parse(e.data);
    } catch {
      m = e.data;
    }
    const w = waiters.shift();
    if (w) w(m);
    else queue.push(m);
  });
  ws.addEventListener("close", (e: any) => {
    closeInfo = { code: e.code, reason: e.reason };
    closeWaiters.splice(0).forEach((w) => w(closeInfo!));
  });

  // Generous default: this file's FIRST test pays the whole cold-start bill
  // (first DO touch + workerd's first WS setup) inside one message wait, and
  // at 5s it flaked 4 of 6 CI runs on loaded runners (2026-07-09) — including
  // WITH the pinned lockfile, so it's runner variance, not dep drift. Headroom
  // costs nothing on a pass (the promise resolves the moment the frame lands);
  // it only slows how fast a genuine hang reports. expectSilence (a real
  // sleep) deliberately keeps its short caller-chosen windows.
  const nextMessage = (timeoutMs = 15000): Promise<any> => {
    const q = queue.shift();
    if (q !== undefined) return Promise.resolve(q);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("ws message timeout")), timeoutMs);
      waiters.push((m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };

  return {
    ws,
    send: (obj) => ws.send(typeof obj === "string" ? obj : JSON.stringify(obj)),
    nextMessage,
    async readSnapshot(timeoutMs = 15000) {
      const notes: any[] = [];
      for (;;) {
        const m = await nextMessage(timeoutMs);
        expect(m.type).toBe("snapshot");
        notes.push(...(m.notes ?? []));
        if (m.done) return notes;
      }
    },
    waitClose(timeoutMs = 15000): Promise<{ code: number; reason: string }> {
      if (closeInfo) return Promise.resolve(closeInfo);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("ws close timeout")), timeoutMs);
        closeWaiters.push((c) => {
          clearTimeout(t);
          resolve(c);
        });
      });
    },
    async expectSilence(ms: number) {
      await new Promise((r) => setTimeout(r, ms));
      if (queue.length > 0) throw new Error(`expected silence but got: ${JSON.stringify(queue[0])}`);
    },
    close: () => {
      try {
        ws.close();
      } catch {
        /* noop */
      }
    },
  };
}

/** Open + authenticate (operator bearer) + drain the snapshot. */
async function openAuthed(vault: string, query = "", token = OP): Promise<{ h: WsHandle; snapshot: any[] }> {
  const res = await openWs(vault, query);
  if (res.status !== 101) throw new Error(`upgrade → ${res.status}: ${await res.text()}`);
  const h = attach(res);
  h.send({ type: "auth", token });
  const snapshot = await h.readSnapshot();
  return { h, snapshot };
}

// ---------------------------------------------------------------------------

describe("ws-subscribe — handshake, auth, snapshot", () => {
  it("upgrade → 101; first-message auth → snapshot of the matching set (done:true)", async () => {
    const v = freshVault();
    await createNote(v, { content: "already here", tags: ["watch"] });
    const { h, snapshot } = await openAuthed(v, "?tag=watch");
    expect(snapshot.some((n: any) => n.content === "already here")).toBe(true);
    h.close();
  });

  it("a read-scope JWT can auth over the socket", async () => {
    const v = freshVault();
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const { h, snapshot } = await openAuthed(v, "?tag=watch", token);
    expect(Array.isArray(snapshot)).toBe(true);
    h.close();
  });

  it("rejected query shape → 400 at upgrade (never a 101)", async () => {
    const v = freshVault();
    const res = await openWs(v, "?search=foo");
    expect(res.status).toBe(400);
    expect((await res.json() as any).code).toBe("UNSUPPORTED_SUBSCRIPTION_QUERY");
  });
});

describe("ws-subscribe — single-writer live push", () => {
  it("a matching create is pushed as upsert", async () => {
    const v = freshVault();
    const { h } = await openAuthed(v, "?tag=watch");
    await createNote(v, { content: "live one", tags: ["watch"] });
    const up = await h.nextMessage();
    expect(up.type).toBe("upsert");
    expect(up.note.content).toBe("live one");
    h.close();
  });

  it("a delete is pushed as remove{id}", async () => {
    const v = freshVault();
    const n = await createNote(v, { content: "doomed", tags: ["watch"] });
    const { h } = await openAuthed(v, "?tag=watch");
    const del = await op(v, `/api/notes/${n.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    const ev = await h.nextMessage();
    expect(ev.type).toBe("remove");
    expect(ev.id).toBe(n.id);
    h.close();
  });

  it("scope intersection: a non-matching write is filtered; the matching one pushes", async () => {
    const v = freshVault();
    const { h } = await openAuthed(v, "?tag=watch");
    await createNote(v, { content: "off topic", tags: ["other"] }); // must NOT push
    await createNote(v, { content: "on topic", tags: ["watch"] }); // must push
    const ev = await h.nextMessage();
    expect(ev.type).toBe("upsert");
    expect(ev.note.content).toBe("on topic"); // proves "off topic" produced no frame
    h.close();
  });
});

describe("ws-subscribe — close codes", () => {
  it("bad auth token → 4401", async () => {
    const v = freshVault();
    const res = await openWs(v, "?tag=watch");
    const h = attach(res);
    h.send({ type: "auth", token: "not-a-valid-token" });
    const close = await h.waitClose();
    expect(close.code).toBe(WS_CLOSE.UNAUTHORIZED);
  });

  it("non-auth first message → 4400", async () => {
    const v = freshVault();
    const res = await openWs(v, "?tag=watch");
    const h = attach(res);
    h.send({ type: "hello" });
    const close = await h.waitClose();
    expect(close.code).toBe(WS_CLOSE.PROTOCOL);
  });

  it("re-auth that WIDENS scope → 4403; a narrow/equal re-auth keeps the socket", async () => {
    const v = freshVault();
    const readTok = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const writeTok = await mintToken({ vault: v, scopes: `vault:${v}:write` });
    // Auth read, then re-auth to write → a WIDEN → 4403.
    const { h } = await openAuthed(v, "?tag=watch", readTok);
    h.send({ type: "auth", token: writeTok });
    const close = await h.waitClose();
    expect(close.code).toBe(WS_CLOSE.FORBIDDEN);

    // A separate socket: re-auth read→read (equal) keeps it open + still pushing.
    const b = await openAuthed(v, "?tag=watch", readTok);
    b.h.send({ type: "auth", token: await mintToken({ vault: v, scopes: `vault:${v}:read` }) });
    await createNote(v, { content: "after reauth", tags: ["watch"] });
    const up = await b.h.nextMessage();
    expect(up.type).toBe("upsert");
    expect(up.note.content).toBe("after reauth");
    b.h.close();
  });
});

describe("ws-subscribe — per-vault cap", () => {
  it(`the ${MAX_WS_SUBSCRIPTIONS + 1}th concurrent subscription → 503`, async () => {
    const v = freshVault();
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      const req = new Request(`${base(v)}/api/subscribe?tag=watch`, { headers: { Upgrade: "websocket" } });
      for (let i = 0; i < MAX_WS_SUBSCRIPTIONS; i++) {
        expect(inst.handleWsUpgrade(req, v).status).toBe(101);
      }
      const over = inst.handleWsUpgrade(req, v);
      expect(over.status).toBe(503);
      expect((await over.json()).code).toBe("SUBSCRIPTION_CAP_REACHED");
    });
  });
});

describe("ws-subscribe — error-body parity WS ⇄ SSE (drift guard)", () => {
  // Both routes take the engine's query check and cap answer (core live/query.ts, T-700 C-4). These diff the
  // FULL bodies across both real transports, so a route that grew its own copy again is caught.

  for (const { name, query } of [
    { name: "search", query: "?search=foo" },
    { name: "near", query: "?near[note_id]=abc" },
    { name: "snapshot", query: "?snapshot=bogus" },
  ]) {
    it(`${name} 400: WS body === SSE body (byte-for-byte)`, async () => {
      const v = freshVault();
      // SSE (auth runs first → needs a token); WS (validated pre-auth at upgrade).
      const sse = await SELF.fetch(`${base(v)}/api/subscribe${query}`, { headers: { Authorization: `Bearer ${OP}` } });
      const ws = await SELF.fetch(`${base(v)}/api/subscribe${query}`, { headers: { Upgrade: "websocket" } });
      expect(sse.status).toBe(400);
      expect(ws.status).toBe(400);
      const sseBody = await sse.text();
      const wsBody = await ws.text();
      expect(wsBody).toBe(sseBody); // full body, not just .code
    });
  }

  it("503 cap: WS body === SSE body (byte-for-byte)", async () => {
    const v = freshVault();

    // SSE 503: force the SSE manager's per-vault cap to 0 so the next subscribe
    // trips the cap (no need to hold 100 real streams open).
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.subManager = new SubscriptionManager(inst.store.hooks, {
        resolveVault: () => inst.config?.name ?? "",
        maxPerVault: 0,
      });
    });
    const sse = await SELF.fetch(`${base(v)}/api/subscribe?tag=watch`, { headers: { Authorization: `Bearer ${OP}` } });
    expect(sse.status).toBe(503);
    const sseBody = await sse.text();

    // WS 503: fill getWebSockets() to the cap, then read the over-cap body.
    let wsBody = "";
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      const req = new Request(`${base(v)}/api/subscribe?tag=watch`, { headers: { Upgrade: "websocket" } });
      for (let i = 0; i < MAX_WS_SUBSCRIPTIONS; i++) inst.handleWsUpgrade(req, v);
      const over = inst.handleWsUpgrade(req, v);
      expect(over.status).toBe(503);
      wsBody = await over.text();
    });

    expect(wsBody).toBe(sseBody); // full body, not just .code
  });
});

describe("ws-subscribe — pending-socket cap self-heal", () => {
  it("stale pending (never-authed, past-deadline) sockets are swept, freeing cap slots for a new upgrade", async () => {
    const v = freshVault();
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      const req = new Request(`${base(v)}/api/subscribe?tag=watch`, { headers: { Upgrade: "websocket" } });
      // Fill the cap with PENDING sockets (a ping-only client never authenticates,
      // and auto-response never wakes the DO to sweep them).
      for (let i = 0; i < MAX_WS_SUBSCRIPTIONS; i++) expect(inst.handleWsUpgrade(req, v).status).toBe(101);
      // Age them all past the auth deadline.
      for (const ws of inst.ctx.getWebSockets()) {
        const att = ws.deserializeAttachment();
        ws.serializeAttachment({ ...att, connectedAt: 1 }); // epoch 1 → long past
      }
      // Cap is full → a fresh upgrade is refused BEFORE any sweep.
      expect(inst.handleWsUpgrade(req, v).status).toBe(503);
      // The sweep runs at the TOP of every real fetch, BEFORE the cap check —
      // it closes the stale pending sockets (4408), freeing their slots.
      await inst.sweepWsSockets();
      // The self-heal: a subsequent upgrade's cap check now passes.
      expect(inst.handleWsUpgrade(req, v).status).toBe(101);
    });
  });
});

describe("ws-subscribe — expiry sweep (no standing timer)", () => {
  it("a socket whose token exp has passed is swept closed 4401 on the next wake", async () => {
    const v = freshVault();
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const { h } = await openAuthed(v, "?tag=watch", token);

    // White-box: force the stored exp into the past, then run the sweep (the
    // production path on any wake). No real-clock wait — the sweep uses Date.now.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      const sockets = inst.ctx.getWebSockets();
      expect(sockets.length).toBeGreaterThan(0);
      for (const ws of sockets) {
        const att = ws.deserializeAttachment();
        ws.serializeAttachment({ ...att, exp: 1 }); // epoch 1 → long past
      }
      await inst.sweepWsSockets();
    });

    const close = await h.waitClose();
    expect(close.code).toBe(WS_CLOSE.UNAUTHORIZED);
  });
});

describe("ws-subscribe — key revocation (R3-P2-03)", () => {
  it("revoking an app key closes its live socket 4401 and its SSE stream at once, with no write to the vault after; another key's stays open", async () => {
    const v = freshVault();
    const appKey = () =>
      mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write`, vaultScope: [v], clientId: "parachute-app-key", expiresIn: "365d" });
    const [key, other] = [await appKey(), await appKey()];
    const { h } = await openAuthed(v, "?tag=watch", key);
    const { h: kept } = await openAuthed(v, "?tag=watch", other);
    const keySse = (await SELF.fetch(`${base(v)}/api/subscribe?tag=watch`, { headers: { Authorization: `Bearer ${key}`, Accept: "text/event-stream" } })).body!.getReader();
    await keySse.read(); // the snapshot: the key's SSE stream is open
    const jti = JSON.parse(atob(key.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).jti;
    const internal = await mintToken({ vault: v, scopes: `vault:${v}:admin`, vaultScope: [v], clientId: "parachute-console" });
    // An alarm wake also sweeps sockets: clear it, and stop the embedding backfill re-arming one on each request (a
    // live vault's is done), so only the revocation itself can close this socket.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.embeddingBackfillDone = true;
      await inst.ctx.storage.deleteAlarm();
    });
    const revoke = await SELF.fetch(`${base(v)}/api/internal/keys/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${internal}`, "content-type": "application/json" },
      body: JSON.stringify({ jti, expires_at: new Date(Date.now() + 86400_000).toISOString() }),
    });
    expect(revoke.status).toBe(200);
    // No write follows: the revocation itself must close the socket (before, it stayed open until the next write).
    const close = await h.waitClose(3000);
    expect(close.code).toBe(WS_CLOSE.UNAUTHORIZED);
    expect(close.reason).toBe("token revoked");
    // Its SSE stream ends too, before any write.
    for (;;) {
      const r = await Promise.race([keySse.read(), new Promise<null>((res) => setTimeout(() => res(null), 3000))]);
      if (r === null) throw new Error("the revoked key's SSE stream is still open");
      if (r.done) break;
    }
    // The other key's socket is untouched: a matching write still reaches it.
    await createNote(v, { content: "still live", tags: ["watch"] });
    expect((await kept.nextMessage()).note.content).toBe("still live");
    kept.close();
  });
});

describe("ws-subscribe — a member's cut (R4-P2-04)", () => {
  it("cutting member A closes only A's live socket and stream (4401); the owner's, member B's and a key's stay open and keep receiving writes", async () => {
    const v = freshVault();
    const person = (sub: string) => mintToken({ vault: v, sub, scopes: `vault:${v}:read vault:${v}:write`, vaultScope: [v], clientId: "parachute-app" });
    // A member's token as identity signs it for a shared vault: the member claim and the skills pin they read.
    const member = (sub: string) =>
      mintToken({ vault: v, sub, scopes: `vault:${v}:read vault:${v}:write`, vaultScope: [v], clientId: "parachute-account", member: true, permissions: { skills_pin: "none" } });
    const [owner, memberA, memberB] = [await person("user-owner"), await member("user-member-a"), await member("user-member-b")];
    const appKey = await mintToken({ vault: v, sub: "user-owner", scopes: `vault:${v}:read`, vaultScope: [v], clientId: "parachute-app-key", expiresIn: "365d" });
    const { h: a } = await openAuthed(v, "?tag=watch", memberA);
    // A key member A made: its socket carries A's subject, so the cut ends it too.
    const aKey = await mintToken({ vault: v, sub: "user-member-a", scopes: `vault:${v}:read`, vaultScope: [v], clientId: "parachute-app-key", expiresIn: "365d", member: true });
    const { h: aK } = await openAuthed(v, "?tag=watch", aKey);
    const { h: o } = await openAuthed(v, "?tag=watch", owner);
    const { h: b } = await openAuthed(v, "?tag=watch", memberB);
    const { h: k } = await openAuthed(v, "?tag=watch", appKey);
    const sse = (token: string) => SELF.fetch(`${base(v)}/api/subscribe?tag=watch`, { headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" } });
    const aSse = (await sse(memberA)).body!.getReader();
    const oSse = (await sse(owner)).body!.getReader();
    await aSse.read(); // each stream's snapshot: both are open
    await oSse.read();
    // Only the cut itself may close A's socket: no alarm wake sweeps in between.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.embeddingBackfillDone = true;
      await inst.ctx.storage.deleteAlarm();
    });
    const internal = await mintToken({ vault: v, sub: "user-owner", scopes: `vault:${v}:admin`, vaultScope: [v], clientId: "parachute-console" });
    const cut = await SELF.fetch(`${base(v)}/api/internal/member-cut`, {
      method: "POST",
      headers: { authorization: `Bearer ${internal}`, "content-type": "application/json" },
      body: JSON.stringify({ subject: "user-member-a", barred: true, at: new Date().toISOString() }),
    });
    expect(cut.status).toBe(200);
    const closed = await a.waitClose(3000);
    expect(closed.code).toBe(WS_CLOSE.UNAUTHORIZED);
    expect((await aK.waitClose(3000)).code).toBe(WS_CLOSE.UNAUTHORIZED);
    // A's SSE stream ends too, before any write.
    const until = <T,>(read: Promise<T>, ms: number) => Promise.race([read, new Promise<null>((res) => setTimeout(() => res(null), ms))]);
    for (;;) {
      const r = await until(aSse.read(), 3000);
      if (r === null) throw new Error("member A's SSE stream still open after the cut");
      if (r.done) break;
    }
    // Everyone else is untouched: the next write reaches each of them.
    await createNote(v, { content: "after the cut", tags: ["watch"] });
    for (const h of [o, b, k]) expect((await h.nextMessage()).note.content).toBe("after the cut");
    let seen = "";
    while (!seen.includes("after the cut")) {
      const r = await until(oSse.read(), 5000);
      if (r === null || r.done) throw new Error("the owner's SSE stream lost the write after member A's cut");
      seen += new TextDecoder().decode(r.value);
    }
    await oSse.cancel().catch(() => {});
    for (const h of [o, b, k]) h.close();
  });
});

describe("ws-subscribe — contract parity WS ⇄ SSE (live bytes)", () => {
  it("the WS upsert `note` bytes equal the SSE `data:` note bytes for the same write", async () => {
    const v = freshVault();

    // Open a WS sub and an SSE sub for the same query.
    const { h } = await openAuthed(v, "?tag=parity");
    const sseRes = await SELF.fetch(`${base(v)}/api/subscribe?tag=parity`, {
      headers: { Authorization: `Bearer ${OP}`, Accept: "text/event-stream" },
    });
    const sseReader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    // Drain the SSE snapshot frame first.
    const readSseFrame = async (): Promise<{ event: string; data: string }> => {
      let buf = "";
      for (;;) {
        const idx = buf.indexOf("\n\n");
        if (idx !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let event = "message";
          const dataLines: string[] = [];
          for (const line of raw.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
          }
          if (dataLines.length) return { event, data: dataLines.join("\n") };
          continue;
        }
        const { done, value } = await sseReader.read();
        if (done) throw new Error("SSE closed");
        buf += dec.decode(value, { stream: true });
      }
    };
    const sseSnap = await readSseFrame();
    expect(sseSnap.event).toBe("snapshot");

    // One write → both transports emit an upsert for the same note.
    await createNote(v, { content: "parity note", tags: ["parity"], metadata: { k: "v", n: 1 } });

    const wsUp = await h.nextMessage();
    expect(wsUp.type).toBe("upsert");
    let sseUp = await readSseFrame();
    while (sseUp.event !== "upsert") sseUp = await readSseFrame();

    // THE parity assertion: the note serializes byte-identically on both wires.
    const sseNoteBytes = JSON.stringify((JSON.parse(sseUp.data) as any).note);
    const wsNoteBytes = JSON.stringify(wsUp.note);
    expect(wsNoteBytes).toBe(sseNoteBytes);

    h.close();
    await sseReader.cancel().catch(() => {});
  });
});

describe("ws-subscribe — alarm-wake coexistence (transcription-alarm ↔ hibernation)", () => {
  it("an alarm-driven wake rehydrates WS subs from attachments (they survive the transcription alarm's wake)", async () => {
    const v = freshVault();
    const { h } = await openAuthed(v, "?tag=watch");

    // Evict in-memory state, then wake via the ALARM path (the transcription
    // alarm's entry point). ensureSubscriptionsRehydrated at the top of alarm()
    // must rebuild the WS sub — a pending far-future transcription alarm does not
    // pin the DO awake (CF wakes it at the scheduled time), and when it wakes the
    // live sockets are re-registered so a later write still pushes.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      await inst.__simulateEviction();
      expect(await inst.__wsSubCount()).toBe(0);
      await inst.alarm();
      expect(await inst.__wsSubCount()).toBe(1);
    });

    await createNote(v, { content: "after alarm wake", tags: ["watch"] });
    const ev = await h.nextMessage();
    expect(ev.type).toBe("upsert");
    expect(ev.note.content).toBe("after alarm wake");
    h.close();
  });
});

describe("ws-subscribe — simulated eviction (the hibernation gate, local)", () => {
  it("a pinned socket is still told of a delete after an eviction (T-641: its held set is read again on wake)", async () => {
    const v = freshVault();
    const kept = await createNote(v, { content: "held before eviction", tags: ["watch"] });
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read`, permissions: { skills_pin: "none" } });
    const { h, snapshot } = await openAuthed(v, "?tag=watch", token);
    expect(snapshot.some((n: any) => n.id === kept.id)).toBe(true);

    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      await inst.__simulateEviction();
    });

    const del = await op(v, `/api/notes/${kept.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    const ev = await h.nextMessage();
    expect(ev).toMatchObject({ type: "remove", id: kept.id });
    h.close();
  });

  it("push survives an in-memory wipe: rehydrate-on-write → upsert arrives, no re-snapshot", async () => {
    const v = freshVault();
    const { h } = await openAuthed(v, "?tag=watch");

    // Simulate a hibernation eviction: drop the in-memory manager + wsSubs +
    // rehydration flag, while ctx keeps the accepted socket + its attachment.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      expect(await inst.__wsSubCount()).toBeGreaterThan(0);
      await inst.__simulateEviction();
      expect(await inst.__wsSubCount()).toBe(0); // in-memory state gone
    });

    // A REST write wakes the DO → rehydrate(awaited) → apply → hook → dispatch.
    await createNote(v, { content: "post-eviction", tags: ["watch"] });

    const ev = await h.nextMessage();
    expect(ev.type).toBe("upsert"); // NOT a snapshot — no spurious re-snapshot
    expect(ev.note.content).toBe("post-eviction");

    // The subscription was rebuilt in memory from the attachment.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      expect(await inst.__wsSubCount()).toBe(1);
    });
    h.close();
  });
});

/** Write `n` records tagged `tag` straight into the vault's store (fast; for the snapshot ceiling). */
async function seedRecords(v: string, n: number, tag: string): Promise<void> {
  await createNote(v, { content: "first", tags: [tag] }); // makes the vault
  await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
    for (let i = 1; i < n; i++) await inst.store.createNote(`record ${i}`, { tags: [tag] });
  });
}

describe("ws-subscribe — the engine's live start (T-700 C-4)", () => {
  it("include_body=false holds across a wake: the snapshot and every later upsert are lean", async () => {
    const v = freshVault();
    await createNote(v, { content: "body before", tags: ["watch"] });
    const { h, snapshot } = await openAuthed(v, "?tag=watch&include_body=false");
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].content).toBeUndefined();

    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      await inst.__simulateEviction();
    });
    await createNote(v, { content: "body after", tags: ["watch"] });
    const ev = await h.nextMessage();
    expect(ev.type).toBe("upsert");
    expect(ev.note.id).toBeTruthy();
    expect(ev.note.content).toBeUndefined();

    // The same query with bodies on carries the body (the lean shape is the flag's doing).
    const full = await openAuthed(v, "?tag=watch");
    expect(full.snapshot.find((n: any) => n.content === "body after")).toBeTruthy();
    full.h.close();
    h.close();
  });

  it("snapshot=none sends the one empty frame, then live changes", async () => {
    const v = freshVault();
    await createNote(v, { content: "already here", tags: ["watch"] });
    const res = await openWs(v, "?tag=watch&snapshot=none");
    const h = attach(res);
    h.send({ type: "auth", token: OP });
    expect(await h.nextMessage()).toEqual({ type: "snapshot", mode: "none", notes: [], done: true });
    await createNote(v, { content: "new one", tags: ["watch"] });
    const ev = await h.nextMessage();
    expect(ev).toMatchObject({ type: "upsert", note: { content: "new one" } });
    h.close();
  });

  it("a narrowed snapshot=none socket holds the matching ids: told of a delete it never saw in a snapshot", async () => {
    const v = freshVault();
    const kept = await createNote(v, { content: "never snapshotted", tags: ["watch"] });
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read`, permissions: { skills_pin: "none" } });
    const res = await openWs(v, "?tag=watch&snapshot=none");
    const h = attach(res);
    h.send({ type: "auth", token });
    expect(await h.nextMessage()).toEqual({ type: "snapshot", mode: "none", notes: [], done: true });
    expect((await op(v, `/api/notes/${kept.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await h.nextMessage()).toMatchObject({ type: "remove", id: kept.id });
    h.close();
  });

  it("a wake reads no record whole: a narrowed socket's held ids come from an ids-only query", async () => {
    const v = freshVault();
    const kept = await createNote(v, { content: "held", tags: ["watch"] });
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read`, permissions: { skills_pin: "none" } });
    const { h } = await openAuthed(v, "?tag=watch", token);

    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      await inst.__simulateEviction();
      const store = inst.store;
      const reads: string[] = [];
      const orig = { queryNotes: store.queryNotes, getNotes: store.getNotes, getNote: store.getNote };
      store.queryNotes = (...a: any[]) => (reads.push("queryNotes"), orig.queryNotes.apply(store, a));
      store.getNotes = (...a: any[]) => (reads.push("getNotes"), orig.getNotes.apply(store, a));
      store.getNote = (...a: any[]) => (reads.push("getNote"), orig.getNote.apply(store, a));
      try {
        await inst.ensureSubscriptionsRehydrated();
      } finally {
        Object.assign(store, orig);
      }
      expect(reads).toEqual([]);
      expect(await inst.__wsSubCount()).toBe(1);
    });

    expect((await op(v, `/api/notes/${kept.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await h.nextMessage()).toMatchObject({ type: "remove", id: kept.id });
    h.close();
  });

  it("a full snapshot stops at 5,000 records and says so (truncated: true)", async () => {
    const v = freshVault();
    await seedRecords(v, 5_001, "bulk");
    const res = await openWs(v, "?tag=bulk&include_body=false");
    const h = attach(res);
    h.send({ type: "auth", token: OP });
    const frames: any[] = [];
    for (;;) {
      const m = await h.nextMessage(60_000);
      frames.push(m);
      if (m.done) break;
    }
    expect(frames.reduce((n, f) => n + f.notes.length, 0)).toBe(5_000);
    expect(frames.at(-1).truncated).toBe(true);
    expect(frames.slice(0, -1).every((f) => f.truncated === undefined)).toBe(true);
    h.close();
  }, 120_000);
});
