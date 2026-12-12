import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { base, createNote, freshVault, mintToken, OP } from "./helpers.ts";

/**
 * Live-query SSE conformance (design §3.1). The wire contract (snapshot →
 * upsert/remove, keepalive, rejected query shapes) matches bun's subscribe.ts so
 * surface-client works unchanged. The load-bearing test is the live push: a
 * mutation on the DO fans out to an open stream via the post-commit hook — the
 * single-writer property (design §3), verified end-to-end rather than mocked.
 */

function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
}

interface SseEvent {
  event: string;
  data: any;
}

function parseFrame(raw: string): SseEvent | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith(":")) continue; // keepalive comment
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (dataLines.length === 0) return null;
  return { event, data: JSON.parse(dataLines.join("\n")) };
}

function sseReader(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next(timeoutMs = 8000): Promise<SseEvent> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const ev = parseFrame(raw);
          if (ev) return ev;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("SSE read timeout");
        const { done, value } = await raceTimeout(reader.read(), remaining);
        if (done) throw new Error("SSE stream closed before event");
        buffer += decoder.decode(value, { stream: true });
      }
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

function sub(vault: string, query = ""): Promise<Response> {
  return SELF.fetch(`${base(vault)}/api/subscribe${query}`, { headers: { Authorization: `Bearer ${OP}` } });
}

describe("subscribe — stream shape + snapshot", () => {
  it("GET /api/subscribe → 200 text/event-stream with SSE headers + snapshot first", async () => {
    const v = freshVault();
    await createNote(v, { content: "already here", tags: ["watch"] });
    const res = await sub(v, "?tag=watch");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(res.headers.get("Cache-Control")).toBe("no-cache, no-transform");
    expect(res.headers.get("X-Accel-Buffering")).toBe("no");
    const sse = sseReader(res);
    const snap = await sse.next();
    expect(snap.event).toBe("snapshot");
    expect(snap.data.notes.some((n: any) => n.content === "already here")).toBe(true);
    await sse.cancel();
  });
});

