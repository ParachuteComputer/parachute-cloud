/**
 * T-576 (Mythos 1.6): what a stranger's request costs.
 *
 *   - A name no vault can have never reaches a Durable Object: the router answers 404 before `idFromName`.
 *   - A well-formed name that was never made is woken, but nothing is written: no config, no schema, no counters.
 *     Every probe answers exactly as the same probe does on a vault that exists, so the answer says nothing about
 *     which names exist. The first request that authenticates for the vault makes it, as before.
 *   - A JSON-RPC batch carries at most 20 messages (400 above that).
 *
 * Real router, real DO, real SQLite; the staging purge probe (`/__test/purge-check`, test env only) reads the
 * object's storage from the inside.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { OP, base, createNote, freshVault, mintToken } from "./helpers.js";

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };

type Probe = { sql_tables: Record<string, number>; sql_rows_total: number; kv_keys: string[]; alarm: number | null };
async function probe(vault: string): Promise<Probe> {
  const res = await SELF.fetch(`${base(vault)}/__test/purge-check`);
  expect(res.status).toBe(200);
  return (await res.json()) as Probe;
}

/** What a stranger might send a vault's address: no credential, a bad one, another vault's token, a key in the URL. */
async function strangerProbes(v: string): Promise<Array<{ label: string; status: number; body: string }>> {
  const other = await mintToken({ vault: "someone-else", scopes: "vault:someone-else:read" });
  const reqs: Array<[string, string, RequestInit]> = [
    ["landing", "", {}],
    ["list notes", "/api/notes", {}],
    ["write a note", "/api/notes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "x" }) }],
    ["settings", "/api/vault", { method: "PATCH", headers: { "content-type": "application/json" }, body: "{}" }],
    ["garbage bearer", "/api/notes", { headers: { authorization: "Bearer not-a-token" } }],
    ["another vault's token", "/api/notes", { headers: { authorization: `Bearer ${other}` } }],
    ["key in the address", `/api/notes?key=${other}`, {}],
    ["mcp", "/mcp", { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(INIT) }],
    ["mcp, bad bearer", "/mcp", { method: "POST", headers: { ...MCP_HEADERS, authorization: "Bearer nope" }, body: JSON.stringify(INIT) }],
    ["a ticket", "/tickets/bogus-ticket", {}],
    ["sse", "/api/subscribe", { headers: { accept: "text/event-stream" } }],
    ["export", "/api/export", {}],
  ];
  const out = [];
  for (const [label, path, init] of reqs) {
    const res = await SELF.fetch(`${base(v)}${path}`, { redirect: "manual", ...init });
    // The vault's own name appears in some answers (the MCP challenge); compare with it taken out.
    const body = (await res.text()).split(v).join("<vault>");
    out.push({ label, status: res.status, body });
  }
  return out;
}

describe("names no vault can have never wake an object (T-576)", () => {
  it("malformed names are 404 at the router, the same answer as an address that names no vault", async () => {
    for (const name of ["a.b", "-x", "_x", "a b", "%ZZ", "x".repeat(64), "ab%2Fcd", "caf%C3%A9"]) {
      const res = await SELF.fetch(`${base(name)}/api/notes`, { headers: { authorization: `Bearer ${OP}` } });
      expect(res.status, name).toBe(404);
      expect(await res.json(), name).toEqual({ error: "vault not addressable" });
    }
    // 63 characters is still a name
    const longest = "x".repeat(63);
    expect((await SELF.fetch(`${base(longest)}/api/notes`)).status).toBe(401);
  });

  it("a token naming a malformed vault can't route the root /mcp", async () => {
    const tok = await mintToken({ vault: "bad.name", scopes: "vault:bad.name:read" });
    const res = await SELF.fetch("https://u.parachute.computer/mcp", { method: "POST", headers: { ...MCP_HEADERS, authorization: `Bearer ${tok}` }, body: JSON.stringify(INIT) });
    expect(res.status).toBe(401);
  });
});

describe("probing a name never made writes nothing and says nothing (T-576)", () => {
  it("every probe leaves the object empty: no config, no tables, no counters, no alarm", async () => {
    const v = freshVault("ghost");
    await strangerProbes(v);
    // a second round, as a scanner would: still nothing
    await strangerProbes(v);
    const p = await probe(v);
    expect({ sql_tables: p.sql_tables, sql_rows_total: p.sql_rows_total, kv_keys: p.kv_keys, alarm: p.alarm }).toEqual({ sql_tables: {}, sql_rows_total: 0, kv_keys: [], alarm: null });
  });

  it("each probe answers exactly as it does on a vault that exists", async () => {
    const made = freshVault("real");
    await createNote(made, { content: "here" });
    const ghost = freshVault("ghost");
    const a = await strangerProbes(made);
    const b = await strangerProbes(ghost);
    expect(b.map((x) => [x.label, x.status])).toEqual(a.map((x) => [x.label, x.status]));
    // and the bodies, word for word (the vault's own name taken out)
    expect(b).toEqual(a);
  });

  it("the first request that authenticates makes the vault, as before", async () => {
    const v = freshVault("first");
    await strangerProbes(v);
    const tok = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write` });
    const res = await SELF.fetch(`${base(v)}/api/notes`, { headers: { authorization: `Bearer ${tok}` } });
    expect(res.status).toBe(200);
    const p = await probe(v);
    expect(p.kv_keys).toContain("config");
    expect(Object.keys(p.sql_tables).length).toBeGreaterThan(0);
    // and it works as a vault: a write lands and reads back
    const made = await SELF.fetch(`${base(v)}/api/notes`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify({ content: "first" }) });
    expect(made.status).toBe(201);
  });

  it("a live socket opened on a vault not yet made makes it with its first good auth message", async () => {
    const v = freshVault("wsfirst");
    const up = await SELF.fetch(`${base(v)}/api/subscribe`, { headers: { Upgrade: "websocket" } });
    expect(up.status).toBe(101);
    const ws = up.webSocket!;
    ws.accept();
    const first = new Promise<any>((resolve) => ws.addEventListener("message", (e: any) => resolve(JSON.parse(e.data)), { once: true }));
    ws.send(JSON.stringify({ type: "auth", token: await mintToken({ vault: v, scopes: `vault:${v}:read` }) }));
    expect((await first).type).toBe("snapshot");
    ws.close();
    expect((await probe(v)).kv_keys).toContain("config");
  });

  it("a socket whose auth message fails leaves a name never made empty", async () => {
    const v = freshVault("wsbad");
    const up = await SELF.fetch(`${base(v)}/api/subscribe`, { headers: { Upgrade: "websocket" } });
    expect(up.status).toBe(101);
    const ws = up.webSocket!;
    ws.accept();
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e: any) => resolve(e.code)));
    ws.send(JSON.stringify({ type: "auth", token: "not-a-token" }));
    // the same close a vault that exists gives a bad token
    expect(await closed).toBe(4401);
    const p = await probe(v);
    expect({ sql_tables: p.sql_tables, kv_keys: p.kv_keys, alarm: p.alarm }).toEqual({ sql_tables: {}, kv_keys: [], alarm: null });
  });
});

describe("a JSON-RPC batch carries at most 20 messages (T-576)", () => {
  const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });
  it("21 is 400 Invalid Request; 20 is answered", async () => {
    const v = freshVault("batch");
    await createNote(v, { content: "x" });
    const tok = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const post = (body: unknown) =>
      SELF.fetch(`${base(v)}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, authorization: `Bearer ${tok}`, "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify(body) });
    const over = await post(Array.from({ length: 21 }, (_, i) => ping(i + 1)));
    expect(over.status).toBe(400);
    expect(((await over.json()) as { error: { code: number } }).error.code).toBe(-32600);
    const at = await post(Array.from({ length: 20 }, (_, i) => ping(i + 1)));
    expect(at.status).toBe(200);
    expect(((await at.json()) as unknown[]).length).toBe(20);
  });
});
