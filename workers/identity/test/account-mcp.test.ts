/**
 * Account-level MCP endpoint (Wave A PR3) — `my.parachute.computer/account/mcp`.
 *
 * Coverage:
 *   - transport-parity vectors mirroring the vault worker's mcp suite (Accept-both
 *     406 / CT 415 / parse 400 / notifications 202 / GET 405 / DELETE 200 /
 *     protocol-version / initialize negotiation / ping);
 *   - `tools/list` = EXACTLY the three tools (list-vaults, create-vault, query-notes);
 *   - the auth gate negatives — no bearer / vault-aud token / read-admin-only
 *     account token / revoked jti / expired / sub≠id / suspended — each 401/403
 *     carrying the RFC 9728 PRM challenge;
 *   - THE OWNERSHIP SEAM: coverage resolves by ownership at request time — a
 *     narrowed grant naming a since-deleted vault excludes it from list AND query;
 *     a blanket grant covers exactly the currently-owned vaults;
 *   - query-notes fan-out attribution + one-vault-failure isolation;
 *   - create-vault error vocab + at-cap, and the NO-token-in-results invariant
 *     (asserted against every tool result body);
 *   - the PRM shape + the descriptor's account_mcp_endpoint + the live route wiring.
 */
import { docsPageUrl, refusalTopic } from "@openparachute/core/src/docs-tool.js";
import { ACCOUNT_DOCS } from "../src/docs.ts";
import { PARACHUTE_VERSION } from "../src/docs.ts";
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { handleAccountMcp } from "../src/account-mcp-http.ts";
import { MAX_NOTES_LIMIT } from "../src/account-mcp.ts";
import { app } from "../src/index.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { frontDoorOrigin, type OAuthDeps } from "../src/oauth-shared.ts";
import { signAccessToken } from "../src/tokens.ts";
import { ISSUER, db, deps, refused, seedUser, seedVault } from "./helpers.ts";

const BOTH_ACCEPT = "application/json, text/event-stream";
const MCP_URL = `${ISSUER}/account/mcp`;

/** Deps for the endpoint. `vaultFetch` stubs the fan-out / cap-push vault calls;
 *  the default is a benign 200 so create-vault's cap push is silent. */
function mcpDeps(opts: { now?: () => Date; vaultFetch?: OAuthDeps["vaultFetch"] } = {}): OAuthDeps {
  return {
    ...deps(opts.now),
    vaultFetch: opts.vaultFetch ?? (async () => Response.json({ ok: true }, { status: 200 })),
  };
}

/** A vaultFetch stub keyed by vault name (the leftmost subdomain label of the
 *  cloud vault URL). Value `"throw"` simulates a transport failure/timeout;
 *  `{status,body}` an unhappy HTTP answer; anything else a 200 JSON body. */
function vaultFetchBy(responses: Record<string, unknown>): OAuthDeps["vaultFetch"] {
  return async (input) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    const vault = new URL(href).hostname.split(".")[0]!;
    const r = responses[vault];
    if (r === "throw") throw new Error(`simulated failure for ${vault}`);
    if (r && typeof r === "object" && "status" in (r as Record<string, unknown>)) {
      const rr = r as { status: number; body?: unknown };
      return Response.json(rr.body ?? {}, { status: rr.status });
    }
    return Response.json(r ?? [], { status: 200 });
  };
}

/** A vault MCP door's answer to `tools/call`: what the tool found, as its text (the query tools' fan-out reads it). */
const found = (x: unknown) => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(x) }] } });

/** Mint an account bearer carrying the account-vaults family. `blanket` →
 *  `account:<id>:vaults`; `vaults` → one 4-part scope per name. Override
 *  `accountId`/`audience`/`now`/`ttlSeconds` to forge the auth-negative shapes. */
async function mintVaultsToken(
  userId: string,
  opts: {
    accountId?: string;
    blanket?: boolean;
    vaults?: string[];
    audience?: string;
    ttlSeconds?: number;
    now?: () => Date;
    extraScopes?: string[];
    permissions?: Record<string, unknown>;
  } = {},
): Promise<{ token: string; jti: string }> {
  const accountId = opts.accountId ?? userId;
  const base = opts.blanket
    ? [`account:${accountId}:vaults`]
    : (opts.vaults ?? []).map((v) => `account:${accountId}:vaults:${v}`);
  const signed = await signAccessToken(db(), {
    sub: userId,
    scopes: [...base, ...(opts.extraScopes ?? [])],
    audience: opts.audience ?? ACCOUNT_TOKEN_AUDIENCE,
    clientId: ACCOUNT_TOKEN_CLIENT_ID,
    issuer: ISSUER,
    vaultScope: [],
    ttlSeconds: opts.ttlSeconds ?? 600,
    now: opts.now,
    ...(opts.permissions ? { permissions: opts.permissions } : {}),
  });
  return { token: signed.token, jti: signed.jti };
}

