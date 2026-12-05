/**
 * Changes say who (T-476 picks), on the cloud vault worker, the twin of the box (core contracts/suites/door
 * writers.test.ts). Identity signs an approved OAuth app's token with `key: {name: <client_id>, kind: "app"}` and
 * `key_label`, the name the person approved (identity oauth-token.ts oauthAppKey). The vault stamps that app's writes
 * `via key:<client_id>` (not `mcp`/`api`), keeps the key's name and kind with them (core key-names.ts), and names the
 * writer at `GET /api/writers` for any reader of the whole vault. The name is cleaned (no control or direction
 * characters) and is never anything a request header says; a typed key gets an empty list, as on the box.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken, op } from "./helpers.ts";

const BOTH_ACCEPT = "application/json, text/event-stream";
type Writer = { via: string; name: string | null; kind: string | null; seen_at: string };

/** An approved OAuth app's token, as identity signs it (a DCR client id is a UUID). */
const appToken = (v: string, clientId: string, keyLabel: unknown) =>
  mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write`, clientId, key: { name: clientId, kind: "app" }, keyLabel });

async function mcpCreate(v: string, token: string, path: string): Promise<void> {
  const res = await SELF.fetch(`${base(v)}/mcp`, {
    method: "POST",
    headers: { Accept: BOTH_ACCEPT, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create-note", arguments: { path, content: "written by the AI" } } }),
  });
  expect(res.status).toBe(200);
  const msg = (await res.json()) as any;
  expect(msg.result?.isError, JSON.stringify(msg)).toBeFalsy();
}
const writers = async (v: string, token: string) => {
  const r = await SELF.fetch(`${base(v)}/api/writers`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: r.status, body: (await r.json()) as { writers: Writer[] } };
};
const viaOf = async (v: string, path: string) => ((await (await op(v, `/api/notes/${encodeURIComponent(path)}`)).json()) as any).createdVia;

describe("GET /api/writers names an approved app's writes", () => {
  it("an MCP and a REST write say key:<client_id>, and the list names the key with the name the person approved", async () => {
    const v = freshVault("writers");
    const client = crypto.randomUUID();
    const t = await appToken(v, client, "Claude");
    await mcpCreate(v, t, "W/by-mcp");
    const rest = await SELF.fetch(`${base(v)}/api/notes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json", "x-key-label": "Someone else", "parachute-key-label": "Someone else" },
      body: JSON.stringify({ path: "W/by-rest", content: "again" }),
    });
    expect(rest.status).toBe(201);
    expect(await viaOf(v, "W/by-mcp")).toBe(`key:${client}`);
    expect(await viaOf(v, "W/by-rest")).toBe(`key:${client}`);

    // Any reader of the whole vault sees the name, not only the writer; a header never names a writer.
    const reader = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const r = await writers(v, reader);
    expect(r.status).toBe(200);
    const w = r.body.writers.filter((x) => x.via === `key:${client}`);
    expect(w.map((x) => [x.name, x.kind])).toEqual([["Claude", "app"]]);
    expect(Number.isNaN(Date.parse(w[0]!.seen_at))).toBe(false);
    expect(r.body.writers.some((x) => x.name === "Someone else")).toBe(false);

    // No token: refused.
    expect((await SELF.fetch(`${base(v)}/api/writers`)).status).toBe(401);
  });

  it("a name with control, zero-width and direction characters is shown cleaned", async () => {
    const v = freshVault("writers");
    const client = crypto.randomUUID();
    await mcpCreate(v, await appToken(v, client, "‮Clau​de\u0007   Code⁦"), "W/odd");
    const r = await writers(v, await mintToken({ vault: v, scopes: `vault:${v}:read` }));
    expect(r.body.writers.find((x) => x.via === `key:${client}`)?.name).toBe("Claude Code");
  });

  it("two vaults whose tokens carry the same key name with different names each keep their own", async () => {
    // On Cloud a key name is unique only per account (an app key named "sync" can exist in many accounts), and many
    // vaults share an isolate: a name must never cross from one vault to another.
    const a = freshVault("writersa");
    const b = freshVault("writersb");
    const tok = (v: string, label: string) =>
      mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write`, clientId: "parachute-app-key", key: { name: "sync", kind: "app" }, keyLabel: label });
    const ta = await tok(a, "Mara's sync");
    const tb = await tok(b, "Ben's sync");
    // Interleaved: A's token signs in, then B's, then A writes, then B writes.
    await mcpCreate(a, ta, "W/a1");
    await mcpCreate(b, tb, "W/b1");
    await mcpCreate(a, ta, "W/a2");
    await mcpCreate(b, tb, "W/b2");
    const nameIn = async (v: string) => (await writers(v, await mintToken({ vault: v, scopes: `vault:${v}:read` }))).body.writers.filter((x) => x.via === "key:sync").map((x) => x.name);
    expect(await nameIn(a)).toEqual(["Mara's sync"]);
    expect(await nameIn(b)).toEqual(["Ben's sync"]);
    // A third vault's "sync" carries no name: it gets none, never another account's.
    const c = freshVault("writersc");
    await mcpCreate(c, await mintToken({ vault: c, scopes: `vault:${c}:read vault:${c}:write`, clientId: "parachute-app-key", key: { name: "sync", kind: "app" } }), "W/c1");
    expect(await nameIn(c)).toEqual([null]);
  });

  it("a type an AI made before it had a key (via mcp) can still be extended by the same person's keyed token", async () => {
    // The one write rule the stamp would have moved (core type-write.ts: a write key may add fields to a type it made,
    // matched on created_by + created_via). Before this change Cloud's OAuth tokens had no key, so a type made over MCP
    // is stamped `mcp`; core's bridge (madeBeforeKeysWereNamed) lets the same account's key extend it.
    const v = freshVault("writerstype");
    const call = async (token: string, args: Record<string, unknown>) => {
      const res = await SELF.fetch(`${base(v)}/mcp`, {
        method: "POST",
        headers: { Accept: BOTH_ACCEPT, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "manage-types", arguments: args } }),
      });
      const msg = (await res.json()) as any;
      return { ok: !msg.error && !msg.result?.isError, text: JSON.stringify(msg.result?.structuredContent ?? msg.error ?? null) };
    };
    const client = crypto.randomUUID();
    const keyless = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write`, clientId: client });
    expect((await call(keyless, { action: "update", tag: "pantry", fields: { shelf: { type: "string" } } })).ok).toBe(true);
    const keyed = await appToken(v, client, "Claude");
    const more = await call(keyed, { action: "update", tag: "pantry", fields: { expires: { type: "string" } } });
    expect(more.ok, more.text).toBe(true);
    // A type the keyed token makes itself, it extends.
    expect((await call(keyed, { action: "update", tag: "larder", fields: { shelf: { type: "string" } } })).ok).toBe(true);
    expect((await call(keyed, { action: "update", tag: "larder", fields: { expires: { type: "string" } } })).ok).toBe(true);
  });

  it("a typed key gets an empty list, as on the box", async () => {
    const v = freshVault("writers");
    const client = crypto.randomUUID();
    await mcpCreate(v, await appToken(v, client, "Claude"), "W/x");
    expect((await op(v, "/api/tags/recipe", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "type", description: "recipe" }) })).status).toBe(200);
    const g = await op(v, "/api/grants/kitchen", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grantee: "key:kitchen", types: { recipe: ["read"] }, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
    });
    expect(g.status, await g.clone().text()).toBe(201);
    const typed = await mintToken({ vault: v, scopes: `vault:${v}:read`, clientId: "parachute-app-key", key: { name: "kitchen", kind: "agent" }, permissions: { app_key: "kitchen", grant: "kitchen" } });
    const r = await writers(v, typed);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ writers: [] });
  });

  it("owner and collaborator writing via parachute-web keep distinct person writers (T-576)", async () => {
    const v = freshVault("writersweb");
    const ada = crypto.randomUUID();
    const bo = crypto.randomUUID();
    const ownerTok = await mintToken({
      vault: v,
      sub: ada,
      scopes: `vault:${v}:read vault:${v}:write`,
      clientId: "parachute-web",
      key: { name: "parachute-web", kind: "person" },
      keyLabel: "Parachute",
    });
    const boTok = await mintToken({
      vault: v,
      sub: bo,
      scopes: `vault:${v}:read vault:${v}:write`,
      clientId: "parachute-web",
      member: true,
      key: { name: bo, kind: "person" },
      keyLabel: "Parachute",
    });
    const rAda = await SELF.fetch(`${base(v)}/api/notes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "Supper/Ada", content: "soup" }),
    });
    expect(rAda.status).toBe(201);
    const rBo = await SELF.fetch(`${base(v)}/api/notes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${boTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "Supper/Bo", content: "dal" }),
    });
    expect(rBo.status).toBe(201);
    const boNote = (await rBo.json()) as { id: string; createdBy: string; createdVia: string; updatedAt: string };
    expect(boNote.createdBy).toBe(bo);
    expect(boNote.createdVia).toBe(`key:${bo}`);
    expect(boNote.createdVia).not.toBe("key:parachute-web");

    const adaNote = (await rAda.json()) as { id: string; createdBy: string; createdVia: string };
    expect(adaNote.createdBy).toBe(ada);
    expect(adaNote.createdVia).toBe("key:parachute-web");

    // Bo's edit also records a version with actor=bo, via=key:<bo>, via_kind=person.
    const rBoEdit = await SELF.fetch(`${base(v)}/api/notes/${boNote.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${boTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "dal with cumin", if_updated_at: boNote.updatedAt }),
    });
    expect(rBoEdit.status).toBe(200);
    const vers = (await (await SELF.fetch(`${base(v)}/api/notes/${boNote.id}/versions`, {
      headers: { Authorization: `Bearer ${ownerTok}` },
    })).json()) as { versions: Array<{ actor: string; via: string; via_kind: string }> };
    expect(vers.versions[0]).toMatchObject({ actor: bo, via: `key:${bo}`, via_kind: "person" });

    // GET /api/writers keeps owner and collaborator as distinct kind="person" writers.
    const w = (await writers(v, ownerTok)).body.writers;
    expect(w.find((x) => x.via === "key:parachute-web")).toMatchObject({ name: "Parachute", kind: "person" });
    expect(w.find((x) => x.via === `key:${bo}`)).toMatchObject({ name: "Parachute", kind: "person" });
  });
});
