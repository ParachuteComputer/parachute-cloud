/**
 * T-476 (sharing by email) at the vault: a member's cut (POST /api/internal/member-cut, app-keys.ts `member`).
 *
 * Identity lets a person into a vault someone else owns; their writes carry their own account as `by`. When the
 * membership ends (End, Leave, a handover, an account delete) identity tells the vault to refuse every token of theirs;
 * when they are let in again, to take their new tokens and still refuse the old ones. This pins:
 *   - a member writes as themself: `created_by` is their account, not the owner's;
 *   - barred: every token of theirs is refused on REST, MCP and the landing at once; the owner keeps working;
 *   - let in again: a token minted after is taken, one from before is still refused; order-safe by `at`;
 *   - only the first party pushes a cut, never naming the subject it is minted for (the owner), never malformed.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken } from "./helpers.ts";

const OWNER = "user-aaron";
const BO = "user-bo";

const call = (vault: string, path: string, token: string, init: RequestInit = {}) =>
  SELF.fetch(`${base(vault)}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } });
const person = (vault: string, sub: string, clientId = "parachute-app") =>
  mintToken({ vault, sub, scopes: `vault:${vault}:read vault:${vault}:write`, vaultScope: [vault], clientId });
const firstParty = (vault: string, sub = OWNER) => mintToken({ vault, sub, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: "parachute-console" });
const cut = async (vault: string, subject: string, barred: boolean, opts: { at?: Date; token?: string } = {}) =>
  call(vault, "/api/internal/member-cut", opts.token ?? (await firstParty(vault)), {
    method: "POST",
    body: JSON.stringify({ subject, barred, at: (opts.at ?? new Date()).toISOString() }),
  });

describe("a member's cut at the vault", () => {
  it("a member writes as themself; barred, every token of theirs is refused on every door, the owner's are not", async () => {
    const v = freshVault("shared");
    const bo = await person(v, BO);
    const aaron = await person(v, OWNER);
    const made = await call(v, "/api/notes", bo, { method: "POST", body: JSON.stringify({ content: "Episode 12 outline (made up)", path: "show/ep12" }) });
    expect(made.status).toBe(201);
    const note = (await made.json()) as { id: string };
    const read = (await (await call(v, `/api/notes/${note.id}`, aaron)).json()) as Record<string, unknown>;
    expect(JSON.stringify(read)).toContain(BO);

    expect((await cut(v, BO, true)).status).toBe(200);
    expect((await call(v, "/api/notes?limit=1", bo)).status).toBe(401);
    expect((await call(v, "", bo)).status).toBe(401);
    const mcp = await call(v, "/mcp", bo, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(401);
    // a token of his minted after the end (a mint racing the end): refused too
    expect((await call(v, "/api/notes?limit=1", await person(v, BO))).status).toBe(401);
    expect((await call(v, "/api/notes?limit=1", aaron)).status).toBe(200);
  });

  it("let in again: new tokens are taken, old ones still refused; an older push never undoes a newer one", async () => {
    const v = freshVault("shared");
    const old = await person(v, BO);
    await new Promise((r) => setTimeout(r, 1100)); // `old`'s iat strictly before the end's second
    const ended = new Date();
    expect((await cut(v, BO, true, { at: ended })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1100));
    const back = new Date();
    expect((await cut(v, BO, false, { at: back })).status).toBe(200);
    expect((await call(v, "/api/notes?limit=1", old)).status).toBe(401);
    expect((await call(v, "/api/notes?limit=1", await person(v, BO))).status).toBe(200);
    // the end, replayed late: changes nothing
    expect((await cut(v, BO, true, { at: ended })).status).toBe(200);
    expect((await call(v, "/api/notes?limit=1", await person(v, BO))).status).toBe(200);
  });

  it("only the first party pushes, never naming the account it is minted for, never malformed", async () => {
    const v = freshVault("shared");
    const aaron = await person(v, OWNER);
    // a tenant's own admin token can't bar anyone
    const tenantAdmin = await mintToken({ vault: v, sub: OWNER, scopes: `vault:${v}:admin`, vaultScope: [v], clientId: "parachute-app" });
    expect((await cut(v, BO, true, { token: tenantAdmin })).status).toBe(403);
    // the owner (the push's own subject) is never barred this way
    expect((await cut(v, OWNER, true)).status).toBe(400);
    expect((await call(v, "/api/notes?limit=1", aaron)).status).toBe(200);
    const bad = await call(v, "/api/internal/member-cut", await firstParty(v), { method: "POST", body: JSON.stringify({ subject: BO, barred: "yes", at: "now" }) });
    expect(bad.status).toBe(400);
  });
});