function rpc(method: string, params?: Record<string, unknown>, id: number | string | null = 1): unknown {
  return { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
}

function mcpReq(token: string | null, body: unknown, headers: Record<string, string> = {}): Request {
  const h: Record<string, string> = { Accept: BOTH_ACCEPT, "content-type": "application/json", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  return new Request(MCP_URL, { method: "POST", headers: h, body: JSON.stringify(body) });
}

/** Parse a JSON-RPC response, keeping the RAW text so no-token assertions can
 *  scan the whole body (result content + attribution). */
async function callJson(res: Response): Promise<{ text: string; body: any }> {
  const text = await res.text();
  return { text, body: JSON.parse(text) };
}

/** The JSON a successful tools/call packs into result.content[0].text. */
function toolPayload(body: any): any {
  return JSON.parse(body.result.content[0].text);
}

async function seedOwner(email: string, plan?: string): Promise<string> {
  const { id } = await seedUser(email);
  if (plan) await env.DB.prepare("UPDATE users SET plan = ? WHERE id = ?").bind(plan, id).run();
  return id;
}

// --- transport parity (mirrors workers/vault/test/mcp.test.ts) ---------------

describe("account MCP — transport rules", () => {
  const initBody = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  };

  async function tokenFor(email: string): Promise<string> {
    const id = await seedOwner(email);
    return (await mintVaultsToken(id, { blanket: true })).token;
  }

  test("initialize → 200 application/json, negotiated protocol + capabilities + instructions", async () => {
    const token = await tokenFor("t-init@example.com");
    const res = await handleAccountMcp(db(), mcpReq(token, initBody), mcpDeps());
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const { body } = await callJson(res);
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.capabilities).toHaveProperty("tools");
    expect(body.result.serverInfo).toEqual({ name: "parachute-account", version: PARACHUTE_VERSION });
    expect(typeof body.result.instructions).toBe("string");
  });

  test("initialize with an unsupported protocol version → server's latest", async () => {
    const token = await tokenFor("t-init2@example.com");
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, { ...initBody, params: { ...initBody.params, protocolVersion: "1999-01-01" } }),
      mcpDeps(),
    );
    const { body } = await callJson(res);
    expect(body.result.protocolVersion).toBe("2025-11-25");
  });

  test("a batch of more than 20 messages → 400 Invalid Request (-32600), the vault door's cap (T-576); 20 is answered", async () => {
    const token = await tokenFor("t-batch@example.com");
    const pings = (n: number) => Array.from({ length: n }, (_, i) => rpc("ping", undefined, i + 1));
    const over = await handleAccountMcp(db(), mcpReq(token, pings(21), { "mcp-protocol-version": "2025-06-18" }), mcpDeps());
    expect(over.status).toBe(400);
    expect(((await over.json()) as any).error.code).toBe(-32600);
    const at = await handleAccountMcp(db(), mcpReq(token, pings(20), { "mcp-protocol-version": "2025-06-18" }), mcpDeps());
    expect(at.status).toBe(200);
    expect(((await at.json()) as unknown[]).length).toBe(20);
  });

  test("Accept missing text/event-stream → 406 (-32000)", async () => {
    const token = await tokenFor("t-accept@example.com");
    const res = await handleAccountMcp(db(), mcpReq(token, initBody, { Accept: "application/json" }), mcpDeps());
    expect(res.status).toBe(406);
    expect(((await res.json()) as any).error.code).toBe(-32000);
  });

  test("Content-Type not application/json → 415 (-32000)", async () => {
    const token = await tokenFor("t-ct@example.com");
    const res = await handleAccountMcp(db(), mcpReq(token, initBody, { "content-type": "text/plain" }), mcpDeps());
    expect(res.status).toBe(415);
    expect(((await res.json()) as any).error.code).toBe(-32000);
  });

  test("invalid JSON → 400 (-32700)", async () => {
    const token = await tokenFor("t-badjson@example.com");
    const req = new Request(MCP_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, Accept: BOTH_ACCEPT, "content-type": "application/json" },
      body: "{not json",
    });
    const res = await handleAccountMcp(db(), req, mcpDeps());
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe(-32700);
  });

  test("a notification-only POST → 202 empty", async () => {
    const token = await tokenFor("t-notif@example.com");
    const res = await handleAccountMcp(db(), mcpReq(token, { jsonrpc: "2.0", method: "notifications/initialized" }), mcpDeps());
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  test("a non-initialize POST with an unsupported Mcp-Protocol-Version → 400 (-32000)", async () => {
    const token = await tokenFor("t-pv@example.com");
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/list", undefined, 7), { "Mcp-Protocol-Version": "1999-01-01" }),
      mcpDeps(),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe(-32000);
  });

  test("a supported Mcp-Protocol-Version header is accepted; initialize is exempt", async () => {
    const token = await tokenFor("t-pv2@example.com");
    const ok = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/list", undefined, 8), { "Mcp-Protocol-Version": "2025-06-18" }),
      mcpDeps(),
    );
    expect(ok.status).toBe(200);
    const init = await handleAccountMcp(db(), mcpReq(token, initBody, { "Mcp-Protocol-Version": "1999-01-01" }), mcpDeps());
    expect(init.status).toBe(200);
  });

  test("GET → 405; DELETE → 200; OPTIONS → 204 preflight", async () => {
    const token = await tokenFor("t-methods@example.com");
    const get = await handleAccountMcp(
      db(),
      new Request(MCP_URL, { headers: { authorization: `Bearer ${token}`, Accept: BOTH_ACCEPT } }),
      mcpDeps(),
    );
    expect(get.status).toBe(405);
    const del = await handleAccountMcp(
      db(),
      new Request(MCP_URL, { method: "DELETE", headers: { authorization: `Bearer ${token}` } }),
      mcpDeps(),
    );
    expect(del.status).toBe(200);
    const opt = await handleAccountMcp(db(), new Request(MCP_URL, { method: "OPTIONS" }), mcpDeps());
    expect(opt.status).toBe(204);
    expect(opt.headers.get("access-control-allow-methods")).toContain("POST");
  });

  test("ping → {}", async () => {
    const token = await tokenFor("t-ping@example.com");
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("ping", undefined, 9)), mcpDeps());
    expect(((await res.json()) as any).result).toEqual({});
  });
});

