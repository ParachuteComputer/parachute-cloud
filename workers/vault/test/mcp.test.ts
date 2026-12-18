import { SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { DEFAULT_VAULT_DESCRIPTION } from "@openparachute/core/src/seed-packs.js";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { serverInstruction } from "../src/mcp.ts";
import { PARACHUTE_VERSION } from "../src/docs.ts";
import type { VaultProjection } from "@openparachute/core/src/vault-projection.js";

/** A vault with nothing declared, for the instruction's own unit checks. */
const EMPTY_PROJECTION = { tags: [], indexed_fields: [], query_hints: [], map: { total_notes: 0, tags: [], paths: [] } } as unknown as VaultProjection;
import { base, createNote, freshVault, mintToken, op, OP, refused } from "./helpers.ts";

/**
 * MCP endpoint conformance (design §3.1). Reproduces the byte-shape facts a
 * Streamable-HTTP MCP client (Claude) depends on — the Accept-both 406 rule, the
 * 415 content-type rule, stateless JSON responses, the initialize negotiation,
 * scope-filtered tools/list, tool dispatch + the domain-error discriminators,
 * and the RFC 9728 WWW-Authenticate challenge on 401. Ground truth is bun's
 * mcp-http.ts (the SDK's WebStandardStreamableHTTPServerTransport behavior).
 */

const BOTH_ACCEPT = "application/json, text/event-stream";

function mcpPost(vault: string, token: string | null, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const h: Record<string, string> = { Accept: BOTH_ACCEPT, "Content-Type": "application/json", ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  return SELF.fetch(`${base(vault)}/mcp`, { method: "POST", headers: h, body: JSON.stringify(body) });
}

const initBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};

// T-476 (next #445, in 0.9's words): a live page (a Claude artifact) is written from the connector's words alone. The
// concurrency token the brief names (the engine's LIVE_PAGE_BLOCK) must be a key a read record carries, a write armed
// with it must land, and a stale one be refused, as an isError result.
describe("MCP — the live-page words", () => {
  it("the token the brief names is a key a read record carries: the write armed with it lands, a stale one is refused", async () => {
    const v = freshVault();
    const tok = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write` });
    const brief = ((await (await mcpPost(v, tok, initBody)).json()) as any).result.instructions as string;
    const named = /if_updated_at: record\.(\w+)/.exec(brief)?.[1];
    expect(named, brief.slice(-900)).toBeTruthy();
    const call = async (name: string, args: Record<string, unknown>) =>
      (await (await mcpPost(v, tok, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })).json()) as any;
    await call("create-record", { path: "Tasks/Water the beds", body: "x", fields: { status: "open" } });
    const read = JSON.parse((await call("query-records", { id: "Tasks/Water the beds" })).result.content[0].text);
    expect(typeof read[named!], `a read record carries ${named}`).toBe("string");
    const done = await call("update-record", { id: read.id, fields: { status: "done" }, if_updated_at: read[named!] });
    expect(done.error, JSON.stringify(done).slice(0, 300)).toBeUndefined();
    expect(done.result?.isError, JSON.stringify(done).slice(0, 300)).toBeFalsy();
    const stale = await call("update-record", { id: read.id, fields: { status: "open" }, if_updated_at: read[named!] });
    expect(stale.result?.isError, JSON.stringify(stale).slice(0, 300)).toBe(true);
    expect(stale.result?.structuredContent?.error_type, JSON.stringify(stale).slice(0, 300)).toBe("conflict");
  });
});

describe("MCP — transport rules", () => {
  it("initialize → 200 application/json, negotiated protocol + capabilities + instructions", async () => {
    const v = freshVault();
    const res = await mcpPost(v, OP, initBody);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    const body = (await res.json()) as any;
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(1);
    expect(body.result.protocolVersion).toBe("2025-06-18"); // echoed (supported)
    expect(body.result.capabilities).toHaveProperty("tools");
    expect(body.result.serverInfo.name).toBe(`parachute-vault/${v}`);
    // The engine's version (core #232 PARACHUTE_VERSION, re-exported by src/parachute-version.ts since core #305), not "0.1.0".
    expect(body.result.serverInfo.version).toBe(PARACHUTE_VERSION);
    expect(typeof body.result.instructions).toBe("string");
  });

  it("initialize with an unsupported protocol version → server's latest", async () => {
    const v = freshVault();
    const res = await mcpPost(v, OP, { ...initBody, params: { ...initBody.params, protocolVersion: "1999-01-01" } });
    const body = (await res.json()) as any;
    expect(body.result.protocolVersion).toBe("2025-11-25");
  });

  it("Accept missing text/event-stream → 406 (-32000)", async () => {
    const v = freshVault();
    const res = await mcpPost(v, OP, initBody, { Accept: "application/json" });
    expect(res.status).toBe(406);
    expect((await res.json() as any).error.code).toBe(-32000);
  });

  it("Content-Type not application/json → 415 (-32000)", async () => {
    const v = freshVault();
    const res = await mcpPost(v, OP, initBody, { "Content-Type": "text/plain" });
    expect(res.status).toBe(415);
    expect((await res.json() as any).error.code).toBe(-32000);
  });

  it("invalid JSON → 400 (-32700)", async () => {
    const v = freshVault();
    const res = await SELF.fetch(`${base(v)}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${OP}`, Accept: BOTH_ACCEPT, "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect((await res.json() as any).error.code).toBe(-32700);
  });

  it("a notification-only POST → 202 empty", async () => {
    const v = freshVault();
    const res = await mcpPost(v, OP, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("a non-initialize POST with an unsupported Mcp-Protocol-Version → 400 (-32000)", async () => {
    const v = freshVault();
    const res = await mcpPost(v, OP, { jsonrpc: "2.0", id: 7, method: "tools/list" }, {
      "Mcp-Protocol-Version": "1999-01-01",
    });
    expect(res.status).toBe(400);
    expect((await res.json() as any).error.code).toBe(-32000);
  });

  it("a supported Mcp-Protocol-Version header is accepted; initialize is exempt", async () => {
    const v = freshVault();
    const ok = await mcpPost(v, OP, { jsonrpc: "2.0", id: 8, method: "tools/list" }, {
      "Mcp-Protocol-Version": "2025-06-18",
    });
    expect(ok.status).toBe(200);
    // initialize negotiates in-body → a bogus header must NOT reject it.
    const init = await mcpPost(v, OP, initBody, { "Mcp-Protocol-Version": "1999-01-01" });
    expect(init.status).toBe(200);
  });

  it("GET /mcp → 405 (no server-push stream in v1)", async () => {
    const v = freshVault();
    const res = await SELF.fetch(`${base(v)}/mcp`, { headers: { Authorization: `Bearer ${OP}`, Accept: BOTH_ACCEPT } });
    expect(res.status).toBe(405);
  });

  it("ping → {}", async () => {
    const v = freshVault();
    const res = await mcpPost(v, OP, { jsonrpc: "2.0", id: 9, method: "ping" });
    const body = (await res.json()) as any;
    expect(body.result).toEqual({});
  });
});

describe("MCP — auth + challenge", () => {
  it("no token → 401 with RFC 9728 WWW-Authenticate resource_metadata", async () => {
    const v = freshVault();
    const res = await mcpPost(v, null, initBody);
    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate");
    expect(challenge).toContain("Bearer resource_metadata=");
    expect(challenge).toContain(`/.well-known/oauth-protected-resource/vault/${v}/mcp`);
  });

  it("the challenge's resource_metadata URL resolves to a 200 PRM (chain integrity)", async () => {
    const v = freshVault();
    const res = await mcpPost(v, null, initBody);
    const challenge = res.headers.get("WWW-Authenticate")!;
    const url = /resource_metadata="([^"]+)"/.exec(challenge)![1]!;
    const prm = await SELF.fetch(url);
    expect(prm.status).toBe(200);
    expect((await prm.json() as any).resource).toBe(`${base(v)}/mcp`);
  });
});

describe("MCP — tools", () => {
  it("tools/list surfaces the core tool set", async () => {
    const v = freshVault();
    const res = await mcpPost(v, OP, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = ((await res.json() as any).result.tools as any[]).map((t) => t.name);
    expect(names).toContain("query-notes");
    expect(names).toContain("create-note");
    expect(names).toContain("find-path");
  });

  it("a read-only token sees only read tools (mutations filtered out)", async () => {
    const v = freshVault();
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const res = await mcpPost(v, token, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    const names = ((await res.json() as any).result.tools as any[]).map((t) => t.name);
    expect(names).toContain("query-notes");
    expect(names).not.toContain("create-note");
    expect(names).not.toContain("delete-note");
  });

  it("tools/call create-note (write token) persists — visible via REST", async () => {
    const v = freshVault();
    const token = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    const call = await mcpPost(v, token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "create-note", arguments: { content: "via mcp #m", tags: ["m"] } },
    });
    const body = (await call.json()) as any;
    expect(body.result.content[0].type).toBe("text");
    expect(body.result.isError).toBeFalsy();

    const list = (await (await op(v, "/api/notes?tag=m&include_content=true")).json()) as any[];
    expect(list.some((n) => n.content === "via mcp #m")).toBe(true);
  });

  it("write token: admin-tier tools (tag-schema curation) are filtered out of tools/list AND uncallable", async () => {
    const v = freshVault();
    const writeToken = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    const adminToken = await mintToken({ vault: v, scopes: `vault:${v}:admin` });
    // The admin tier's tag-schema tools (core 0.7.1 re-tier). T-700 C-6 (Decision 2): all five are old names now (one
    // `manage-types`), so they leave tools/list at every level; an admin's call still runs them, a write token's doesn't.
    const ADMIN_TOOLS = ["update-tag", "delete-tag", "rename-tag", "merge-tags", "prune-schema"];

    const writeList = await mcpPost(v, writeToken, { jsonrpc: "2.0", id: 7, method: "tools/list" });
    const writeNames = ((await writeList.json() as any).result.tools as any[]).map((t) => t.name);
    const adminList = await mcpPost(v, adminToken, { jsonrpc: "2.0", id: 8, method: "tools/list" });
    const adminNames = ((await adminList.json() as any).result.tools as any[]).map((t) => t.name);
    for (const tool of ADMIN_TOOLS) {
      expect(writeNames).not.toContain(tool);
      expect(adminNames).not.toContain(tool);
    }
    const adminCall = (await (await mcpPost(v, adminToken, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "update-tag", arguments: { tag: "x", description: "curated" } } })).json()) as any;
    expect(JSON.stringify(adminCall)).not.toContain("unknown_tool");
    // Write-tier tools stay with the write token — the split never costs it.
    expect(writeNames).toContain("create-note");
    expect(writeNames).toContain("update-note");

    // Dispatch runs against the filtered set: calling an admin tool with a
    // write token is indistinguishable from calling a nonexistent one.
    const call = await mcpPost(v, writeToken, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "update-tag", arguments: { tag: "x", description: "escalation attempt" } },
    });
    const body = (await call.json()) as any;
    expect(refused(body, "unknown_tool").message).toContain("Unknown tool");
  });

  it("tools/call for a filtered-out tool → in-band unknown_tool (no existence leak)", async () => {
    const v = freshVault();
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const res = await mcpPost(v, token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "create-note", arguments: { content: "nope" } },
    });
    const body = (await res.json()) as any;
    // The same refusal as a tool that doesn't exist: nothing says the tool is there at another level. T-476: it says the
    // caller's own level, and names the page with the fix, for this door's version (the test's docs origin, src/docs.ts).
    const expected = {
      error_type: "unknown_tool",
      message: "Unknown tool: create-note. This connection can read; tools that write or need admin aren't listed for it.",
      tool: "create-note",
      docs: "http://127.0.0.1:9/docs/v/0.9/fix/needs-admin/#a-tool-it-cant-see",
    };
    expect(refused(body, "unknown_tool")).toEqual(expected);
    const none = (await (await mcpPost(v, token, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "no-such-tool", arguments: {} } })).json()) as any;
    expect(refused(none, "unknown_tool")).toEqual({ ...expected, message: expected.message.replace("create-note", "no-such-tool"), tool: "no-such-tool" });
  });

  it("unknown method → -32601", async () => {
    const v = freshVault();
    const res = await mcpPost(v, OP, { jsonrpc: "2.0", id: 6, method: "does/not/exist" });
    expect((await res.json() as any).error.code).toBe(-32601);
  });
});

/**
 * The MCP write gate — the paywall + cap PARITY with the REST write path
 * (the correctness hole reviewed on the pricing PR: the REST 402 `frozen` floor
 * and the two-meter notes cap bit on `/api/notes` but NOT on `/mcp`, so an
 * expired tenant's connected AI could keep writing forever through the flagship
 * door). Each MCP write verb now gets the SAME frozen-then-cap enforcement REST
 * applies; read AND delete verbs pass through, mirroring REST's exemptions.
 */
describe("MCP — write gate (frozen + cap parity)", () => {
  /** First-party admin token — exactly what identity's pushVaultCap mints. */
  function firstPartyToken(vault: string): Promise<string> {
    return mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID });
  }
  function putConfig(vault: string, token: string, body: unknown): Promise<Response> {
    return SELF.fetch(`${base(vault)}/api/internal/config`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  function writeReadToken(vault: string): Promise<string> {
    return mintToken({ vault, scopes: `vault:${vault}:write vault:${vault}:read` });
  }

  it("FROZEN: a write verb is blocked (402-equivalent plan_required); a read verb still works", async () => {
    const v = freshVault();
    await createNote(v, { content: "seed before the freeze" }); // materialize + a note to read back
    const froze = await putConfig(v, await firstPartyToken(v), { frozen: true });
    expect(froze.status).toBe(200);

    const token = await writeReadToken(v);

    // WRITE (create-note) → JSON-RPC error mirroring the REST 402 plan_required.
    const blocked = await mcpPost(v, token, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "create-note", arguments: { content: "frozen — no writes via MCP" } },
    });
    expect(blocked.status).toBe(200); // JSON-RPC transport is 200; the refusal is the tool's result
    const berr = (await blocked.json()) as any;
    expect(refused(berr, "plan_required").message).toMatch(/read-only/);

    // READ (query-notes) is untouched — the paywall must not block reads.
    const ok = await mcpPost(v, token, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "query-notes", arguments: {} },
    });
    const okBody = (await ok.json()) as any;
    expect(okBody.error).toBeUndefined();
    expect(okBody.result.isError).toBeFalsy();
  });

  it("FROZEN: delete-note is EXEMPT (REST leaves DELETE untouched) — parity, not stricter", async () => {
    const v = freshVault();
    const note = await createNote(v, { content: "to be deleted while frozen" });
    await putConfig(v, await firstPartyToken(v), { frozen: true });

    const del = await mcpPost(v, await writeReadToken(v), {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "delete-note", arguments: { id: note.id } },
    });
    const body = (await del.json()) as any;
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBeFalsy();
  });

  it("NOTES CAP FULL: a write verb is blocked with the REST cap shape (meter=notes)", async () => {
    const v = freshVault();
    await createNote(v, { content: "baseline so the SQLite db has a real size" });
    // Notes budget below the current db size → instantly over (attachments generous).
    await putConfig(v, await firstPartyToken(v), {
      caps: { notes_bytes: 1024, attachment_bytes: 10 * 1024 * 1024 },
    });

    const blocked = await mcpPost(v, await writeReadToken(v), {
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "create-note", arguments: { content: "no room in the notes budget" } },
    });
    const err = refused((await blocked.json()) as any, "storage_cap_exceeded");
    expect(err.meter).toBe("notes");
    expect(err.cap_bytes).toBe(1024);
  });
});

/**
 * vault-info — the server-layer override (the launch-critical bug: core ships a
 * placeholder execute — "vault-info must be configured by the server layer" — and
 * the cloud DO never overrode it, so EVERY cloud vault answered that error on the
 * FIRST call most connected AIs make). The override reuses core's
 * buildVaultProjection (zero fork) + the door's own name/coordinates/description.
 * Bun parity: parachute-vault/src/mcp-tools.ts overrideVaultInfo.
 */
describe("MCP — vault-info (server-layer override)", () => {
  function firstPartyToken(vault: string): Promise<string> {
    return mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID });
  }
  function putConfig(vault: string, token: string, body: unknown): Promise<Response> {
    return SELF.fetch(`${base(vault)}/api/internal/config`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  const READ = (v: string) => mintToken({ vault: v, scopes: `vault:${v}:read` });
  const WRITE = (v: string) => mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
  // Tag-schema/taxonomy curation (`update-tag`, `delete-tag`, `rename-tag`,
  // `merge-tags`) moved `write` → `admin` in core 0.7.1's read/write/admin
  // re-tier: content-authorship is now separate from structure/schema curation.
  // A `vault:write`-only token no longer sees these tools at all — they're
  // filtered out of tools/list and tools/call returns "Unknown tool".
  const ADMIN = (v: string) => mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read` });

  /** Call vault-info and return the parsed projection (throws on any error). */
  async function callVaultInfo(vault: string, token: string, args: Record<string, unknown>): Promise<any> {
    const res = await mcpPost(vault, token, {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "vault-info", arguments: args },
    });
    const body = (await res.json()) as any;
    if (body.error) throw new Error(`vault-info → JSON-RPC error: ${JSON.stringify(body.error)}`);
    if (body.result?.isError) throw new Error(`vault-info → tool error: ${body.result.content[0].text}`);
    return JSON.parse(body.result.content[0].text);
  }

  // Bun twin: parachute-vault/src/vault.test.ts — "vault-info includes a compact
  // structural map WITHOUT include_stats (front-door)"; the server override at
  // parachute-vault/src/mcp-tools.ts:996 returns projection.map (cloud#134 C.5).
  async function mapProjection() {
    const v = freshVault();
    const token = await WRITE(v);
    for (const args of [{ path: "People/Alice", tags: ["person"] }, { tags: ["person"] }]) {
      const res = await mcpPost(v, token, {
        jsonrpc: "2.0", id: 31, method: "tools/call",
        params: { name: "create-note", arguments: args },
      });
      const body = await res.json() as any;
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).toBeFalsy();
    }
    return callVaultInfo(v, await READ(v), {});
  }

  it("P1: includes the structural map without include_stats", async () => {
    const proj = await mapProjection();
    expect(proj.map).toBeTruthy();
    expect(proj.stats).toBeUndefined();
    expect(Object.keys(proj.map)).toEqual(expect.arrayContaining([
      "total_notes", "tags", "path_buckets", "unfiled_notes",
    ]));
  });

  it("P2: map includes created path and tag counts", async () => {
    const proj = await mapProjection();
    expect(proj.map.path_buckets).toContainEqual({ name: "People", count: 1 });
    // core #183 (merged into the pin): each map tag also says whether it is a type or a plain tag.
    expect(proj.map.tags).toContainEqual(expect.objectContaining({ name: "person", count: 2 }));
  });

  it("P3: map total equals unfiled notes plus path-bucket counts", async () => {
    const proj = await mapProjection();
    const filed = proj.map.path_buckets.reduce((sum: number, bucket: { count: number }) => sum + bucket.count, 0);
    expect(proj.map.total_notes).toBe(proj.map.unfiled_notes + filed);
  });

  it("read-scoped token → a REAL projection (name + seeded tag + coordinates, no placeholder)", async () => {
    const v = freshVault();
    const proj = await callVaultInfo(v, await READ(v), {});
    expect(proj.name).toBe(v);
    // LAUNCH-CRITICAL: a fresh cloud vault ships with core's
    // DEFAULT_VAULT_DESCRIPTION (not null) so the connect-time instruction /
    // vault-info actually orients the connected AI (on cloud the MCP server
    // instruction is essentially just this description).
    expect(proj.description).toBe(DEFAULT_VAULT_DESCRIPTION);
    // T-476: a new vault starts empty, no tags at all; the AI is pointed at the docs instead.
    expect(proj.tags).toEqual([]);
    expect(proj.getting_started).toBe("http://127.0.0.1:9/docs/"); // this door's docs origin (vitest.config.ts)
    expect(Array.isArray(proj.indexed_fields)).toBe(true);
    expect((proj.query_hints as string[]).length).toBeGreaterThan(0);
    // Cloud always knows its public origin → absolute coordinates.
    expect(proj.coordinates.name).toBe(v);
    expect(proj.coordinates.base_url).toBe(base(v));
    expect(proj.coordinates.mcp).toBe(`${base(v)}/mcp`);
    expect(proj.coordinates.rest_api).toBe(`${base(v)}/api`);
    // The bug: the placeholder must be gone.
    expect(JSON.stringify(proj)).not.toContain("must be configured by the server layer");
  });

  it("projection surfaces a schema tag declared via MCP (effective fields + indexed catalog, core buildVaultProjection)", async () => {
    const v = freshVault();
    // Declare a schema-carrying tag through the MCP admin path, then confirm
    // vault-info reflects it — proving the override runs core's real projection
    // (not a stub) against the live vault, independent of seed content.
    // `update-tag` is admin-tier as of core 0.7.1 (schema/taxonomy curation);
    // a `write` token would get "Unknown tool" here.
    const decl = await mcpPost(v, await ADMIN(v), {
      jsonrpc: "2.0",
      id: 34,
      method: "tools/call",
      params: {
        name: "update-tag",
        arguments: {
          tag: "project",
          description: "A tracked project.",
          fields: { status: { type: "string", enum: ["active", "done"], indexed: true } },
        },
      },
    });
    expect((await decl.json() as any).result?.isError).toBeFalsy();

    const proj = await callVaultInfo(v, await READ(v), {});
    const project = (proj.tags as any[]).find((t) => t.name === "project");
    expect(project).toBeTruthy();
    expect(project.description).toBe("A tracked project.");
    expect(project.effective_fields.status).toBeTruthy();
    // The indexed field `status` shows up in the queryable-fields catalog.
    expect((proj.indexed_fields as any[]).map((f) => f.name)).toContain("status");
  });

  it("include_stats: true → counts consistent with the vault (matches the landing stats)", async () => {
    const v = freshVault();
    await createNote(v, { content: "a first note #first" }); // a new vault starts empty (T-476)
    const landing = (await (await op(v, "")).json()) as any;
    const proj = await callVaultInfo(v, OP, { include_stats: true });
    expect(proj.stats).toBeTruthy();
    expect(proj.stats.totalNotes).toBeGreaterThan(0);
    expect(proj.stats.totalNotes).toBe(landing.stats.totalNotes);
    expect(proj.stats.tagCount).toBe(landing.stats.tagCount);
    // Live consistency: a new note bumps the count the projection reports.
    await createNote(v, { content: "one more #x" });
    const after = await callVaultInfo(v, OP, { include_stats: true });
    expect(after.stats.totalNotes).toBe(proj.stats.totalNotes + 1);
  });

  async function callUpdateVault(vault: string, token: string, args: Record<string, unknown> = {}): Promise<any> {
    const res = await mcpPost(vault, token, {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "update-vault", arguments: args },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    if (body.error) throw new Error(`update-vault → JSON-RPC error: ${JSON.stringify(body.error)}`);
    if (body.result?.isError) throw new Error(`update-vault → tool error: ${JSON.stringify(body.result)}`);
    return JSON.parse(body.result.content[0].text);
  }

  it("vault-info is strictly read-only at every level and refuses description (T-573)", async () => {
    const v = freshVault();
    for (const [tier, mint] of [["read", READ], ["write", WRITE], ["admin", ADMIN]] as const) {
      const token = await mint(v);
      const list = (await (await mcpPost(v, token, { jsonrpc: "2.0", id: 29, method: "tools/list" })).json()) as any;
      const vi = list.result.tools.find((t: any) => t.name === "vault-info");
      expect(vi?.annotations, `${tier} vault-info annotations`).toMatchObject({
        title: "Vault info",
        readOnlyHint: true,
        destructiveHint: false,
      });
      const res = await mcpPost(v, token, {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "vault-info", arguments: { description: "should not stick" } },
      });
      const r = refused((await res.json()) as any, "invalid_query");
      expect(r.message).toContain("update-vault");
    }
    // Nothing was persisted — still the fresh-vault default.
    expect((await callVaultInfo(v, OP, {})).description).toBe(DEFAULT_VAULT_DESCRIPTION);
  });

  it("in one batch, vault-info after update-vault reads the new description (T-573)", async () => {
    const v = freshVault();
    const res = await mcpPost(v, await ADMIN(v), [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update-vault", arguments: { description: "Batched words." } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "vault-info", arguments: {} } },
    ]);
    const out = (await res.json()) as any[];
    const info = out.find((m) => m.id === 2);
    expect(JSON.parse(info.result.content[0].text).description).toBe("Batched words.");
  });

  it("update-vault is listed ONLY for unscoped non-member admin (T-573)", async () => {
    const v = freshVault();
    const listNames = async (token: string) => {
      const res = await mcpPost(v, token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
      return ((await res.json()) as any).result.tools.map((t: any) => t.name) as string[];
    };
    const adminList = (await (await mcpPost(v, await ADMIN(v), { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as any;
    const uv = adminList.result.tools.find((t: any) => t.name === "update-vault");
    expect(uv?.annotations).toEqual({
      title: "Update vault",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(await listNames(await READ(v))).not.toContain("update-vault");
    expect(await listNames(await WRITE(v))).not.toContain("update-vault");
    const memberWrite = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read`, member: true });
    expect(await listNames(memberWrite)).not.toContain("update-vault");
    // A forged member+admin token is refused 401 at auth before reaching MCP.
    const memberAdmin = await mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read`, member: true });
    expect((await mcpPost(v, memberAdmin, { jsonrpc: "2.0", id: 2, method: "tools/list" })).status).toBe(401);
    // Direct call by non-admin or member is refused cleanly.
    for (const tok of [await READ(v), await WRITE(v), memberWrite]) {
      const res = await mcpPost(v, tok, {
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: { name: "update-vault", arguments: { description: "should not stick" } },
      });
      refused((await res.json()) as any, "unknown_tool");
    }
    expect((await callVaultInfo(v, OP, {})).description).toBe(DEFAULT_VAULT_DESCRIPTION);
  });

  it("update-vault: admin token persists; a later vault-info read reflects it", async () => {
    const v = freshVault();
    const updated = await callUpdateVault(v, await ADMIN(v), { description: "A curated research vault." });
    expect(updated).toEqual({ name: v, description: "A curated research vault." });
    // Persisted across calls — a read-only token sees it too.
    const reread = await callVaultInfo(v, await READ(v), {});
    expect(reread.description).toBe("A curated research vault.");
  });

  it("legacy starter description is served in updated wording without vault-info { description } (T-573)", async () => {
    const v = freshVault();
    const admin = await ADMIN(v);
    const oldStarter =
      'This is a brand-new personal vault — empty so far; the person it belongs to is probably new to Parachute. For how Parachute works, use the `docs` tool or read https://parachute.computer/docs/. Short version: start with a conversation, not a filing system; learn how they want to use this and where their notes live today; do one small real thing first. When the vault has real structure, replace this description (vault-info { description: "..." }; write access may replace this starter text, admin any later one) with a current picture of what lives here and how to work it — so every future session, yours or another AI\'s, starts oriented.';
    await callUpdateVault(v, admin, { description: oldStarter });
    const proj = await callVaultInfo(v, await READ(v), {});
    expect(proj.description).toBe(DEFAULT_VAULT_DESCRIPTION);
    expect(proj.description).not.toContain("vault-info { description");
    const init = (await (await mcpPost(v, await READ(v), initBody)).json()) as any;
    expect(init.result.instructions).toContain(DEFAULT_VAULT_DESCRIPTION);
    expect(init.result.instructions).not.toContain("vault-info { description");
  });

  it("FROZEN vault: update-vault is refused by the #82 write gate (402 plan_required); vault-info READ still works", async () => {
    const v = freshVault();
    await createNote(v, { content: "seed before the freeze" });
    const froze = await putConfig(v, await firstPartyToken(v), { frozen: true });
    expect(froze.status).toBe(200);
    const adminToken = await ADMIN(v);

    // update-vault → gated as a write → plan_required refusal.
    const blocked = await mcpPost(v, adminToken, {
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "update-vault", arguments: { description: "frozen — no write" } },
    });
    const berr = (await blocked.json()) as any;
    refused(berr, "plan_required");

    // READ (vault-info) is sacred — still works on a frozen vault.
    const proj = await callVaultInfo(v, await WRITE(v), { include_stats: true });
    expect(proj.name).toBe(v);
    expect(proj.stats.totalNotes).toBeGreaterThan(0);
    // The blocked update never landed — still the fresh-vault default.
    expect(proj.description).toBe(DEFAULT_VAULT_DESCRIPTION);
  });

  it("REGRESSION canary: the placeholder string never rides in a vault-info response (read + operator)", async () => {
    const v = freshVault();
    for (const token of [OP, await READ(v)]) {
      const res = await mcpPost(v, token, {
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: { name: "vault-info", arguments: { include_stats: true } },
      });
      expect(await res.text()).not.toContain("must be configured by the server layer");
    }
  });

  describe("description type guard on update-vault (cloud#87 / T-573)", () => {
    /** Attempt a description write via update-vault; returns the raw JSON-RPC body. */
    async function attemptDescription(vault: string, token: string, description: unknown): Promise<any> {
      const res = await mcpPost(vault, token, {
        jsonrpc: "2.0",
        id: 35,
        method: "tools/call",
        params: { name: "update-vault", arguments: { description } },
      });
      return res.json();
    }

    const NON_STRINGS: Array<[string, unknown]> = [
      ["a number", 123],
      ["an object", { text: "nope" }],
      ["an array", ["nope"]],
      ["a boolean", true],
    ];

    for (const [label, value] of NON_STRINGS) {
      it(`description: ${label} → invalid_description refusal, nothing persisted`, async () => {
        const v = freshVault();
        const body = await attemptDescription(v, await ADMIN(v), value);
        expect(refused(body, "invalid_description").field).toBe("description");
        // Nothing landed — still the fresh-vault default.
        const proj = await callVaultInfo(v, OP, {});
        expect(proj.description).toBe(DEFAULT_VAULT_DESCRIPTION);
      });
    }

    it("POISON: a refused non-string description leaves MCP initialize working", async () => {
      const v = freshVault();
      const admin = await ADMIN(v);
      await attemptDescription(v, admin, 123);
      const init = await mcpPost(v, admin, initBody);
      expect(init.status).toBe(200);
      const body = (await init.json()) as any;
      expect(body.error).toBeUndefined();
      expect(typeof body.result.instructions).toBe("string");
      expect(body.result.instructions).toContain(v);
    });

    it("description: null is still accepted (clears the description); initialize still works", async () => {
      const v = freshVault();
      const admin = await ADMIN(v);
      const cleared = await callUpdateVault(v, admin, { description: null });
      expect(cleared.description).toBeNull();
      const reread = await callVaultInfo(v, OP, {});
      expect(reread.description).toBeNull();
      const init = await mcpPost(v, admin, initBody);
      const body = (await init.json()) as any;
      expect(body.error).toBeUndefined();
      expect(typeof body.result.instructions).toBe("string");
    });

    it("description: a string still persists (the guard does not over-reject)", async () => {
      const v = freshVault();
      const updated = await callUpdateVault(v, await ADMIN(v), { description: "  padded  " });
      expect(updated.description).toBe("  padded  ");
    });

    // The recovery half: serverInstruction is the detonation site, so it is
    // ALSO defensive. A vault poisoned before this fix shipped (or by any door
    // that still lacks the guard — the bun vault's mcp-tools.ts still carries
    // the same `as string` cast) can be RECONNECTED rather than being stuck at
    // INTERNAL_ERROR with no reachable repair path.
    it("serverInstruction tolerates an already-poisoned (non-string) description", () => {
      for (const poison of [123, { a: 1 }, ["x"], true]) {
        const out = serverInstruction("poisoned", poison as unknown as string | null, undefined, EMPTY_PROJECTION);
        expect(typeof out).toBe("string");
        expect(out).toContain("poisoned");
      }
      // …and still renders a legitimate description.
      expect(serverInstruction("v", "  A curated vault.  ", undefined, EMPTY_PROJECTION)).toContain("A curated vault.");
      expect(serverInstruction("v", null, undefined, EMPTY_PROJECTION)).toContain('Parachute Vault "v"');
    });
  });
});

/**
 * T-476: an AI on this door knows where Parachute's docs are, for the version this door runs (src/docs.ts), and when
 * refused, which page has the fix. The engine builds all of it (core docs-tool.ts); this holds the door's wiring:
 * the version and docs origin passed in, `docs` on every refusal and warning, the tool listed. The test's docs origin
 * is a closed local port (vitest.config.ts), so the tool answers from its built-in copy and nothing leaves.
 */
describe("MCP — docs for this version (T-476)", () => {
  const call = async (v: string, token: string, name: string, args: Record<string, unknown>) =>
    (await (await mcpPost(v, token, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } })).json()) as any;

  it("the brief names the docs tool and this door's version; the tool is listed for a reader, open-world", async () => {
    const v = freshVault();
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const init = (await (await mcpPost(v, token, initBody)).json()) as any;
    expect(init.result.instructions).toContain(`\nDocs for Parachute ${PARACHUTE_VERSION}, from 127.0.0.1:9: \`docs {search}\`, \`docs {topic}\`; a refusal's \`docs\` is its fix page.\n`);
    const list = (await (await mcpPost(v, token, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as any;
    const docs = list.result.tools.find((t: any) => t.name === "docs");
    expect(docs?.title).toBe("Parachute docs");
    expect(docs?.annotations).toEqual({ title: "Parachute docs", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  });

  it("a writer refused an admin-only action gets the person's step and the fix page; the tool reads that page", async () => {
    const v = freshVault();
    const token = await mintToken({ vault: v, scopes: `vault:${v}:write` });
    const body = await call(v, token, "manage-types", { action: "prune" });
    const r = refused(body, "insufficient_scope");
    // (the engine's words since core #182: no box named by its label, which Cloud's page for a vault's own address lacks)
    expect(r.hint).toBe("Only the person can grant it, when they connect: they remove this AI in their AI app, add it back, and choose admin on Parachute's approval page if it offers it (it starts off); a reconnect that shows no such page keeps the old level. A page with no admin choice can't give this connection admin: say so, don't send them looking for one, and tell them what you were trying and that it needs admin. For a script: a key made with that level.");
    expect(r.docs).toBe("http://127.0.0.1:9/docs/v/0.9/fix/needs-admin/#what-the-refusal-says");
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    const page = await call(v, token, "docs", { topic: r.docs });
    expect(page.result.isError).toBeFalsy();
    expect(page.result.content[0].text).toContain("# Needs admin");
    expect(page.result.content[0].text).toContain("Offline copy:");
  });

  it("a type that isn't there: the empty list's warning names the same page as list-types' refusal", async () => {
    const v = freshVault();
    const token = await mintToken({ vault: v, scopes: `vault:${v}:write` });
    const listed = await call(v, token, "query-records", { type: "no-such-type" });
    const warning = JSON.parse(listed.result.content[0].text).warnings.find((w: any) => w.code === "unknown_tag");
    expect(warning.docs).toBe("http://127.0.0.1:9/docs/v/0.9/fix/unknown-type/#no-type-by-that-name");
    expect(refused(await call(v, token, "list-types", { name: "no-such-type" }), "tag_not_found").docs).toBe(warning.docs);
  });

  it("core #229: no per-vault tool description points at vault-info {help:}, applet extension inference/repair works, and invalid_applet_access links build/make-an-applet", async () => {
    const v = freshVault();
    for (const verb of ["read", "write", "admin"] as const) {
      const token = await mintToken({ vault: v, scopes: `vault:${v}:${verb}` });
      const list = (await (await mcpPost(v, token, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as any;
      expect(list.result.tools.length).toBeGreaterThan(0);
      for (const t of list.result.tools) {
        expect(JSON.stringify({ description: t.description, inputSchema: t.inputSchema }), `${verb}:${t.name}`).not.toMatch(/vault-info\s*\{\s*help\s*:|every parameter\s*:\s*vault-info/i);
      }
    }
    const writeToken = await mintToken({ vault: v, scopes: `vault:${v}:write` });
    const adminToken = await mintToken({ vault: v, scopes: `vault:${v}:admin` });
    // Core #317: non-admin write token cannot create an applet
    refused(
      await call(v, writeToken, "create-record", {
        path: "Applets/write-refused",
        types: ["parachute/applet"],
        body: "export default function App() { return null; }\n",
        fields: { contract: 2, slug: "write-refused", name: "Refused" },
      }),
      "applet_needs_admin",
    );
    const bad = await call(v, adminToken, "create-record", {
      path: "Applets/bad-access",
      types: ["parachute/applet"],
      body: "export default function App() { return null; }\n",
      fields: { contract: 2, slug: "bad-access", name: "Bad", access: [{ path: "Seeds/", verbs: ["read"] }] },
    });
    const r = refused(bad, "invalid_applet_access");
    expect(r.field).toBe("fields.access");
    expect(r.docs).toBe("http://127.0.0.1:9/docs/v/0.9/build/make-an-applet/#invalid_applet_access");

    // Extension inference (.tsx / .html) and .md rename repair
    const inferredTsx = JSON.parse((await call(v, adminToken, "create-record", {
      path: "Applets/infer-tsx",
      types: ["parachute/applet"],
      body: "export default function App() { return null; }\n",
      fields: { contract: 2, slug: "infer-tsx", name: "Infer TSX" },
    })).result.content[0].text);
    expect([inferredTsx.path, inferredTsx.extension]).toEqual(["Applets/infer-tsx", "tsx"]);

    const inferredHtml = JSON.parse((await call(v, adminToken, "create-record", {
      path: "Applets/infer-html",
      types: ["parachute/applet"],
      body: "<!DOCTYPE html><html><body>Hi</body></html>\n",
      fields: { contract: 2, slug: "infer-html", name: "Infer HTML" },
    })).result.content[0].text);
    expect([inferredHtml.path, inferredHtml.extension]).toEqual(["Applets/infer-html", "html"]);

    const mdApplet = JSON.parse((await call(v, adminToken, "create-record", {
      path: "Applets/repair-me",
      extension: "md",
      types: ["parachute/applet"],
      body: "export default function App() { return null; }\n",
      fields: { contract: 2, slug: "repair-me", name: "Repair Me" },
    })).result.content[0].text);
    expect(mdApplet.extension).toBe("md");
    const repaired = JSON.parse((await call(v, adminToken, "update-record", {
      id: mdApplet.id,
      if_updated_at: mdApplet.updatedAt,
      path: "Applets/repair-me.tsx",
    })).result.content[0].text);
    expect([repaired.path, repaired.extension]).toEqual(["Applets/repair-me", "tsx"]);
  });
});
