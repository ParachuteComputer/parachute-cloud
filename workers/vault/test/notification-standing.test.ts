/**
 * T-668 3.1: the caller's person in standing on every write path of the vault worker (core notifications.ts). A
 * `parachute/notification` is written `for` the account the token signed in as (the verified `sub`), by the engine;
 * a caller-supplied `for` is refused; a credential with no person (the operator bearer) can't notify; a `person`
 * claim that isn't the subject is refused at sign-in; an on-behalf-of key's `by` never becomes `for`. Only the
 * person it is for marks it read.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken, OP } from "./helpers.ts";

const NT = "parachute/notification";
const BOTH_ACCEPT = "application/json, text/event-stream";
const V = freshVault("notifst");
const scopes = `vault:${V}:read vault:${V}:write`;
const person = (sub: string, extra: Record<string, unknown> = {}) => mintToken({ vault: V, scopes, vaultScope: [V], sub, ...extra });

async function rest(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch(`${base(V)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function mcp(token: string, name: string, args: Record<string, unknown>, path = "/mcp"): Promise<{ ok: boolean; out: any }> {
  const res = await SELF.fetch(`${base(V)}${path}`, {
    method: "POST",
    headers: { Accept: BOTH_ACCEPT, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const msg = (await res.json()) as any;
  if (msg.error) return { ok: false, out: msg.error };
  if (msg.result.isError) return { ok: false, out: msg.result.structuredContent };
  return { ok: true, out: JSON.parse(msg.result.content[0].text) };
}

const read = async (id: string) => (await (await rest(OP, "GET", `/api/notes/${encodeURIComponent(id)}`)).json()) as any;

describe("a notification is written for the account that signed in", () => {
  it("REST /api/notes: for = the token's subject, placed under Notifications/<for>/", async () => {
    const t = await person("user-alice");
    const res = await rest(t, "POST", "/api/notes", { content: "the ferns", tags: [NT], metadata: { title: "Water the plants" } });
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.metadata.for).toBe("user-alice");
    expect(body.path.startsWith("Notifications/user-alice/")).toBe(true);
  });

  it("REST /api/records: the same", async () => {
    const t = await person("user-alice");
    const res = await rest(t, "POST", "/api/records", { types: [NT], body: "done", fields: { title: "Research finished" } });
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect((await read(body.id)).metadata.for).toBe("user-alice");
  });

  it("MCP create-note and create-record on the vault's own /mcp: the same", async () => {
    const t = await person("user-bob");
    const a = await mcp(t, "create-note", { content: "hello", tags: [NT], metadata: { title: "From MCP" } });
    expect(a.ok, JSON.stringify(a.out)).toBe(true);
    expect((await read(a.out.id)).metadata.for).toBe("user-bob");
    const b = await mcp(t, "create-record", { types: [NT], body: "hello", fields: { title: "From create-record" } });
    expect(b.ok, JSON.stringify(b.out)).toBe(true);
    expect((await read(b.out.id)).metadata.for).toBe("user-bob");
  });

  it("an on-behalf-of key: for is the key's account, never the person it writes for", async () => {
    const t = await mintToken({
      vault: V, scopes, vaultScope: [V], sub: "user-carol", clientId: "parachute-app-key",
      key: { name: "portal", kind: "app" }, permissions: { app_key: "portal", acts_for: "portal" },
    });
    const res = await rest(t, "POST", "/api/notes", { content: "x", tags: [NT], metadata: { title: "On behalf" } }, { "Parachute-On-Behalf-Of": "client-42" });
    const body = (await res.json()) as any;
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.metadata.for).toBe("user-carol");
    const m = await mcp(t, "create-note", { content: "x", tags: [NT], metadata: { title: "On behalf, MCP" }, on_behalf_of: "client-7" });
    expect(m.ok, JSON.stringify(m.out)).toBe(true);
    expect((await read(m.out.id)).metadata.for).toBe("user-carol");
  });
});

describe("refusals", () => {
  it("the operator bearer names no person: 403 notification_person_required on REST and MCP, nothing written", async () => {
    const res = await rest(OP, "POST", "/api/notes", { content: "x", path: "Ops/n", tags: [NT], metadata: { title: "x" } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error_type).toBe("notification_person_required");
    const m = await mcp(OP, "create-note", { content: "x", tags: [NT], metadata: { title: "x" } });
    expect(m.ok).toBe(false);
    expect(m.out.error_type).toBe("notification_person_required");
  });

  it("a caller-supplied for is refused 422 with its field named (REST and MCP)", async () => {
    const t = await person("user-bob");
    const res = await rest(t, "POST", "/api/notes", { content: "x", tags: [NT], metadata: { title: "x", for: "user-alice" } });
    expect(res.status).toBe(422);
    expect((await res.json()) as any).toMatchObject({ error_type: "notification_field_forbidden", field: "for" });
    const m = await mcp(t, "create-note", { content: "x", tags: [NT], metadata: { title: "x", for: "user-alice" } });
    expect(m.ok).toBe(false);
    expect(m.out.error_type).toBe("notification_field_forbidden");
  });

  it("a person claim that isn't the token's subject is refused at sign-in (401)", async () => {
    for (const claim of ["user-alice", 42]) {
      const t = await signWithPerson("user-bob", claim);
      const res = await rest(t, "POST", "/api/notes", { content: "x", tags: [NT], metadata: { title: "x" } });
      expect(res.status).toBe(401);
    }
    // the same claim as the subject is fine
    const ok = await rest(await signWithPerson("user-bob", "user-bob"), "POST", "/api/notes", { content: "x", tags: [NT], metadata: { title: "x" } });
    expect(ok.status).toBe(201);
  });

  it("only the person it is for marks it read", async () => {
    const alice = await person("user-alice");
    const made = (await (await rest(alice, "POST", "/api/notes", { content: "x", tags: [NT], metadata: { title: "Read me" } })).json()) as any;
    const bob = await person("user-bob");
    const refusedRead = await rest(bob, "PATCH", `/api/notes/${made.id}`, { metadata: { read_at: new Date().toISOString() }, force: true });
    expect(refusedRead.status).toBe(403);
    expect(((await refusedRead.json()) as any).error_type).toBe("notification_read_forbidden");
    const ok = await rest(alice, "PATCH", `/api/notes/${made.id}`, { metadata: { read_at: new Date().toISOString() }, force: true });
    expect(ok.status, await ok.clone().text()).toBe(200);
  });
});

import { importJWK, SignJWT } from "jose";
import { TEST_KID, TEST_PRIVATE_JWK } from "./test-keys.ts";
async function signWithPerson(sub: string, claim: unknown): Promise<string> {
  const key = await importJWK(TEST_PRIVATE_JWK as any, "RS256");
  return new SignJWT({ scope: scopes, vault_scope: [V], person: claim })
    .setProtectedHeader({ alg: "RS256", kid: TEST_KID })
    .setIssuer("https://id.test.example")
    .setAudience(`vault.${V}`)
    .setSubject(sub)
    .setJti(`jti-${Math.random().toString(36).slice(2)}`)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(key);
}