// --- tools/list = exactly the three tools ------------------------------------

describe("account MCP — tools/list", () => {
  test("a read-only connection lists EXACTLY the reads (and create-vault): no record write, no manage-types", async () => {
    const id = await seedOwner("tl@example.com");
    const { token } = await mintVaultsToken(id, { blanket: true });
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
    const { body } = await callJson(res);
    const names = body.result.tools.map((t: any) => t.name).sort();
    // T-573: and the rest of a vault's reading tools, so this one address loses nothing a single vault's would give.
    // T-700 K-8: no old name is listed (query-notes still answers a call, test/account-multi-vault.test.ts).
    expect(names).toEqual(["attachment-url", "check-applet", "create-vault", "docs", "doctor", "list-types", "list-vaults", "query-records", "read-attachment", "vault-info"]);
    for (const t of body.result.tools) {
      expect(typeof t.description).toBe("string");
      expect(t.inputSchema).toBeTruthy();
      // T-456, T-573: each tool says what it does (MCP annotations + display title), so a client can tell a read from a change.
      expect({ tool: t.name, hints: Object.keys(t.annotations ?? {}).sort() }).toEqual({ tool: t.name, hints: ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint", "title"] });
      expect({ tool: t.name, readOnly: t.annotations.readOnlyHint }).toEqual({ tool: t.name, readOnly: t.name !== "create-vault" });
    }
  });
});

// --- auth gate negatives -----------------------------------------------------

describe("account MCP — auth gate", () => {
  const CHALLENGE_TAIL = "/.well-known/oauth-protected-resource/account/mcp";

  function expectChallenge(res: Response) {
    const wa = res.headers.get("WWW-Authenticate");
    expect(wa).toBeTruthy();
    expect(wa!.startsWith("Bearer resource_metadata=")).toBe(true);
    expect(wa!).toContain(CHALLENGE_TAIL);
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  }

  // T-700 K-8 (as the box's account door): a hop through this door carries no tag scope, skills pin or grant, so a key
  // narrowed by one would come out wider than it went in. It is refused here, never widened; a null scoped_tags is
  // unscoped (as on the vault), and a null skills_pin or grant is malformed.
  test("a key narrowed to tags, a skills pin or a grant → 403; a null scoped_tags opens the door", async () => {
    const id = await seedOwner("a-narrowed@example.com");
    for (const permissions of [{ scoped_tags: ["work"] }, { skills_pin: "none" }, { grant: "g1" }, { skills_pin: null }, { grant: null }]) {
      const { token } = await mintVaultsToken(id, { blanket: true, permissions });
      const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
      expect(res.status, JSON.stringify(permissions)).toBe(403);
      const body = (await res.json()) as { error?: string; error_description?: string };
      expect(body.error_description ?? "", JSON.stringify(permissions)).toMatch(/narrowed|malformed/);
    }
    const { token } = await mintVaultsToken(id, { blanket: true, permissions: { scoped_tags: null, principal_pubkey: "ab".repeat(32) } });
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(200);
  });

  test("no bearer → 401 with the PRM challenge", async () => {
    const res = await handleAccountMcp(db(), mcpReq(null, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(401);
    expectChallenge(res);
  });

  test("a vault-audience token → 401 (aud pin)", async () => {
    const id = await seedOwner("a-vaultaud@example.com");
    const { token } = await mintVaultsToken(id, { blanket: true, audience: "vault.foo" });
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(401);
    expectChallenge(res);
  });

  test("a read/admin-only account token (no vaults grant) → 403", async () => {
    const id = await seedOwner("a-adminonly@example.com");
    const signed = await signAccessToken(db(), {
      sub: id,
      scopes: [`account:${id}:admin`],
      audience: ACCOUNT_TOKEN_AUDIENCE,
      clientId: ACCOUNT_TOKEN_CLIENT_ID,
      issuer: ISSUER,
      vaultScope: [],
      ttlSeconds: 600,
    });
    const res = await handleAccountMcp(db(), mcpReq(signed.token, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error).toBe("insufficient_scope");
    expectChallenge(res);
  });

  test("a revoked jti → 401", async () => {
    const id = await seedOwner("a-revoked@example.com");
    const { token, jti } = await mintVaultsToken(id, { blanket: true });
    const nowIso = new Date().toISOString();
    const future = new Date(Date.now() + 3600_000).toISOString();
    await env.DB.prepare(
      "INSERT INTO tokens (jti, user_id, client_id, scopes, expires_at, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(jti, id, ACCOUNT_TOKEN_CLIENT_ID, `account:${id}:vaults`, future, nowIso, nowIso)
      .run();
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(401);
    expectChallenge(res);
  });

  test("an expired token → 401", async () => {
    const id = await seedOwner("a-expired@example.com");
    const past = () => new Date(Date.now() - 2 * 3600_000);
    const { token } = await mintVaultsToken(id, { blanket: true, now: past, ttlSeconds: 600 });
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(401);
    expectChallenge(res);
  });

  test("sub ≠ the account id its scope names → 401", async () => {
    const id = await seedOwner("a-subneq@example.com");
    const { token } = await mintVaultsToken(id, { blanket: true, accountId: "someone-else" });
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(401);
    expectChallenge(res);
  });

  test("a suspended owner → 401", async () => {
    const id = await seedOwner("a-suspended@example.com");
    const { token } = await mintVaultsToken(id, { blanket: true });
    await env.DB.prepare("UPDATE users SET suspended_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error).toBe("account_suspended");
    expectChallenge(res);
  });

  // A-1 (migration 0023): a deleted owner degrades to the SAME "account not
  // found" body a missing row gets — not the distinguishable account_suspended
  // above (deletion is a stronger, one-way fact).
  test("a deleted owner → 401 invalid_token, same body as a missing account", async () => {
    const id = await seedOwner("a-deleted@example.com");
    const { token } = await mintVaultsToken(id, { blanket: true });
    await env.DB.prepare("UPDATE users SET deleted_at = ? WHERE id = ?").bind(new Date().toISOString(), id).run();
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "invalid_token",
      error_description: "account not found",
    });
    expectChallenge(res);
  });
});

// --- THE OWNERSHIP SEAM: coverage resolves by ownership, live ----------------

describe("account MCP — coverage resolves by OWNERSHIP at request time", () => {
  test("blanket grant covers exactly the currently-owned vaults (covered: all)", async () => {
    const id = await seedOwner("cov-blanket@example.com");
    await seedVault("work", id);
    await seedVault("personal", id);
    const { token } = await mintVaultsToken(id, { blanket: true });
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/call", { name: "list-vaults", arguments: {} })), mcpDeps());
    const { body } = await callJson(res);
    const out = toolPayload(body);
    expect(out.covered).toBe("all");
    expect(out.vaults.map((v: any) => v.name).sort()).toEqual(["personal", "work"]);
  });

  test("a narrowed grant naming a since-DELETED vault drops it (fail-closed) from list", async () => {
    const id = await seedOwner("cov-deleted@example.com");
    await seedVault("work", id);
    await seedVault("ghost", id);
    const { token } = await mintVaultsToken(id, { vaults: ["work", "ghost"] });
    // The narrowing named `ghost` at consent time; it is deleted afterward.
    await env.DB.prepare("DELETE FROM vaults WHERE name = ? AND owner_user_id = ?").bind("ghost", id).run();
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/call", { name: "list-vaults", arguments: {} })), mcpDeps());
    const out = toolPayload((await callJson(res)).body);
    expect(out.covered).toBe("listed");
    expect(out.vaults.map((v: any) => v.name)).toEqual(["work"]);
  });

  test("a narrowed grant's query fans out ONLY over the owned ∩ granted set", async () => {
    const id = await seedOwner("cov-query@example.com");
    await seedVault("work", id);
    await seedVault("ghost", id);
    const { token } = await mintVaultsToken(id, { vaults: ["work", "ghost"] });
    await env.DB.prepare("DELETE FROM vaults WHERE name = ? AND owner_user_id = ?").bind("ghost", id).run();
    const vaultFetch = vaultFetchBy({ work: [{ id: "n1" }], ghost: "throw" });
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "query-notes", arguments: { search: "x" } })),
      mcpDeps({ vaultFetch }),
    );
    const out = toolPayload((await callJson(res)).body);
    expect(out.vaults_queried).toEqual(["work"]);
    expect(out.results).toHaveLength(1);
    expect(out.results[0].vault).toBe("work");
  });

  test("targeting a vault outside the live coverage set → vault_not_covered", async () => {
    const id = await seedOwner("cov-target@example.com");
    await seedVault("work", id);
    const { token } = await mintVaultsToken(id, { vaults: ["work"] });
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "query-notes", arguments: { vault: "someone-elses" } })),
      mcpDeps({ vaultFetch: vaultFetchBy({}) }),
    );
    const { body } = await callJson(res);
    expect(refused(body, "vault_not_covered").message).toContain("someone-elses");
  });
});

