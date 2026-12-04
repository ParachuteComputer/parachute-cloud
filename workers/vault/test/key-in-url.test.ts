/**
 * T-576 (Mythos 1.2): no credential in the address, and the operator bearer only off production.
 *
 * A key in `?key=` lands in access logs, browser history and Referer headers. Nothing of Parachute's sends one there
 * (the app and every MCP client send `Authorization: Bearer`; attachment downloads spend their own single-use ticket at
 * `/tickets/<id>`), so a request carrying one is refused 401, even a good token, even beside a good header.
 *
 * VAULT_AUTH_TOKEN, a server-wide admin key that never expires, is honoured only on test, staging and development,
 * and every use writes one `event=operator_auth outcome=… vault_id=… environment=…` line.
 *
 * Real router, real DO, real JWT validation (the test JWKS); nothing of the vault's is stubbed.
 */
import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authenticateVaultToken } from "../src/auth.js";
import { OP, base, createNote, freshVault, mintToken } from "./helpers.js";

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };

describe("?key= is refused (T-576)", () => {
  it("a good token in ?key= is 401 on REST; the same token as a Bearer reads", async () => {
    const v = freshVault("kq");
    await createNote(v, { content: "x" });
    const jwt = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const viaUrl = await SELF.fetch(`${base(v)}/api/notes?key=${jwt}`);
    expect(viaUrl.status).toBe(401);
    expect(((await viaUrl.json()) as { message: string }).message).toMatch(/\?key=.*Authorization: Bearer/);
    const viaHeader = await SELF.fetch(`${base(v)}/api/notes`, { headers: { authorization: `Bearer ${jwt}` } });
    expect(viaHeader.status).toBe(200);
  });

  it("?key= beside a good Bearer is still 401", async () => {
    const v = freshVault("kb");
    const jwt = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const res = await SELF.fetch(`${base(v)}/api/notes?key=${jwt}`, { headers: { authorization: `Bearer ${jwt}` } });
    expect(res.status).toBe(401);
  });

  it("a good token in ?key= is 401 on a vault's /mcp, with the sign-in challenge", async () => {
    const v = freshVault("km");
    const jwt = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const res = await SELF.fetch(`${base(v)}/mcp?key=${jwt}`, { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(INIT) });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
    const ok = await SELF.fetch(`${base(v)}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt}` }, body: JSON.stringify(INIT) });
    expect(ok.status).toBe(200);
  });

  it("a good token in ?key= at the root /mcp names no vault: 401", async () => {
    const v = freshVault("kr");
    const jwt = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const res = await SELF.fetch(`https://u.parachute.computer/mcp?key=${jwt}`, { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(INIT) });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { message: string }).message).toMatch(/\?key=/);
  });

  it("the operator bearer in ?key= is refused too", async () => {
    const v = freshVault("ko");
    const res = await SELF.fetch(`${base(v)}/api/health?key=${OP}`);
    expect(res.status).toBe(401);
  });
});

describe("the operator bearer (VAULT_AUTH_TOKEN) is a test and staging seam only (T-576)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("honoured on test, logged once per use with the vault it opened", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    const r = await authenticateVaultToken(OP, env as never, "audit-vault");
    expect(r.ok).toBe(true);
    const id = env.VAULT.idFromName("audit-vault").toString();
    expect(lines).toEqual([`event=operator_auth outcome=allowed vault_id=${id} environment=test`]);
    // the object's id, never the vault's name (the logs carry no names)
    expect(lines.join("\n")).not.toContain("audit-vault");
  });

  it("refused on production (and on a deployment that names no environment), and the refusal is logged", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    const prod = await authenticateVaultToken(OP, { ...(env as object), ENVIRONMENT: "production" } as never, "audit-vault");
    expect(prod.ok).toBe(false);
    const unnamed = await authenticateVaultToken(OP, { ...(env as object), ENVIRONMENT: undefined } as never, "audit-vault");
    expect(unnamed.ok).toBe(false);
    expect(lines.map((l) => l.split(" ").slice(0, 2).join(" "))).toEqual(["event=operator_auth outcome=refused", "event=operator_auth outcome=refused"]);
    expect(lines[1]).toContain("environment=unset");
  });

  it("staging still honours it (staging-bootstrap sets it there)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await authenticateVaultToken(OP, { ...(env as object), ENVIRONMENT: "staging" } as never, "audit-vault");
    expect(r.ok).toBe(true);
  });
});
