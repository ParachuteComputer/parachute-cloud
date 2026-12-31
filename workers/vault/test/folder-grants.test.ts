/**
 * Folder-scoped grants (`paths`) on the Cloud door: a grant carrying both `types` and `paths: ["food/"]` reaches only
 * records carrying one of those types AND residing under one of those folders (type AND folder, never either), across
 * every enforcement path:
 *
 *   - grant filing (`PUT/GET /api/grants`) and `permissions.needs` validation (`auth.ts`, `grants.ts`)
 *   - REST reads, writes, default placement, moves, batches, history, storage, view, landing, counts, API brief
 *   - MCP tools (`query-notes`, `query-records`, `create-note`, `update-note`, `list-tags`, `vault-info`, `find-path`,
 *     `attachment-url` / upload & download tickets, `read-attachment`, `initialize` instructions)
 *   - WebSocket auth, re-auth (including `scopedPaths` drift -> 4403), hibernation wake, live fan-out, and SSE
 *   - attachment tickets (upload & download spend after move out of folder or grant `paths` mutation)
 *   - staged finalize (after move out of folder or grant `paths` mutation) and streamed upload
 *   - search, query, list, and counts (no leaked counts, ids, words, or folder names)
 *
 * Negative cases across paths: outside folder, symlink-like path, `../` traversal, and case/prefix tricks
 * (`food` vs `foodie/` vs `food-private/`, ASCII case-insensitivity per core `folders.ts`, and Unicode case folding).
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import type { DurableObject } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { base, createNote, freshVault, mintToken, op } from "./helpers.ts";
import { WS_ATTACHMENT_VERSION, parseAttachment } from "../src/live/ws-subscribe.ts";
import { DoAttachmentTicketProvider } from "../src/attachment-tickets.ts";

const BOTH_ACCEPT = "application/json, text/event-stream";
const ALL = ["read", "create", "update", "delete"];
const HIDDEN = "zqhiddenword";

async function fileGrant(
  v: string,
  name: string,
  types: Record<string, string[]>,
  paths?: string[],
) {
  const r = await op(v, `/api/grants/${name}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grantee: `key:${name}`,
      types,
      ...(paths === undefined ? {} : { paths }),
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }),
  });
  return r;
}

const folderKey = (
  v: string,
  name: string,
  opts: {
    write?: boolean;
    grant?: string;
    needs?: unknown;
    includeNeeds?: boolean;
  } = {},
) => {
  const write = opts.write ?? true;
  const grant = opts.grant ?? name;
  const includeNeeds = opts.includeNeeds ?? true;
  const needs = opts.needs === undefined ? ["paths"] : opts.needs;
  return mintToken({
    vault: v,
    scopes: write ? `vault:${v}:read vault:${v}:write` : `vault:${v}:read`,
    clientId: "parachute-app-key",
    key: { name, kind: "agent" },
    permissions: {
      app_key: name,
      grant,
      ...(includeNeeds ? { needs } : {}),
    },
  });
};

const rest = (v: string, token: string, path: string, init: RequestInit = {}) =>
  SELF.fetch(`${base(v)}/api${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body && typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
      ...((init.headers as Record<string, string>) ?? {}),
    },
  });

async function rpc(v: string, token: string, method: string, params: unknown): Promise<{ status: number; body: any }> {
  const res = await SELF.fetch(`${base(v)}/mcp`, {
    method: "POST",
    headers: { Accept: BOTH_ACCEPT, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
}

const tool = async (v: string, token: string, name: string, args: Record<string, unknown>) => {
  const r = await rpc(v, token, "tools/call", { name, arguments: args });
  const m = r.body;
  if (m.error) return { ok: false, text: JSON.stringify(m.error), out: null as any };
  const text = (m.result.content ?? []).map((c: any) => c.text ?? "").join("");
  if (m.result.isError) return { ok: false, text, out: m.result.structuredContent ?? null };
  const first = m.result.content.find((c: any) => c.type === "text")?.text ?? "";
  let out: any = first;
  try {
    out = JSON.parse(first);
  } catch {}
  return { ok: !(out && typeof out === "object" && "error" in out), out, text };
};

const setGrantPaths = (v: string, id: string, paths: string[] | null) =>
  runInDurableObject<DurableObject, void>(env.VAULT.get(env.VAULT.idFromName(v)), (inst: any) => {
    inst.ctx.storage.sql.exec(
      "UPDATE grants SET paths = ? WHERE id = ?",
      paths === null ? null : JSON.stringify(paths),
      id,
    );
  });

const doStub = (v: string) => env.VAULT.get(env.VAULT.idFromName(v));

const waitFor = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await new Promise((r) => setTimeout(r, 25));
};

async function openWs(v: string, token: string, query = "") {
  const res = await SELF.fetch(`${base(v)}/api/subscribe${query}`, { headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const frames: any[] = [];
  let closeCode: number | null = null;
  let closeReason = "";
  ws.addEventListener("message", (e: any) => frames.push(JSON.parse(e.data)));
  ws.addEventListener("close", (e: any) => {
    closeCode = e.code;
    closeReason = e.reason ?? "";
  });
  ws.send(JSON.stringify({ type: "auth", token }));
  await waitFor(() => frames.some((f) => f.type === "snapshot" && f.done) || closeCode !== null);
  return {
    ws,
    frames,
    get closeCode() {
      return closeCode;
    },
    get closeReason() {
      return closeReason;
    },
  };
}

/**
 * Shared fixture:
 * - types: recipe, journal
 * - inside food/ (recipe): `inside` ("food/soup"), `cased` ("FOOD/eggs"), `deep` ("food/2026/bread")
 * - symlink-like note inside food/ linking to outside: `symlink` ("food/link-to-other")
 * - outside food/ (recipe): `outside` ("other/secret"), `exactFolder` ("food"), `prefixSibling` ("foodie/tart"),
 *   `dashSibling` ("food-private/cake"), `pathless` (no path)
 * - wrong type inside food/: `wrongType` ("food/diary", journal)
 */
async function world(prefix: string) {
  const v = freshVault(prefix);
  for (const t of ["recipe", "journal"]) {
    const r = await op(v, `/api/types/${t}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: t }),
    });
    expect(r.status).toBe(200);
  }
  const outside = await createNote(v, { path: "other/secret", content: `${HIDDEN} outside soup`, tags: ["recipe"] });
  const exactFolder = await createNote(v, { path: "food", content: `${HIDDEN} exact folder name`, tags: ["recipe"] });
  const prefixSibling = await createNote(v, { path: "foodie/tart", content: `${HIDDEN} prefix sibling`, tags: ["recipe"] });
  const dashSibling = await createNote(v, { path: "food-private/cake", content: `${HIDDEN} dash sibling`, tags: ["recipe"] });
  const pathless = await createNote(v, { content: `${HIDDEN} pathless recipe`, tags: ["recipe"] });
  const wrongType = await createNote(v, { path: "food/diary", content: `${HIDDEN} diary in food`, tags: ["journal"] });

  const inside = await createNote(v, { path: "food/soup", content: "soup inside food", tags: ["recipe"] });
  const cased = await createNote(v, { path: "FOOD/eggs", content: "eggs uppercase food", tags: ["recipe"] });
  const deep = await createNote(v, { path: "food/2026/bread", content: "bread nested food", tags: ["recipe"] });
  const symlink = await createNote(v, {
    path: "food/link-to-other",
    content: "symlink note pointing at [[other/secret]] and ../other/secret",
    tags: ["recipe"],
  });

  // Link from outside into inside, so inbound link filtering is exercised too.
  await op(v, `/api/notes/${outside.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ links: { add: [{ target: inside.id, relationship: "mentions" }] }, force: true }),
  });

  const hidden: Array<[string, string]> = [
    ["outside folder", outside.id],
    ["record named food", exactFolder.id],
    ["foodie/ prefix sibling", prefixSibling.id],
    ["food-private/ prefix sibling", dashSibling.id],
    ["pathless record", pathless.id],
    ["journal inside food/", wrongType.id],
  ];
  const visibleIds = [inside.id, cased.id, deep.id, symlink.id].sort();
  return {
    v,
    inside: inside.id as string,
    cased: cased.id as string,
    deep: deep.id as string,
    symlink: symlink.id as string,
    outside: outside.id as string,
    exactFolder: exactFolder.id as string,
    prefixSibling: prefixSibling.id as string,
    dashSibling: dashSibling.id as string,
    pathless: pathless.id as string,
    wrongType: wrongType.id as string,
    hidden,
    visibleIds,
  };
}

