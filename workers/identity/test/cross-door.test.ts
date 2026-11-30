/**
 * T-476, one person, two doors: a vault on a single-owner door (OWNER_PUBKEY; its own database, its own signing key)
 * shared with a person whose account is on Parachute Cloud (CROSS_DOOR). Both doors are this worker's whole router,
 * each with its own D1, calling each other through the DOOR_FETCH seam; every request between them is recorded. The
 * door's vault is a recording stub (what a vault does with a member's token and a member cut is pinned in
 * workers/vault/test).
 *
 *   - The gate: a single-owner door makes no account from a sign-in link, and a guest holds nothing.
 *   - The walk: the owner invites an address; the invite reaches the Cloud account with that address; accepted there;
 *     the vault is listed under shared with its door; the account MCP reads and writes it as the member; the owner
 *     ends it and the next call is refused.
 *   - A statement: only a trusted signer's, only for this door, only once, only fresh, only for the invited address;
 *     an access token is never one.
 *   - A door that can't mail and trusts nobody: a link and a code, accepted with a key.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, test } from "vitest";
import { schnorr } from "@noble/curves/secp256k1.js";
import worker from "../src/index.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { clearDoorJwksCache, inviteEmailHash, signInviteNotice, signSignInStatement } from "../src/door-statements.ts";
import { depsForEnv } from "../src/oauth-shared.ts";
import { signAccessToken } from "../src/tokens.ts";
import { ISSUER, decodeJwtPayload, seedUser, seedVault } from "./helpers.ts";

const CLOUD = ISSUER.replace(/\/$/, "");
const DOOR = "https://ada-parachute.example";
const OTHER_DOOR = "https://mallory-parachute.example";

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
function nostrKey() {
  const secret = schnorr.utils.randomSecretKey();
  return { secret, pubkey: hex(schnorr.getPublicKey(secret)) };
}
type Key = ReturnType<typeof nostrKey>;
const sha = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
async function nip98(key: Key, url: string, method: string, body?: string) {
  const tags = [["u", url], ["method", method], ["nonce", hex(crypto.getRandomValues(new Uint8Array(16)))]];
  if (body) tags.push(["payload", await sha(body)]);
  const unsigned = { pubkey: key.pubkey, created_at: Math.floor(Date.now() / 1000), kind: 27235, tags, content: "" };
  const id = await sha(JSON.stringify([0, unsigned.pubkey, unsigned.created_at, unsigned.kind, unsigned.tags, unsigned.content]));
  const ev = { ...unsigned, id, sig: hex(schnorr.sign(fromHex(id), key.secret)) };
  return `Nostr ${btoa(JSON.stringify(ev)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

type Wire = { from: string; url: string; method: string; body: any; auth: string | null };
type Hop = { url: string; method: string; claims: Record<string, any>; body: any };

/** Two doors and the wire between them. `trust: false` is a door that takes no other door's word. */
function world(opts: { trust?: boolean; crossDoor?: boolean } = {}) {
  const owner = nostrKey();
  const wire: Wire[] = [];
  const hops: Hop[] = [];
  const envs: Record<string, any> = {};
  const between = (from: string) => ({
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const text = await req.clone().text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {}
      wire.push({ from, url: req.url, method: req.method, body, auth: req.headers.get("authorization") });
      const target = envs[new URL(req.url).origin];
      if (!target) return new Response("no such door", { status: 502 });
      return worker.fetch(req, target as never);
    },
  });
  envs[CLOUD] = { ...env, ...(opts.crossDoor === false ? {} : { CROSS_DOOR: "on" }), DOOR_FETCH: between(CLOUD) };
  envs[DOOR] = {
    ...env,
    DB: env.DB_DOOR,
    ISSUER: DOOR,
    APP_ORIGIN: DOOR,
    VAULT_ORIGIN: "https://ada-parachute-vault.example",
    VAULT_PUBLIC_ORIGIN: DOOR,
    BOUND_ORIGINS: "",
    ENVIRONMENT: "production",
    BILLING_MODE: "open_beta",
    OWNER_PUBKEY: owner.pubkey,
    OWNER_PLAN: "power",
    ...(opts.trust === false ? {} : { TRUSTED_ISSUERS: CLOUD }),
    DOOR_FETCH: between(DOOR),
    VAULT_SERVICE: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const text = await req.clone().text();
        const auth = req.headers.get("authorization") ?? "";
        const body = text ? JSON.parse(text) : null;
        hops.push({ url: req.url, method: req.method, claims: auth.startsWith("Bearer ") ? decodeJwtPayload(auth.slice(7)) : {}, body });
        if (new URL(req.url).pathname.endsWith("/mcp")) return Response.json({ jsonrpc: "2.0", id: body?.id ?? 1, result: { content: [{ type: "text", text: JSON.stringify({ id: "r1" }) }] } });
        if (new URL(req.url).pathname.endsWith("/api/records")) return Response.json([{ id: "r1", content: "Episode 4 notes (made up)" }]);
        return Response.json({ ok: true });
      },
    },
  };
  const call = async (origin: string, path: string, init: { method?: string; auth?: string; body?: unknown; raw?: string; ip?: string } = {}) => {
    const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    const res = await worker.fetch(
      new Request(`${origin}${path}`, {
        method: init.method ?? (body === undefined ? "GET" : "POST"),
        headers: {
          ...(init.auth ? { authorization: init.auth } : {}),
          ...(body !== undefined ? { "content-type": "application/json", accept: "application/json, text/event-stream" } : {}),
          ...(init.ip ? { "cf-connecting-ip": init.ip } : {}),
        },
        body,
      }),
      envs[origin] as never,
    );
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  const door = (path: string, init?: Parameters<typeof call>[2]) => call(DOOR, path, init);
  const cloud = (path: string, init?: Parameters<typeof call>[2]) => call(CLOUD, path, init);
  /** The door's owner signs in with their key: a 10-minute account token. */
  const ownerAuth = async (key: Key = owner) => {
    const r = await door("/account/token", { method: "POST", auth: await nip98(key, `${DOOR}/account/token`, "POST") });
    expect(r.status, r.text).toBe(200);
    return `Bearer ${r.json.token}`;
  };
  const tool = async (bearer: string, name: string, args: Record<string, unknown>) => {
    const r = await cloud("/account/mcp", { auth: bearer, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
    if (r.status !== 200) return { ok: false as const, status: r.status, message: r.text, data: null as any };
    if (r.json.result?.isError) return { ok: false as const, status: 200, message: String(r.json.result.structuredContent?.message), data: r.json.result.structuredContent };
    return { ok: true as const, value: JSON.parse(r.json.result.content[0].text) };
  };
  return { owner, wire, hops, envs, door, cloud, ownerAuth, tool, cloudDeps: () => depsForEnv(envs[CLOUD]), doorDeps: () => depsForEnv(envs[DOOR]) };
}
type World = ReturnType<typeof world>;

let seq = 0;
const uniq = (p: string) => `${p}${Date.now().toString(36)}${seq++}`;

/** A made-up person with a Parachute Cloud account: their own account token, and an AI connected to all their vaults. */
async function cloudPerson(name: string) {
  const email = `${uniq(name)}@example.com`;
  const { id } = await seedUser(email);
  const sign = (scopes: string[], clientId: string) =>
    signAccessToken(env.DB, { sub: id, scopes, audience: "account", clientId, issuer: ISSUER, vaultScope: [], ttlSeconds: 600, emailVerified: true });
  return {
    id,
    email,
    auth: `Bearer ${(await sign([`account:${id}:admin`], ACCOUNT_TOKEN_CLIENT_ID)).token}`,
    ai: `Bearer ${(await sign([`account:${id}:vaults:*:write`], "an-ai-app")).token}`,
    aiReadOnly: `Bearer ${(await sign([`account:${id}:vaults:*:read`], "an-ai-app")).token}`,
    aiNamed: async (vault: string) => `Bearer ${(await sign([`account:${id}:vaults:${vault}:write`], "an-ai-app")).token}`,
  };
}

/** Ada's door with a vault on it. */
async function doorWithVault(w: World) {
  const auth = await w.ownerAuth();
  const v = uniq("podcast");
  const made = await w.door("/account/vaults", { auth, body: { name: v } });
  expect(made.status, made.text).toBe(201);
  return { auth, v };
}

/** Ada invites `email`; the person accepts from their Cloud account. */
async function share(w: World, ada: { auth: string; v: string }, who: { email: string; auth: string }, can: "read" | "write" = "write", name = "Bo") {
  const made = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: who.email, name, can, from: "Ada" } });
  expect(made.status, made.text).toBe(201);
  const mine = (await w.cloud("/account/invites", { auth: who.auth })).json.invites as any[];
  const row = mine.find((i) => i.vault === ada.v);
  expect(row, JSON.stringify(mine)).toBeTruthy();
  const ok = await w.cloud("/account/invites/accept", { auth: who.auth, body: { id: row.id } });
  expect(ok.status, ok.text).toBe(200);
  return { invite: made.json, accepted: ok.json, ref: `${ada.v}@${new URL(DOOR).host}` };
}

