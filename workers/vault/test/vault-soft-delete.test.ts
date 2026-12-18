/**
 * Undoable vault delete (T-700 F3) — the vault half. Identity marks a deleted vault in D1 and pushes `{deleted: true,
 * deleted_until}` through the platform config seam; on undo it pushes `{deleted: false}`. This suite pins what the DO
 * does with that, under real workerd + R2:
 *
 *   - every tenant door refuses with 410 `vault_deleted` (never 401 `account_closed`), `undo_until` for the owner only;
 *   - an open live socket is closed the moment the flag lands;
 *   - nothing is touched: notes, attachment files and every restore point come back on undo, and the same token works;
 *   - `deleted` is its own flag: the account-delete lock (`closed`), its undo (`closed: false`) and a plan push never
 *     set or clear it, and it wins over `closed` in the refusal;
 *   - the platform seam stays open, so the purge can still destroy a deleted vault.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { base, createNote, freshVault, mintToken, OP } from "./helpers.ts";

const UNTIL = "2026-12-12T10:00:00.000Z";

function firstParty(vault: string): Promise<string> {
  return mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID });
}

/** The owner's tenant token, as `POST /account/vaults/<name>/token` mints it. */
function owner(vault: string): Promise<string> {
  return mintToken({ vault, scopes: `vault:${vault}:read vault:${vault}:write`, vaultScope: [vault], clientId: "parachute-account" });
}

async function pushConfig(vault: string, body: unknown): Promise<Response> {
  return SELF.fetch(`${base(vault)}/api/internal/config`, {
    method: "PUT",
    headers: { authorization: `Bearer ${await firstParty(vault)}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function asTenant(vault: string, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`${base(vault)}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined) },
  });
}