// --- query-notes fan-out: attribution + one-vault-failure isolation ----------

describe("account MCP — query-notes fan-out", () => {
  test("groups results per vault with attribution; one failing vault is isolated", async () => {
    const id = await seedOwner("fan@example.com");
    await seedVault("alpha", id);
    await seedVault("bravo", id);
    await seedVault("charlie", id);
    const { token } = await mintVaultsToken(id, { blanket: true });
    const by = vaultFetchBy({
      alpha: found([{ id: "a1" }]),
      bravo: "throw", // transport failure / timeout — must NOT fail the whole call
      charlie: found([{ id: "c1" }]),
    })!;
    const hops: { path: string; body: any }[] = [];
    const vaultFetch: OAuthDeps["vaultFetch"] = async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      hops.push({ path: new URL(req.url).pathname, body: await req.clone().json() });
      return by(input, init);
    };
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "query-notes", arguments: { search: "note", limit: 500 } })),
      mcpDeps({ vaultFetch }),
    );
    // each vault is asked its own query tool, everything but `vault` passed on, `limit` held to the fan-out's ceiling
    expect(hops).toHaveLength(3);
    for (const h of hops) {
      expect(h.path).toBe("/mcp");
      expect(h.body.params).toEqual({ name: "query-notes", arguments: { search: "note", limit: MAX_NOTES_LIMIT } });
    }
    expect(res.status).toBe(200);
    const out = toolPayload((await callJson(res)).body);
    const byVault = Object.fromEntries(out.results.map((r: any) => [r.vault, r]));
    expect(byVault.alpha.notes).toEqual([{ id: "a1" }]);
    expect(byVault.charlie.notes).toEqual([{ id: "c1" }]);
    expect(byVault.bravo.error).toBeTruthy();
    expect(byVault.bravo.notes).toBeUndefined();
  });

  test("a non-2xx vault answer becomes an isolated error entry (not a whole-call failure)", async () => {
    const id = await seedOwner("fan-4xx@example.com");
    await seedVault("good", id);
    await seedVault("bad", id);
    const { token } = await mintVaultsToken(id, { blanket: true });
    await seedVault("gone", id);
    const vaultFetch = vaultFetchBy({
      good: found([{ id: "g1" }]),
      bad: { status: 500, body: { error: "boom" } },
      gone: { status: 404, body: { error: "Not Found", error_type: "not_found" } },
    });
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "query-notes", arguments: {} })),
      mcpDeps({ vaultFetch }),
    );
    const out = toolPayload((await callJson(res)).body);
    const byVault = Object.fromEntries(out.results.map((r: any) => [r.vault, r]));
    expect(byVault.good.notes).toEqual([{ id: "g1" }]);
    expect(byVault.bad).toEqual({ vault: "bad", error: "boom" });
    // A vault's own word for the refusal rides beside it in its row (T-476, as a box's fan-out row carries it).
    expect(byVault.gone).toEqual({ vault: "gone", error: "Not Found", error_type: "not_found" });
  });

  test("preserves a vault's { notes, warnings } wrapper (e.g. did_you_mean on 0 hits) alongside another vault's hit array", async () => {
    const id = await seedOwner("fan-warn@example.com");
    await seedVault("hitvault", id);
    await seedVault("missvault", id);
    const { token } = await mintVaultsToken(id, { blanket: true });
    const warnings = [{ code: "did_you_mean", message: 'No notes matched "acctuniqa"; did you mean "acctuniqb"?' }];
    const vaultFetch = vaultFetchBy({
      hitvault: found([{ id: "h1", path: "Notes/Hit" }]),
      missvault: found({ notes: [], warnings }),
    });
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "query-notes", arguments: { search: "acctuniqa" } })),
      mcpDeps({ vaultFetch }),
    );
    expect(res.status).toBe(200);
    const { body } = await callJson(res);
    expect(body.result?.isError).toBeFalsy();
    const out = toolPayload(body);
    const byVault = Object.fromEntries(out.results.map((r: any) => [r.vault, r]));
    expect(byVault.hitvault).toEqual({ vault: "hitvault", notes: [{ id: "h1", path: "Notes/Hit" }] });
    expect(byVault.missvault).toEqual({ vault: "missvault", notes: { notes: [], warnings } });
    expect(byVault.missvault.error).toBeUndefined();
  });
});