describe("subscribe — live push (single-writer fan-out)", () => {
  it("a matching create is pushed to the open stream as upsert", async () => {
    const v = freshVault();
    const res = await sub(v, "?tag=watch");
    const sse = sseReader(res);
    expect((await sse.next()).event).toBe("snapshot");

    await createNote(v, { content: "live one", tags: ["watch"] });
    const up = await sse.next();
    expect(up.event).toBe("upsert");
    expect(up.data.note.content).toBe("live one");
    await sse.cancel();
  });

  it("a write via MCP tools/call is pushed to an open SSE subscription (single-writer, cross-surface)", async () => {
    const v = freshVault();
    const res = await sub(v, "?tag=cross");
    const sse = sseReader(res);
    expect((await sse.next()).event).toBe("snapshot");

    // Write through the MCP surface (not REST) — same DO, same in-object hook
    // dispatcher feeds the open stream. Exercises the single-writer claim
    // end-to-end across two surfaces (MCP write → SSE read).
    const call = await SELF.fetch(`${base(v)}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OP}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create-note", arguments: { content: "via mcp live", tags: ["cross"] } },
      }),
    });
    expect(call.status).toBe(200);

    const up = await sse.next();
    expect(up.event).toBe("upsert");
    expect(up.data.note.content).toBe("via mcp live");
    await sse.cancel();
  });

  it("a bare field filter delivers live exactly what the same query finds (one matcher, core's; audit L1-03)", async () => {
    // Cloud's copied matcher compared loosely (String(a) === String(b)) after core's #47 matched by JSON type: with
    // `meta[count]=5` a stored number 5 was left out of the snapshot (the query doesn't find it) and then delivered
    // live. The rule checked here is parity, whatever type the REST door gives the filter value.
    const v = freshVault();
    const q = "?tag=watch&meta[count]=5";
    await createNote(v, { path: "c/number-before", content: "n", tags: ["watch"], metadata: { count: 5 } });
    await createNote(v, { path: "c/string-before", content: "s", tags: ["watch"], metadata: { count: "5" } });
    const res = await sub(v, q);
    const sse = sseReader(res);
    const snap = await sse.next();
    expect(snap.event).toBe("snapshot");

    await createNote(v, { path: "c/number-live", content: "n", tags: ["watch"], metadata: { count: 5 } });
    await createNote(v, { path: "c/string-live", content: "s", tags: ["watch"], metadata: { count: "5" } });
    await createNote(v, { path: "c/boolean-live", content: "b", tags: ["watch"], metadata: { count: true } });
    const live: string[] = [];
    for (;;) {
      const ev = await sse.next(2500).catch(() => null);
      if (!ev) break;
      if (ev.event === "upsert") live.push(ev.data.note.path);
    }
    await sse.cancel();

    const found = (await (await SELF.fetch(`${base(v)}/api/notes${q}`, { headers: { Authorization: `Bearer ${OP}` } })).json()) as any[];
    const paths = found.map((n) => n.path);
    expect(snap.data.notes.map((n: any) => n.path).sort()).toEqual(paths.filter((p) => p.endsWith("before")).sort());
    expect(live.sort()).toEqual(paths.filter((p) => p.endsWith("live")).sort());
    expect(live.length).toBeGreaterThan(0); // the filter matches something, so the stream is proven live
  }, 60_000);

  it("a delete is pushed as remove{id}", async () => {
    const v = freshVault();
    const n = await createNote(v, { content: "doomed", tags: ["watch"] });
    const res = await sub(v, "?tag=watch");
    const sse = sseReader(res);
    expect((await sse.next()).event).toBe("snapshot");

    const del = await SELF.fetch(`${base(v)}/api/notes/${n.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${OP}` },
    });
    expect(del.status).toBe(200);
    const ev = await sse.next();
    expect(ev.event).toBe("remove");
    expect(ev.data.id).toBe(n.id);
    await sse.cancel();
  });
});

describe("subscribe — rejected query shapes + auth", () => {
  it("search → 400 UNSUPPORTED_SUBSCRIPTION_QUERY", async () => {
    const v = freshVault();
    const res = await sub(v, "?search=foo");
    expect(res.status).toBe(400);
    expect((await res.json() as any).code).toBe("UNSUPPORTED_SUBSCRIPTION_QUERY");
  });

  it("cursor → 400 UNSUPPORTED_SUBSCRIPTION_QUERY", async () => {
    const v = freshVault();
    const res = await sub(v, "?cursor=abc");
    expect(res.status).toBe(400);
    expect((await res.json() as any).code).toBe("UNSUPPORTED_SUBSCRIPTION_QUERY");
  });

  it("no token → 401", async () => {
    const v = freshVault();
    const res = await SELF.fetch(`${base(v)}/api/subscribe`);
    expect(res.status).toBe(401);
  });

  it("read-scope token can subscribe (read-gated GET)", async () => {
    const v = freshVault();
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const res = await SELF.fetch(`${base(v)}/api/subscribe`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    await res.body?.cancel();
  });
});

describe("subscribe — the engine's live start (T-700 C-4)", () => {
  it("snapshot=none: one snapshot event {mode:none, notes:[]}, then live changes", async () => {
    const v = freshVault();
    await createNote(v, { content: "already here", tags: ["watch"] });
    const sse = sseReader(await sub(v, "?tag=watch&snapshot=none"));
    const snap = await sse.next();
    expect(snap).toEqual({ event: "snapshot", data: { mode: "none", notes: [] } });
    await createNote(v, { content: "new one", tags: ["watch"] });
    expect(await sse.next()).toMatchObject({ event: "upsert", data: { note: { content: "new one" } } });
    await sse.cancel();
  });

  it("include_body=false: the snapshot and live upserts carry no body", async () => {
    const v = freshVault();
    await createNote(v, { content: "body before", tags: ["watch"] });
    const sse = sseReader(await sub(v, "?tag=watch&include_body=false"));
    const snap = await sse.next();
    expect(snap.data.notes).toHaveLength(1);
    expect(snap.data.notes[0].content).toBeUndefined();
    await createNote(v, { content: "body after", tags: ["watch"] });
    const up = await sse.next();
    expect(up.event).toBe("upsert");
    expect(up.data.note.content).toBeUndefined();
    await sse.cancel();
  });

  it("an ordinary snapshot is still exactly {notes} (no done, no truncated)", async () => {
    const v = freshVault();
    await createNote(v, { content: "x", tags: ["watch"] });
    const sse = sseReader(await sub(v, "?tag=watch"));
    const snap = await sse.next();
    expect(Object.keys(snap.data)).toEqual(["notes"]);
    await sse.cancel();
  });

  it("a full snapshot stops at 5,000 records and says so (truncated: true)", async () => {
    const v = freshVault();
    await createNote(v, { content: "first", tags: ["bulk"] });
    const stub = env.VAULT.get(env.VAULT.idFromName(v)) as unknown as DurableObjectStub;
    await runInDurableObject<DurableObject, void>(stub, async (inst: any) => {
      for (let i = 1; i < 5_001; i++) await inst.store.createNote(`record ${i}`, { tags: ["bulk"] });
    });
    const sse = sseReader(await sub(v, "?tag=bulk&include_body=false"));
    const snap = await sse.next(60_000);
    expect(snap.data.notes).toHaveLength(5_000);
    expect(snap.data.truncated).toBe(true);
    await sse.cancel();
  }, 120_000);
});