beforeEach(() => clearDoorJwksCache());

describe("the gate on a single-owner door", { timeout: 60_000 }, () => {
  test("a sign-in link is never minted there, and a proven one makes no account", async () => {
    const w = world();
    await w.ownerAuth();
    const before = (await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM magic_links").first<number>("n")) ?? 0;
    const asked = await w.door("/auth/magic", { body: { email: "stranger@example.com" } });
    expect(asked.status).toBeLessThan(500);
    expect(await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM magic_links").first<number>("n")).toBe(before);
    // The second lock: a link row from before the gate (or any other path) still makes nobody.
    const { createMagicLink } = await import("../src/magic-links.ts");
    const { rawToken, code } = await createMagicLink(env.DB_DOOR, "stranger@example.com", null, new Date(), "/", null);
    await w.door(`/auth/verify?token=${encodeURIComponent(rawToken)}`);
    await w.door("/auth/code", { body: { email: "stranger@example.com", code } });
    expect(await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n")).toBe(1);
  });

  test("a guest holds nothing: no vault, no key, no account door; only what they were invited to", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    await share(w, ada, bo);
    const guest = await env.DB_DOOR.prepare("SELECT id, email, vault_limit_override AS lim FROM users WHERE email = ?").bind(bo.email).first<{ id: string; email: string; lim: number }>();
    expect(guest?.lim).toBe(0);
    // Even holding their own account token on the door (a keyed guest gets one), the owner's routes refuse them.
    const s = await signAccessToken(env.DB_DOOR, { sub: guest!.id, scopes: [`account:${guest!.id}:admin`], audience: "account", clientId: ACCOUNT_TOKEN_CLIENT_ID, issuer: DOOR, vaultScope: [], ttlSeconds: 600, emailVerified: true });
    const g = `Bearer ${s.token}`;
    for (const [path, body] of [
      ["/account/vaults", { name: uniq("mine") }],
      ["/account/keys", { name: "k", vault: ada.v, can: "read" }],
      [`/account/vaults/${ada.v}/invites`, { email: "cy@example.com", name: "Cy" }],
      [`/account/vaults/${ada.v}/token`, {}],
      ["/account/session-link", {}],
    ] as const) {
      const r = await w.door(path, { auth: g, body });
      expect([403, 404], `${path} → ${r.status} ${r.text}`).toContain(r.status);
      expect(r.status === 403 ? r.json.error : "x", path).not.toBe(undefined);
    }
    expect((await w.door("/account/vaults", { auth: g })).json.error).toBe("guest_account");
    const mcpToken = await signAccessToken(env.DB_DOOR, { sub: guest!.id, scopes: [`account:${guest!.id}:vaults:*:write`], audience: "account", clientId: "an-ai-app", issuer: DOOR, vaultScope: [], ttlSeconds: 600, emailVerified: true });
    expect((await w.door("/account/mcp", { auth: `Bearer ${mcpToken.token}`, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status).toBe(403);
    // What a guest may use: their shared list, and their own member token.
    expect((await w.door("/account/shared", { auth: g })).json.vaults.map((x: any) => x.name)).toEqual([ada.v]);
    expect((await w.door("/account/member-token", { auth: g, body: { vault: ada.v } })).status).toBe(200);
    // The owner is untouched by the gate.
    expect((await w.door("/account/vaults", { auth: ada.auth })).status).toBe(200);
  });
});

describe("a vault on a personal door, shared with a Parachute Cloud account", { timeout: 60_000 }, () => {
  test("invite an address; it reaches the Cloud account; accepted; listed; the AI reads and writes as the member; End refuses the next call", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const cy = await cloudPerson("cy");

    const made = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: bo.email, name: "Bo", can: "write", from: "Ada" } });
    expect(made.status, made.text).toBe(201);
    expect(made.json).toMatchObject({ sent: false, passed_to: [CLOUD] });
    expect(made.json.link).toMatch(new RegExp(`^${DOOR}/account/invite#`));
    expect(made.json.code).toMatch(/^\d{6}$/);
    // The notice carries a hash of the address, never the address.
    const notice = w.wire.find((x) => x.url === `${CLOUD}/account/door-invites`)!;
    expect(JSON.stringify(notice.body)).not.toContain(bo.email);
    expect(JSON.stringify(decodeJwtPayload(notice.body.notice))).not.toContain(bo.email);

    // It shows to Bo, with where it lives; not to Cy.
    const mine = (await w.cloud("/account/invites", { auth: bo.auth })).json.invites;
    expect(mine).toEqual([expect.objectContaining({ vault: ada.v, from: "Ada", name: "Bo", can: "write", door: DOOR })]);
    expect((await w.cloud("/account/invites", { auth: cy.auth })).json.invites).toEqual([]);
    // Cy can't accept Bo's invite by its id.
    expect((await w.cloud("/account/invites/accept", { auth: cy.auth, body: { id: mine[0].id } })).status).toBe(404);
    // An app holding Bo's account scope can't accept for him.
    const app = await signAccessToken(env.DB, { sub: bo.id, scopes: [`account:${bo.id}:admin`], audience: "account", clientId: "an-ai-app", issuer: ISSUER, vaultScope: [], ttlSeconds: 600, emailVerified: true });
    expect((await w.cloud("/account/invites/accept", { auth: `Bearer ${app.token}`, body: { id: mine[0].id } })).status).toBe(403);

    const ok = await w.cloud("/account/invites/accept", { auth: bo.auth, body: { id: mine[0].id } });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json).toMatchObject({ vault: ada.v, name: "Bo", can: "write", door: DOOR });
    // What crossed: a statement for that door alone, and nothing of Bo's own credentials.
    const sent = w.wire.find((x) => x.url === `${DOOR}/account/invites/accept`)!;
    expect(sent.auth).toBeNull();
    expect(decodeJwtPayload(sent.body.statement)).toMatchObject({ iss: CLOUD, aud: DOOR, sub: bo.id, email: bo.email, email_verified: true });
    expect(decodeJwtPayload(sent.body.statement).scope).toBeUndefined();

    // Ada's list: Bo, a person, by the name she gave.
    const people = (await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people;
    expect(people).toEqual([expect.objectContaining({ name: "Bo", email: bo.email, can: "write" })]);
    const guestId = people[0].id as string;

    // Bo's lists on Cloud.
    const ref = `${ada.v}@${new URL(DOOR).host}`;
    expect((await w.cloud("/account/shared", { auth: bo.auth })).json.vaults).toEqual([expect.objectContaining({ name: ada.v, vault: ref, door: DOOR, level: "write", from: "Ada", you_are: "Bo" })]);
    const listed = await w.tool(bo.ai, "list-vaults", {});
    expect(listed.ok && listed.value.shared).toEqual([expect.objectContaining({ vault: ref, door: DOOR, level: "write" })]);

    // Bo's AI reads it: the door's vault sees a token of the member's own, for that vault only, never admin.
    w.hops.length = 0;
    const read = await w.tool(bo.ai, "query-records", { vault: ref, search: "episode" });
    expect(read.ok && read.value, JSON.stringify(read)).toMatchObject({ vaults_queried: [ref], results: [{ vault: ref, records: [{ id: "r1" }] }] });
    expect(w.hops).toHaveLength(1);
    expect(w.hops[0]!.claims).toMatchObject({ iss: DOOR, sub: guestId, aud: `vault.${ada.v}`, client_id: "parachute-member", scope: `vault:${ada.v}:read vault:${ada.v}:write`, vault_scope: [ada.v] });
    expect(w.hops[0]!.claims.exp - w.hops[0]!.claims.iat).toBe(60);
    // and writes it, as the member
    const wrote = await w.cloud("/account/mcp", { auth: bo.ai, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create-record", arguments: { vault: ref, content: "Guest idea (made up)" } } } });
    expect(wrote.json.result.isError).toBeFalsy();
    const writeHop = w.hops.at(-1)!;
    expect(new URL(writeHop.url).pathname).toBe(`/vault/${ada.v}/mcp`);
    expect(writeHop.claims.sub).toBe(guestId);
    expect(writeHop.body.params).toEqual({ name: "create-record", arguments: { content: "Guest idea (made up)" } });
    // The names read says who that is.
    const token = (await w.door("/account/member-token", { body: { vault: ada.v, statement: await signSignInStatement(env.DB, w.cloudDeps(), { id: bo.id, email: bo.email, emailVerified: true }, DOOR) } })).json.token;
    expect((await w.door(`/account/vaults/${ada.v}/names?by=${guestId}`, { auth: `Bearer ${token}` })).json.names[guestId]).toEqual({ name: "Bo", you: true });
    // The fan-out with no vault named stays among Bo's own vaults.
    w.hops.length = 0;
    await w.tool(bo.ai, "query-records", { search: "episode" });
    expect(w.hops).toHaveLength(0);

    // Ada ends it: the vault is told, and Bo's next call is refused.
    const ended = await w.door(`/account/vaults/${ada.v}/people/${guestId}`, { method: "DELETE", auth: ada.auth });
    expect(ended.json).toMatchObject({ ended: true });
    expect(w.hops.some((h) => h.url.endsWith("/api/internal/member-cut") && h.body.subject === guestId && h.body.barred === true)).toBe(true);
    w.hops.length = 0;
    const after = await w.tool(bo.ai, "query-records", { vault: ref });
    expect(after.ok).toBe(false);
    expect(after.data.error_type).toBe("vault_not_covered");
    expect(w.hops).toHaveLength(0);
    expect((await w.cloud("/account/shared", { auth: bo.auth })).json.vaults).toEqual([]);
    expect((await w.tool(bo.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
  });

  test("read only is read only; a narrowed connection never reaches it; a read connection can't write", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const cy = await cloudPerson("cy");
    const { ref } = await share(w, ada, cy, "read", "Cy");
    w.hops.length = 0;
    expect((await w.tool(cy.ai, "query-records", { vault: ref })).ok).toBe(true);
    expect(w.hops[0]!.claims.scope).toBe(`vault:${ada.v}:read`);
    const refused = await w.tool(cy.ai, "create-record", { vault: ref, content: "x" });
    expect(refused.ok).toBe(false);
    expect(refused.data.error_type).toBe("vault_read_only");
    expect(w.hops).toHaveLength(1);

    const r2 = (await share(w, ada, bo, "write", "Bo")).ref;
    await seedVault(uniq("own"), bo.id);
    w.hops.length = 0;
    const named = await bo.aiNamed("own");
    expect((await w.tool(named, "query-records", { vault: r2 })).ok).toBe(false);
    expect(((await w.tool(named, "list-vaults", {})) as any).value.shared).toBeUndefined();
    const ro = await w.tool(bo.aiReadOnly, "list-vaults", {});
    expect(ro.ok && ro.value.shared[0].level).toBe("read");
    expect(w.hops).toHaveLength(0);
    // Another account naming Bo's shared vault reaches nothing.
    expect((await w.tool(cy.ai, "query-records", { vault: `${ada.v}x@${new URL(DOOR).host}` })).ok).toBe(false);
  });

  test("leave from the Cloud account ends the membership at the door", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const { ref } = await share(w, ada, bo);
    const left = await w.cloud(`/account/shared/${encodeURIComponent(ref)}`, { method: "DELETE", auth: bo.auth });
    expect(left.json).toMatchObject({ left: true, told_door: true });
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toEqual([]);
    expect((await w.tool(bo.ai, "query-records", { vault: ref })).ok).toBe(false);
  });

  test("with cross-door off, Cloud takes no notice, lists nothing from other doors and forwards nothing", async () => {
    const w = world({ crossDoor: false });
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const made = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: bo.email, name: "Bo" } });
    expect(made.json.passed_to).toEqual([]);
    expect((await w.cloud("/account/door-invites", { body: { notice: "x" } })).status).toBe(404);
    expect((await w.cloud("/account/member-token", { body: {} })).status).toBe(404);
    expect((await w.cloud("/account/invites", { auth: bo.auth })).json.invites).toEqual([]);
    expect((await w.tool(bo.ai, "query-records", { vault: `${ada.v}@${new URL(DOOR).host}` })).ok).toBe(false);
  });
});

describe("a door's statement", { timeout: 60_000 }, () => {
  /** An open invite to Bo at Ada's door, and a way to present any statement to it. */
  async function setup(opts: Parameters<typeof world>[0] = {}) {
    const w = world(opts);
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const made = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: bo.email, name: "Bo" } });
    const who = { id: bo.id, email: bo.email, emailVerified: true };
    const present = (statement: string) => w.door("/account/invites/accept", { body: { id: made.json.id, statement } });
    return { w, ada, bo, who, present, inviteId: made.json.id as string };
  }
  const members = async (v: string) => (await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM vault_members WHERE vault_name = ? AND ended_at IS NULL").bind(v).first<number>("n")) ?? 0;

  test("made for another door, it is refused here", async () => {
    const { w, ada, who, present } = await setup();
    const r = await present(await signSignInStatement(env.DB, w.cloudDeps(), who, OTHER_DOOR));
    expect(r.status).toBe(401);
    expect(await members(ada.v)).toBe(0);
  });

  test("it is spent once", async () => {
    const { w, ada, who, present } = await setup();
    const st = await signSignInStatement(env.DB, w.cloudDeps(), who, DOOR);
    expect((await present(st)).status).toBe(200);
    expect((await w.door("/account/member-token", { body: { vault: ada.v, statement: st } })).status).toBe(401);
    expect((await present(st)).status).toBe(401);
  });

  test("an old one is refused", async () => {
    const { w, ada, who, present } = await setup();
    const old = { ...w.cloudDeps(), now: () => new Date(Date.now() - 10 * 60 * 1000) };
    expect((await present(await signSignInStatement(env.DB, old, who, DOOR))).status).toBe(401);
    expect(await members(ada.v)).toBe(0);
  });

  test("a door that trusts nobody takes none", async () => {
    const { w, ada, who, present } = await setup({ trust: false });
    expect((await present(await signSignInStatement(env.DB, w.cloudDeps(), who, DOOR))).status).toBe(401);
    expect(await members(ada.v)).toBe(0);
  });

  test("a signer the door doesn't trust is refused, even with a key that signer really publishes", async () => {
    const t = await setup();
    t.w.envs[OTHER_DOOR] = { ...t.w.envs[CLOUD], ISSUER: OTHER_DOOR };
    const other = { ...t.w.cloudDeps(), issuer: OTHER_DOOR };
    expect((await t.present(await signSignInStatement(env.DB, other, t.who, DOOR))).status).toBe(401);
    expect(await members(t.ada.v)).toBe(0);
  });

  test("one of Cloud's access tokens is never a statement, and a statement is never an access token", async () => {
    const { w, ada, bo, who, present } = await setup();
    // Bo's real account token, and a token shaped as closely to a statement as an access token can be.
    expect((await present(bo.auth.slice(7))).status).toBe(401);
    const shaped = await signAccessToken(env.DB, { sub: bo.id, scopes: [], audience: DOOR, clientId: "x", issuer: CLOUD, vaultScope: [], ttlSeconds: 60, emailVerified: true });
    expect((await present(shaped.token)).status).toBe(401);
    expect(await members(ada.v)).toBe(0);
    // The other way: a statement opens nothing on Cloud or on the door.
    const st = await signSignInStatement(env.DB, w.cloudDeps(), who, DOOR);
    expect((await w.cloud("/account/vaults", { auth: `Bearer ${st}` })).status).toBe(401);
    expect((await w.door("/account/vaults", { auth: `Bearer ${st}` })).status).toBe(401);
    expect((await w.door(`/account/vaults/${ada.v}/names`, { auth: `Bearer ${st}` })).status).toBe(401);
  });

  test("it must be the invited address: another Cloud account can't take the invite, and learns nothing of it", async () => {
    const { w, ada, present } = await setup();
    const cy = await cloudPerson("cy");
    const r = await present(await signSignInStatement(env.DB, w.cloudDeps(), { id: cy.id, email: cy.email, emailVerified: true }, DOOR));
    expect(r.status).toBe(404);
    expect(r.json.error).toBe("no_invite");
    expect(await members(ada.v)).toBe(0);
    expect(await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n")).toBe(1);
  });

  test("an unproven address is never stated", async () => {
    const { w, who } = await setup();
    await expect(signSignInStatement(env.DB, w.cloudDeps(), { ...who, emailVerified: false }, DOOR)).rejects.toThrow();
  });

  test("a member token: only for a member in force, only for the vault shared, matched on the account and not the address", async () => {
    const { w, ada, bo, who, present } = await setup();
    const fresh = () => signSignInStatement(env.DB, w.cloudDeps(), who, DOOR);
    // before accepting: nobody here
    expect((await w.door("/account/member-token", { body: { vault: ada.v, statement: await fresh() } })).status).toBe(403);
    expect((await present(await fresh())).status).toBe(200);
    const other = uniq("private");
    await w.door("/account/vaults", { auth: ada.auth, body: { name: other } });
    expect((await w.door("/account/member-token", { body: { vault: other, statement: await fresh() } })).status).toBe(403);
    expect((await w.door("/account/member-token", { body: { vault: "no-such-vault", statement: await fresh() } })).status).toBe(403);
    const ok = await w.door("/account/member-token", { body: { vault: ada.v, statement: await fresh() } });
    expect(ok.json).toMatchObject({ vault: ada.v, level: "write", name: "Bo" });
    // A different Cloud account that later holds the same address is not that member.
    const imposter = await signSignInStatement(env.DB, w.cloudDeps(), { id: crypto.randomUUID(), email: bo.email, emailVerified: true }, DOOR);
    expect((await w.door("/account/member-token", { body: { vault: ada.v, statement: imposter } })).status).toBe(403);
    // nor can it take a new invite to that address as a second account
    const again = await w.door(`/account/vaults/${other}/invites`, { auth: ada.auth, body: { email: bo.email, name: "Bo" } });
    const imposter2 = await signSignInStatement(env.DB, w.cloudDeps(), { id: crypto.randomUUID(), email: bo.email, emailVerified: true }, DOOR);
    expect((await w.door("/account/invites/accept", { body: { id: again.json.id, statement: imposter2 } })).status).toBe(403);
  });
});

