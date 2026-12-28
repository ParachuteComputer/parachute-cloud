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
import { DRIP_CRON, handleScheduled } from "../src/ops.ts";
import { signAccessToken } from "../src/tokens.ts";
import { ISSUER, decodeJwtPayload, seedSession, seedUser, seedVault } from "./helpers.ts";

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
  const admin = nostrKey();
  const wire: Wire[] = [];
  const hops: Hop[] = [];
  const envs: Record<string, any> = {};
  /** Something on the way that answers instead of the door (a firewall, an outage): set per test. */
  const faults: { on?: (req: Request) => Response | null } = {};
  const between = (from: string) => ({
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const text = await req.clone().text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {}
      wire.push({ from, url: req.url, method: req.method, body, auth: req.headers.get("authorization") });
      const fault = faults.on?.(req);
      if (fault) return fault;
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
    ENVIRONMENT: "test", // the DOOR_FETCH seam is taken only under test (oauth-shared.ts)
    ADMIN_PUBKEYS: admin.pubkey,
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
        // read-attachment answers an image (3 MiB of base64 here): bigger than other forwarded answers may be.
        if (new URL(req.url).pathname.endsWith("/mcp") && body?.params?.name === "read-attachment") {
          return Response.json({ jsonrpc: "2.0", id: body?.id ?? 1, result: { content: [{ type: "image", mimeType: "image/jpeg", data: "A".repeat(3 * 1024 * 1024) }] } });
        }
        if (new URL(req.url).pathname.endsWith("/mcp") && body?.params?.name === "query-records") {
          return Response.json({ jsonrpc: "2.0", id: body?.id ?? 1, result: { content: [{ type: "text", text: JSON.stringify([{ id: "r1", body: "Episode 4 notes (made up)" }]) }] } });
        }
        if (new URL(req.url).pathname.endsWith("/mcp")) return Response.json({ jsonrpc: "2.0", id: body?.id ?? 1, result: { content: [{ type: "text", text: JSON.stringify({ id: "r1" }) }] } });
        if (new URL(req.url).pathname.endsWith("/api/internal/destroy")) return Response.json({ destroyed: true, r2_objects_deleted: 0 });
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
  return { owner, admin, wire, hops, envs, faults, door, cloud, ownerAuth, tool, cloudDeps: () => depsForEnv(envs[CLOUD]), doorDeps: () => depsForEnv(envs[DOOR]) };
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
  /** A sign-in or sign-up form posted as the door's own page posts it (CSRF and origin in order). */
  const askForLink = (w: World, origin: string, path: "/auth/magic" | "/signup", email: string) =>
    worker.fetch(
      new Request(`${origin}${path}`, {
        method: "POST",
        body: new URLSearchParams({ __csrf: "test-csrf-token", email, ...(path === "/signup" ? { password: "a-long-enough-password-1" } : {}) }),
        headers: { "content-type": "application/x-www-form-urlencoded", origin, "cf-connecting-ip": "203.0.113.70", cookie: "parachute_id_csrf=test-csrf-token" },
      }),
      w.envs[origin] as never,
    );
  const links = async (db: D1Database) => (await db.prepare("SELECT COUNT(*) AS n FROM magic_links").first<number>("n")) ?? 0;

  test("a sign-in link is never minted there, for a stranger or by sign-up; on Cloud the same form mints one", async () => {
    const w = world();
    await w.ownerAuth();
    for (const path of ["/auth/magic", "/signup"] as const) expect((await askForLink(w, DOOR, path, "stranger@example.com")).status).toBe(200);
    expect(await links(env.DB_DOOR)).toBe(0);
    // The same request, well formed, on Cloud: one link. So the zero above is the gate, not a refused form.
    expect((await askForLink(w, CLOUD, "/auth/magic", "stranger@example.com")).status).toBe(200);
    expect(await links(env.DB)).toBe(1);
  });

  test("a proven link or code makes no account there (the second lock)", async () => {
    const w = world();
    await w.ownerAuth();
    const { createMagicLink } = await import("../src/magic-links.ts");
    const byLink = await createMagicLink(env.DB_DOOR, "stranger@example.com", null, new Date(), "/", null);
    await w.door(`/auth/verify?token=${encodeURIComponent(byLink.rawToken)}`);
    const byCode = await createMagicLink(env.DB_DOOR, "other@example.com", null, new Date(), "/", null);
    await worker.fetch(
      new Request(`${DOOR}/auth/code`, {
        method: "POST",
        body: new URLSearchParams({ __csrf: "test-csrf-token", email: "other@example.com", code: byCode.code }),
        headers: { "content-type": "application/x-www-form-urlencoded", origin: DOOR, cookie: "parachute_id_csrf=test-csrf-token" },
      }),
      w.envs[DOOR] as never,
    );
    // both rows were really spent, and nobody was made
    expect(await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM magic_links WHERE consumed_at IS NOT NULL").first<number>("n")).toBe(2);
    expect(await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n")).toBe(1);
    expect(await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM sessions").first<number>("n")).toBe(0);
  });

  test("a guest holds nothing: every owner route says guest_account; only their own few routes answer", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    await share(w, ada, bo);
    const guest = await env.DB_DOOR.prepare("SELECT id, email, vault_limit_override AS lim FROM users WHERE email = ?").bind(bo.email).first<{ id: string; email: string; lim: number }>();
    expect(guest?.lim).toBe(0);
    // Even holding their own account token on the door (a keyed guest gets one), the owner's routes refuse them.
    const s = await signAccessToken(env.DB_DOOR, { sub: guest!.id, scopes: [`account:${guest!.id}:admin`], audience: "account", clientId: ACCOUNT_TOKEN_CLIENT_ID, issuer: DOOR, vaultScope: [], ttlSeconds: 600, emailVerified: true });
    const g = `Bearer ${s.token}`;
    for (const [method, path, body] of [
      ["GET", "/account/vaults", undefined],
      ["POST", "/account/vaults", { name: uniq("mine") }],
      ["POST", "/account/keys", { name: "k", vault: ada.v, can: "read" }],
      ["GET", "/account/keys", undefined],
      ["POST", `/account/vaults/${ada.v}/token`, {}],
      ["POST", "/account/session-link", {}],
      ["GET", "/account/pubkeys", undefined],
      ["GET", "/account/summary", undefined],
    ] as const) {
      const r = await w.door(path, { method, auth: g, ...(body ? { body } : {}) });
      expect(`${path} ${r.status} ${r.json?.error}`).toBe(`${path} 403 guest_account`);
    }
    // inviting is the owner's (their token is not the owner's own Parachute's, and they own no vault)
    expect((await w.door(`/account/vaults/${ada.v}/invites`, { auth: g, body: { email: "cy@example.com", name: "Cy" } })).status).toBe(403);
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: g })).status).toBe(403);
    const mcpToken = await signAccessToken(env.DB_DOOR, { sub: guest!.id, scopes: [`account:${guest!.id}:vaults:*:write`], audience: "account", clientId: "an-ai-app", issuer: DOOR, vaultScope: [], ttlSeconds: 600, emailVerified: true });
    expect((await w.door("/account/mcp", { auth: `Bearer ${mcpToken.token}`, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status).toBe(403);
    // A browser session, if a guest ever had one, opens nothing (none is ever made for one).
    const { createSession, SESSION_COOKIE } = await import("../src/sessions.ts");
    const session = await createSession(env.DB_DOOR, guest!.id, new Date());
    const console_ = await worker.fetch(new Request(`${DOOR}/console`, { headers: { cookie: `${SESSION_COOKIE}=${session.id}` }, redirect: "manual" }), w.envs[DOOR] as never);
    expect(console_.status).toBe(302);
    // The consent page too. Parachute's own web app (a client whose return is the door's own /oauth/callback) is what
    // a member's session would be given a token through (vault-members.ts): a guest's session gets no code there.
    const back = `${DOOR}/oauth/callback`;
    const reg = await w.door("/oauth/register", { body: { client_name: "Parachute", redirect_uris: [back], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] } });
    const q = new URLSearchParams({ client_id: reg.json.client_id, redirect_uri: back, response_type: "code", scope: `vault:${ada.v}:read`, state: "s", code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    const authorize = await worker.fetch(new Request(`${DOOR}/oauth/authorize?${q}`, { headers: { cookie: `${SESSION_COOKIE}=${session.id}` }, redirect: "manual" }), w.envs[DOOR] as never);
    const authorizePage = await authorize.text();
    expect(`${authorize.headers.get("location") ?? ""}${authorizePage}`).not.toContain("code=");
    expect(authorizePage).not.toMatch(/name="__action"\s+value="consent"/);
    // What a guest may use: their shared list, and their own member token; an app holding their scope gets neither.
    expect((await w.door("/account/shared", { auth: g })).json.vaults.map((x: any) => x.name)).toEqual([ada.v]);
    expect((await w.door("/account/member-token", { auth: g, body: { vault: ada.v } })).status).toBe(200);
    const app = await signAccessToken(env.DB_DOOR, { sub: guest!.id, scopes: [`account:${guest!.id}:admin`], audience: "account", clientId: "an-ai-app", issuer: DOOR, vaultScope: [], ttlSeconds: 600, emailVerified: true });
    expect((await w.door("/account/member-token", { auth: `Bearer ${app.token}`, body: { vault: ada.v } })).status).toBe(403);
  });

  test("the owner and an admin key are untouched by the gate, and the owner keeps the door after OWNER_PUBKEY changes", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    await share(w, ada, await cloudPerson("bo"));
    expect((await w.door("/account/vaults", { auth: ada.auth })).status).toBe(200);
    expect((await w.door("/account/session-link", { auth: ada.auth, body: {} })).status).toBe(200);
    const admin = await w.ownerAuth(w.admin);
    expect((await w.door("/account/vaults", { auth: admin })).status).toBe(200);
    expect((await w.door("/account/keys", { auth: admin, body: { name: "uni-k", vault: ada.v, can: "read" } })).status).toBe(201);
    // The profile's OWNER_PUBKEY was changed before the new key was linked: the owner still signs in with the key
    // that is linked, and is still the owner (so they can link the new one). The guest is still a guest.
    w.envs[DOOR] = { ...w.envs[DOOR], OWNER_PUBKEY: nostrKey().pubkey, ADMIN_PUBKEYS: "" };
    const after = await w.ownerAuth(w.owner);
    expect((await w.door("/account/vaults", { auth: after })).status).toBe(200);
    expect((await w.door("/account/pubkeys", { auth: after })).status).toBe(200);
    const guest = await env.DB_DOOR.prepare("SELECT user_id AS id FROM door_guests").first<string>("id");
    const s = await signAccessToken(env.DB_DOOR, { sub: guest!, scopes: [`account:${guest}:admin`], audience: "account", clientId: ACCOUNT_TOKEN_CLIENT_ID, issuer: DOOR, vaultScope: [], ttlSeconds: 600, emailVerified: true });
    expect((await w.door("/account/vaults", { auth: `Bearer ${s.token}` })).json.error).toBe("guest_account");
  });

  test("once OWNER_PUBKEY is linked to an account, an older account is not the owner too", async () => {
    // A door whose first account isn't the owner's (an instance that had an account before it was given an owner).
    const w = world({ trust: false });
    const { createUser } = await import("../src/users.ts");
    const older = await createUser(env.DB_DOOR, "older@example.com", "", new Date(Date.now() - 86_400_000), { emailVerified: true });
    const owner = await createUser(env.DB_DOOR, "owner@example.com", "", new Date(), { emailVerified: true });
    await env.DB_DOOR.prepare("INSERT INTO user_pubkeys (pubkey, user_id, label, created_at) VALUES (?, ?, 'owner', ?)").bind(w.owner.pubkey, owner.id, new Date().toISOString()).run();
    const bearer = async (id: string) => `Bearer ${(await signAccessToken(env.DB_DOOR, { sub: id, scopes: [`account:${id}:admin`], audience: "account", clientId: ACCOUNT_TOKEN_CLIENT_ID, issuer: DOOR, vaultScope: [], ttlSeconds: 600, emailVerified: true })).token}`;
    expect((await w.door("/account/vaults", { auth: await bearer(owner.id) })).status).toBe(200);
    expect((await w.door("/account/vaults", { auth: await bearer(older.id) })).json.error).toBe("guest_account");
  });

  test("a guest is never the owner, even if OWNER_PUBKEY is set to the guest's own key; and once it names an account, only that one is", async () => {
    const w = world({ trust: false });
    const ada = await doorWithVault(w);
    const made = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: "dee@example.com", name: "Dee" } });
    const dee = nostrKey();
    const raw = JSON.stringify({ code: (made.json.link as string).split("#")[1], pass_code: made.json.code });
    const ok = await w.door("/account/invites/accept", { raw, auth: await nip98(dee, `${DOOR}/account/invites/accept`, "POST", raw) });
    expect(ok.status, ok.text).toBe(200);
    // the profile is (mistakenly, or by someone who got at it) pointed at Dee's key
    w.envs[DOOR] = { ...w.envs[DOOR], OWNER_PUBKEY: dee.pubkey, ADMIN_PUBKEYS: "" };
    const deeAuth = await w.ownerAuth(dee);
    expect((await w.door("/account/vaults", { auth: deeAuth })).json.error).toBe("guest_account");
    expect((await w.door("/account/session-link", { auth: deeAuth, body: {} })).status).toBe(403);
    // and Ada, whose key that setting no longer names while it names Dee's account, is not let through by the
    // first-account rule: it holds only while OWNER_PUBKEY names nobody
    const adaStill = await w.ownerAuth(w.owner);
    expect((await w.door("/account/vaults", { auth: adaStill })).json.error).toBe("guest_account");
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
    expect((await w.cloud("/account/shared", { auth: bo.auth })).json.vaults).toEqual([expect.objectContaining({ name: ada.v, vault: ref, door: DOOR, level: "write", ai: "read", from: "Ada", you_are: "Bo" })]);
    // Bo may write there; his AI starts at read (Aaron, 11-30), and the list says where he allows more.
    const listed = await w.tool(bo.ai, "list-vaults", {});
    expect(listed.ok && listed.value.shared).toEqual([expect.objectContaining({ vault: ref, door: DOOR, level: "read" })]);
    expect(listed.ok && listed.value.shared[0].to_write).toContain("/account/door-share?vault=");

    // Bo's AI reads it: the door's vault sees a token of the member's own, for that vault only, never admin.
    w.hops.length = 0;
    const read = await w.tool(bo.ai, "query-records", { vault: ref, search: "episode" });
    expect(read.ok && read.value, JSON.stringify(read)).toMatchObject({ vaults_queried: [ref], results: [{ vault: ref, records: [{ id: "r1" }] }] });
    expect(w.hops).toHaveLength(1);
    expect(w.hops[0]!.claims).toMatchObject({ iss: DOOR, sub: guestId, aud: `vault.${ada.v}`, client_id: "parachute-member", scope: `vault:${ada.v}:read vault:${ada.v}:write`, vault_scope: [ada.v] });
    expect(w.hops[0]!.claims.exp - w.hops[0]!.claims.iat).toBe(60);
    // A write is refused until Bo allows it for this vault: nothing is sent to the door, and the refusal says where.
    w.hops.length = 0;
    const wireBefore = w.wire.length;
    const early = await w.tool(bo.ai, "create-record", { vault: ref, content: "Guest idea (made up)" });
    expect(early.ok).toBe(false);
    expect(early.data).toMatchObject({ error_type: "vault_read_only" });
    expect(early.data.allow_at).toContain(`/account/door-share?vault=${encodeURIComponent(ref)}`);
    expect(early.message).toContain("starts at read");
    expect(early.message).toContain("Only the person can allow writing");
    expect(early.message).toContain("do not open it yourself");
    expect(w.hops).toHaveLength(0);
    expect(w.wire.length).toBe(wireBefore);
    // Only the person allows it: not the AI's own connection, not an app holding his account scope.
    const allow = (auth: string, ai = "write") => w.cloud(`/account/shared/${encodeURIComponent(ref)}`, { method: "PUT", auth, body: { ai } });
    expect((await allow(bo.ai)).status).toBe(403);
    expect((await allow(`Bearer ${app.token}`)).status).toBe(403);
    expect((await allow(cy.auth)).status).toBe(404);
    expect((await w.tool(bo.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
    expect((await allow(bo.auth)).json).toMatchObject({ vault: ref, level: "write", ai: "write" });
    expect(((await w.tool(bo.ai, "list-vaults", {})) as any).value.shared[0]).toMatchObject({ level: "write" });
    // a connection Bo gave read to all his vaults stays at read there
    expect(((await w.tool(bo.aiReadOnly, "list-vaults", {})) as any).value.shared[0].level).toBe("read");
    expect((await w.tool(bo.aiReadOnly, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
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
    const readOnly = await w.tool(cy.ai, "create-record", { vault: ref, content: "x" });
    expect(readOnly.ok).toBe(false);
    expect(readOnly.data.error_type).toBe("vault_read_only");
    expect(readOnly.data.allow_at).toBeUndefined(); // Cy can only read: there is nothing for her to allow
    const cant = await w.cloud(`/account/shared/${encodeURIComponent(ref)}`, { method: "PUT", auth: cy.auth, body: { ai: "write" } });
    expect(cant.status).toBe(403);
    expect(cant.json.error).toBe("read_only");
    expect((await w.tool(cy.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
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
    // An account the vault was never shared with, naming the very same vault, reaches nothing and sends nothing.
    const eve = await cloudPerson("eve");
    w.hops.length = 0;
    const wireBefore = w.wire.length;
    const refused = await w.tool(eve.ai, "query-records", { vault: r2 });
    expect(refused.ok).toBe(false);
    expect(refused.data.error_type).toBe("vault_not_covered");
    expect((await w.tool(eve.ai, "create-record", { vault: r2, content: "x" })).ok).toBe(false);
    expect(w.hops).toHaveLength(0);
    expect(w.wire.length).toBe(wireBefore);
  });

  test("the rest of a vault's tools reach it the same way (T-573): a read at read as the member; a change only once allowed", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const { ref } = await share(w, ada, bo, "write", "Bo");
    const raw = (name: string, args: Record<string, unknown>) =>
      w.cloud("/account/mcp", { auth: bo.ai, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { vault: ref, ...args } } } });
    // A read: sent to that door's vault with the member's own token (the door mints it at the member's level, as for
    // query-records; this door's own lock is the check before the hop), the arguments less `vault`.
    w.hops.length = 0;
    const read = await raw("list-types", { name: "episode" });
    expect(read.json.result.isError, read.text).toBeFalsy();
    expect(w.hops).toHaveLength(1);
    expect(new URL(w.hops[0]!.url).pathname).toBe(`/vault/${ada.v}/mcp`);
    expect(w.hops[0]!.claims).toMatchObject({ iss: DOOR, client_id: "parachute-member", vault_scope: [ada.v] });
    expect(w.hops[0]!.body.params).toEqual({ name: "list-types", arguments: { name: "episode" } });
    // An image the size a vault gives (3 MiB as base64) comes back whole.
    const image = await raw("read-attachment", { attachment_id: "att-1" });
    expect(image.json.result.content[0].data.length).toBe(3 * 1024 * 1024);
    // A change while Bo's AI may only read there: refused here, nothing sent, and the refusal says where he allows it.
    w.hops.length = 0;
    const wireBefore = w.wire.length;
    // The member's token there carries the member's level, so a read takes only the parameters it lists.
    const odd = await w.tool(bo.ai, "doctor", { vault: ref, deep: true, fix: true });
    expect(odd.data).toMatchObject({ error_type: "unknown_parameter", field: "fix" });
    // An upload in any other spelling of its action is an upload: refused while the AI may only read there.
    const sneaky = await w.tool(bo.ai, "attachment-url", { vault: ref, action: ["upload"], record: "r1", filename: "a.txt", size_bytes: 1 });
    expect(sneaky.data).toMatchObject({ error_type: "vault_read_only" });
    const early = await w.tool(bo.ai, "manage-types", { vault: ref, tag: "episode", kind: "type" });
    expect(early.data).toMatchObject({ error_type: "vault_read_only" });
    expect(early.data.allow_at).toContain("/account/door-share?vault=");
    expect((await w.tool(bo.ai, "attachment-url", { vault: ref, action: "upload", record: "r1", filename: "a.txt", size_bytes: 1 })).data.error_type).toBe("vault_read_only");
    expect(w.hops).toHaveLength(0);
    expect(w.wire.length).toBe(wireBefore);
    // docs touches no vault, there or here.
    expect((await w.cloud("/account/mcp", { auth: bo.ai, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "docs", arguments: { topic: "fix/needs-admin" } } } })).json.result.isError).toBeFalsy();
    expect(w.wire.length).toBe(wireBefore);
    // Allowed: the change goes, at write, as the member.
    expect((await w.cloud(`/account/shared/${encodeURIComponent(ref)}`, { method: "PUT", auth: bo.auth, body: { ai: "write" } })).status).toBe(200);
    w.hops.length = 0;
    const changed = await raw("manage-types", { tag: "episode", kind: "type" });
    expect(changed.json.result.isError, changed.text).toBeFalsy();
    expect(w.hops).toHaveLength(1);
    expect(w.hops[0]!.claims.scope).toContain(`vault:${ada.v}:write`);
    expect(w.hops[0]!.body.params).toEqual({ name: "manage-types", arguments: { tag: "episode", kind: "type" } });
  });

  test("the allowance is per vault, can be taken back, and starts at read again when the person is let in again", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const { ref } = await share(w, ada, bo);
    const put = (ai: string) => w.cloud(`/account/shared/${encodeURIComponent(ref)}`, { method: "PUT", auth: bo.auth, body: { ai } });
    expect((await put("admin")).status).toBe(400);
    expect((await put("write")).status).toBe(200);
    expect((await w.tool(bo.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(true);
    // a second vault shared by the same door is its own decision
    const other = uniq("garden");
    await w.door("/account/vaults", { auth: ada.auth, body: { name: other } });
    const second = await share(w, { auth: ada.auth, v: other }, bo);
    expect((await w.tool(bo.ai, "create-record", { vault: second.ref, content: "x" })).ok).toBe(false);
    // the door lowers Bo to read (its answer to the next call says so): Cloud's copy follows, and so does his AI's
    w.faults.on = (req) => (new URL(req.url).pathname === "/account/member-token" ? Response.json({ token: "x.y.z", level: "read" }) : null);
    await w.tool(bo.ai, "query-records", { vault: ref });
    w.faults.on = undefined;
    expect((await w.cloud("/account/shared", { auth: bo.auth })).json.vaults.find((v: any) => v.vault === ref)).toMatchObject({ level: "read", ai: "read" });
    expect((await put("write")).status).toBe(403);
    // and raises him again: he may allow it again, and it isn't on by itself
    await w.tool(bo.ai, "query-records", { vault: ref });
    expect((await w.cloud("/account/shared", { auth: bo.auth })).json.vaults.find((v: any) => v.vault === ref)).toMatchObject({ level: "write", ai: "read" });
    expect((await put("write")).status).toBe(200);
    // taken back
    expect((await put("read")).status).toBe(200);
    expect((await w.tool(bo.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
    expect((await w.tool(bo.ai, "query-records", { vault: ref })).ok).toBe(true);
    // allowed again, then ended by Ada and invited again: read again
    await put("write");
    const people = (await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people;
    await w.door(`/account/vaults/${ada.v}/people/${people[0].id}`, { method: "DELETE", auth: ada.auth });
    await w.tool(bo.ai, "query-records", { vault: ref });
    await share(w, ada, bo);
    const again = await w.tool(bo.ai, "create-record", { vault: ref, content: "x" });
    expect(again.ok).toBe(false);
    expect(again.data.error_type).toBe("vault_read_only");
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

  test("a refusal on the way that isn't the door's own word ends nothing; an unreachable door is said plainly", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const { ref } = await share(w, ada, bo);
    // a firewall's 403 in front of the door
    w.faults.on = (req) => (new URL(req.url).pathname === "/account/member-token" ? new Response("<html>blocked</html>", { status: 403 }) : null);
    const blocked = await w.tool(bo.ai, "query-records", { vault: ref });
    expect(blocked.ok).toBe(false);
    expect(blocked.data.error_type).toBe("vault_unavailable");
    // an outage
    w.faults.on = () => {
      throw new Error("connect failed");
    };
    await w.cloud(`/account/shared/${encodeURIComponent(ref)}`, { method: "PUT", auth: bo.auth, body: { ai: "write" } });
    const down = await w.tool(bo.ai, "create-record", { vault: ref, content: "x" });
    expect(down.ok).toBe(false);
    expect(down.data.error_type).toBe("vault_unavailable");
    // an answer far past the bound is dropped, not read
    w.faults.on = (req) => (new URL(req.url).pathname.endsWith("/mcp") ? new Response("[" + "0,".repeat(1_500_000) + "0]", { status: 200 }) : null);
    const huge = await w.tool(bo.ai, "query-records", { vault: ref });
    expect(huge.ok && huge.value.results[0].error).toBeTruthy();
    // none of that ended the membership: with the way clear it works again
    w.faults.on = undefined;
    expect((await w.cloud("/account/shared", { auth: bo.auth })).json.vaults).toHaveLength(1);
    expect((await w.tool(bo.ai, "query-records", { vault: ref })).ok).toBe(true);
  });

  test("a new invite to the same address replaces the old one in the Cloud account too", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: bo.email, name: "Bo" } });
    const second = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: bo.email, name: "Bo", can: "read" } });
    expect(second.status).toBe(201);
    const mine = (await w.cloud("/account/invites", { auth: bo.auth })).json.invites;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ can: "read" });
    expect((await w.cloud("/account/invites/accept", { auth: bo.auth, body: { id: mine[0].id } })).status).toBe(200);
  });

  test("an account asking to be deleted leaves every vault on another door; its purge removes its rows", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    await share(w, ada, bo);
    const { requestAccountDeletion, runAccountDeleteSweep } = await import("../src/account-delete.ts");
    const { getUserById } = await import("../src/users.ts");
    const asked = await requestAccountDeletion(w.envs[CLOUD], w.cloudDeps(), (await getUserById(env.DB, bo.id))!, { actor: "self", notifyHolder: false });
    expect(asked.ok).toBe(true);
    // the door was told, as the member, and Ada's list is empty
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toEqual([]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM door_memberships WHERE user_id = ? AND ended_at IS NULL").bind(bo.id).first<number>("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM door_memberships WHERE user_id = ?").bind(bo.id).first<number>("n")).toBe(1);
    // the real purge (the sweep, for this one account, its window waived) removes the row
    await runAccountDeleteSweep(w.envs[CLOUD], w.cloudDeps(), new Date(), { onlyUserId: bo.id, waiveWindow: true });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ?").bind(bo.id).first<number>("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM door_memberships WHERE user_id = ?").bind(bo.id).first<number>("n")).toBe(0);
  });

  test("a guest purged at the door leaves no binding behind, and can be let in again as a new guest", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    await share(w, ada, bo);
    const guest = (await env.DB_DOOR.prepare("SELECT user_id AS id FROM door_guests").first<string>("id"))!;
    const { requestAccountDeletion, runAccountDeleteSweep } = await import("../src/account-delete.ts");
    const { getUserById } = await import("../src/users.ts");
    expect((await requestAccountDeletion(w.envs[DOOR], w.doorDeps(), (await getUserById(env.DB_DOOR, guest))!, { actor: "self", notifyHolder: false })).ok).toBe(true);
    await runAccountDeleteSweep(w.envs[DOOR], w.doorDeps(), new Date(), { onlyUserId: guest, waiveWindow: true });
    for (const t of ["door_guests", "door_identities"]) expect(await env.DB_DOOR.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`).bind(guest).first<number>("n"), t).toBe(0);
    expect(await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n")).toBe(1);
    await share(w, ada, bo);
    const again = (await env.DB_DOOR.prepare("SELECT user_id AS id FROM door_guests").first<string>("id"))!;
    expect(again).not.toBe(guest);
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toHaveLength(1);
  });

  test("an owner who deleted their account comes back with their key, though a guest is still there; the guest stays a guest", async () => {
    // Deleting the account and coming back worked on a door with no guest; with one, the owner's key was refused for good.
    for (const back of ["owner", "admin"] as const) {
      const w = world();
      const ada = await doorWithVault(w);
      await share(w, ada, await cloudPerson("bo"));
      const guest = (await env.DB_DOOR.prepare("SELECT user_id AS id FROM door_guests").first<string>("id"))!;
      const gone = await w.door("/account/delete", { method: "DELETE", auth: ada.auth, body: { confirm: `${w.owner.pubkey}@nostr.invalid` } });
      expect(gone.status, gone.text).toBe(200);
      const quiet = { kind: "devlog", sendMagicLink: async () => ({ ok: true }), sendOps: async () => ({ ok: true }), sendDrip: async () => ({ ok: true }) } as never;
      await handleScheduled(DRIP_CRON, w.envs[DOOR], quiet, { now: () => new Date(Date.now() + 25 * 3_600_000) });
      expect((await env.DB_DOOR.prepare("SELECT id FROM users").all<{ id: string }>()).results).toEqual([{ id: guest }]);

      const auth = await w.ownerAuth(back === "owner" ? w.owner : w.admin); // asserts 200
      const list = await w.door("/account/vaults", { auth });
      expect(list.status, back).toBe(200);
      expect(list.json.vaults).toEqual([]);
      // a fresh account, linked to the owner's key whoever came back first, on the owner's plan
      const linked = await env.DB_DOOR.prepare("SELECT u.id, u.plan FROM user_pubkeys p JOIN users u ON u.id = p.user_id WHERE p.pubkey = ?").bind(w.owner.pubkey).first<{ id: string; plan: string }>();
      expect(linked?.plan).toBe("power");
      expect(linked?.id).not.toBe(guest);
      // OWNER_PUBKEY changed before the new key is linked: they are still the owner (so they can link it), though the
      // guest's account is older than theirs now
      const setting = w.envs[DOOR].OWNER_PUBKEY;
      w.envs[DOOR].OWNER_PUBKEY = nostrKey().pubkey;
      expect((await w.door("/account/vaults", { auth })).status, back).toBe(200);
      w.envs[DOOR].OWNER_PUBKEY = setting;
      // nobody else gets in on the owner's absence or return
      const stranger = await w.door("/account/token", { method: "POST", auth: await nip98(nostrKey(), `${DOOR}/account/token`, "POST") });
      expect(stranger.status).toBe(401);
      const s = await signAccessToken(env.DB_DOOR, { sub: guest, scopes: [`account:${guest}:admin`], audience: "account", clientId: ACCOUNT_TOKEN_CLIENT_ID, issuer: DOOR, vaultScope: [], ttlSeconds: 600, emailVerified: true });
      expect((await w.door("/account/vaults", { auth: `Bearer ${s.token}` })).json.error).toBe("guest_account");
      await env.DB_DOOR.batch(["users", "user_pubkeys", "door_guests", "door_identities"].map((t) => env.DB_DOOR.prepare(`DELETE FROM ${t}`)));
    }
  });

  test("a malformed path is a 404 or 400, never a 500", async () => {
    const w = world();
    const bo = await cloudPerson("bo");
    for (const path of ["/account/shared/%25zz", "/account/shared/%zz", "/account/shared/a@b"]) {
      const r = await w.cloud(path, { method: "DELETE", auth: bo.auth });
      expect(r.status, path).toBeLessThan(500);
    }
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
    const off = await w.tool(bo.ai, "query-records", { vault: `${ada.v}@${new URL(DOOR).host}` });
    expect(off.ok).toBe(false);
    // the refusal's words are the ones this door uses for any vault it doesn't cover
    expect(off.message).toContain("is not among the vaults this connection reaches");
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

  test("a crafted one is refused: another key, a changed body, two audiences, a long life, a scope, an unproven address", async () => {
    const { w, ada, bo, present } = await setup();
    const { SignJWT, importPKCS8 } = await import("jose");
    const { getActiveSigningKey } = await import("../src/signing-keys.ts");
    const craft = async (db: D1Database, over: { claims?: Record<string, unknown>; aud?: string | string[]; iat?: number; exp?: number; typ?: string; alg?: string } = {}) => {
      const key = await getActiveSigningKey(db);
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({ email: bo.email, email_verified: true, ...(over.claims ?? {}) })
        .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: over.typ ?? "door-statement+jwt" })
        .setIssuer(CLOUD).setAudience(over.aud ?? DOOR).setSubject(bo.id).setIssuedAt(over.iat ?? now).setExpirationTime(over.exp ?? now + 120).setJti(crypto.randomUUID())
        .sign(await importPKCS8(key.privateKeyPem, "RS256"));
    };
    // the control: a well-formed crafted statement is exactly what the door takes (so each refusal below is its own)
    const good = await craft(env.DB);
    // signed with the door's own key, naming Cloud: Cloud publishes no such key
    expect((await present(await craft(env.DB_DOOR))).status).toBe(401);
    // a good signature over a body changed afterwards
    const [h, p, sig] = good.split(".") as [string, string, string];
    const changed = btoa(JSON.stringify({ ...decodeJwtPayload(good), email: "eve@example.com" })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect((await present(`${h}.${changed}.${sig}`)).status).toBe(401);
    expect(p.length).toBeGreaterThan(0);
    // unsigned
    const none = btoa(JSON.stringify({ alg: "none", typ: "door-statement+jwt", kid: "x" })).replace(/=+$/, "");
    expect((await present(`${none}.${p}.`)).status).toBe(401);
    expect((await present(await craft(env.DB, { aud: [DOOR, OTHER_DOOR] }))).status).toBe(401);
    const now = Math.floor(Date.now() / 1000);
    expect((await present(await craft(env.DB, { iat: now - 600, exp: now + 600 }))).status).toBe(401);
    expect((await present(await craft(env.DB, { iat: now + 600, exp: now + 900 }))).status).toBe(401);
    expect((await present(await craft(env.DB, { claims: { scope: "account:x:admin" } }))).status).toBe(401);
    expect((await present(await craft(env.DB, { claims: { email_verified: false } }))).status).toBe(401);
    expect((await present(await craft(env.DB, { claims: { email: undefined } }))).status).toBe(401);
    expect((await present(await craft(env.DB, { typ: "door-invite+jwt" }))).status).toBe(401);
    expect((await present(await craft(env.DB, { typ: "JWT" }))).status).toBe(401);
    expect(await members(ada.v)).toBe(0);
    expect((await present(good)).status).toBe(200);
    expect(w.hops.length).toBeGreaterThan(0);
  });

  test("a failed look for a key the signer doesn't publish takes nothing from the keys already held", async () => {
    const { w, who } = await setup();
    const { verifySignInStatement, DoorStatementError } = await import("../src/door-statements.ts");
    const t0 = Date.now();
    const at = (ms: number) => ({ now: () => new Date(t0 + ms) });
    const sign = (db: D1Database, ms: number) => signSignInStatement(db, { ...w.cloudDeps(), ...at(ms) }, who, DOOR);
    const check = (st: string, ms: number) => verifySignInStatement(env.DB_DOOR, { ...w.doorDeps(), ...at(ms) }, st);
    expect((await check(await sign(env.DB, 0), 0)).subject).toBe(who.id);
    // 40 s on (past the 30 s floor on asking again), Cloud can't be reached, and someone presents a statement naming
    // Cloud under a key Cloud never published: refused as an unknown key
    w.faults.on = (req) => (req.url.endsWith("/.well-known/jwks.json") ? new Response("down", { status: 503 }) : null);
    const refused = await check(await sign(env.DB_DOOR, 40_000), 40_000).catch((e) => e);
    expect(refused).toBeInstanceOf(DoorStatementError);
    expect(refused.code).toBe("unknown_key");
    // and a real member's next statement, under the key already held, still verifies: nobody was locked out
    expect((await check(await sign(env.DB, 41_000), 41_000)).subject).toBe(who.id);
    // the failing signer is asked again at most every 30 s, however many such statements arrive
    const asks = () => w.wire.filter((x) => x.url.endsWith("/.well-known/jwks.json")).length;
    const asked = asks();
    for (const ms of [41_500, 42_000, 50_000, 69_000]) expect((await check(await sign(env.DB_DOOR, ms), ms).catch((e) => e)).code).toBe("unknown_key");
    expect(asks()).toBe(asked);
    await check(await sign(env.DB_DOOR, 71_000), 71_000).catch(() => {});
    expect(asks()).toBe(asked + 1);
    // and the keys held get no newer for it: past their five minutes they are gone
    expect((await check(await sign(env.DB, 301_000), 301_000).catch((e) => e)).code).toBe("unreachable");
    // a signer never reached at all is remembered as unreachable instead
    clearDoorJwksCache();
    const down = await check(await sign(env.DB, 302_000), 302_000).catch((e) => e);
    expect(down.code).toBe("unreachable");
  });

  test("what counts as a door's address, and which issuers a profile can trust", async () => {
    const { doorOrigin } = await import("../src/door-statements.ts");
    const { parseTrustedIssuers } = await import("../src/oauth-shared.ts");
    const prod = { exposeDevLinks: false };
    expect(doorOrigin("https://cloud.parachute.computer", prod)).toBe("https://cloud.parachute.computer");
    expect(doorOrigin("https://cloud.parachute.computer/", prod)).toBe("https://cloud.parachute.computer");
    for (const bad of [
      "http://cloud.parachute.computer", "https://cloud.parachute.computer//", "https://cloud.parachute.computer/x", "https://cloud.parachute.computer?x=1",
      "https://user:pw@cloud.parachute.computer", "https://cloud.parachute.computer:8443", "https://10.0.0.1", "https://[::1]", "https://localhost",
      "https://metadata.google.internal", "https://metadata.goog", "https://vault.internal", "https://printer.local", "https://app.localhost", "https://nas.lan", "https://wiki.corp",
      "http://localhost:8787", "https://CLOUD.parachute.computer", "https://cloud.parachute.computer.", "https://intranet", "ftp://a.example", "", 7, null,
    ]) expect(doorOrigin(bad, prod), String(bad)).toBeNull();
    // two local doors can be walked where the door echoes its mail for a run, and only there
    expect(doorOrigin("http://localhost:8787", { exposeDevLinks: true })).toBe("http://localhost:8787");
    expect(parseTrustedIssuers("https://cloud.parachute.computer, https://me.example https://bad.example/x http://nope.example", false, "https://me.example")).toEqual(["https://cloud.parachute.computer"]);
    expect(parseTrustedIssuers(undefined, false, "https://me.example")).toEqual([]);
    // TRUSTED_ISSUERS does nothing on Cloud, CROSS_DOOR nothing on a single-owner door, the seam nothing outside tests
    const w = world();
    expect(depsForEnv({ ...w.envs[CLOUD], TRUSTED_ISSUERS: DOOR }).trustedIssuers).toBeUndefined();
    expect(depsForEnv({ ...w.envs[DOOR], CROSS_DOOR: "on" }).crossDoor).toBeUndefined();
    expect(depsForEnv({ ...w.envs[CLOUD], CROSS_DOOR: "true" }).crossDoor).toBeUndefined();
    expect(depsForEnv({ ...w.envs[CLOUD], ENVIRONMENT: "production" }).doorFetch).toBeUndefined();
    expect(depsForEnv({ ...w.envs[CLOUD], ENVIRONMENT: "staging" }).doorFetch).toBeUndefined();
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
  async function setup() {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    let n = 0;
    /** A notice signed by `signer` (whose keys are in `db`), for `email`, to a vault named by `vault`. */
    const notice = async (signer: ReturnType<World["doorDeps"]>, db: D1Database, o: { email?: string; vault?: string; expires?: number } = {}) =>
      signInviteNotice(db, signer, { invite_id: `invite-${n++}-${uniq("x")}`, email_hash: await inviteEmailHash(o.email ?? bo.email), vault: o.vault ?? `v${n}`, from: "Ada", name: "Bo", can: "write", expires_at: new Date(Date.now() + (o.expires ?? 86400000)).toISOString() }, CLOUD);
    const send = (jwt: string, ip = "198.51.100.1") => w.cloud("/account/door-invites", { body: { notice: jwt }, ip });
    const shown = async () => (await w.cloud("/account/invites", { auth: bo.auth })).json.invites as any[];
    return { w, ada, bo, notice, send, shown };
  }

  test("only a notice the naming door signed is kept, and it sends no mail", async () => {
    const { w, bo, notice, send, shown } = await setup();
    // Signed by Cloud's own key but naming the door as its signer: refused.
    expect((await send(await notice({ ...w.cloudDeps(), issuer: DOOR }, env.DB))).status).toBe(401);
    // A sign-in statement is not a notice.
    expect((await send(await signSignInStatement(env.DB_DOOR, w.doorDeps(), { id: "x", email: bo.email, emailVerified: true }, CLOUD))).status).toBe(401);
    // One that has run out, or runs for years, describes no open invite.
    expect((await send(await notice(w.doorDeps(), env.DB_DOOR, { expires: -1000 }))).status).toBe(400);
    expect((await send(await notice(w.doorDeps(), env.DB_DOOR, { expires: 400 * 86400000 }))).status).toBe(400);
    expect(await shown()).toEqual([]);
    const mails = (await env.DB.prepare("SELECT COUNT(*) AS n FROM magic_links").first<number>("n")) ?? 0;
    expect((await send(await notice(w.doorDeps(), env.DB_DOOR))).status).toBe(202);
    expect(await shown()).toHaveLength(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM magic_links").first<number>("n")).toBe(mails);
    // the same answer for an address nobody has here
    expect((await send(await notice(w.doorDeps(), env.DB_DOOR, { email: "nobody@example.com" }))).status).toBe(202);
  });

  test("one door holds at most 3 open for an address and 50 a day; an address at most 20 from all doors", async () => {
    const { w, notice, send, shown } = await setup();
    for (let i = 0; i < 5; i++) expect((await send(await notice(w.doorDeps(), env.DB_DOOR), `198.51.100.${i}`)).status).toBe(202);
    expect(await shown()).toHaveLength(3);
    // seven more doors (each really publishing the key it signs with), three each: 24 sent, 20 shown
    for (let d = 0; d < 7; d++) {
      const origin = `https://door-${d}.example`;
      w.envs[origin] = { ...w.envs[DOOR], ISSUER: origin };
      for (let i = 0; i < 3; i++) await send(await notice({ ...w.doorDeps(), issuer: origin }, env.DB_DOOR), `198.51.100.${10 + d}`);
    }
    expect(await shown()).toHaveLength(20);
    // one door, many addresses: 50 rows in a day, then dropped with the same answer
    for (let i = 0; i < 52; i++) expect((await send(await notice(w.doorDeps(), env.DB_DOOR, { email: `p${i}@example.com` }), `198.51.100.${100 + (i % 50)}`)).status).toBe(202);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM door_invites WHERE door = ?").bind(DOOR).first<number>("n")).toBe(50);
  });

  test("notices from one address are fenced before anything is fetched, and a door that can't be reached is asked once a minute", async () => {
    const { w, notice, send } = await setup();
    const one = await notice(w.doorDeps(), env.DB_DOOR);
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) statuses.push((await send(one, "203.0.113.9")).status);
    expect(statuses.filter((x) => x === 429)).toHaveLength(2);
    expect(statuses.slice(0, 30).every((x) => x !== 429)).toBe(true);
    // Every Worker's request arrives from one shared address: there the sender is the Worker's own zone, so one
    // Worker's flood refuses only itself; from any other address a typed CF-Worker header buys no new bucket.
    const workerIp = "2a06:98c0:3600::103";
    const from = (zone: string, ip: string) =>
      worker.fetch(new Request(`${CLOUD}/account/door-invites`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip, "cf-worker": zone }, body: JSON.stringify({ notice: one }) }), w.envs[CLOUD] as never);
    let flooded = 0;
    for (let i = 0; i < 31; i++) flooded = (await from("flood.example", workerIp)).status;
    expect(flooded).toBe(429);
    expect((await from("ada-parachute.example", workerIp)).status).not.toBe(429);
    let typed = 0;
    for (let i = 0; i < 31; i++) typed = (await from(`zone-${i}.example`, "203.0.113.11")).status;
    expect(typed).toBe(429);
    // a door whose keys can't be fetched: asked once, then remembered as unreachable
    const ghost = "https://ghost-door.example";
    const fromGhost = await notice({ ...w.doorDeps(), issuer: ghost }, env.DB_DOOR);
    w.wire.length = 0;
    for (let i = 0; i < 4; i++) expect((await send(fromGhost, "203.0.113.10")).status).toBe(502);
    expect(w.wire.filter((x) => x.url.startsWith(ghost))).toHaveLength(1);
  });

  test("a notice naming an internal host is refused with nothing fetched, and none is taken while the limiter is down", async () => {
    const { w, notice, send } = await setup();
    const good = await notice(w.doorDeps(), env.DB_DOOR);
    w.wire.length = 0;
    for (const host of ["metadata.google.internal", "vault.internal", "printer.local", "app.localhost"]) {
      expect((await send(await notice({ ...w.doorDeps(), issuer: `https://${host}` }, env.DB_DOOR))).status, host).toBe(401);
    }
    w.envs[CLOUD] = { ...w.envs[CLOUD], RATE_LIMITER: { idFromName: (n: string) => n, get: () => { throw new Error("simulated DO outage"); } } };
    expect((await send(good)).status).toBe(429);
    expect(w.wire).toEqual([]);
  });

  test("made-up doors, however many, don't push out the keys of a door in use", async () => {
    const { w, notice, send } = await setup();
    const asks = () => w.wire.filter((x) => x.url === `${DOOR}/.well-known/jwks.json`).length;
    expect((await send(await notice(w.doorDeps(), env.DB_DOOR))).status).toBe(202);
    const asked = asks();
    // seventy doors, more than a cache holds: some unreachable, some publishing keys that didn't sign the notice
    for (let i = 0; i < 70; i++) {
      const origin = `https://made-up-${i}.example`;
      if (i % 2) w.envs[origin] = w.envs[DOOR];
      const forged = await notice({ ...w.doorDeps(), issuer: origin }, i % 2 ? env.DB : env.DB_DOOR);
      expect((await send(forged, `198.51.100.${i}`)).status).toBe(i % 2 ? 401 : 502);
    }
    expect((await send(await notice(w.doorDeps(), env.DB_DOOR))).status).toBe(202);
    expect(asks()).toBe(asked);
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
    // the owner's own key is not a guest, nor is an admin's (it signs in as the owner); and their tries with the right
    // code, however many, take none of the invitee's five
    for (let n = 0; n < 6; n++) expect((await accept(w.owner, { code, pass_code: made.json.code })).status).toBe(409);
    const hyphenPass = `${String(made.json.code).slice(0, 3)}-${String(made.json.code).slice(3)}`;
    expect((await accept(w.admin, { code, pass_code: hyphenPass })).status).toBe(409);
    expect(await env.DB_DOOR.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n")).toBe(1);
    const spacedPass = `${String(made.json.code).slice(0, 3)} ${String(made.json.code).slice(3)}`;
    const ok = await accept(dee, { code, pass_code: spacedPass });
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
    expect(page.text).toContain("With your own Parachute key");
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
    // tries made at the same moment each count: twenty at once compare no more than five codes
    const again = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: "dee@example.com", name: "Dee" } });
    const code2 = (again.json.link as string).split("#")[1]!;
    const burst = await Promise.all(
      Array.from({ length: 20 }, async (_, n) => {
        const raw = JSON.stringify({ code: code2, pass_code: String(100000 + n) === again.json.code ? "999999" : String(100000 + n) });
        return (await w.door("/account/invites/accept", { raw, auth: await nip98(nostrKey(), `${DOOR}/account/invites/accept`, "POST", raw), ip: `203.0.113.${n}` })).status;
      }),
    );
    expect(burst.filter((x) => x === 401).length).toBeLessThanOrEqual(4);
    expect(await env.DB_DOOR.prepare("SELECT tries FROM door_invite_passes WHERE invite_id = ?").bind(again.json.id).first<number>("tries")).toBe(5);
    const raw = JSON.stringify({ code, pass_code: made.json.code });
    expect((await w.door("/account/invites/accept", { raw, auth: await nip98(eve, `${DOOR}/account/invites/accept`, "POST", raw) })).status).toBe(404);
    expect((await w.door("/account/invites/look", { body: { code } })).status).toBe(404);
  });
});