// --- create-vault: success shape, error vocab, at-cap ------------------------

describe("account MCP — create-vault", () => {
  test("returns { name, url } and NEVER a vault_token", async () => {
    const id = await seedOwner("cv-ok@example.com", "standard");
    const { token } = await mintVaultsToken(id, { blanket: true });
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "newvault" } })),
      mcpDeps(),
    );
    const { text, body } = await callJson(res);
    const out = toolPayload(body);
    expect(out.name).toBe("newvault");
    expect(typeof out.url).toBe("string");
    expect(out.vault_token).toBeUndefined();
    expect(text).not.toMatch(/eyJ|vault_token/); // no credential anywhere in the body
    // The vault row was actually created under this account.
    const row = await env.DB.prepare("SELECT owner_user_id FROM vaults WHERE name = ?").bind("newvault").first<{ owner_user_id: string }>();
    expect(row?.owner_user_id).toBe(id);
  });

  test("at the plan vault-count cap → vault_limit_reached", async () => {
    const id = await seedOwner("cv-cap@example.com", "entry"); // entry: 1 vault
    await seedVault("only-one", id);
    const { token } = await mintVaultsToken(id, { blanket: true });
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "another" } })),
      mcpDeps(),
    );
    const { body } = await callJson(res);
    refused(body, "vault_limit_reached");
  });

  test("error vocab: invalid_name / reserved / vault_taken", async () => {
    const id = await seedOwner("cv-vocab@example.com", "power"); // power: 10 vaults
    const { token } = await mintVaultsToken(id, { blanket: true });
    const call = async (name: string) =>
      (await callJson(await handleAccountMcp(db(), mcpReq(token, rpc("tools/call", { name: "create-vault", arguments: { name } })), mcpDeps()))).body;

    refused(await call("BAD NAME!!"), "invalid_name");
    refused(await call("admin"), "reserved");
    await seedVault("taken-name", id);
    expect(refused(await call("taken-name"), "vault_taken").message).toBe("That vault name is already taken.");
  });

  test("optional description is trimmed, persisted via PATCH /api/vault, and returned; invalid shapes refused (T-573)", async () => {
    const id = await seedOwner("cv-desc@example.com", "power");
    const { token } = await mintVaultsToken(id, { blanket: true });
    const seen: { method: string; url: string; path: string; body: unknown }[] = [];
    const vaultFetch: OAuthDeps["vaultFetch"] = async (input, init) => {
      const req = new Request(input, init);
      const text = await req.clone().text();
      seen.push({ method: req.method, url: req.url, path: new URL(req.url).pathname, body: text ? JSON.parse(text) : null });
      return Response.json({ ok: true });
    };

    // Valid description: trimmed, PATCHed to /api/vault, returned in response.
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "garden", description: "  Seasonal planting notes.  " } })),
      mcpDeps({ vaultFetch }),
    );
    const out = toolPayload((await callJson(res)).body);
    expect(out.name).toBe("garden");
    expect(out.description).toBe("Seasonal planting notes.");
    const patch = seen.find((s) => s.method === "PATCH" && s.path.endsWith("/api/vault") && s.url.includes("garden"));
    expect(patch?.body).toEqual({ description: "Seasonal planting notes." });

    // Whitespace-only description: omitted from result and no PATCH sent.
    seen.length = 0;
    const blank = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "blankdesc", description: "   " } })),
      mcpDeps({ vaultFetch }),
    );
    const blankOut = toolPayload((await callJson(blank)).body);
    expect(blankOut.name).toBe("blankdesc");
    expect("description" in blankOut).toBe(false);
    expect(seen.some((s) => s.method === "PATCH" && s.path.endsWith("/api/vault"))).toBe(false);

    // Non-string and >10,000-char descriptions are refused before creating the vault.
    seen.length = 0;
    const nonStr = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "badtype", description: 42 } })),
      mcpDeps({ vaultFetch }),
    );
    refused((await callJson(nonStr)).body, "invalid_description");
    const tooLong = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "toolong", description: "a".repeat(10_001) } })),
      mcpDeps({ vaultFetch }),
    );
    refused((await callJson(tooLong)).body, "invalid_description");
    expect(seen).toHaveLength(0);

    // If PATCH /api/vault fails, the vault still exists: create-vault answers success, says the description did not
    // take (never claims it landed), and does not refuse (a refusal makes an AI retry into a second vault).
    const failPatch: OAuthDeps["vaultFetch"] = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "PATCH" && new URL(req.url).pathname.endsWith("/api/vault")) {
        return new Response("boom", { status: 500 });
      }
      return Response.json({ ok: true });
    };
    const failed = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "patchfail", description: "Will fail patch" } })),
      mcpDeps({ vaultFetch: failPatch }),
    );
    const failedOut = toolPayload((await callJson(failed)).body);
    expect(failedOut.name).toBe("patchfail");
    expect(failedOut.description_set).toBe(false);
    expect("description" in failedOut).toBe(false);
  });
});