describe("grant filing and permissions.needs validation", () => {
  it("files valid folder grants, omits paths when absent, and rejects malformed paths", async () => {
    const v = freshVault("fgfile");
    const ok = await fileGrant(v, "good-folder", { recipe: ALL }, ["food/"]);
    expect(ok.status, await ok.clone().text()).toBe(201);
    expect(((await ok.json()) as any).paths).toEqual(["food/"]);

    const whole = await fileGrant(v, "whole-vault", { recipe: ALL });
    expect(whole.status).toBe(201);
    expect("paths" in ((await whole.json()) as any)).toBe(false);

    for (const bad of [
      [],
      ["food"],
      ["food/../other/"],
      ["./food/"],
      [".hidden/"],
      ["Parachute/"],
      ["Applets/"],
      ["Components/"],
      ["food\\sub/"],
      ["food%2f/"],
      ["food/", "Food/"],
      ["food/", "food/sub/"],
      [" food/"],
    ]) {
      const r = await fileGrant(v, `bad-${Math.random().toString(36).slice(2, 8)}`, { recipe: ALL }, bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("enforces permissions.needs parity with grant.paths", async () => {
    const { v, inside } = await world("fgneeds");
    expect((await fileGrant(v, "with-paths", { recipe: ALL }, ["food/"])).status).toBe(201);
    expect((await fileGrant(v, "no-paths", { recipe: ALL })).status).toBe(201);

    // Valid token with needs: ["paths"] works.
    const good = await folderKey(v, "with-paths");
    expect((await rest(v, good, `/notes/${inside}`)).status).toBe(200);

    // Missing, empty, unknown, duplicate, or wrong-type needs on a folder grant -> 401.
    for (const opts of [
      { includeNeeds: false },
      { needs: [] },
      { needs: ["rows"] },
      { needs: ["paths", "rows"] },
      { needs: ["paths", "paths"] },
      { needs: "paths" },
      { needs: null },
    ]) {
      const tok = await folderKey(v, "with-paths", opts);
      const r = await rest(v, tok, `/notes/${inside}`);
      expect(r.status, JSON.stringify(opts)).toBe(401);
    }

    // needs: ["paths"] on a non-folder grant -> 401 grant_needs_mismatch.
    const extra = await folderKey(v, "no-paths", { needs: ["paths"] });
    const extraRes = await rest(v, extra, `/notes/${inside}`);
    expect(extraRes.status).toBe(401);
    expect(((await extraRes.json()) as any).error).toBe("grant_needs_mismatch");

    // needs without grant -> 401.
    const noGrant = await mintToken({
      vault: v,
      scopes: `vault:${v}:read`,
      clientId: "parachute-app-key",
      key: { name: "orphan", kind: "agent" },
      permissions: { app_key: "orphan", needs: ["paths"] },
    });
    expect((await rest(v, noGrant, `/notes/${inside}`)).status).toBe(401);
  });
});

describe("REST enforcement for paths: [\"food/\"]", () => {
  it("allows in-folder reads/writes/default placement/moves/deletes and hides everything else", async () => {
    const w = await world("fgrest");
    expect((await fileGrant(w.v, "fg-rest", { recipe: ALL }, ["food/"])).status).toBe(201);
    const k = await folderKey(w.v, "fg-rest");

    const listIds = async (path: string) => {
      const r = await rest(w.v, k, path);
      expect(r.status, path).toBe(200);
      const b: any = await r.json();
      return (Array.isArray(b) ? b : b.notes).map((n: any) => n.id).sort();
    };

    // Visible set includes food/soup, FOOD/eggs (ASCII case-insensitive), food/2026/bread, food/link-to-other.
    expect(await listIds("/notes?limit=100")).toEqual(w.visibleIds);
    for (const id of w.visibleIds) expect((await rest(w.v, k, `/notes/${id}`)).status).toBe(200);

    // Every hidden record (outside folder, food, foodie/, food-private/, pathless, wrong type) is 404.
    for (const [label, id] of w.hidden) {
      expect((await rest(w.v, k, `/notes/${id}`)).status, label).toBe(404);
      expect((await rest(w.v, k, `/notes/${id}/versions`)).status, `${label} versions`).toBe(404);
      expect((await rest(w.v, k, `/notes/${id}/attachments`)).status, `${label} attachments`).toBe(404);
      expect((await rest(w.v, k, `/notes/${id}`, { method: "PATCH", body: JSON.stringify({ content: "hijack", force: true }) })).status, `${label} patch`).toBe(404);
      expect((await rest(w.v, k, `/notes/${id}`, { method: "DELETE" })).status, `${label} delete`).toBe(404);
    }

    // By path: outside, exact folder, prefix siblings, traversal.
    for (const p of ["other/secret", "food", "foodie/tart", "food-private/cake", "food/diary", "food/../other/secret", "food/./../other/secret"]) {
      expect((await rest(w.v, k, `/notes/${encodeURIComponent(p)}`)).status, p).toBe(404);
    }

    // Symlink-like wikilink inside food/ must not inline or expose outside target or link count.
    const linked: any = await (await rest(w.v, k, `/notes/${w.symlink}?include_links=true&include_link_count=true&expand_links=true`)).json();
    expect(JSON.stringify(linked)).not.toContain(w.outside);
    expect(JSON.stringify(linked)).not.toContain(HIDDEN);
    expect(linked.linkCount).toBe(0);

    // Default placement (no path) lands under food/.
    const placed = await rest(w.v, k, "/notes", { method: "POST", body: JSON.stringify({ content: "placed", tags: ["recipe"] }) });
    expect(placed.status).toBe(201);
    const placedBody: any = await placed.json();
    expect(placedBody.path.startsWith("food/")).toBe(true);

    // In-folder write, edit, move within food/, and delete work.
    const made = await rest(w.v, k, "/notes", { method: "POST", body: JSON.stringify({ path: "food/pasta", content: "pasta", tags: ["recipe"] }) });
    expect(made.status).toBe(201);
    const pastaId = ((await made.json()) as any).id;
    expect((await rest(w.v, k, `/notes/${pastaId}`, { method: "PATCH", body: JSON.stringify({ path: "food/sub/pasta", force: true }) })).status).toBe(200);
    expect((await rest(w.v, k, `/notes/${pastaId}`, { method: "DELETE" })).status).toBe(200);

    // Negative writes: outside folder, food, foodie/, food-private/, ../ traversal, backslash, path null.
    // Free vs taken path outside food/ returns identical 403 not_granted (no oracle).
    const freeResp = await rest(w.v, k, "/notes", { method: "POST", body: JSON.stringify({ path: "other/free", content: "x", tags: ["recipe"] }) });
    const takenResp = await rest(w.v, k, "/notes", { method: "POST", body: JSON.stringify({ path: "other/secret", content: "x", tags: ["recipe"] }) });
    expect(freeResp.status).toBe(403);
    expect(takenResp.status).toBe(403);
    const freeBody: any = await freeResp.json();
    const takenBody: any = await takenResp.json();
    expect(freeBody.error_type).toBe("not_granted");
    expect(JSON.stringify(takenBody).replaceAll("other/secret", "<p>")).toBe(JSON.stringify(freeBody).replaceAll("other/free", "<p>"));

    for (const badPath of ["food", "foodie/x", "food-private/x", "food/../other/x", "food/./../other/x", "food/sub/../../other/x", "food\\..\\other\\x"]) {
      const r = await rest(w.v, k, "/notes", { method: "POST", body: JSON.stringify({ path: badPath, content: "no", tags: ["recipe"] }) });
      expect(r.status, `create ${badPath}`).toBeGreaterThanOrEqual(400);
      expect(r.status, `create ${badPath}`).toBeLessThan(500);
      const m = await rest(w.v, k, `/notes/${w.inside}`, { method: "PATCH", body: JSON.stringify({ path: badPath, force: true }) });
      expect(m.status, `move ${badPath}`).toBeGreaterThanOrEqual(400);
      expect(m.status, `move ${badPath}`).toBeLessThan(500);
    }
    expect((await rest(w.v, k, `/notes/${w.inside}`, { method: "PATCH", body: JSON.stringify({ path: null, force: true }) })).status).toBe(403);
    expect(((await (await op(w.v, `/api/notes/${w.inside}`)).json()) as any).path).toBe("food/soup");

    // Batch with one out-of-folder record writes nothing.
    const batch = await rest(w.v, k, "/notes", {
      method: "POST",
      body: JSON.stringify({
        notes: [
          { path: "food/atomic-good", content: "in", tags: ["recipe"] },
          { path: "other/atomic-bad", content: "out", tags: ["recipe"] },
        ],
      }),
    });
    expect(batch.status).toBe(403);
    expect(((await batch.json()) as any).error_type).toBe("not_granted");
    expect((await op(w.v, `/api/notes/${encodeURIComponent("food/atomic-good")}`)).status).toBe(404);

    // Search, query, list, brief, landing, vault-info, types, and writers never leak outside records or counts.
    expect(await listIds(`/notes?search=${HIDDEN}`)).toEqual([]);
    expect(await listIds("/notes?path_prefix=other/")).toEqual([]);
    for (const [label, id] of w.hidden) {
      expect((await rest(w.v, k, `/notes?id=${id}`)).status, `query ?id= ${label}`).toBe(404);
    }
    expect((await rest(w.v, k, `/notes?id=${w.inside}`)).status).toBe(200);
    // `?ids=` is not a REST filter param; ignored, it still returns only the visible in-folder records.
    expect(await listIds(`/notes?ids=${w.hidden.map(([, id]) => id).join(",")}`)).toEqual([...w.visibleIds, placedBody.id].sort());
    expect(await listIds("/notes?search=soup")).toEqual([w.inside]);

    const expectedCount = w.visibleIds.length + 1; // + placed note
    const vaultCard: any = await (await rest(w.v, k, "/vault?include_stats=true")).json();
    expect(vaultCard.stats.totalNotes).toBe(expectedCount);
    expect(vaultCard.map.total_notes).toBe(expectedCount);
    expect(vaultCard.config).toBeUndefined();
    expect(JSON.stringify(vaultCard)).not.toContain(HIDDEN);
    expect(JSON.stringify(vaultCard)).not.toContain("foodie");
    expect(JSON.stringify(vaultCard)).not.toContain("other/");

    const landing: any = await (await SELF.fetch(base(w.v), { headers: { Authorization: `Bearer ${k}` } })).json();
    expect(landing.stats.totalNotes).toBe(expectedCount);
    expect(JSON.stringify(landing)).not.toContain(HIDDEN);

    const typesBody: any[] = await (await rest(w.v, k, "/types?include_schema=true")).json();
    expect(typesBody.find((t) => t.name === "recipe")?.count).toBe(expectedCount);
    expect(JSON.stringify(typesBody)).not.toContain("journal");

    const brief: any = await (await rest(w.v, k, "?format=json")).json();
    expect(brief.auth.scoped_paths).toEqual(["food/"]);
    expect(brief.auth.reach).toContain("food/");

    // Storage traversal and out-of-folder file byte access are refused.
    expect((await rest(w.v, k, "/storage/2026-01-01/..%2Fother%2Fsecret.png")).status).toBe(403);
    expect((await rest(w.v, k, "/storage/2026-01-01/missing.png")).status).toBe(404);
    expect((await rest(w.v, k, "/skills")).status).toBe(403);
    expect((await rest(w.v, k, "/writers")).status).toBe(200);
    expect(await (await rest(w.v, k, "/writers")).json()).toEqual({ writers: [] });
    expect((await rest(w.v, k, "/export")).status).toBe(403);
    expect((await rest(w.v, k, "/doctor")).status).toBe(403);
    expect((await rest(w.v, k, "/history/deleted")).status).toBe(403);
    expect((await rest(w.v, k, "/notes?aggregate[group_by]=tag")).status).toBe(403);
    expect((await rest(w.v, k, "/notes?has_links=true")).status).toBe(403);

    // Public /view treats folder-scoped keys as strangers.
    expect((await SELF.fetch(`${base(w.v)}/view/${encodeURIComponent("food/soup")}`, { headers: { Authorization: `Bearer ${k}` } })).status).toBe(404);
  });

  it("matches ASCII case only, not Unicode case-folding tricks", async () => {
    const v = freshVault("fgunicode");
    await op(v, "/api/types/recipe", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ description: "recipe" }) });
    const inFold = await createNote(v, { path: "wiki/inside", content: "inside wiki", tags: ["recipe"] });
    const upperFold = await createNote(v, { path: "WIKI/upper", content: "upper wiki", tags: ["recipe"] });
    const kelvinTrick = await createNote(v, { path: "wi\u212ai/trick", content: `${HIDDEN} kelvin`, tags: ["recipe"] });
    const dottedITrick = await createNote(v, { path: "w\u0130ki/trick", content: `${HIDDEN} dotted i`, tags: ["recipe"] });
    const sibling = await createNote(v, { path: "wikis/out", content: `${HIDDEN} prefix`, tags: ["recipe"] });
    expect((await fileGrant(v, "fg-uni", { recipe: ALL }, ["wiki/"])).status).toBe(201);
    const k = await folderKey(v, "fg-uni");

    const rows: any[] = await (await rest(v, k, "/notes?limit=100")).json();
    expect(rows.map((n) => n.id).sort()).toEqual([inFold.id, upperFold.id].sort());
    for (const id of [kelvinTrick.id, dottedITrick.id, sibling.id]) {
      expect((await rest(v, k, `/notes/${id}`)).status).toBe(404);
    }
  });
});

describe("MCP enforcement for paths: [\"food/\"]", () => {
  it("filters reads/search/counts/tags and refuses out-of-folder creates/moves/links", async () => {
    const w = await world("fgmcp");
    expect((await fileGrant(w.v, "fg-mcp", { recipe: ALL }, ["food/"])).status).toBe(201);
    const k = await folderKey(w.v, "fg-mcp");

    const init = await rpc(w.v, k, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
    expect(init.body.result.instructions).toContain("food/");
    expect(init.body.result.instructions).not.toContain("journal");

    // List and search filter strictly to food/ recipes.
    const listed = await tool(w.v, k, "query-notes", { limit: 100 });
    expect(listed.ok, listed.text).toBe(true);
    const listIds = (Array.isArray(listed.out) ? listed.out : listed.out.notes).map((n: any) => n.id).sort();
    expect(listIds).toEqual(w.visibleIds);

    const hiddenSearch = await tool(w.v, k, "query-notes", { search: HIDDEN });
    expect(hiddenSearch.ok, hiddenSearch.text).toBe(true);
    expect(hiddenSearch.text).not.toContain(HIDDEN);
    for (const [, id] of w.hidden) expect(hiddenSearch.text).not.toContain(id);

    const visSearch = await tool(w.v, k, "query-notes", { search: "soup" });
    expect(visSearch.ok, visSearch.text).toBe(true);
    expect(visSearch.text).toContain(w.inside);

    // Every hidden id is invisible on query-notes, query-records, and versions.
    for (const [label, id] of w.hidden) {
      expect((await tool(w.v, k, "query-notes", { id })).text, label).not.toContain(HIDDEN);
      expect((await tool(w.v, k, "query-records", { id })).text, label).not.toContain(HIDDEN);
      expect((await tool(w.v, k, "query-notes", { versions: { note_id: id } })).text, label).not.toContain(HIDDEN);
    }

    // Symlink-like wikilink does not expand or traverse outside food/.
    const expand = await tool(w.v, k, "query-notes", { id: w.symlink, expand_links: true, include_links: true });
    expect(expand.text).not.toContain(HIDDEN);
    expect(expand.text).not.toContain(w.outside);
    const near = await tool(w.v, k, "query-notes", { near: { note_id: w.inside, depth: 2 } });
    expect(near.text).not.toContain(w.outside);
    expect((await tool(w.v, k, "find-path", { source: w.inside, target: w.outside })).text).not.toContain(HIDDEN);

    // Counts and list-tags match only visible records.
    const info = await tool(w.v, k, "vault-info", { include_stats: true });
    expect(info.ok, info.text).toBe(true);
    expect(info.out.stats.totalNotes).toBe(w.visibleIds.length);
    expect(info.out.map.total_notes).toBe(w.visibleIds.length);
    expect(info.text).not.toContain(HIDDEN);
    expect(info.text).not.toContain("foodie");

    const tags = await tool(w.v, k, "list-tags", {});
    expect(tags.ok, tags.text).toBe(true);
    const recipeTag = (Array.isArray(tags.out) ? tags.out : tags.out.tags).find((t: any) => t.name === "recipe");
    expect(recipeTag?.count).toBe(w.visibleIds.length);
    expect(tags.text).not.toContain("journal");

    // Default placement over MCP goes into food/.
    const created = await tool(w.v, k, "create-note", { content: "no path", tags: ["recipe"] });
    expect(created.ok, created.text).toBe(true);
    const createdId = created.out.id ?? created.out.note?.id;
    expect(((await (await op(w.v, `/api/notes/${createdId}`)).json()) as any).path.startsWith("food/")).toBe(true);

    // Out-of-folder, traversal, exact folder, and prefix tricks refused on create and move.
    const freeCreate = await tool(w.v, k, "create-note", { path: "other/mcp-free", content: "no", tags: ["recipe"] });
    const takenCreate = await tool(w.v, k, "create-note", { path: "other/secret", content: "no", tags: ["recipe"] });
    expect(freeCreate.ok).toBe(false);
    expect(takenCreate.ok).toBe(false);
    expect(freeCreate.out?.error_type).toBe("not_granted");
    expect(takenCreate.text.replaceAll("other/secret", "<p>")).toBe(freeCreate.text.replaceAll("other/mcp-free", "<p>"));

    for (const badPath of ["food", "foodie/mcp", "food-private/mcp", "food/../other/mcp", "food/./../other/mcp"]) {
      expect((await tool(w.v, k, "create-note", { path: badPath, content: "no", tags: ["recipe"] })).ok, badPath).toBe(false);
      expect((await tool(w.v, k, "update-note", { id: w.inside, path: badPath, force: true })).ok, `move ${badPath}`).toBe(false);
    }
    expect((await tool(w.v, k, "update-note", { id: w.inside, path: "other/secret", force: true })).out?.error_type).toBe("not_granted");
  });
});

describe("WebSocket auth, re-auth, hibernation wake, SSE, and live fan-out", () => {
  it("scopes snapshots, live fan-out, and moves into/out of food/", async () => {
    const w = await world("fgws");
    expect((await fileGrant(w.v, "fg-ws", { recipe: ALL }, ["food/"])).status).toBe(201);
    const k = await folderKey(w.v, "fg-ws");

    const conn = await openWs(w.v, k);
    expect(conn.closeCode).toBeNull();
    const snapshot = conn.frames.filter((f) => f.type === "snapshot").flatMap((f) => f.notes);
    expect(snapshot.map((n: any) => n.id).sort()).toEqual(w.visibleIds);
    expect(JSON.stringify(snapshot)).not.toContain(HIDDEN);

    // Creating outside food/ (including prefix/exact/wrong-type) stays silent.
    await createNote(w.v, { path: "other/new-out", content: "quiet out", tags: ["recipe"] });
    await createNote(w.v, { path: "foodie/new-out", content: "quiet foodie", tags: ["recipe"] });
    await createNote(w.v, { path: "food", content: "quiet exact", tags: ["recipe"] }).catch(() => {});
    await createNote(w.v, { path: "food/new-journal", content: "quiet journal", tags: ["journal"] });
    await new Promise((r) => setTimeout(r, 150));
    expect(conn.frames.filter((f) => f.type !== "snapshot")).toEqual([]);

    // Moving an outside record INTO food/ emits upsert.
    await op(w.v, `/api/notes/${w.outside}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "food/moved-in", force: true }),
    });
    await waitFor(() => conn.frames.some((f) => f.type === "upsert" && f.note?.id === w.outside));
    expect(conn.frames.some((f) => f.type === "upsert" && f.note?.id === w.outside)).toBe(true);

    // Moving a held record OUT of food/ (to foodie/) emits remove.
    await op(w.v, `/api/notes/${w.inside}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "foodie/moved-out", force: true }),
    });
    await waitFor(() => conn.frames.some((f) => f.type === "remove" && f.id === w.inside));
    expect(conn.frames.some((f) => f.type === "remove" && f.id === w.inside)).toBe(true);

    conn.ws.close();
  });

  it("refuses re-auth that changes scopedPaths and survives hibernation wake", async () => {
    const w = await world("fgwsreauth");
    expect((await fileGrant(w.v, "fg-re", { recipe: ALL }, ["food/"])).status).toBe(201);
    const k = await folderKey(w.v, "fg-re");

    const conn = await openWs(w.v, k);
    expect(conn.closeCode).toBeNull();

    // Same grant + scopedPaths succeeds.
    const same = await folderKey(w.v, "fg-re");
    conn.ws.send(JSON.stringify({ type: "auth", token: same }));
    await new Promise((r) => setTimeout(r, 150));
    expect(conn.closeCode).toBeNull();

    // Simulate hibernation eviction before testing post-wake fan-out.
    await runInDurableObject<DurableObject, void>(doStub(w.v), async (inst: any) => {
      await inst.__simulateEviction();
    });

    // Outside creation stays silent after wake; moving held note out emits remove; in-folder create emits upsert.
    await createNote(w.v, { path: "other/post-wake", content: "quiet wake", tags: ["recipe"] });
    await op(w.v, `/api/notes/${w.inside}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "other/evicted-out", force: true }),
    });
    const inWake = await createNote(w.v, { path: "food/post-wake", content: "hello wake", tags: ["recipe"] });
    await waitFor(() => conn.frames.some((f) => f.type === "remove" && f.id === w.inside) && conn.frames.some((f) => f.type === "upsert" && f.note?.id === inWake.id));
    expect(conn.frames.some((f) => f.type === "remove" && f.id === w.inside)).toBe(true);
    expect(conn.frames.some((f) => f.type === "upsert" && f.note?.id === inWake.id)).toBe(true);
    expect(JSON.stringify(conn.frames)).not.toContain("quiet wake");

    // Changing the stored grant's paths and sending a re-auth must close 4403.
    await setGrantPaths(w.v, "fg-re", ["other/"]);
    const changed = await folderKey(w.v, "fg-re");
    conn.ws.send(JSON.stringify({ type: "auth", token: changed }));
    await waitFor(() => conn.closeCode !== null);
    expect(conn.closeCode).toBe(4403);
  });

  it("scopes SSE /api/subscribe snapshots and live events to food/", async () => {
    const w = await world("fgsse");
    expect((await fileGrant(w.v, "fg-sse", { recipe: ALL }, ["food/"])).status).toBe(201);
    const k = await folderKey(w.v, "fg-sse");

    const res = await rest(w.v, k, "/subscribe");
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (!buf.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    expect(buf).not.toContain(HIDDEN);
    expect(buf).toContain(w.inside);
    expect(buf).not.toContain(w.outside);
    await reader.cancel();
  });

  it("parseAttachment validates scopedPaths shape", () => {
    const baseAtt = {
      v: WS_ATTACHMENT_VERSION,
      state: "ready",
      q: "?",
      scopeRaw: ["vault:v:read"],
      exp: 123,
      jti: "j",
      actor: "u",
      via: "api",
      clientId: null,
      connectedAt: 42,
      subId: "s",
    };
    expect(parseAttachment({ ...baseAtt, scopedPaths: ["food/"] })).toEqual({ ...baseAtt, scopedPaths: ["food/"] });
    expect(parseAttachment({ ...baseAtt, scopedPaths: null })).toEqual({ ...baseAtt, scopedPaths: null });
    expect(parseAttachment({ ...baseAtt, scopedPaths: "food/" })).toBeNull();
    expect(parseAttachment({ ...baseAtt, scopedPaths: [123] })).toBeNull();
  });
});

describe("attachment tickets, streamed upload, transcript write-back, and staged finalize", () => {
  it("enforces folders at mint and spend time, including moves out of food/ and grant path mutations", async () => {
    const w = await world("fgtickets");
    expect((await fileGrant(w.v, "fg-tk", { recipe: ALL }, ["food/"])).status).toBe(201);
    const k = await folderKey(w.v, "fg-tk");
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

    // Minting for hidden records (outside, exact folder, prefix sibling, wrong type) fails.
    for (const [label, id] of w.hidden) {
      const m = await tool(w.v, k, "request-attachment-upload", { note: id, filename: "x.png", mime_type: "image/png", size_bytes: bytes.length });
      expect(m.ok, label).toBe(false);
    }

    // Streamed upload refuses outside note (404) and accepts inside note (201).
    const streamOut = await rest(w.v, k, "/attachments/stream", {
      method: "POST",
      headers: {
        "x-parachute-record": w.outside,
        "x-parachute-filename": "out.png",
        "x-parachute-mime-type": "image/png",
        "content-length": String(bytes.length),
      },
      body: bytes,
    });
    expect(streamOut.status).toBe(404);
    const streamIn = await rest(w.v, k, "/attachments/stream", {
      method: "POST",
      headers: {
        "x-parachute-record": w.inside,
        "x-parachute-filename": "in.png",
        "x-parachute-mime-type": "image/png",
        "content-length": String(bytes.length),
      },
      body: bytes,
    });
    expect(streamIn.status).toBe(201);
    const streamAttId = ((await streamIn.json()) as any).attachment.id;

    // Transcript write-back returns 404 on outside note.
    const trOut = await rest(w.v, k, `/notes/${w.outside}/attachments/nonexistent/transcript`, {
      method: "PUT",
      body: JSON.stringify({ text: "no" }),
    });
    expect(trOut.status).toBe(404);

    // Upload & download tickets minted while in food/ fail closed (404) after the note moves to foodie/.
    const upMint = await tool(w.v, k, "request-attachment-upload", { note: w.inside, filename: "moved.png", mime_type: "image/png", size_bytes: bytes.length });
    expect(upMint.ok, upMint.text).toBe(true);
    const downMint = await tool(w.v, k, "request-attachment-download", { attachment_id: streamAttId });
    expect(downMint.ok, downMint.text).toBe(true);

    await op(w.v, `/api/notes/${w.inside}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "foodie/soup", force: true }),
    });

    expect((await SELF.fetch(`https://vault.test${new URL(upMint.out.url).pathname}`, {
      method: "PUT",
      headers: { "content-type": "image/png", "content-length": String(bytes.length) },
      body: bytes,
    })).status).toBe(404);
    expect((await SELF.fetch(`https://vault.test${new URL(downMint.out.url).pathname}`)).status).toBe(404);

    // Tickets also fail closed if the grant's stored paths are changed between mint and spend (even widened to null).
    const upMint2 = await tool(w.v, k, "request-attachment-upload", { note: w.deep, filename: "mut.png", mime_type: "image/png", size_bytes: bytes.length });
    expect(upMint2.ok, upMint2.text).toBe(true);
    await setGrantPaths(w.v, "fg-tk", null);
    expect((await SELF.fetch(`https://vault.test${new URL(upMint2.out.url).pathname}`, {
      method: "PUT",
      headers: { "content-type": "image/png", "content-length": String(bytes.length) },
      body: bytes,
    })).status).toBe(404);
  });

  it("enforces folders on staged upload create and finalize, including move out of food/ and grant mutation", async () => {
    const w = await world("fgstaged");
    expect((await fileGrant(w.v, "fg-st", { recipe: ALL }, ["food/"])).status).toBe(201);
    const k = await folderKey(w.v, "fg-st");
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]);

    // Staged create rejects outside, exact folder, prefix sibling, and traversal.
    for (const ref of [w.outside, w.exactFolder, w.prefixSibling, w.wrongType, "food/../other/secret"]) {
      const bad = await rest(w.v, k, "/attachments/staged", {
        method: "POST",
        body: JSON.stringify({ record: ref, size_bytes: bytes.length, mime_type: "image/png", filename: "bad.png" }),
      });
      expect(bad.status, ref).toBe(404);
    }

    const stage = async (record: string, filename: string) => {
      const create = await rest(w.v, k, "/attachments/staged", {
        method: "POST",
        body: JSON.stringify({ record, size_bytes: bytes.length, mime_type: "image/png", filename }),
      });
      expect(create.status, await create.clone().text()).toBe(201);
      const { ticket_id, upload_path } = (await create.json()) as any;
      const put = await SELF.fetch(`https://vault.test${upload_path}`, {
        method: "PUT",
        headers: { "content-type": "image/png", "content-length": String(bytes.length) },
        body: bytes,
      });
      expect(put.status).toBe(200);
      return ticket_id as string;
    };

    // Happy path inside food/.
    const okTicket = await stage(w.cased, "ok.png");
    const okFin = await rest(w.v, k, `/attachments/staged/${okTicket}/finalize`, { method: "POST" });
    expect(okFin.status, await okFin.clone().text()).toBe(200);

    // Move out of food/ before finalize -> 404.
    const movedTicket = await stage(w.inside, "moved.png");
    await op(w.v, `/api/notes/${w.inside}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "other/soup-moved", force: true }),
    });
    const movedFin = await rest(w.v, k, `/attachments/staged/${movedTicket}/finalize`, { method: "POST" });
    expect(movedFin.status).toBe(404);

    // Mutate grant paths in place before finalize -> 404.
    const mutTicket = await stage(w.deep, "mut.png");
    await setGrantPaths(w.v, "fg-st", ["other/"]);
    const mutFin = await rest(w.v, k, `/attachments/staged/${mutTicket}/finalize`, { method: "POST" });
    expect(mutFin.status).toBe(404);
  });

  it("revalidates folder scope and live grant at commit time across streamed upload, ticket upload, and staged finalize races", async () => {
    const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const slowBody = (size: number) => {
      const half = Math.floor(size / 2);
      let release!: () => void;
      let markStarted!: () => void;
      const started = new Promise<void>((r) => (markStarted = r));
      const gate = new Promise<void>((r) => (release = r));
      const body = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(new Uint8Array(half).fill(0x41));
          markStarted();
          await gate;
          c.enqueue(new Uint8Array(size - half).fill(0x42));
          c.close();
        },
      });
      return { body, started, release };
    };
    const assertCleanAbort = async (v: string, noteId: string, label: string) => {
      const attsRes = await op(v, `/api/notes/${noteId}/attachments`);
      expect(attsRes.status, label).toBe(200);
      expect(await attsRes.json(), label).toEqual([]);
      const listed = await env.ATTACHMENTS.list({ prefix: `vault-${v}/attachments/` });
      expect(listed.objects, label).toEqual([]);
      const meter = await runInDurableObject<DurableObject, number>(doStub(v), async (inst: any) => inst.r2Bytes as number);
      expect(meter, label).toBe(0);
    };
    const sha256Hex = async (bytes: Uint8Array) => {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    };
    const interceptNextHead = (v: string, mutate: (inst: any) => Promise<void> | void) =>
      runInDurableObject<DurableObject, void>(doStub(v), (inst: any) => {
        const origEnv = inst.env;
        const origBucket = origEnv.ATTACHMENTS;
        let fired = false;
        const wrappedBucket = new Proxy(origBucket, {
          get(target, prop, receiver) {
            if (prop === "head") {
              return async (key: string) => {
                if (!fired) {
                  fired = true;
                  inst.env = origEnv;
                  await mutate(inst);
                }
                return target.head(key);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        inst.env = { ...origEnv, ATTACHMENTS: wrappedBucket };
      });
    const restoreEnv = (v: string) =>
      runInDurableObject<DurableObject, void>(doStub(v), (inst: any) => {
        // Safety net if a test fails before the first head call fired.
        if (inst.env.ATTACHMENTS !== env.ATTACHMENTS) {
          inst.env = { ...inst.env, ATTACHMENTS: env.ATTACHMENTS };
        }
      });

    // 1. Streamed upload: owner moves note out of food/ mid-stream.
    {
      const w = await world("fgstreamrace1");
      expect((await fileGrant(w.v, "fg-sr1", { recipe: ALL }, ["food/"])).status).toBe(201);
      const k = await folderKey(w.v, "fg-sr1");
      const size = 1024;
      const { body, started, release } = slowBody(size);
      const upload = SELF.fetch(`${base(w.v)}/api/attachments/stream`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${k}`,
          "x-parachute-record": w.inside,
          "x-parachute-filename": "race.bin",
          "x-parachute-mime-type": "application/octet-stream",
          "content-length": String(size),
        },
        body,
        duplex: "half",
      } as RequestInit);
      await started;
      await tick(200);
      expect(
        (await op(w.v, `/api/notes/${w.inside}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: "other/soup-stream-moved", force: true }),
        })).status,
      ).toBe(200);
      release();
      expect((await upload).status).toBe(404);
      await assertCleanAbort(w.v, w.inside, "stream move out");
    }

    // 2. Streamed upload: grant paths mutated mid-stream and note retagged out of scope mid-stream.
    {
      const w = await world("fgstreamrace2");
      expect((await fileGrant(w.v, "fg-sr2", { recipe: ALL }, ["food/"])).status).toBe(201);
      const k = await folderKey(w.v, "fg-sr2");
      const size = 1024;
      const first = slowBody(size);
      const upload1 = SELF.fetch(`${base(w.v)}/api/attachments/stream`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${k}`,
          "x-parachute-record": w.inside,
          "x-parachute-filename": "retag.bin",
          "x-parachute-mime-type": "application/octet-stream",
          "content-length": String(size),
        },
        body: first.body,
        duplex: "half",
      } as RequestInit);
      await first.started;
      await tick(200);
      expect(
        (await op(w.v, `/api/notes/${w.inside}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tags: { add: ["journal"], remove: ["recipe"] }, force: true }),
        })).status,
      ).toBe(200);
      first.release();
      expect((await upload1).status).toBe(404);
      await assertCleanAbort(w.v, w.inside, "stream retag");

      const second = slowBody(size);
      const upload2 = SELF.fetch(`${base(w.v)}/api/attachments/stream`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${k}`,
          "x-parachute-record": w.deep,
          "x-parachute-filename": "grant-mut.bin",
          "x-parachute-mime-type": "application/octet-stream",
          "content-length": String(size),
        },
        body: second.body,
        duplex: "half",
      } as RequestInit);
      await second.started;
      await tick(200);
      await setGrantPaths(w.v, "fg-sr2", ["other/"]);
      second.release();
      expect((await upload2).status).toBe(404);
      await assertCleanAbort(w.v, w.deep, "stream grant mutation");
    }

    // 3. Ticket upload: owner moves note out of food/ (and mutates grant) while ticket body is streaming.
    {
      const w = await world("fgticketrace");
      expect((await fileGrant(w.v, "fg-tr", { recipe: ALL }, ["food/"])).status).toBe(201);
      const k = await folderKey(w.v, "fg-tr");
      const size = 1024;
      const mint1 = await tool(w.v, k, "request-attachment-upload", {
        note: w.inside,
        filename: "tk-race.bin",
        mime_type: "application/octet-stream",
        size_bytes: size,
      });
      expect(mint1.ok, mint1.text).toBe(true);
      const s1 = slowBody(size);
      const put1 = SELF.fetch(`https://vault.test${new URL(mint1.out.url).pathname}`, {
        method: "PUT",
        headers: { "content-length": String(size) },
        body: s1.body,
        duplex: "half",
      } as RequestInit);
      await s1.started;
      await tick(200);
      expect(
        (await op(w.v, `/api/notes/${w.inside}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: "foodie/soup-ticket-moved", force: true }),
        })).status,
      ).toBe(200);
      s1.release();
      expect((await put1).status).toBe(404);
      await assertCleanAbort(w.v, w.inside, "ticket move out");

      const mint2 = await tool(w.v, k, "request-attachment-upload", {
        note: w.deep,
        filename: "tk-grant-mut.bin",
        mime_type: "application/octet-stream",
        size_bytes: size,
      });
      expect(mint2.ok, mint2.text).toBe(true);
      const s2 = slowBody(size);
      const put2 = SELF.fetch(`https://vault.test${new URL(mint2.out.url).pathname}`, {
        method: "PUT",
        headers: { "content-length": String(size) },
        body: s2.body,
        duplex: "half",
      } as RequestInit);
      await s2.started;
      await tick(200);
      await setGrantPaths(w.v, "fg-tr", ["other/"]);
      s2.release();
      expect((await put2).status).toBe(404);
      await assertCleanAbort(w.v, w.deep, "ticket grant mutation");
    }

    // 4. Staged finalize: note moved out of food/ or grant mutated/revoked after entry check, before addAttachment.
    {
      const w = await world("fgstagedrace");
      expect((await fileGrant(w.v, "fg-str", { recipe: ALL }, ["food/"])).status).toBe(201);
      const k = await folderKey(w.v, "fg-str");
      const bytes = new Uint8Array(64).fill(0x55);
      const digest = await sha256Hex(bytes);
      const stage = async (record: string, filename: string) => {
        const create = await rest(w.v, k, "/attachments/staged", {
          method: "POST",
          body: JSON.stringify({
            record,
            size_bytes: bytes.length,
            mime_type: "application/octet-stream",
            filename,
            digest: { algorithm: "sha-256", value: digest },
          }),
        });
        expect(create.status, await create.clone().text()).toBe(201);
        const { ticket_id, upload_path } = (await create.json()) as any;
        const put = await SELF.fetch(`https://vault.test${upload_path}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) },
          body: bytes,
        });
        expect(put.status).toBe(200);
        return ticket_id as string;
      };

      const tMove = await stage(w.inside, "move-race.bin");
      await interceptNextHead(w.v, async (inst) => {
        await inst.store.updateNote(w.inside, { path: "other/soup-staged-moved", force: true, skillAuthority: "owner-below-door" });
      });
      try {
        const res = await rest(w.v, k, `/attachments/staged/${tMove}/finalize`, { method: "POST" });
        expect(res.status).toBe(404);
      } finally {
        await restoreEnv(w.v);
      }
      await assertCleanAbort(w.v, w.inside, "staged finalize move out");
      const rowMove = await runInDurableObject<DurableObject, unknown>(doStub(w.v), async (inst: any) => inst.attachmentTickets.getStaged(tMove));
      expect(rowMove).toBeNull();

      const tGrant = await stage(w.deep, "grant-race.bin");
      await interceptNextHead(w.v, async (inst) => {
        inst.ctx.storage.sql.exec("UPDATE grants SET paths = ? WHERE id = ?", JSON.stringify(["other/"]), "fg-str");
      });
      try {
        const res = await rest(w.v, k, `/attachments/staged/${tGrant}/finalize`, { method: "POST" });
        expect(res.status).toBe(404);
      } finally {
        await restoreEnv(w.v);
      }
      await assertCleanAbort(w.v, w.deep, "staged finalize grant mutation");
      const rowGrant = await runInDurableObject<DurableObject, unknown>(doStub(w.v), async (inst: any) => inst.attachmentTickets.getStaged(tGrant));
      expect(rowGrant).toBeNull();

      await setGrantPaths(w.v, "fg-str", ["food/"]);
      const tRevoke = await stage(w.cased, "revoke-race.bin");
      await interceptNextHead(w.v, async (inst) => {
        inst.ctx.storage.sql.exec("UPDATE grants SET revoked_at = ? WHERE id = ?", new Date().toISOString(), "fg-str");
      });
      try {
        const res = await rest(w.v, k, `/attachments/staged/${tRevoke}/finalize`, { method: "POST" });
        expect(res.status).toBe(404);
      } finally {
        await restoreEnv(w.v);
      }
      await assertCleanAbort(w.v, w.cased, "staged finalize grant revoke");
      const rowRevoke = await runInDurableObject<DurableObject, unknown>(doStub(w.v), async (inst: any) => inst.attachmentTickets.getStaged(tRevoke));
      expect(rowRevoke).toBeNull();
    }
  });

  it("rebuilds the finalizing caller's scope inside beforeCommit when a subtype leaves the hierarchy during digest verification", async () => {
    const sha256Hex = async (bytes: Uint8Array) => {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    };
    const interceptNextGet = (v: string, mutate: (inst: any) => Promise<void> | void) =>
      runInDurableObject<DurableObject, void>(doStub(v), (inst: any) => {
        const origEnv = inst.env;
        const origBucket = origEnv.ATTACHMENTS;
        let fired = false;
        const wrappedBucket = new Proxy(origBucket, {
          get(target, prop, receiver) {
            if (prop === "get") {
              return async (key: string) => {
                if (!fired) {
                  fired = true;
                  inst.env = origEnv;
                  await mutate(inst);
                }
                return target.get(key);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        inst.env = { ...origEnv, ATTACHMENTS: wrappedBucket };
      });
    const restoreEnv = (v: string) =>
      runInDurableObject<DurableObject, void>(doStub(v), (inst: any) => {
        if (inst.env.ATTACHMENTS !== env.ATTACHMENTS) {
          inst.env = { ...inst.env, ATTACHMENTS: env.ATTACHMENTS };
        }
      });

    const w = await world("fgn1hier");
    expect(
      (await op(w.v, "/api/types/soup", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parent_names: ["recipe"] }),
      })).status,
    ).toBe(200);
    const bisque = await createNote(w.v, { path: "food/bisque", content: "soup subtype note", tags: ["soup"] });
    const chowder = await createNote(w.v, { path: "food/chowder", content: "baseline subtype note", tags: ["soup"] });
    expect((await fileGrant(w.v, "fg-n1", { recipe: ALL }, ["food/"])).status).toBe(201);
    const k = await folderKey(w.v, "fg-n1");
    const admin = await mintToken({ vault: w.v, scopes: `vault:${w.v}:admin vault:${w.v}:write vault:${w.v}:read`, sub: "owner-1" });

    const bytes = new Uint8Array(64).fill(0x33);
    const digest = await sha256Hex(bytes);
    const stageAsAdmin = async (record: string, filename: string) => {
      const create = await rest(w.v, admin, "/attachments/staged", {
        method: "POST",
        body: JSON.stringify({
          record,
          size_bytes: bytes.length,
          mime_type: "application/octet-stream",
          filename,
          digest: { algorithm: "sha-256", value: digest },
        }),
      });
      expect(create.status, await create.clone().text()).toBe(201);
      const { ticket_id, upload_path } = (await create.json()) as any;
      const put = await SELF.fetch(`https://vault.test${upload_path}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) },
        body: bytes,
      });
      expect(put.status).toBe(200);
      return ticket_id as string;
    };

    // Baseline: while soup is still a subtype of recipe, fg-n1 can finalize an upload staged by admin.
    const tOk = await stageAsAdmin(chowder.id, "baseline.bin");
    expect((await rest(w.v, k, `/attachments/staged/${tOk}/finalize`, { method: "POST" })).status).toBe(200);
    const meterAfterOk = await runInDurableObject<DurableObject, number>(doStub(w.v), async (inst: any) => inst.r2Bytes as number);
    expect(meterAfterOk).toBe(bytes.length);

    // Race: admin staged on food/bisque (soup); while digest verification reads R2, soup moves under journal.
    const tRace = await stageAsAdmin(bisque.id, "hier-race.bin");
    await interceptNextGet(w.v, async (inst) => {
      await inst.store.upsertTagRecord("soup", { parent_names: ["journal"] });
    });
    try {
      const res = await rest(w.v, k, `/attachments/staged/${tRace}/finalize`, { method: "POST" });
      expect(res.status).toBe(404);
    } finally {
      await restoreEnv(w.v);
    }

    const bisqueAtts = await op(w.v, `/api/notes/${bisque.id}/attachments`);
    expect(bisqueAtts.status).toBe(200);
    expect(await bisqueAtts.json()).toEqual([]);
    const listed = await env.ATTACHMENTS.list({ prefix: `vault-${w.v}/attachments/` });
    expect(listed.objects).toHaveLength(1);
    const meterAfterRace = await runInDurableObject<DurableObject, number>(doStub(w.v), async (inst: any) => inst.r2Bytes as number);
    expect(meterAfterRace).toBe(bytes.length);
    const rowRace = await runInDurableObject<DurableObject, unknown>(doStub(w.v), async (inst: any) => inst.attachmentTickets.getStaged(tRace));
    expect(rowRace).toBeNull();
  });

  it("persists the minting skillsPin on staged_uploads (including additive migration) and enforces it on finalize by an unpinned caller", async () => {
    const sha256Hex = async (bytes: Uint8Array) => {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    };
    const interceptNextGet = (v: string, mutate: (inst: any) => Promise<void> | void) =>
      runInDurableObject<DurableObject, void>(doStub(v), (inst: any) => {
        const origEnv = inst.env;
        const origBucket = origEnv.ATTACHMENTS;
        let fired = false;
        const wrappedBucket = new Proxy(origBucket, {
          get(target, prop, receiver) {
            if (prop === "get") {
              return async (key: string) => {
                if (!fired) {
                  fired = true;
                  inst.env = origEnv;
                  await mutate(inst);
                }
                return target.get(key);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        inst.env = { ...origEnv, ATTACHMENTS: wrappedBucket };
      });
    const restoreEnv = (v: string) =>
      runInDurableObject<DurableObject, void>(doStub(v), (inst: any) => {
        if (inst.env.ATTACHMENTS !== env.ATTACHMENTS) {
          inst.env = { ...inst.env, ATTACHMENTS: env.ATTACHMENTS };
        }
      });

    // Additive migration: an existing staged_uploads table without skills_pin upgrades cleanly.
    const vMig = freshVault("fgn2mig");
    await runInDurableObject<DurableObject, void>(doStub(vMig), (inst: any) => {
      const sql = inst.ctx.storage.sql;
      sql.exec(`
        CREATE TABLE staged_uploads (
          ticket_id TEXT PRIMARY KEY,
          vault_name TEXT NOT NULL,
          note_id TEXT NOT NULL,
          filename TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          expected_size INTEGER NOT NULL,
          actual_size INTEGER,
          expected_digest TEXT,
          r2_key TEXT,
          relative_path TEXT,
          transcribe INTEGER NOT NULL DEFAULT 0,
          transcribe_diarize TEXT,
          grant_id TEXT,
          scoped_tags TEXT,
          scoped_paths TEXT,
          skill_authority TEXT NOT NULL,
          state TEXT NOT NULL,
          attachment_json TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
      const now = Date.now();
      sql.exec(
        `INSERT INTO staged_uploads
           (ticket_id, vault_name, note_id, filename, mime_type, expected_size, actual_size, expected_digest, r2_key, relative_path, transcribe, transcribe_diarize, grant_id, scoped_tags, scoped_paths, skill_authority, state, attachment_json, created_at, expires_at)
         VALUES ('legacy-1', ?, 'n-1', 'old.bin', 'application/octet-stream', 4, NULL, NULL, NULL, NULL, 2, NULL, NULL, NULL, NULL, 'caller-may-not', 'pending', NULL, ?, ?)`,
        vMig,
        now,
        now + 60_000,
      );
      const provider = new DoAttachmentTicketProvider(inst.ctx.storage);
      expect(provider.getStaged("legacy-1")?.skillsPin).toBeNull();
      provider.putStaged({
        ticketId: "new-1",
        vaultName: vMig,
        noteId: "n-1",
        filename: "new.bin",
        mimeType: "application/octet-stream",
        expectedSize: 4,
        expectedDigest: null,
        grantId: null,
        scopedTags: null,
        scopedPaths: null,
        skillAuthority: "caller-may",
        skillsPin: "none",
        createdAt: now,
        uploadExpiresAt: now + 60_000,
        stateExpiresAt: now + 120_000,
      });
      expect(provider.getStaged("new-1")?.skillsPin).toBe("none");
    });

    const v = freshVault("fgn2pin");
    const unpinnedAdmin = await mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read`, sub: "owner-1" });
    const pinnedAdmin = (pin: string) =>
      mintToken({
        vault: v,
        scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read`,
        sub: "admin-pinned",
        permissions: { skills_pin: pin },
      });

    const skillRes = await rest(v, unpinnedAdmin, "/notes", {
      method: "POST",
      body: JSON.stringify({ path: "Skills/Rules", content: "v1 rules", tags: ["parachute/skill"], metadata: { description: "rules" } }),
    });
    expect(skillRes.status, await skillRes.clone().text()).toBe(201);
    const skill = (await skillRes.json()) as any;
    const rev1 = skill.skills_rev_after as string;
    expect(rev1).toMatch(/^[0-9a-f]{64}$/);

    const bytes = new Uint8Array(48).fill(0x77);
    const digest = await sha256Hex(bytes);
    const stageWithPin = async (pin: string, filename: string) => {
      const tok = await pinnedAdmin(pin);
      const create = await rest(v, tok, "/attachments/staged", {
        method: "POST",
        body: JSON.stringify({
          record: skill.id,
          size_bytes: bytes.length,
          mime_type: "application/octet-stream",
          filename,
          digest: { algorithm: "sha-256", value: digest },
        }),
      });
      expect(create.status, await create.clone().text()).toBe(201);
      const { ticket_id, upload_path } = (await create.json()) as any;
      const storedPin = await runInDurableObject<DurableObject, string | null>(
        doStub(v),
        async (inst: any) => inst.attachmentTickets.getStaged(ticket_id)?.skillsPin ?? null,
      );
      expect(storedPin).toBe(pin);
      const put = await SELF.fetch(`https://vault.test${upload_path}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) },
        body: bytes,
      });
      expect(put.status).toBe(200);
      return ticket_id as string;
    };

    // 1. Rev changes after byte upload and before finalize: unpinned admin cannot finalize.
    const tBeforeFin = await stageWithPin(rev1, "before-fin.bin");
    const edit1 = await rest(v, unpinnedAdmin, `/notes/${encodeURIComponent(skill.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "v2 rules", force: true }),
    });
    expect(edit1.status).toBe(200);
    const rev2 = ((await edit1.json()) as any).skills_rev_after as string;
    expect(rev2).not.toBe(rev1);

    expect((await rest(v, unpinnedAdmin, `/attachments/staged/${tBeforeFin}/finalize`, { method: "POST" })).status).toBe(404);
    expect(await (await op(v, `/api/notes/${skill.id}/attachments`)).json()).toEqual([]);
    expect((await env.ATTACHMENTS.list({ prefix: `vault-${v}/attachments/` })).objects).toEqual([]);
    expect(await runInDurableObject<DurableObject, number>(doStub(v), async (inst: any) => inst.r2Bytes as number)).toBe(0);
    expect(await runInDurableObject<DurableObject, unknown>(doStub(v), async (inst: any) => inst.attachmentTickets.getStaged(tBeforeFin))).toBeNull();

    // 2. Rev changes during async digest verification (after entry check passed): commit check rejects with 404.
    const tDuringVerify = await stageWithPin(rev2, "during-verify.bin");
    await interceptNextGet(v, async (inst) => {
      await inst.store.updateNote(skill.id, { content: "v3 rules", force: true, skillAuthority: "owner-below-door" });
    });
    try {
      expect((await rest(v, unpinnedAdmin, `/attachments/staged/${tDuringVerify}/finalize`, { method: "POST" })).status).toBe(404);
    } finally {
      await restoreEnv(v);
    }
    expect(await (await op(v, `/api/notes/${skill.id}/attachments`)).json()).toEqual([]);
    expect((await env.ATTACHMENTS.list({ prefix: `vault-${v}/attachments/` })).objects).toEqual([]);
    expect(await runInDurableObject<DurableObject, number>(doStub(v), async (inst: any) => inst.r2Bytes as number)).toBe(0);
    expect(await runInDurableObject<DurableObject, unknown>(doStub(v), async (inst: any) => inst.attachmentTickets.getStaged(tDuringVerify))).toBeNull();

    // 3. Matching pin finalizes cleanly; retrying finalize after rev changes returns 404 without deleting the finalized row or attachment.
    const rev3 = ((await (await rest(v, unpinnedAdmin, "/skills")).json()) as any).rev as string;
    expect(rev3).not.toBe(rev2);
    const tOk = await stageWithPin(rev3, "ok.bin");
    expect((await rest(v, unpinnedAdmin, `/attachments/staged/${tOk}/finalize`, { method: "POST" })).status).toBe(200);
    expect((await (await op(v, `/api/notes/${skill.id}/attachments`)).json()) as any[]).toHaveLength(1);

    const edit3 = await rest(v, unpinnedAdmin, `/notes/${encodeURIComponent(skill.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ content: "v4 rules", force: true }),
    });
    expect(edit3.status).toBe(200);
    expect((await rest(v, unpinnedAdmin, `/attachments/staged/${tOk}/finalize`, { method: "POST" })).status).toBe(404);
    expect((await (await op(v, `/api/notes/${skill.id}/attachments`)).json()) as any[]).toHaveLength(1);
    const stillFinalized = await runInDurableObject<DurableObject, { state: string } | null>(
      doStub(v),
      async (inst: any) => inst.attachmentTickets.getStaged(tOk),
    );
    expect(stillFinalized?.state).toBe("finalized");
  });
});
