/**
 * Scope gap 6 on Cloud (T-576 C2, Mythos phase 2 P1-3): the engine's one tag-change guard (core tag-change-guard.ts
 * `tagChangeGuard`) with Cloud's holders (in-force typed-key grants, the `publish` tag). The same rule a box holds:
 *
 * - an admin caller's rename, merge, delete or re-parent that changes what a grant or the published tag reaches is
 *   refused 409 `tag_in_use`, naming what it touches, until it passes `force` (REST `?force=true`, MCP `force: true`);
 * - an owner write caller is refused 403 `insufficient_scope`, `force` or not;
 * - a change nothing holds goes through.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken, op } from "./helpers.ts";

const BOTH_ACCEPT = "application/json, text/event-stream";

const keyFor = (v: string, name: string, can: "write" | "admin") =>
  mintToken({
    vault: v,
    scopes: can === "admin" ? `vault:${v}:read vault:${v}:write vault:${v}:admin` : `vault:${v}:read vault:${v}:write`,
    clientId: "parachute-app-key",
    key: { name, kind: "app" },
    permissions: { app_key: name },
  });

const req = (v: string, token: string, method: string, path: string, body?: unknown) =>
  SELF.fetch(`${base(v)}/api/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

async function manageTypes(v: string, token: string, args: Record<string, unknown>): Promise<{ ok: boolean; structured: any }> {
  const res = await SELF.fetch(`${base(v)}/mcp`, {
    method: "POST",
    headers: { Accept: BOTH_ACCEPT, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "manage-types", arguments: args } }),
  });
  expect(res.status).toBe(200);
  const msg = (await res.json()) as any;
  if (msg.error) return { ok: false, structured: msg.error };
  return { ok: !msg.result.isError, structured: msg.result.structuredContent ?? null };
}

/** A vault with types `a` and `b`, an in-force grant `kitchen` on `a`, an admin key and an owner write key. */
async function setup(prefix: string) {
  const v = freshVault(prefix);
  const admin = await keyFor(v, "owner-admin", "admin");
  const writer = await keyFor(v, "claude", "write");
  for (const t of ["a", "b"]) expect((await req(v, admin, "PUT", `types/${t}`, { kind: "type", description: t })).status).toBe(200);
  const g = await op(v, "/api/grants/kitchen", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grantee: "key:kitchen", types: { a: ["read"] }, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
  });
  expect(g.status).toBe(201);
  return { v, admin, writer };
}