// --- no token EVER in any tool result ----------------------------------------

describe("account MCP — no credential ever appears in a tool result", () => {
  test("list-vaults, create-vault, and query-notes bodies carry no JWT / vault_token", async () => {
    const id = await seedOwner("notoken@example.com", "standard");
    await seedVault("v1", id);
    const { token } = await mintVaultsToken(id, { blanket: true });
    const bodies: string[] = [];
    const run = async (name: string, args: Record<string, unknown>, vaultFetch?: OAuthDeps["vaultFetch"]) => {
      const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/call", { name, arguments: args })), mcpDeps({ vaultFetch }));
      bodies.push(await res.text());
    };
    await run("list-vaults", {});
    await run("create-vault", { name: "v2" });
    await run("query-notes", { search: "hi" }, vaultFetchBy({ v1: [{ id: "n1" }], v2: [] }));
    for (const b of bodies) expect(b).not.toMatch(/eyJ|vault_token/);
  });
});

// --- discovery PRM + descriptor + live route wiring --------------------------

describe("account MCP — discovery + wiring", () => {
  test("PRM at /.well-known/oauth-protected-resource/account/mcp names the front-door resource + issuer AS", async () => {
    const res = await app.fetch(new Request(`${ISSUER}/.well-known/oauth-protected-resource/account/mcp`), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.resource.endsWith("/account/mcp")).toBe(true);
    expect(body.authorization_servers).toEqual([ISSUER]);
    expect(body.scopes_supported).toEqual(["account:vaults"]);
    expect(body.bearer_methods_supported).toEqual(["header"]);
  });

  test("the account descriptor advertises account_mcp_endpoint", async () => {
    const res = await app.fetch(new Request(`${ISSUER}/.well-known/parachute-account`), env);
    const body = (await res.json()) as any;
    expect(typeof body.account_mcp_endpoint).toBe("string");
    expect(body.account_mcp_endpoint.endsWith("/account/mcp")).toBe(true);
  });

  test("POST /account/mcp is live-routed (not SPA-shelled): unauthed → 401 + challenge", async () => {
    const res = await app.fetch(
      new Request(`${ISSUER}/account/mcp`, {
        method: "POST",
        headers: { Accept: BOTH_ACCEPT, "content-type": "application/json" },
        body: JSON.stringify(rpc("tools/list")),
      }),
      env,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("/.well-known/oauth-protected-resource/account/mcp");
  });

  test("frontDoorOrigin drives the advertised resource (self-consistency with the challenge)", async () => {
    // The PRM `resource` and the 401 challenge both derive from frontDoorOrigin,
    // so a client that reads either lands on the same door.
    const expected = `${frontDoorOrigin(deps())}/.well-known/oauth-protected-resource/account/mcp`;
    const res = await handleAccountMcp(db(), mcpReq(null, rpc("tools/list")), mcpDeps());
    expect(res.headers.get("WWW-Authenticate")).toBe(`Bearer resource_metadata="${expected}"`);
  });
});

// --- composed grants (MCP Phase 2 PR2) ---------------------------------------

describe("account MCP — composed grants open the door + verb-aware coverage", () => {
  /** Mint an account bearer carrying ONLY composed scopes (no legacy vaults family). */
  async function mintComposed(userId: string, composed: string[]): Promise<string> {
    return (await mintVaultsToken(userId, { blanket: false, vaults: [], extraScopes: composed })).token;
  }

  test("a composed wildcard-READ token opens the door; list-vaults covers ALL owned vaults", async () => {
    const id = await seedOwner("comp-wildcard@example.com");
    await seedVault("work", id);
    await seedVault("home", id);
    const token = await mintComposed(id, [`account:${id}:vaults:*:read`]);
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/call", { name: "list-vaults", arguments: {} })), mcpDeps());
    expect(res.status).toBe(200);
    const out = toolPayload((await callJson(res)).body);
    expect(out.covered).toBe("all");
    expect(out.vaults.map((v: any) => v.name).sort()).toEqual(["home", "work"]);
  });

  test("a composed PER-VAULT grant lists only the granted, owned vault (covered: listed)", async () => {
    const id = await seedOwner("comp-pervault@example.com");
    await seedVault("work", id);
    await seedVault("home", id);
    const token = await mintComposed(id, [`account:${id}:vaults:work:read`]);
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/call", { name: "list-vaults", arguments: {} })), mcpDeps());
    const out = toolPayload((await callJson(res)).body);
    expect(out.covered).toBe("listed");
    expect(out.vaults.map((v: any) => v.name)).toEqual(["work"]);
  });

  test("create-vault REQUIRES the composed create capability (refused without vault-create, allowed with it)", async () => {
    const id = await seedOwner("comp-create@example.com", "standard");
    await seedVault("work", id);
    // A composed grant WITHOUT vault-create can list/query but not create.
    const noCreate = await mintComposed(id, [`account:${id}:vaults:*:read`]);
    const denied = await handleAccountMcp(
      db(),
      mcpReq(noCreate, rpc("tools/call", { name: "create-vault", arguments: { name: "fresh" } })),
      mcpDeps(),
    );
    refused((await callJson(denied)).body, "create_not_granted");

    // WITH vault-create it succeeds (the SAME plan/cap machinery as a legacy grant).
    const withCreate = await mintComposed(id, [`account:${id}:vault-create`]);
    const ok = await handleAccountMcp(
      db(),
      mcpReq(withCreate, rpc("tools/call", { name: "create-vault", arguments: { name: "fresh" } })),
      mcpDeps(),
    );
    expect(toolPayload((await callJson(ok)).body).name).toBe("fresh");
  });

  test("a legacy account-vaults grant still confers create UNCONDITIONALLY (Wave A frozen)", async () => {
    const id = await seedOwner("comp-legacy-create@example.com", "standard");
    const { token } = await mintVaultsToken(id, { blanket: true });
    const res = await handleAccountMcp(
      db(),
      mcpReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "legacycreate" } })),
      mcpDeps(),
    );
    expect(toolPayload((await callJson(res)).body).name).toBe("legacycreate");
  });

  test("a MODULE-only token does NOT open the account MCP (403 — not this door's tools)", async () => {
    const id = await seedOwner("comp-module-only@example.com");
    const token = await mintComposed(id, [`account:${id}:mod:calendar:read`]);
    const res = await handleAccountMcp(db(), mcpReq(token, rpc("tools/list")), mcpDeps());
    expect(res.status).toBe(403);
  });
});