describe("a door's invite notice at Cloud", { timeout: 60_000 }, () => {
  test("only a notice the naming door signed is kept; it sends no mail; a door and an address are capped", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const notice = async (signer: ReturnType<World["doorDeps"]>, db: D1Database, n: number, email = bo.email) =>
      signInviteNotice(db, signer, { invite_id: `invite-${n}-${uniq("x")}`, email_hash: await inviteEmailHash(email), vault: ada.v, from: "Ada", name: "Bo", can: "write", expires_at: new Date(Date.now() + 86400000).toISOString() }, CLOUD);
    // Signed by Cloud's own key but naming the door as its signer: refused.
    const forged = await notice({ ...w.cloudDeps(), issuer: DOOR }, env.DB, 0);
    expect((await w.cloud("/account/door-invites", { body: { notice: forged } })).status).toBe(401);
    // A sign-in statement is not a notice.
    const st = await signSignInStatement(env.DB_DOOR, w.doorDeps(), { id: "x", email: bo.email, emailVerified: true }, CLOUD);
    expect((await w.cloud("/account/door-invites", { body: { notice: st } })).status).toBe(401);
    expect((await w.cloud("/account/invites", { auth: bo.auth })).json.invites).toEqual([]);

    const mails = (await env.DB.prepare("SELECT COUNT(*) AS n FROM magic_links").first<number>("n")) ?? 0;
    for (let n = 0; n < 22; n++) expect((await w.cloud("/account/door-invites", { body: { notice: await notice(w.doorDeps(), env.DB_DOOR, n) } })).status).toBe(202);
    expect((await w.cloud("/account/invites", { auth: bo.auth })).json.invites).toHaveLength(20);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM magic_links").first<number>("n")).toBe(mails);
    // the same answer for an address nobody has here
    expect((await w.cloud("/account/door-invites", { body: { notice: await notice(w.doorDeps(), env.DB_DOOR, 99, "nobody@example.com") } })).status).toBe(202);
    for (let n = 0; n < 30; n++) await w.cloud("/account/door-invites", { body: { notice: await notice(w.doorDeps(), env.DB_DOOR, 100 + n, `p${n}@example.com`) } });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM door_invites WHERE door = ?").bind(DOOR).first<number>("n")).toBe(50);
  });
});