describe("tag-change guard over REST (/api/types/*, /api/tags/*)", () => {
  it("admin: 409 tag_in_use naming the grant or the published tag without force; 200 with ?force=true", async () => {
    const { v, admin } = await setup("tcgrest");

    // b → a/b moves b's records under `a`, which the grant `kitchen` reaches.
    const intoGrant = await req(v, admin, "POST", "types/b/rename", { new_name: "a/b" });
    expect(intoGrant.status).toBe(409);
    const ib = (await intoGrant.json()) as any;
    expect(ib.error_type).toBe("tag_in_use");
    expect(ib.keys).toEqual(["kitchen"]);
    expect(ib.message).toContain("1 key can see (kitchen)");

    // b → publish makes b's records public.
    const intoPublish = await req(v, admin, "POST", "types/b/rename", { new_name: "publish" });
    expect(intoPublish.status).toBe(409);
    const ip = (await intoPublish.json()) as any;
    expect(ip.error_type).toBe("tag_in_use");
    expect(ip.published_tag).toBe("publish");
    expect(ip.keys).toEqual([]);

    // The same on /api/tags/* (admin only), and for merge, delete and re-parent.
    for (const r of [
      await req(v, admin, "POST", "tags/b/rename", { new_name: "a/b" }),
      await req(v, admin, "POST", "types/merge", { sources: ["b"], target: "a" }),
      await req(v, admin, "DELETE", "types/a"),
      await req(v, admin, "PUT", "types/b", { parent_names: ["a"] }),
    ]) {
      expect(r.status).toBe(409);
      expect(((await r.json()) as any).keys).toEqual(["kitchen"]);
    }

    // With force, admin goes ahead.
    expect((await req(v, admin, "POST", "types/b/rename?force=true", { new_name: "publish" })).status).toBe(200);
    expect((await req(v, admin, "POST", "types/publish/rename?force=true", { new_name: "b" })).status).toBe(200);
    expect((await req(v, admin, "POST", "types/b/rename?force=true", { new_name: "a/b" })).status).toBe(200);
    expect((await req(v, admin, "GET", "types/a%2Fb")).status).toBe(200);
  });

  it("owner write: 403 insufficient_scope even with ?force=true; a change nothing holds goes through", async () => {
    const { v, writer } = await setup("tcgwrite");
    // The guard's own refusal: it names the grant and the admin scope for this vault.
    const intoGrant = await req(v, writer, "POST", "types/b/rename?force=true", { new_name: "a/b" });
    expect(intoGrant.status).toBe(403);
    const ig = (await intoGrant.json()) as any;
    expect(ig.error_type).toBe("insufficient_scope");
    expect(ig.keys).toEqual(["kitchen"]);
    expect(ig.required_scope).toBe(`vault:${v}:admin`);
    for (const r of [
      await req(v, writer, "POST", "types/merge?force=true", { sources: ["b"], target: "a" }),
      await req(v, writer, "PUT", "types/b?force=true", { parent_names: ["a"] }),
    ]) {
      expect(r.status).toBe(403);
      expect(((await r.json()) as any).keys).toEqual(["kitchen"]);
    }
    // `publish` is a name the vault keeps for itself: a write key is refused before the guard is asked.
    const intoPublish = await req(v, writer, "POST", "types/b/rename?force=true", { new_name: "publish" });
    expect(intoPublish.status).toBe(403);
    expect(((await intoPublish.json()) as any).error_type).toBe("insufficient_scope");
    expect((await req(v, writer, "POST", "types/b/rename", { new_name: "c" })).status).toBe(200);
  });
});

describe("tag-change guard over MCP (manage-types)", () => {
  const touching = [
    { action: "rename", old_name: "b", new_name: "a/b" },
    { action: "rename", old_name: "b", new_name: "publish" },
    { action: "merge", sources: ["b"], target: "a" },
    { action: "delete", tag: "a" },
    { action: "update", tag: "b", parent_names: ["a"] },
  ];

  it("admin: tag_in_use without force, goes ahead with force: true", async () => {
    const { v, admin } = await setup("tcgmcpa");
    for (const args of touching) {
      const res = await manageTypes(v, admin, args);
      expect(res.ok, JSON.stringify(args)).toBe(false);
      expect(res.structured?.error_type, JSON.stringify(args)).toBe("tag_in_use");
    }
    const renamed = await manageTypes(v, admin, { action: "rename", old_name: "b", new_name: "a/b", force: true });
    expect(renamed.ok, JSON.stringify(renamed.structured)).toBe(true);
    const merged = await manageTypes(v, admin, { action: "merge", sources: ["a/b"], target: "a", force: true });
    expect(merged.ok, JSON.stringify(merged.structured)).toBe(true);
    const deleted = await manageTypes(v, admin, { action: "delete", tag: "a", force: true });
    expect(deleted.ok, JSON.stringify(deleted.structured)).toBe(true);
  });

  it("owner write: insufficient_scope with or without force", async () => {
    const { v, writer } = await setup("tcgmcpw");
    for (const args of touching) {
      for (const force of [false, true]) {
        const res = await manageTypes(v, writer, { ...args, ...(force ? { force: true } : {}) });
        expect(res.ok, JSON.stringify(args)).toBe(false);
        expect(res.structured?.error_type, JSON.stringify(args)).toBe("insufficient_scope");
      }
    }
  });
});