// --- the bridge write-clamp (vault-call.ts) ----------------------------------

describe("account bridge mint — the admin write-clamp (hard ceiling)", () => {
  test("an account-bridge mint (client_id=parachute-account) at verb=admin is REFUSED", async () => {
    const id = await seedOwner("bridge-admin@example.com");
    await seedVault("work", id);
    const { callVaultApi } = await import("../src/vault-call.ts");
    await expect(
      callVaultApi(db(), mcpDeps(), {
        userId: id,
        vaultName: "work",
        method: "PUT",
        apiPath: "/api/internal/config",
        verb: "admin",
        clientId: ACCOUNT_TOKEN_CLIENT_ID,
      }),
    ).rejects.toThrow(/admin/);
  });

  test("an account-bridge READ mint is allowed (the fan-out path is uncapped)", async () => {
    const id = await seedOwner("bridge-read@example.com");
    await seedVault("work", id);
    const { callVaultApi } = await import("../src/vault-call.ts");
    const res = await callVaultApi(db(), mcpDeps(), {
      userId: id,
      vaultName: "work",
      method: "GET",
      apiPath: "/api/notes",
      verb: "read",
      clientId: ACCOUNT_TOKEN_CLIENT_ID,
    });
    expect(res.status).toBe(200); // the mcpDeps vaultFetch stub
  });

  test("a first-party console mint at verb=admin is NOT clamped (plan-cap push still works)", async () => {
    const id = await seedOwner("bridge-console-admin@example.com");
    await seedVault("work", id);
    const { callVaultApi } = await import("../src/vault-call.ts");
    // Default clientId = FIRST_PARTY_CLIENT_ID (parachute-console) — the clamp
    // targets only the tenant-facing account id, never the platform mint.
    const res = await callVaultApi(db(), mcpDeps(), {
      userId: id,
      vaultName: "work",
      method: "PUT",
      apiPath: "/api/internal/config",
      verb: "admin",
    });
    expect(res.status).toBe(200);
  });
});