describe("a door that can't mail: a link and a code, accepted with a key", { timeout: 60_000 }, () => {
  test("the link shows the invite; the code and a signature let the person in; they sign in with their key", async () => {
    const w = world({ trust: false });
    const ada = await doorWithVault(w);
    const made = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: "dee@example.com", name: "Dee", can: "write", from: "Ada" } });
    expect(made.json).toMatchObject({ sent: false, passed_to: [] });
    const code = (made.json.link as string).split("#")[1]!;
    const look = await w.door("/account/invites/look", { body: { code } });
    expect(look.json).toMatchObject({ vault: ada.v, from: "Ada", name: "Dee", join: "link", with: { doors: [], key: true } });
    expect((await w.door("/account/invites/join", { body: { code } })).status).toBe(409);

    const dee = nostrKey();
    const accept = async (key: Key, body: Record<string, unknown>) => {
      const raw = JSON.stringify(body);
      return w.door("/account/invites/accept", { raw, auth: await nip98(key, `${DOOR}/account/invites/accept`, "POST", raw) });
    };
    // the link alone opens nothing: no signature, then no code, then a wrong code
    expect((await w.door("/account/invites/accept", { body: { code } })).status).toBe(401);
    expect((await accept(dee, { code })).status).toBe(401);
    expect((await accept(dee, { code, pass_code: made.json.code === "000000" ? "000001" : "000000" })).json.error).toBe("bad_code");
    // the owner's own key is not a guest
    expect((await accept(w.owner, { code, pass_code: made.json.code })).status).toBe(409);
    const ok = await accept(dee, { code, pass_code: made.json.code });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json).toMatchObject({ vault: ada.v, name: "Dee", can: "write" });
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toEqual([expect.objectContaining({ name: "Dee", signs_in: "key" })]);

    // Dee signs in with her key, as herself, and gets her own member token; nothing of the owner's.
    const mine = await w.ownerAuth(dee);
    const t = await w.door("/account/member-token", { auth: mine, body: { vault: ada.v } });
    expect(t.json).toMatchObject({ level: "write", name: "Dee" });
    expect(decodeJwtPayload(t.json.token)).toMatchObject({ aud: `vault.${ada.v}`, client_id: "parachute-member" });
    expect((await w.door("/account/vaults", { auth: mine, body: { name: uniq("mine") } })).json.error).toBe("guest_account");
    // A stranger's key still makes nobody.
    const eve = nostrKey();
    expect((await w.door("/account/token", { method: "POST", auth: await nip98(eve, `${DOOR}/account/token`, "POST") })).status).toBe(401);
  });

  test("the invite link opens a page on the door that lets nobody in; on Cloud the path is not this page", async () => {
    const w = world();
    await w.ownerAuth();
    const page = await w.door("/account/invite");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.text).toContain("With your Parachute Cloud account");
    expect(page.text).toContain(new URL(CLOUD).host);
    expect(page.text).not.toContain("innerHTML");
    expect((await w.cloud("/account/invite")).status).toBe(404);
    const closed = world({ trust: false });
    expect((await closed.door("/account/invite")).text).not.toContain("With your Parachute Cloud account");
  });

  test("five wrong codes close the invite", async () => {
    const w = world({ trust: false });
    const ada = await doorWithVault(w);
    const made = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: "dee@example.com", name: "Dee" } });
    const code = (made.json.link as string).split("#")[1]!;
    const eve = nostrKey();
    const wrong = made.json.code === "111111" ? "222222" : "111111";
    const statuses: number[] = [];
    for (let n = 0; n < 5; n++) {
      const raw = JSON.stringify({ code, pass_code: wrong });
      statuses.push((await w.door("/account/invites/accept", { raw, auth: await nip98(eve, `${DOOR}/account/invites/accept`, "POST", raw) })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 404]);
    const raw = JSON.stringify({ code, pass_code: made.json.code });
    expect((await w.door("/account/invites/accept", { raw, auth: await nip98(eve, `${DOOR}/account/invites/accept`, "POST", raw) })).status).toBe(404);
    expect((await w.door("/account/invites/look", { body: { code } })).status).toBe(404);
  });
});
