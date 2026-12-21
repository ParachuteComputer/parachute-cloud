/**
 * T-414 (Parachute 0.9.1) at the vault: app keys and the bare create (src/app-keys.ts, vault-do.ts).
 *
 *   - An app key (client_id parachute-app-key, one vault, write) writes; once identity pushes its revocation
 *     (POST /api/internal/keys/revoke, first-party only) the very next request is refused on REST, MCP and the
 *     landing; other keys keep working. A tenant token can't push a revocation or read last use.
 *   - Last use: an app key's request is noted, and GET /api/internal/keys/used returns it.
 *   - Bare: POST /api/internal/bare as a vault's first request leaves it with no notes and no tags; on a vault that
 *     already materialized it is refused (409) and changes nothing; a vault created without it is seeded.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, createNote, freshVault, mintToken, op } from "./helpers.ts";
import { AppKeyLedger } from "../src/app-keys.ts";

const FIRST_PARTY = "parachute-console";
const APP_KEY = "parachute-app-key";

const claims = (t: string) => JSON.parse(atob(t.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
const call = (vault: string, path: string, token: string, init: RequestInit = {}) =>
  SELF.fetch(`${base(vault)}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } });
const write = (vault: string, token: string) =>
  call(vault, "/api/notes", token, { method: "POST", body: JSON.stringify({ content: "reaction (made up)", path: `reactions/p1/${crypto.randomUUID()}` }) });
const internal = async (vault: string) =>
  mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY });
const appKey = (vault: string) =>
  mintToken({ vault, scopes: `vault:${vault}:read vault:${vault}:write`, vaultScope: [vault], clientId: APP_KEY, expiresIn: "365d" });

describe("app keys at the vault", () => {
  it("a revoked app key is refused on its next request, on every door; another key keeps working", async () => {
    const v = freshVault("ak");
    const key = await appKey(v);
    const other = await appKey(v);
    expect((await write(v, key)).status).toBe(201);
    const revoke = await call(v, "/api/internal/keys/revoke", await internal(v), {
      method: "POST",
      body: JSON.stringify({ jti: claims(key).jti, expires_at: new Date(Date.now() + 86400_000).toISOString() }),
    });
    expect(revoke.status).toBe(200);
    expect((await write(v, key)).status).toBe(401);
    expect((await call(v, "/api/notes?limit=1", key)).status).toBe(401);
    expect((await call(v, "", key)).status).toBe(401);
    const mcp = await call(v, "/mcp", key, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(401);
    expect((await write(v, other)).status).toBe(201);
  });

  it("only the first party can push a revocation or read last use", async () => {
    const v = freshVault("ak");
    const key = await appKey(v);
    const tenantAdmin = await mintToken({ vault: v, scopes: `vault:${v}:admin`, vaultScope: [v], clientId: "parachute-account" });
    const body = JSON.stringify({ jti: claims(key).jti, expires_at: new Date(Date.now() + 86400_000).toISOString() });
    expect((await call(v, "/api/internal/keys/revoke", tenantAdmin, { method: "POST", body })).status).toBe(403);
    expect((await call(v, "/api/internal/keys/revoke", key, { method: "POST", body })).status).toBe(403);
    expect((await call(v, "/api/internal/keys/used", key)).status).toBe(403);
    expect((await write(v, key)).status).toBe(201); // nothing was revoked
  });

  it("an app key's use is noted and read back; another kind of token isn't", async () => {
    const v = freshVault("ak");
    const key = await appKey(v);
    const person = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write`, vaultScope: [v], clientId: "parachute-account" });
    const before = Date.now();
    expect((await write(v, key)).status).toBe(201);
    expect((await write(v, person)).status).toBe(201);
    const used = (await (await call(v, "/api/internal/keys/used", await internal(v))).json()) as { used: Record<string, string> };
    expect(Object.keys(used.used)).toEqual([claims(key).jti]);
    expect(Date.parse(used.used[claims(key).jti]!)).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe("bare create at the vault", () => {
  it("the bare marker as a vault's first request leaves it with no notes and no tags", async () => {
    const v = freshVault("bare");
    const r = await call(v, "/api/internal/bare", await internal(v), { method: "POST" });
    expect(r.status).toBe(200);
    const notes = (await (await op(v, "/api/notes?limit=50")).json()) as unknown[];
    expect(notes).toEqual([]);
    const tags = (await (await op(v, "/api/tags")).json()) as unknown;
    expect(Array.isArray(tags) ? tags : (tags as { tags?: unknown[] }).tags ?? []).toEqual([]);
  });

  it("the bare marker is idempotent: a retry after a lost answer gets the same answer", async () => {
    const v = freshVault("bare");
    const t = await internal(v);
    expect((await call(v, "/api/internal/bare", t, { method: "POST" })).status).toBe(200);
    expect((await call(v, "/api/internal/bare", t, { method: "POST" })).status).toBe(200);
    expect((await (await op(v, "/api/notes?limit=50")).json()) as unknown[]).toEqual([]);
  });

  it("on a vault that already exists it is refused and changes nothing; a plain vault starts empty (T-476)", async () => {
    const v = freshVault("seed");
    expect((await (await op(v, "/api/notes?limit=50")).json()) as unknown[]).toEqual([]);
    await createNote(v, { content: "the owner's first note", path: "Inbox/first" });
    const r = await call(v, "/api/internal/bare", await internal(v), { method: "POST" });
    expect(r.status).toBe(409);
    expect(((await (await op(v, "/api/notes?limit=50")).json()) as unknown[]).length).toBe(1);
  });

  it("a stranger's request wakes the vault but neither seeds it nor blocks a bare create", async () => {
    const v = freshVault("squat");
    expect((await SELF.fetch(`${base(v)}/api/notes`)).status).toBe(401); // anonymous: wakes the DO
    const r = await call(v, "/api/internal/bare", await internal(v), { method: "POST" });
    expect(r.status).toBe(200);
    expect((await (await op(v, "/api/notes?limit=50")).json()) as unknown[]).toEqual([]);
  });

  it("a vault woken anonymously is set up, empty, by its first authenticated request: bare then comes too late", async () => {
    const v = freshVault("wake");
    expect((await SELF.fetch(`${base(v)}/api/notes`)).status).toBe(401);
    expect((await (await op(v, "/api/notes?limit=50")).json()) as unknown[]).toEqual([]);
    expect((await call(v, "/api/internal/bare", await internal(v), { method: "POST" })).status).toBe(409);
  });

  it("after a destroy, the bare marker answers 410 like every other request", async () => {
    const v = freshVault("gone");
    const t = await internal(v);
    const d = await call(v, "/api/internal/destroy", t, { method: "POST", body: JSON.stringify({ confirm: v }) });
    expect(d.status).toBe(200);
    expect((await call(v, "/api/internal/bare", t, { method: "POST" })).status).toBe(410);
  });

  it("a tenant token can't mark a vault bare", async () => {
    const v = freshVault("bare");
    const tenant = await mintToken({ vault: v, scopes: `vault:${v}:admin`, vaultScope: [v], clientId: "parachute-account" });
    expect((await call(v, "/api/internal/bare", tenant, { method: "POST" })).status).toBe(403);
  });
});

describe("the last-use map", () => {
  it("drops keys that have expired, so it holds live keys only", async () => {
    const kv = new Map<string, unknown>();
    const storage = { get: async (k: string) => kv.get(k), put: async (k: string, v: unknown) => void kv.set(k, structuredClone(v)) };
    const ledger = new AppKeyLedger(storage as unknown as DurableObjectStorage);
    const t0 = new Date("2026-11-08T12:00:00.000Z");
    const sec = t0.getTime() / 1000;
    await ledger.noteUse("short", sec + 60, t0);
    await ledger.noteUse("long", sec + 86400, t0);
    expect(Object.keys(await ledger.lastUsed()).sort()).toEqual(["long", "short"]);
    await ledger.noteUse("long", sec + 86400, new Date(t0.getTime() + 120_000)); // "short" has expired by now
    expect(Object.keys(await ledger.lastUsed())).toEqual(["long"]);
  });
});

describe("attachment tickets follow their minting key (T-668 C-1)", () => {
  const mintUpload = async (vault: string, token: string, noteId: string): Promise<string> => {
    const res = await call(vault, "/mcp", token, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request-attachment-upload", arguments: { note: noteId, filename: "a.bin", size_bytes: 4 } } }),
    });
    const msg = (await res.json()) as any;
    return new URL(JSON.parse(msg.result.content[0].text).url).pathname;
  };
  const spend = (path: string) =>
    SELF.fetch(`https://vault.test${path}`, { method: "PUT", headers: { "content-length": "4" }, body: new Uint8Array([1, 2, 3, 4]) });

  it("a ticket minted by a key revoked since is refused at spend; another key's ticket still spends", async () => {
    const v = freshVault("akt");
    const note = await createNote(v, { content: "carries a file" });
    const key = await appKey(v);
    const other = await appKey(v);
    const revokedTicket = await mintUpload(v, key, note.id);
    const keptTicket = await mintUpload(v, other, note.id);
    const revoke = await call(v, "/api/internal/keys/revoke", await internal(v), {
      method: "POST",
      body: JSON.stringify({ jti: claims(key).jti, expires_at: new Date(Date.now() + 86400_000).toISOString() }),
    });
    expect(revoke.status).toBe(200);
    const refused = await spend(revokedTicket);
    expect(refused.status).toBe(404);
    expect(((await refused.json()) as any).error_type).toBe("not_found");
    expect((await spend(keptTicket)).status).toBe(201);
  });

  it("a ticket minted by a member is refused once their membership is cut", async () => {
    const v = freshVault("akt");
    const note = await createNote(v, { content: "shared" });
    const member = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write`, vaultScope: [v], clientId: "parachute-web", sub: "member-m" });
    const ticket = await mintUpload(v, member, note.id);
    const cut = await call(v, "/api/internal/member-cut", await internal(v), {
      method: "POST",
      body: JSON.stringify({ subject: "member-m", barred: true, at: new Date().toISOString() }),
    });
    expect(cut.status).toBe(200);
    expect((await spend(ticket)).status).toBe(404);
  });

  it("rollout: a ticket stored without who minted it (minted before this deploy) is refused, like an unknown one", async () => {
    const v = freshVault("akt");
    const note = await createNote(v, { content: "n" });
    const ticket = await mintUpload(v, await appKey(v), note.id);
    const id = ticket.split("/").pop()!;
    await runInDurableObject<DurableObject, void>(env.VAULT.get(env.VAULT.idFromName(v)) as never, async (inst: any) => {
      inst.ctx.storage.sql.exec("UPDATE attachment_tickets SET minted_by = NULL WHERE id = ?", id);
    });
    expect((await spend(ticket)).status).toBe(404);
  });
});