// --- one way to refuse (T-476): every refusal is an isError result, never a JSON-RPC error ---------------------------

/** T-476: every refusal through this door names the page with its fix (src/docs.ts); a vault's that already does is
 *  passed through as the vault said it. */
const docsFor = (type: string) => docsPageUrl(ACCOUNT_DOCS as { origin: string; version: string }, refusalTopic(type));

describe("account MCP — one way to refuse", () => {
  /** A write-capable token on vault `w` (a composed per-vault grant). */
  async function writer(email: string): Promise<string> {
    const id = await seedOwner(email);
    await seedVault("w", id);
    return (await mintVaultsToken(id, { blanket: false, vaults: [], extraScopes: [`account:${id}:vaults:w:write`] })).token;
  }
  const write = async (token: string, vaultAnswer: unknown) =>
    (await callJson(
      await handleAccountMcp(
        db(),
        mcpReq(token, rpc("tools/call", { name: "update-record", arguments: { vault: "w", id: "n1", body: "x", if_updated_at: "2000-01-01T00:00:00.000Z" } })),
        mcpDeps({ vaultFetch: vaultFetchBy({ w: vaultAnswer }) }),
      ),
    )).body;

  test("an unknown tool is an unknown_tool refusal, as on the vault door", async () => {
    const token = await writer("refuse-unknown@example.com");
    const { body } = await callJson(await handleAccountMcp(db(), mcpReq(token, rpc("tools/call", { name: "no-such-tool", arguments: {} })), mcpDeps()));
    expect(refused(body, "unknown_tool")).toEqual({ error_type: "unknown_tool", message: "Unknown tool: no-such-tool", tool: "no-such-tool", docs: docsFor("unknown_tool") });
  });

  test("a vault's own refusal comes back as the vault said it", async () => {
    const token = await writer("refuse-pass@example.com");
    const sc = { error_type: "conflict", message: "changed since you read it", record_id: "n1", current_updated_at: "2026-11-25T00:00:00.000Z" };
    const vaultResult = { content: [{ type: "text", text: JSON.stringify(sc, null, 2) }], structuredContent: sc, isError: true };
    // a vault on 0.9 with docs (core #167) names its own page: passed through untouched
    const said = { ...sc, docs: "https://parachute.computer/docs/v/0.9/fix/conflict/#conflict" };
    const withDocs = { content: [{ type: "text", text: JSON.stringify(said, null, 2) }], structuredContent: said, isError: true };
    expect((await write(token, { jsonrpc: "2.0", id: 1, result: withDocs })).result).toEqual(withDocs);
    // an older vault's names none: the same refusal, with this door's link added
    const body = await write(token, { jsonrpc: "2.0", id: 1, result: vaultResult });
    expect(body.result.structuredContent).toEqual({ ...sc, docs: docsFor("conflict") });
    refused(body, "conflict");
  });

  test("an older vault's JSON-RPC refusal keeps its own error_type and fields", async () => {
    const token = await writer("refuse-old@example.com");
    const body = await write(token, {
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32600, message: "[conflict] changed since you read it", data: { error_type: "conflict", current_updated_at: "2026-11-25T00:00:00.000Z", note_id: "n1" } },
    });
    expect(refused(body, "conflict")).toEqual({
      error_type: "conflict",
      message: "w: changed since you read it",
      current_updated_at: "2026-11-25T00:00:00.000Z",
      note_id: "n1",
      vault: "w",
      docs: docsFor("conflict"),
    });
  });

  test("a vault's router refusal keeps its type, and an older vault's bare-text isError is still one refusal", async () => {
    const token = await writer("refuse-router@example.com");
    const busy = await write(token, { status: 503, body: { error: "import_in_progress", error_type: "import_in_progress", message: "An import is running." } });
    expect(refused(busy, "import_in_progress")).toEqual({ error_type: "import_in_progress", message: "w: An import is running.", vault: "w", docs: docsFor("import_in_progress") });
    const bare = await write(token, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Unknown tool: update-record" }], isError: true } });
    expect(refused(bare, "vault_error")).toEqual({ error_type: "vault_error", message: "w: Unknown tool: update-record", vault: "w", docs: docsFor("vault_error") });
  });

  test("a vault error without a type is vault_error, and a refusal this door makes carries its fields", async () => {
    const token = await writer("refuse-untyped@example.com");
    const body = await write(token, { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "Internal error" } });
    expect(refused(body, "vault_error")).toEqual({ error_type: "vault_error", message: "w: Internal error", vault: "w", docs: docsFor("vault_error") });
    const { body: required } = await callJson(
      await handleAccountMcp(db(), mcpReq(token, rpc("tools/call", { name: "create-record", arguments: { body: "where?" } })), mcpDeps()),
    );
    expect(refused(required, "invalid_vault").vaults).toEqual({ w: "write" });
  });
});
