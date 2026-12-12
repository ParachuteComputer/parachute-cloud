/**
 * B4 doctor — vault 41d91be routes.ts:4287-4294, routing.ts:1051-1071.
 * Twins: routing.test.ts:2569-2601,2630-2636; contract-taxonomy.test.ts:243-296;
 * doctor-scope.test.ts:47-61; tag-integrity-mcp.test.ts:168-196,227-263;
 * mcp-manifest.test.ts:69. P5 compares doors directly (cloud-only); P8 confirms
 * the existing auth gate. P9's 405 is sourced from routing.ts:1052-1054,
 * which has no bun doctor method test at the pin.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import type { DurableObject } from "cloudflare:workers";
import { declareField } from "@openparachute/core/src/indexed-fields.js";
import { handleDoctor } from "../src/rest/doctor.ts";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken, op, createNote } from "./helpers.ts";

async function rpc(v: string, token: string, method: string, params?: unknown) {
  const res = await SELF.fetch(`${base(v)}/mcp`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return await res.json() as any;
}

async function brokenFixture() {
  const v = freshVault("doctor");
  const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin` });
  // Schema 34: parents and fields are a type's (PUT /api/types); a plain tag takes only a description.
  const put = async (name: string, body: unknown, space: "types" | "tags" = "types") => {
    const r = await SELF.fetch(`${base(v)}/api/${space}/${name}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(r.status, await r.clone().text()).toBe(200);
    return r.json();
  };
  await put("orphan-child", { parent_names: ["ghost-parent"] });
  await put("cyc-a", {}); await put("cyc-b", { parent_names: ["cyc-a"] });
  await put("metric", { fields: { n: { type: "integer", indexed: true } } });
  await put("launch-v2", {}, "tags");
  await createNote(v, { content: "current epic", tags: ["launch-v2"], metadata: { epic: "launch-v2" } });
  await createNote(v, { content: "stale epic reference", tags: ["launch-v2"], metadata: { epic: "launch-v1" } });
  // Guard-bypassing historical states, as core's contract-taxonomy.test.ts seeds them: a named parent is a type now,
  // so a dangling one comes only from data written around the store, and so does a cycle.
  await runInDurableObject<DurableObject, void>(env.VAULT.get(env.VAULT.idFromName(v)), async (inst: any) => {
    const db = inst.store.db;
    db.prepare("DELETE FROM types WHERE name = 'ghost-parent'").run();
    db.prepare("UPDATE types SET parents = ? WHERE name = ?").run(JSON.stringify(["cyc-b"]), "cyc-a");
    await inst.store.createNote("bad metric", { tags: ["metric"], metadata: { n: "not-a-number" } });
    declareField(db, "legacy_status", "TEXT", "ghost-declarer");
  });
  return { v, admin };
}
async function report(v: string) {
  const res = await op(v, "/api/doctor"); expect(res.status).toBe(200);
  return await res.json() as any;
}

describe("B4 doctor parity", () => {
  it("deep pages agree across REST and MCP, detect corruption, and leave stored data unchanged", async () => {
    const v = freshVault("deepdoctor");
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    for (const content of ["first history body", "second history body", "third history body"]) {
      const note = await createNote(v, { content });
      const updated = await op(v, `/api/notes/${note.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: `${content} edited`, force: true }),
      });
      expect(updated.status).toBe(200);
    }
    const stub = env.VAULT.get(env.VAULT.idFromName(v));
    const before = await runInDurableObject<DurableObject, { hashes: string[]; blobs: any[]; notes: any[] }>(stub, async (inst: any) => {
      const db = inst.store.db;
      const hashes = db.prepare("SELECT hash FROM note_blobs ORDER BY hash").all().map((r: any) => r.hash);
      expect(hashes.length).toBeGreaterThanOrEqual(3);
      db.prepare("UPDATE note_blobs SET content = ? WHERE hash = ?").run("tampered", hashes[0]);
      return { hashes, blobs: db.prepare("SELECT * FROM note_blobs ORDER BY hash").all(), notes: db.prepare("SELECT * FROM notes ORDER BY id").all() };
    });
    expect((await report(v)).history_audit).toBeUndefined();
    let after: string | undefined;
    let checked = 0, corrupt = 0;
    const cursors: string[] = [];
    for (let i = 0; i <= before.hashes.length; i++) {
      const query = new URLSearchParams({ deep: "true", history_max_blobs: "1", history_budget_ms: "1000" });
      if (after) query.set("history_after", after);
      const res = await op(v, `/api/doctor?${query}`);
      expect(res.status).toBe(200);
      const rest = await res.json() as any;
      const body = await rpc(v, token, "tools/call", { name: "doctor", arguments: { deep: true, history_max_blobs: 1, history_budget_ms: 1000, ...(after ? { history_after: after } : {}) } });
      expect(body.result.isError).toBeFalsy();
      const mcp = JSON.parse(body.result.content[0].text);
      expect(rest.history_audit).toEqual(mcp.history_audit);
      const page = rest.history_audit;
      checked += page.checked; corrupt += page.corrupt;
      if (page.next_after) cursors.push(page.next_after);
      if (page.complete) break;
      expect(page.next_after).toBeTruthy();
      expect(page.next_after).not.toBe(after);
      expect(rest.findings.find((f: any) => f.type === "history_content_audit").severity).not.toBe("info");
      after = page.next_after;
    }
    expect(checked).toBe(before.hashes.length);
    expect(corrupt).toBe(1);
    expect(new Set(cursors).size).toBe(cursors.length);
    await runInDurableObject<DurableObject, void>(stub, async (inst: any) => {
      expect(inst.store.db.prepare("SELECT * FROM note_blobs ORDER BY hash").all()).toEqual(before.blobs);
      expect(inst.store.db.prepare("SELECT * FROM notes ORDER BY id").all()).toEqual(before.notes);
    });
  });
  it.each(["deep=1", "history_after=bad", "history_max_blobs=0", "history_max_blobs=501", "history_budget_ms=1001", "history_budget_ms=NaN"])("rejects invalid audit query %s", async (query) => {
    expect((await op(freshVault("doctorbounds"), `/api/doctor?${query}`)).status).toBe(400);
  });
  it("refuses scoped deep scans before calling the store", async () => {
    const store = { doctor: () => { throw new Error("must not scan"); } };
    const res = await handleDoctor(new Request("https://example.test/api/doctor?deep=true"), store as any, { allowed: new Set(["journal"]), raw: ["journal"] });
    expect(res.status).toBe(403);
  });
  it("P1 operator GET reports the integrity scan", async () => {
    const v = freshVault("doctor"); const res = await op(v, "/api/doctor"); const body = await res.json() as any;
    expect(res.status).toBe(200); expect(Array.isArray(body.findings)).toBe(true);
    expect(typeof body.summary).toBe("string"); expect(typeof body.scanned_at).toBe("string");
    expect(Number.isNaN(Date.parse(body.scanned_at))).toBe(false);
  });
  it("P9 operator POST returns the method error", async () => {
    const res = await op(freshVault("doctor"), "/api/doctor", { method: "POST" }); const body = await res.json() as any;
    expect(res.status).toBe(405); expect(body.error_type).toBe("method_not_allowed");
  });
  it("P10 MCP already exposes doctor to read tokens", async () => {
    const v = freshVault("doctor"); const token = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const list = await rpc(v, token, "tools/list"); expect(list.result.tools.map((t: any) => t.name)).toContain("doctor");
    const body = await rpc(v, token, "tools/call", { name: "doctor", arguments: {} });
    expect(body.result.isError).toBeFalsy(); expect(JSON.parse(body.result.content[0].text).findings).toBeDefined();
  });
  it("P2 a vault with the welcome and getting-started packs is doctor-clean", async () => {
    // A new vault starts empty (T-476); the packs, added on request, must still leave no finding.
    const v = freshVault("doctor");
    for (const pack of ["welcome", "getting-started"]) expect((await op(v, `/api/packs/${pack}`, { method: "POST" })).status).toBe(200);
    const body = await report(v);
    expect(body.findings).toEqual([]); expect(body.summary).toContain("clean");
  });
  it("P3 reports all five finding types in core order", async () => {
    const { v } = await brokenFixture(); const body = await report(v);
    expect([...new Set(body.findings.map((f: any) => f.type))]).toEqual([
      "dangling_parent_name", "parent_names_cycle", "mixed_type_indexed_field",
      "orphaned_indexed_field_declarer", "dead_tag_metadata_reference",
    ]);
  });
  it("P4 finding shapes match the core twin", async () => {
    const { v } = await brokenFixture(); const { findings } = await report(v);
    const byType = new Map<string, any>(findings.map((f: any) => [f.type, f]));
    expect(byType.get("dangling_parent_name")).toMatchObject({ subject: "orphan-child", severity: "warning" });
    expect(byType.get("parent_names_cycle").severity).toBe("error");
    expect(byType.get("mixed_type_indexed_field")).toMatchObject({ subject: "n", severity: "error" });
    expect(byType.get("orphaned_indexed_field_declarer").subject).toBe("legacy_status");
    const dead = byType.get("dead_tag_metadata_reference");
    expect(dead).toMatchObject({ subject: "metadata.epic", heuristic: true });
    expect(dead.detail).toContain("launch-v1");
    for (const f of findings) if (f.type !== "dead_tag_metadata_reference") expect("heuristic" in f).toBe(false);
  });
  it("P5 REST and MCP agree on one fixture, excluding scanned_at", async () => {
    const { v, admin } = await brokenFixture(); const rest = await report(v);
    const body = await rpc(v, admin, "tools/call", { name: "doctor", arguments: {} });
    const mcp = JSON.parse(body.result.content[0].text);
    expect(rest.findings).toEqual(mcp.findings); expect(rest.summary).toEqual(mcp.summary);
  });
  it.each([["P6", "read"], ["P7", "write"]])("%s %s tokens can read doctor", async (_pin, verb) => {
    const v = freshVault("doctor"); const token = await mintToken({ vault: v, scopes: `vault:${v}:${verb}` });
    const res = await SELF.fetch(`${base(v)}/api/doctor`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200); expect((await res.json() as any).findings).toBeDefined();
  });
  it("P8 unauthenticated requests remain rejected", async () => {
    expect((await SELF.fetch(`${base(freshVault("doctor"))}/api/doctor`)).status).toBe(401);
  });
});