describe("join with Parachute Cloud: the page another door's invite link hands a person to", { timeout: 60_000 }, () => {
  const CSRF = "test-csrf-token";
  /** A browser at Cloud: signed in as `userId` (or signed out), on Cloud's own origin unless told otherwise. */
  const browser = (w: World, userId: string | null) => async (path: string, init: { form?: Record<string, string>; origin?: string; csrf?: string | null } = {}) => {
    const session = userId ? await seedSession(userId) : null;
    const cookies = [session ? `parachute_id_session=${session}` : "", init.csrf === null ? "" : `parachute_id_csrf=${CSRF}`].filter(Boolean).join("; ");
    const res = await worker.fetch(
      new Request(`${CLOUD}${path}`, {
        method: init.form ? "POST" : "GET",
        headers: { ...(cookies ? { cookie: cookies } : {}), ...(init.form ? { "content-type": "application/x-www-form-urlencoded", origin: init.origin ?? CLOUD } : {}) },
        body: init.form ? new URLSearchParams(init.form) : undefined,
        redirect: "manual",
      }),
      w.envs[CLOUD] as never,
    );
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  async function invited() {
    const w = world();
    const ada = await doorWithVault(w);
    const bo = await cloudPerson("bo");
    const made = await w.door(`/account/vaults/${ada.v}/invites`, { auth: ada.auth, body: { email: bo.email, name: "Bo", can: "write", from: "Ada" } });
    const code = (made.json.link as string).split("#")[1]!;
    const look = await w.door("/account/invites/look", { body: { code } });
    const link = `/account/door-join?door=${encodeURIComponent(DOOR)}&invite=${encodeURIComponent(look.json.id)}`;
    return { w, ada, bo, made, look, link, id: look.json.id as string };
  }
  const statementsSent = (w: World) => w.wire.filter((x) => typeof x.body?.statement === "string").length;

  test("the door's page hands over its own address and the invite's id, never the code", async () => {
    const { w, made, look } = await invited();
    expect(look.json.id).toBe(made.json.id);
    const page = await w.door("/account/invite");
    expect(page.text).toContain(`data-join="${CLOUD}"`);
    expect(page.text).toContain("/account/door-join?door=");
    expect(page.text).toContain(JSON.stringify(DOOR));
    expect(page.text).not.toContain((made.json.link as string).split("#")[1]!);
  });

  test("signed in as the invited address: the page says who, what and where; Join makes them a member; the AI reaches it", async () => {
    const { w, ada, bo, link, id } = await invited();
    const go = browser(w, bo.id);
    const page = await go(link);
    expect(page.status).toBe(200);
    for (const words of [`Join a vault on ${new URL(DOOR).host}?`, "<strong>Ada</strong> invites you", ada.v, "<strong>Bo</strong>", bo.email, "read and change it", `${ada.v}@${new URL(DOOR).host}`]) expect(page.text, words).toContain(words);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    // the page's own forms must still say where they come from: under no-referrer a browser posts Origin: null
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    // looking joined nobody and sent nothing
    expect(statementsSent(w)).toBe(0);
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toEqual([]);
    const joined = await go("/account/door-join", { form: { __csrf: CSRF, door: DOOR, invite: id } });
    expect(joined.status, joined.text.slice(0, 300)).toBe(200);
    expect(joined.text).toContain(`You're in ${ada.v}`);
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toEqual([expect.objectContaining({ name: "Bo", email: bo.email })]);
    expect((await w.tool(bo.ai, "query-records", { vault: `${ada.v}@${new URL(DOOR).host}` })).ok).toBe(true);
    // used once: the same page again has nothing; pressing Join again (a double tap, a reload) says they are in
    expect((await go(link)).status).toBe(404);
    const twice = await go("/account/door-join", { form: { __csrf: CSRF, door: DOOR, invite: id } });
    expect(twice.status).toBe(200);
    expect(twice.text).toContain(`You're in ${ada.v}`);
    // the account's own invite list never carries the invite's id at its door
    expect(JSON.stringify((await w.cloud("/account/invites", { auth: bo.auth })).json)).not.toContain("invite_id");
  });

  test("signed out: a sign-in form that comes back here, and nothing about the invite", async () => {
    const { w, ada, link } = await invited();
    const page = await browser(w, null)(link);
    expect(page.status).toBe(200);
    expect(page.text).toContain('action="/auth/magic"');
    expect(page.text).toContain(`name="next" value="${link.replace(/&/g, "&amp;")}"`);
    expect(page.text).not.toContain(ada.v);
    expect(page.text).not.toContain("Ada");
    // nor the host the link named, anywhere a person reads: a stranger's link puts no name of theirs on Cloud's page
    // (it is only in the hidden field that brings the sign-in back here)
    expect(page.text.replace(/<input[^>]*name="next"[^>]*>/, "")).not.toContain(new URL(DOOR).host);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(statementsSent(w)).toBe(0);
  });

  test("signed out, the sign-in link really comes back to this page, signed in", async () => {
    const { w, ada, bo, link } = await invited();
    const asked = await worker.fetch(
      new Request(`${CLOUD}/auth/magic`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: CLOUD, cookie: `parachute_id_csrf=${CSRF}`, "cf-connecting-ip": "203.0.113.50" },
        body: new URLSearchParams({ __csrf: CSRF, email: bo.email, next: link }),
      }),
      w.envs[CLOUD] as never,
    );
    const mailed = asked.headers.get("x-parachute-dev-magic-link")!;
    expect(mailed).toBeTruthy();
    const opened = await worker.fetch(new Request(mailed, { redirect: "manual" }), w.envs[CLOUD] as never);
    expect(opened.status).toBe(302);
    expect(opened.headers.get("location")).toBe(link);
    const session = /parachute_id_session=([^;]+)/.exec(opened.headers.get("set-cookie") ?? "")![1]!;
    const page = await worker.fetch(new Request(`${CLOUD}${link}`, { headers: { cookie: `parachute_id_session=${session}` } }), w.envs[CLOUD] as never);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`<strong>Ada</strong> invites you to the vault <strong>${ada.v}</strong>`);
    // a link that would leave Cloud is never the way back
    const away = await worker.fetch(
      new Request(`${CLOUD}/auth/magic`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: CLOUD, cookie: `parachute_id_csrf=${CSRF}`, "cf-connecting-ip": "203.0.113.51" },
        body: new URLSearchParams({ __csrf: CSRF, email: bo.email, next: `${DOOR}/account/door-join` }),
      }),
      w.envs[CLOUD] as never,
    );
    const awayOpened = await worker.fetch(new Request(away.headers.get("x-parachute-dev-magic-link")!, { redirect: "manual" }), w.envs[CLOUD] as never);
    expect(awayOpened.headers.get("location") ?? "").not.toContain(new URL(DOOR).host);
  });

  test("another account, a door that sent no notice, a made-up invite: nothing is shown, and Cloud vouches for nobody", async () => {
    const { w, ada, bo, link, id } = await invited();
    const cy = await cloudPerson("cy");
    const asCy = browser(w, cy.id);
    const seen = await asCy(link);
    expect(seen.status).toBe(404);
    expect(seen.text).not.toContain(ada.v);
    expect((await asCy("/account/door-join", { form: { __csrf: CSRF, door: DOOR, invite: id } })).status).toBe(404);
    const asBo = browser(w, bo.id);
    // a door that never told Cloud of an invite for Bo (it may be anyone's), and an invite id that isn't his
    w.envs[OTHER_DOOR] = { ...w.envs[DOOR], ISSUER: OTHER_DOOR };
    expect((await asBo(`/account/door-join?door=${encodeURIComponent(OTHER_DOOR)}&invite=${id}`)).status).toBe(404);
    expect((await asBo("/account/door-join", { form: { __csrf: CSRF, door: OTHER_DOOR, invite: id } })).status).toBe(404);
    expect((await asBo("/account/door-join", { form: { __csrf: CSRF, door: DOOR, invite: "another-invite-id" } })).status).toBe(404);
    for (const bad of ["http://ada-parachute.example", "https://ada-parachute.example/x", "javascript:alert(1)", "https://10.0.0.1"]) {
      expect((await asBo(`/account/door-join?door=${encodeURIComponent(bad)}&invite=${id}`)).status, bad).toBe(404);
    }
    expect(statementsSent(w)).toBe(0);
    expect(w.wire.some((x) => x.url.startsWith(OTHER_DOOR))).toBe(false);
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toEqual([]);
  });

  test("Join is refused without the page's token, from another origin, or with no session; and none of those joins", async () => {
    const { w, ada, bo, id } = await invited();
    const go = browser(w, bo.id);
    const form = { door: DOOR, invite: id };
    expect((await go("/account/door-join", { form })).status).toBe(403);
    expect((await go("/account/door-join", { form: { ...form, __csrf: "wrong" } })).status).toBe(403);
    expect((await go("/account/door-join", { form: { ...form, __csrf: CSRF }, csrf: null })).status).toBe(403);
    expect((await go("/account/door-join", { form: { ...form, __csrf: CSRF }, origin: "https://evil.example" })).status).toBe(403);
    expect((await go("/account/door-join", { form: { ...form, __csrf: CSRF }, origin: "null" })).status).toBe(403);
    expect((await browser(w, null)("/account/door-join", { form: { ...form, __csrf: CSRF } })).status).toBe(403);
    expect(statementsSent(w)).toBe(0);
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toEqual([]);
  });

  test("the level shown after joining is the door's own answer", async () => {
    const { w, ada, bo, id } = await invited();
    // the door answers read though its notice said write (the owner changed it): the page says read
    w.faults.on = (req) => (new URL(req.url).pathname === "/account/invites/accept" ? Response.json({ vault: ada.v, name: "Bo", can: "read" }) : null);
    const joined = await browser(w, bo.id)("/account/door-join", { form: { __csrf: CSRF, door: DOOR, invite: id } });
    expect(joined.status).toBe(200);
    expect(joined.text).toContain("can read it as you");
    // the door gave read: there is nothing to allow, and the page doesn't offer it
    expect(joined.text).not.toContain("Let it write there too");
  });

  test("a door that fails when asked says nothing changed, and nothing did", async () => {
    const t = await invited();
    t.w.faults.on = (req) => (new URL(req.url).pathname === "/account/invites/accept" ? new Response("oops", { status: 500 }) : null);
    const failed = await browser(t.w, t.bo.id)("/account/door-join", { form: { __csrf: CSRF, door: DOOR, invite: t.id } });
    expect(failed.status).toBe(502);
    expect(failed.text).toContain("Nothing changed");
    expect((await t.w.cloud("/account/shared", { auth: t.bo.auth })).json.vaults).toEqual([]);
  });

  test("in production the cloud. host sends the page to the front door, query and all", async () => {
    const { w, link } = await invited();
    const prod = { ...w.envs[CLOUD], ENVIRONMENT: "production", CONSOLE_REDIRECT_HOST: new URL(CLOUD).host, VAULT_PUBLIC_ORIGIN: "https://my.parachute.example" };
    const res = await worker.fetch(new Request(`${CLOUD}${link}`, { redirect: "manual" }), prod as never);
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe(`https://my.parachute.example${link}`);
  });

  test("the person allows their AI to write, on the vault's own page; takes it back; leaves", async () => {
    const { w, ada, bo, id } = await invited();
    const go = browser(w, bo.id);
    const joined = await go("/account/door-join", { form: { __csrf: CSRF, door: DOOR, invite: id } });
    const ref = `${ada.v}@${new URL(DOOR).host}`;
    const pagePath = `/account/door-share?vault=${encodeURIComponent(ref)}`;
    // joined: the AI reads; the page says where writing is allowed
    expect(joined.text).toContain("can read it as you");
    expect(joined.text).toContain("starts at read for your AI");
    expect(joined.text).toContain(pagePath.replace(/&/g, "&amp;"));
    const page = await go(pagePath);
    expect(page.status).toBe(200);
    for (const words of [ada.v, new URL(DOOR).host, "<strong>You</strong> can read and change it", "can read it.", "Let my AI write there too", "Leave this vault"]) expect(page.text, words).toContain(words);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect((await w.tool(bo.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
    // the three gates, and none of them changes anything
    const form = { vault: ref, do: "ai-write" };
    expect((await go("/account/door-share", { form })).status).toBe(403);
    expect((await go("/account/door-share", { form: { ...form, __csrf: CSRF }, origin: "https://evil.example" })).status).toBe(403);
    expect((await go("/account/door-share", { form: { ...form, __csrf: CSRF }, origin: "null" })).status).toBe(403);
    expect((await browser(w, null)("/account/door-share", { form: { ...form, __csrf: CSRF } })).status).toBe(403);
    expect((await w.tool(bo.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
    // another account can't see it or set it
    const cy = await cloudPerson("cy");
    expect((await browser(w, cy.id)(pagePath)).status).toBe(404);
    expect((await browser(w, cy.id)("/account/door-share", { form: { ...form, __csrf: CSRF } })).status).toBe(404);
    expect((await w.tool(bo.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
    // Bo allows it
    const allowed = await go("/account/door-share", { form: { ...form, __csrf: CSRF } });
    expect(allowed.status).toBe(200);
    expect(allowed.text).toContain("Your AI can write there now.");
    expect(allowed.text).toContain("Back to read only for my AI");
    expect((await w.tool(bo.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(true);
    // and takes it back
    expect((await go("/account/door-share", { form: { vault: ref, do: "ai-read", __csrf: CSRF } })).text).toContain("Your AI can only read it now.");
    expect((await w.tool(bo.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
    // signed out: a sign-in form that comes back, nothing else
    const out = await browser(w, null)(pagePath);
    expect(out.text).toContain('action="/auth/magic"');
    expect(out.text).not.toContain("Leave this vault");
    // leave: asked once more first, and the ask itself leaves nobody
    const ask = await go("/account/door-share", { form: { vault: ref, do: "leave", __csrf: CSRF } });
    expect(ask.text).toContain(`Leave ${ada.v}?`);
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toHaveLength(1);
    const left = await go("/account/door-share", { form: { vault: ref, do: "leave-yes", __csrf: CSRF } });
    expect(left.text).toContain(`You left ${ada.v}`);
    expect(left.text).not.toContain("couldn't be reached");
    expect((await w.door(`/account/vaults/${ada.v}/people`, { auth: ada.auth })).json.people).toEqual([]);
    expect((await go(pagePath)).status).toBe(404);
  });

  test("someone who can only read gets no way to let their AI write; with cross-door off the page doesn't exist", async () => {
    const w = world();
    const ada = await doorWithVault(w);
    const cy = await cloudPerson("cy");
    const { ref } = await share(w, ada, cy, "read", "Cy");
    const go = browser(w, cy.id);
    const page = await go(`/account/door-share?vault=${encodeURIComponent(ref)}`);
    expect(page.text).toContain("<strong>You</strong> can read it");
    expect(page.text).not.toContain("Let my AI write there too");
    const forced = await go("/account/door-share", { form: { vault: ref, do: "ai-write", __csrf: CSRF } });
    expect(forced.text).toContain("You can only read this vault");
    expect((await w.tool(cy.ai, "create-record", { vault: ref, content: "x" })).ok).toBe(false);
    const off = world({ crossDoor: false });
    expect((await browser(off, null)(`/account/door-share?vault=${encodeURIComponent(ref)}`)).status).toBe(404);
    expect((await browser(off, cy.id)("/account/door-share", { form: { vault: ref, do: "leave-yes", __csrf: CSRF } })).status).toBe(404);
    // leaving while the door can't be reached says so
    w.faults.on = () => new Response("down", { status: 503 });
    const alone = await go("/account/door-share", { form: { vault: ref, do: "leave-yes", __csrf: CSRF } });
    expect(alone.text).toContain("couldn't be reached to be told");
  });

  test("an invite taken back at the door says so; with cross-door off the page doesn't exist", async () => {
    const { w, ada, bo, link, id, made } = await invited();
    await w.door(`/account/vaults/${ada.v}/invites/${made.json.id}`, { method: "DELETE", auth: ada.auth });
    const gone = await browser(w, bo.id)("/account/door-join", { form: { __csrf: CSRF, door: DOOR, invite: id } });
    expect(gone.status).toBe(404);
    expect(gone.text).toContain("no longer open");
    const off = world({ crossDoor: false });
    // signed out too: with the switch off there is no page at all (not its sign-in form)
    const none = await browser(off, null)(link);
    expect(none.status).toBe(404);
    expect(none.text).not.toContain("Sign in to join");
    expect((await browser(off, bo.id)(link)).status).toBe(404);
    expect((await browser(off, bo.id)("/account/door-join", { form: { __csrf: CSRF, door: DOOR, invite: id } })).status).toBe(404);
  });
});