function mcpList(vault: string, token: string): Promise<Response> {
  return asTenant(vault, token, "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

/** Upload one attachment through a real upload ticket (the MCP mint + PUT spend). */
async function upload(vault: string, noteId: string): Promise<void> {
  const bytes = new Uint8Array([7, 7, 7, 7]);
  const mint = await SELF.fetch(`${base(vault)}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${OP}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "request-attachment-upload", arguments: { note: noteId, filename: "keep.bin", size_bytes: bytes.byteLength } },
    }),
  });
  const ticket = JSON.parse(((await mint.json()) as any).result.content[0].text);
  const put = await SELF.fetch(`https://vault.test${new URL(ticket.url).pathname}`, {
    method: "PUT",
    headers: { "content-length": String(bytes.byteLength) },
    body: bytes,
  });
  expect(put.status).toBeLessThan(300);
  await put.body?.cancel();
}

async function snapshot(vault: string): Promise<void> {
  const res = await SELF.fetch(`${base(vault)}/api/internal/snapshot`, {
    method: "POST",
    headers: { authorization: `Bearer ${await firstParty(vault)}`, "content-type": "application/json" },
    body: JSON.stringify({ retention: { daily: 14, weekly: 8, monthly: 12 } }),
  });
  expect(res.status).toBe(200);
  await res.body?.cancel();
}

async function r2Keys(vault: string): Promise<string[]> {
  const listed = await env.ATTACHMENTS.list({ prefix: `vault-${vault}/` });
  return listed.objects.map((o) => o.key).sort();
}

describe("a deleted vault refuses every tenant door with 410 vault_deleted, and undo brings everything back", () => {
  it("refuses REST, MCP and the landing for a token that worked a moment ago; undo restores notes, files and restore points", async () => {
    const v = freshVault("sd");
    const note = await createNote(v, { content: "kept through the window" });
    await upload(v, note.id);
    await snapshot(v);
    const tok = await owner(v);
    expect((await asTenant(v, tok, `/api/notes/${note.id}`)).status).toBe(200);
    const keysBefore = await r2Keys(v);
    expect(keysBefore.some((k) => k.endsWith(".tar"))).toBe(true); // a restore point
    expect(keysBefore.some((k) => !k.endsWith(".tar") && !k.endsWith(".json"))).toBe(true); // the file

    const del = await pushConfig(v, { deleted: true, deleted_until: UNTIL });
    expect(del.status).toBe(200);
    expect(await body(del)).toMatchObject({ deleted: true, deleted_until: UNTIL, closed: false });

    const read = await asTenant(v, tok, `/api/notes/${note.id}`);
    expect(read.status).toBe(410);
    // Every refusal with an error_type names its fix page (T-797, core rest/json.ts), the pool's docs origin here.
    expect(await body(read)).toEqual({ error: "Gone", error_type: "vault_deleted", message: "This vault has been deleted.", undo_until: UNTIL, docs: "http://127.0.0.1:9/docs/v/0.9/fix/refusals/" });
    const write = await asTenant(v, tok, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "must not land" }),
    });
    expect(write.status).toBe(410);
    expect((await mcpList(v, tok)).status).toBe(410);
    expect((await asTenant(v, tok, "")).status).toBe(410);
    // The operator bearer is a tenant door too.
    expect((await asTenant(v, OP, "/api/notes")).status).toBe(410);

    // Nothing was touched during the window.
    expect(await r2Keys(v)).toEqual(keysBefore);

    expect((await pushConfig(v, { deleted: false })).status).toBe(200);
    const again = await asTenant(v, tok, `/api/notes/${note.id}?content=full`);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { content: string }).content).toContain("kept through the window");
    const all = (await (await asTenant(v, tok, "/api/notes")).json()) as { content?: string }[];
    expect(all.some((n) => n.content === "must not land")).toBe(false);
    expect(await r2Keys(v)).toEqual(keysBefore);
    const cfg = await body(await SELF.fetch(`${base(v)}/api/internal/config`, { headers: { authorization: `Bearer ${await firstParty(v)}` } }));
    expect(cfg).toMatchObject({ deleted: false, deleted_until: null });
  });

  it("a member's refusal carries no undo_until; a stranger learns nothing", async () => {
    const v = freshVault("sd");
    await createNote(v, { content: "x" });
    expect((await pushConfig(v, { deleted: true, deleted_until: UNTIL })).status).toBe(200);
    const member = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write`, sub: "member-1", member: true });
    const res = await asTenant(v, member, "/api/notes");
    expect(res.status).toBe(410);
    expect(await body(res)).toEqual({ error: "Gone", error_type: "vault_deleted", message: "This vault has been deleted.", docs: "http://127.0.0.1:9/docs/v/0.9/fix/refusals/" });
    // No credential: the same 401 an open vault gives.
    const stranger = await SELF.fetch(`${base(v)}/api/notes`);
    expect(stranger.status).toBe(401);
    expect(JSON.stringify(await stranger.json())).not.toContain("deleted");
  });

  it("an open live socket is closed 4401 'vault deleted' the moment the flag lands", async () => {
    const v = freshVault("sd");
    await createNote(v, { content: "watched", tags: ["watch"] });
    const res = await SELF.fetch(`${base(v)}/api/subscribe?tag=watch`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const frames: string[] = [];
    ws.addEventListener("message", (e: MessageEvent) => frames.push(String(e.data)));
    const closedWith = new Promise<{ code: number; reason: string } | "still open">((resolve) => {
      const t = setTimeout(() => resolve("still open"), 10_000);
      ws.addEventListener("close", (e: CloseEvent) => {
        clearTimeout(t);
        resolve({ code: e.code, reason: e.reason });
      });
    });
    ws.send(JSON.stringify({ type: "auth", token: await owner(v) }));
    // Wait for the socket to be admitted (its first frame), then delete the vault under it.
    for (let i = 0; i < 100 && frames.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(frames.length).toBeGreaterThan(0);
    expect((await pushConfig(v, { deleted: true, deleted_until: UNTIL })).status).toBe(200);
    const outcome = await closedWith;
    if (outcome === "still open") ws.close();
    expect(outcome).toEqual({ code: 4401, reason: "vault deleted" });
  });
});

describe("`deleted` is its own flag, independent of the account lock", () => {
  it("closed:true then closed:false (account delete, then its undo) leaves a deleted vault deleted", async () => {
    const v = freshVault("sd");
    await createNote(v, { content: "x" });
    const tok = await owner(v);
    expect((await pushConfig(v, { deleted: true, deleted_until: UNTIL })).status).toBe(200);
    expect((await pushConfig(v, { closed: true })).status).toBe(200);
    // Both set: the refusal says deleted, not account_closed.
    const both = await asTenant(v, tok, "/api/notes");
    expect(both.status).toBe(410);
    expect((await body(both)).error_type).toBe("vault_deleted");
    // The account undo's reopen and a plan push: still deleted.
    expect((await pushConfig(v, { closed: false })).status).toBe(200);
    expect((await pushConfig(v, { caps: { notes_bytes: 1_000_000, attachment_bytes: 1_000_000 }, frozen: false })).status).toBe(200);
    const after = await asTenant(v, tok, "/api/notes");
    expect(after.status).toBe(410);
    expect((await body(after)).error_type).toBe("vault_deleted");
  });

  it("undoing the vault delete while the account is closed leaves the account lock in place", async () => {
    const v = freshVault("sd");
    await createNote(v, { content: "x" });
    expect((await pushConfig(v, { closed: true })).status).toBe(200);
    expect((await pushConfig(v, { deleted: true })).status).toBe(200);
    expect((await pushConfig(v, { deleted: false })).status).toBe(200);
    const res = await asTenant(v, await owner(v), "/api/notes");
    expect(res.status).toBe(401);
    expect((await body(res)).error_type).toBe("account_closed");
  });

  it("refuses a non-boolean deleted, a deleted_until without deleted:true, and a tenant admin token", async () => {
    const v = freshVault("sd");
    await createNote(v, { content: "x" });
    expect((await pushConfig(v, { deleted: "yes" })).status).toBe(400);
    expect((await pushConfig(v, { deleted_until: UNTIL })).status).toBe(400);
    expect((await pushConfig(v, { deleted: false, deleted_until: UNTIL })).status).toBe(400);
    expect((await pushConfig(v, { deleted: true, deleted_until: "tomorrow" })).status).toBe(400);
    const tenantAdmin = await mintToken({ vault: v, scopes: `vault:${v}:admin`, vaultScope: [v], clientId: "some-dcr-client" });
    const res = await SELF.fetch(`${base(v)}/api/internal/config`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tenantAdmin}`, "content-type": "application/json" },
      body: JSON.stringify({ deleted: true }),
    });
    expect(res.status).toBe(403);
  });

  it("the purge can still destroy a deleted vault through the platform seam", async () => {
    const v = freshVault("sd");
    const note = await createNote(v, { content: "x" });
    await upload(v, note.id);
    expect((await pushConfig(v, { deleted: true, deleted_until: UNTIL })).status).toBe(200);
    const res = await SELF.fetch(`${base(v)}/api/internal/destroy`, {
      method: "POST",
      headers: { authorization: `Bearer ${await firstParty(v)}`, "content-type": "application/json" },
      body: JSON.stringify({ confirm: v }),
    });
    expect(res.status).toBe(200);
    expect(await body(res)).toMatchObject({ destroyed: true });
    expect(await r2Keys(v)).toEqual([]);
  });
});
