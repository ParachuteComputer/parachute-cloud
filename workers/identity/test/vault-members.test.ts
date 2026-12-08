/**
 * T-476, sharing a vault by email (vault-members.ts), through the whole router (`worker.fetch`) and the real OAuth
 * authorize / token handlers, as Parachute's own web app calls them. The vault's Durable Object is a recording stub
 * (VAULT_SERVICE); what the vault does with a member cut is pinned in workers/vault/test/member-cut.test.ts.
 *
 *   - Invite by email; the link's code shows the invite and opens nothing; Join mails a code; the code accepts.
 *   - A member signs in through Parachute's own web app to the shared vault, at their level, never admin; no other
 *     app gets a token for it; nobody else can mint for it.
 *   - Each member's token can be ended: End and Leave revoke it, refuse its refresh, and tell the vault.
 *   - Cloud's one-owner assumptions, each with a test: the mint gates (tokens), handover, account delete, vault
 *     delete and a name taken again; the owner-only doors (the account token mint, keys, inviting).
 *   - Names: a member's stamp reads as the name they were invited by, after they're ended too.
 */
import { env } from "cloudflare:test";
import PostalMime from "postal-mime";
import { describe, expect, test, vi } from "vitest";
import worker from "../src/index.ts";
import { INVITES_PER_DAY } from "../src/vault-members.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { handleAuthorizeGet } from "../src/oauth-authorize.ts";
import { handleToken } from "../src/oauth-token.ts";
import { issueAuthCode } from "../src/auth-codes.ts";
import { signAccessToken } from "../src/tokens.ts";
import { ISSUER, authorizeGetReq, bridgeTarget, db, decodeJwtPayload, deps, makePkce, seedApprovedClient, seedOwnWebClient, seedSession, seedUser, seedVault, tokenReq } from "./helpers.ts";

type Call = { url: string; body: any; sub: string | null };
const OWN = `${ISSUER}/oauth/callback`;

/** `devlog`: no mail binding, so mails are logged (devLogSender), for a test to read what they say. */
function app(opts: { devlog?: boolean } = {}) {
  const calls: Call[] = [];
  const e = {
    ...env,
    ...(opts.devlog ? { EMAIL: undefined } : {}),
    VAULT_SERVICE: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
        const text = await req.clone().text();
        calls.push({ url: req.url, body: text ? JSON.parse(text) : null, sub: bearer ? String(decodeJwtPayload(bearer).sub) : null });
        return Response.json({ ok: true });
      },
    },
  };
  const call = async (path: string, init: { method?: string; auth?: string; body?: unknown; origin?: string; cookie?: string } = {}) => {
    const body = init.body === undefined ? undefined : JSON.stringify(init.body);
    const res = await worker.fetch(
      new Request(`${ISSUER}${path}`, {
        method: init.method ?? "GET",
        headers: {
          ...(init.auth ? { authorization: init.auth } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(init.origin ? { origin: init.origin } : {}),
          ...(init.cookie ? { cookie: init.cookie } : {}),
        },
        body,
      }),
      e as never,
    );
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, json, headers: res.headers };
  };
  const cuts = () => calls.filter((c) => c.url.endsWith("/api/internal/member-cut")).map((c) => c.body);
  return { call, calls, cuts };
}

let seq = 0;
const uniq = (p: string) => `${p}${Date.now().toString(36)}${seq++}`;

async function accountBearer(userId: string, clientId = ACCOUNT_TOKEN_CLIENT_ID) {
  // auth_time now: an owner who just signed in (a handover offer takes a recent sign-in, test/step-up.test.ts).
  const s = await signAccessToken(env.DB, { sub: userId, scopes: [`account:${userId}:admin`], audience: ACCOUNT_TOKEN_AUDIENCE, clientId, issuer: ISSUER, vaultScope: [], ttlSeconds: 600, emailVerified: true, authTime: new Date() });
  return `Bearer ${s.token}`;
}
/** A vault token as the owner's own Parachute holds it (client parachute-app), or as another app would. */
async function vaultBearer(userId: string, vault: string, verbs: string[], clientId = "parachute-app") {
  const s = await signAccessToken(env.DB, { sub: userId, scopes: verbs.map((v) => `vault:${vault}:${v}`), audience: `vault.${vault}`, clientId, issuer: ISSUER, vaultScope: [vault], ttlSeconds: 600, emailVerified: true });
  return `Bearer ${s.token}`;
}
async function person(name: string) {
  const email = `${uniq(name)}@example.com`;
  const { id } = await seedUser(email);
  return { id, email, auth: await accountBearer(id) };
}

/** Aaron owns a vault; Bo and Cy are made-up people with accounts; Dee has none yet. */
async function scene(opts: { devlog?: boolean } = {}) {
  const a = app(opts);
  const aaron = await person("aaron");
  const bo = await person("bo");
  const v = uniq("podcast");
  await seedVault(v, aaron.id);
  return { a, aaron, bo, v };
}

const inviteBy = (a: ReturnType<typeof app>, auth: string, v: string, body: Record<string, unknown>) =>
  a.call(`/account/vaults/${v}/invites`, { method: "POST", auth, body });
const codeOf = (r: { headers: Headers }) => r.headers.get("x-parachute-dev-invite-link")!.split("#")[1]!;

/** Invite `email`, join and accept with the mailed code, as the invite page does. */
async function letIn(a: ReturnType<typeof app>, ownerAuth: string, v: string, email: string, can: "read" | "write" = "write", name = "Bo") {
  const made = await inviteBy(a, ownerAuth, v, { email, name, can, from: "Aaron" });
  expect(made.status, JSON.stringify(made.json)).toBe(201);
  const code = codeOf(made);
  const joined = await a.call("/account/invites/join", { method: "POST", body: { code } });
  expect(joined.status).toBe(200);
  const signin = joined.headers.get("x-parachute-dev-magic-code")!;
  const ok = await a.call("/account/invites/accept", { method: "POST", body: { code, signin_code: signin }, origin: ISSUER });
  expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  return { code, accepted: ok };
}

/** Parachute's own web app signing a person in to `scope` (the account ask first, as the app does), redeemed. */
async function ownAppToken(userId: string, scope: string, clientId?: string, opts: { fresh?: boolean } = {}) {
  const client = clientId ?? (await seedOwnWebClient([OWN])).clientId;
  const session = await seedSession(userId);
  const ask = async (s: string) => {
    const { verifier, challenge } = await makePkce();
    const q = { client_id: client, redirect_uri: OWN, response_type: "code", scope: s, code_challenge: challenge, code_challenge_method: "S256", state: "st" };
    const res = await handleAuthorizeGet(db(), authorizeGetReq(q, session), deps());
    const body = res.status === 200 ? await res.clone().text() : "";
    const location = res.headers.get("location") ?? (body ? bridgeTarget(body) : null);
    const code = location && location.startsWith(OWN) ? new URL(location).searchParams.get("code") : null;
    return { code, verifier, location };
  };
  if (!opts.fresh) await ask("account:vaults");
  const got = await ask(scope);
  if (!got.code) return { status: 0, error: got.location ?? "page", client, access: "", refresh: "", scope: "" };
  const res = await handleToken(db(), tokenReq({ grant_type: "authorization_code", code: got.code, client_id: client, redirect_uri: OWN, code_verifier: got.verifier }), deps());
  const j: any = await res.json();
  return { status: res.status, access: j.access_token as string, refresh: j.refresh_token as string, scope: j.scope as string, error: j.error, client };
}
const refresh = (client: string, token: string) =>
  handleToken(db(), tokenReq({ grant_type: "refresh_token", refresh_token: token, client_id: client }), deps());
const revokedList = async (a: ReturnType<typeof app>) => ((await a.call("/.well-known/parachute-revocation.json")).json.jtis ?? []) as string[];

describe("sharing a vault by email", { timeout: 60_000 }, () => {
  test("invite, look, join, accept with the mailed code: a member, signed in, listed by the name they were given", async () => {
    const { a, aaron, bo, v } = await scene();
    const made = await inviteBy(a, aaron.auth, v, { email: bo.email.toUpperCase(), name: "Bo", can: "write", from: "Aaron" });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ name: "Bo", email: bo.email, can: "write", sent: true });
    const code = codeOf(made);
    // the invite shows, and nothing opens
    const look = await a.call("/account/invites/look", { method: "POST", body: { code } });
    expect(look.json).toMatchObject({ vault: v, from: "Aaron", name: "Bo", can: "read and write", email: bo.email });
    expect((await a.call("/account/invites/accept", { method: "POST", body: { code }, origin: ISSUER })).status).toBe(401);
    expect((await ownAppToken(bo.id, `vault:${v}:read`)).status).not.toBe(200);
    // join mails the invited address a code; a wrong code opens nothing
    const joined = await a.call("/account/invites/join", { method: "POST", body: { code } });
    expect(joined.json).toEqual({ ok: true, email: bo.email });
    const signin = joined.headers.get("x-parachute-dev-magic-code")!;
    expect(signin).toMatch(/^\d{6}$/);
    const wrong = signin === "000000" ? "111111" : "000000";
    expect((await a.call("/account/invites/accept", { method: "POST", body: { code, signin_code: wrong }, origin: ISSUER })).status).toBe(401);
    const formattedSignin = `${signin.slice(0, 3)} ${signin.slice(3)}`;
    const ok = await a.call("/account/invites/accept", { method: "POST", body: { code, signin_code: formattedSignin }, origin: ISSUER });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ vault: v, name: "Bo", can: "write", from: "Aaron", signed_in: true });
    expect(ok.headers.get("set-cookie")).toMatch(/^parachute_id_session=/);
    // used once
    expect((await a.call("/account/invites/look", { method: "POST", body: { code } })).status).toBe(404);

    const people = await a.call(`/account/vaults/${v}/people`, { auth: aaron.auth });
    expect(people.json.people).toEqual([expect.objectContaining({ id: bo.id, name: "Bo", email: bo.email, can: "write", signs_in: "email" })]);
    expect(people.json.invites).toEqual([]);
    // the one list: one person row, by self
    const list = await a.call(`/account/vaults/${v}/statements`, { auth: aaron.auth });
    expect(list.json.grants.filter((g: any) => g.kind === "person")).toEqual([
      expect.objectContaining({ id: `person:${bo.id}`, by: "self", name: "Bo", grantee: bo.id, types: { "*": ["read", "create", "update", "delete"] } }),
    ]);
    // Bo's side: the vault shared with him, and in his account door's list beside his own
    const shared = await a.call("/account/shared", { auth: bo.auth });
    expect(shared.json.vaults).toEqual([expect.objectContaining({ name: v, level: "write", from: "Aaron", you_are: "Bo" })]);
  });

  test("the person invited sees the name the owner gave, never the owner's sign-in address (T-476 demo snag 5)", async () => {
    const { a, aaron, bo, v } = await scene({ devlog: true });
    const logged: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...x: unknown[]) => { logged.push(x.map(String).join(" ")); });
    try {
      // with a name, and with none (an API caller that gives no name)
      const named = await inviteBy(a, aaron.auth, v, { email: bo.email, name: "Bo", can: "write", from: "Aaron" });
      const code = codeOf(named);
      const look = await a.call("/account/invites/look", { method: "POST", body: { code } });
      expect(look.json.from).toBe("Aaron");
      expect(JSON.stringify(look.json)).not.toContain(aaron.email);
      expect((await a.call("/account/invites", { auth: bo.auth })).json.invites).toEqual([expect.objectContaining({ vault: v, from: "Aaron" })]);
      const joined = await a.call("/account/invites/join", { method: "POST", body: { code } });
      const ok = await a.call("/account/invites/accept", { method: "POST", body: { code, signin_code: joined.headers.get("x-parachute-dev-magic-code") }, origin: ISSUER });
      expect(ok.status).toBe(200);
      expect(JSON.stringify(ok.json)).not.toContain(aaron.email);
      expect(JSON.stringify((await a.call("/account/shared", { auth: bo.auth })).json)).not.toContain(aaron.email);
      const cy = await person("cy");
      const bare = await inviteBy(a, aaron.auth, v, { email: cy.email, name: "Cy", can: "read" });
      const look2 = await a.call("/account/invites/look", { method: "POST", body: { code: codeOf(bare) } });
      expect(look2.status).toBe(200);
      expect(JSON.stringify(look2.json)).not.toContain(aaron.email);
      expect(JSON.stringify((await a.call("/account/invites", { auth: cy.auth })).json)).not.toContain(aaron.email);
      const cyJoined = await a.call("/account/invites/join", { method: "POST", body: { code: codeOf(bare) } });
      const cyIn = await a.call("/account/invites/accept", { method: "POST", body: { code: codeOf(bare), signin_code: cyJoined.headers.get("x-parachute-dev-magic-code") }, origin: ISSUER });
      expect(cyIn.status).toBe(200);
      expect(cyIn.json.from).toBeNull();
      expect(JSON.stringify((await a.call("/account/shared", { auth: cy.auth })).json)).not.toContain(aaron.email);
      // the mails: the invite (its subject names who it is from) and the join code
      const mails = logged.filter((l) => /^\[(invite-email|join-code)\]/.test(l));
      expect(mails.length).toBeGreaterThanOrEqual(4);
      expect(mails.filter((m) => m.startsWith("[join-code]")).map((m) => /\(from (.*)\)$/.exec(m)?.[1])).toEqual(["Aaron", "Someone"]);
      for (const m of mails) expect(m.replace(bo.email, "").replace(cy.email, "")).not.toContain(aaron.email);
    } finally { spy.mockRestore(); }
  });

  test("the app on another of Cloud's origins (my., while sign-in is on the issuer) gets the session, with credentials", async () => {
    const { aaron, bo, v } = await scene();
    const MY = "https://my.example";
    const e = { ...env, BOUND_ORIGINS: MY, VAULT_SERVICE: { fetch: async () => Response.json({ ok: true }) } };
    const go = (path: string, init: RequestInit) => worker.fetch(new Request(`${ISSUER}${path}`, init), e as never);
    const made = await go(`/account/vaults/${v}/invites`, { method: "POST", headers: { authorization: aaron.auth, "content-type": "application/json" }, body: JSON.stringify({ email: bo.email, name: "Bo" }) });
    const code = made.headers.get("x-parachute-dev-invite-link")!.split("#")[1]!;
    const pre = await go("/account/invites/accept", { method: "OPTIONS", headers: { origin: MY, "access-control-request-method": "POST" } });
    expect(pre.headers.get("access-control-allow-origin")).toBe(MY);
    expect(pre.headers.get("access-control-allow-credentials")).toBe("true");
    const joined = await go("/account/invites/join", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
    const ok = await go("/account/invites/accept", { method: "POST", headers: { "content-type": "application/json", origin: MY }, body: JSON.stringify({ code, signin_code: joined.headers.get("x-parachute-dev-magic-code") }) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/^parachute_id_session=/);
    expect(ok.headers.get("access-control-allow-origin")).toBe(MY);
    expect(ok.headers.get("access-control-allow-credentials")).toBe("true");
    // a refusal is readable there too (a mistyped code says so, not "no answer")
    const bad = await go("/account/invites/accept", { method: "POST", headers: { "content-type": "application/json", origin: MY }, body: JSON.stringify({ code, signin_code: "000000" }) });
    expect(bad.status).toBe(404);
    expect(bad.headers.get("access-control-allow-origin")).toBe(MY);
    expect(bad.headers.get("access-control-allow-credentials")).toBe("true");
    // another site is never reflected, and gets no session
    const pre2 = await go("/account/invites/accept", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(pre2.headers.get("access-control-allow-credentials")).toBeNull();
  });

  test("a person who never had an account joins with the code alone and owns nothing", async () => {
    const { a, aaron, v } = await scene();
    const dee = `${uniq("dee")}@example.com`;
    await letIn(a, aaron.auth, v, dee, "read", "Dee");
    const row = await env.DB.prepare("SELECT id, email_verified FROM users WHERE email = ?").bind(dee).first<{ id: string; email_verified: number }>();
    expect(row?.email_verified).toBe(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM vaults WHERE owner_user_id = ?").bind(row!.id).first<number>("n"))).toBe(0);
  });

  test("only the address invited accepts, and only on Parachute's own origin does a browser get a session", async () => {
    const { a, aaron, bo, v } = await scene();
    const cy = await person("cy");
    const made = await inviteBy(a, aaron.auth, v, { email: bo.email, name: "Bo" });
    const code = codeOf(made);
    // another proven account, with its own credential: refused
    expect((await a.call("/account/invites/accept", { method: "POST", auth: cy.auth, body: { code } })).json.error).toBe("wrong_account");
    // the code from a page elsewhere: accepted (the code proves the address), but no session for that page
    const joined = await a.call("/account/invites/join", { method: "POST", body: { code } });
    const away = await a.call("/account/invites/accept", { method: "POST", body: { code, signin_code: joined.headers.get("x-parachute-dev-magic-code") }, origin: "https://elsewhere.example" });
    expect(away.status).toBe(200);
    expect(away.json.signed_in).toBe(false);
    expect(away.headers.get("set-cookie")).toBeNull();
  });

  test("a person whose key is linked accepts with the account their key signs in as (an invite by email reaches it)", async () => {
    const { a, aaron, bo, v } = await scene();
    const made = await inviteBy(a, aaron.auth, v, { email: bo.email, name: "Bo" });
    // what their own Parachute sees, signed in with their key (POST /account/token gives this same account token)
    const mine = await a.call("/account/invites", { auth: bo.auth });
    expect(mine.json.invites).toEqual([expect.objectContaining({ id: made.json.id, vault: v, name: "Bo", can: "write" })]);
    const ok = await a.call("/account/invites/accept", { method: "POST", auth: bo.auth, body: { id: made.json.id } });
    expect(ok.status).toBe(200);
    // accepted again by the same account: the vault is told again (a push that failed heals), nothing else changes
    const again = await a.call("/account/invites/accept", { method: "POST", auth: bo.auth, body: { id: made.json.id } });
    expect(again.json).toMatchObject({ vault: v, already: true, cut_now: true });
    expect(a.cuts().filter((c) => c.subject === bo.id && c.barred === false)).toHaveLength(2);
    // by anyone else: the one answer
    expect((await a.call("/account/invites/accept", { method: "POST", auth: (await person("cy")).auth, body: { id: made.json.id } })).status).toBe(404);
    // an app holding the account's read sees neither the invites nor what is shared
    const app = await accountBearer(bo.id, "some-app");
    expect((await a.call("/account/invites", { auth: app })).status).toBe(403);
    expect((await a.call("/account/shared", { auth: app })).status).toBe(403);
    expect((await a.call(`/account/vaults/${v}/people`, { auth: aaron.auth })).json.people.map((p: any) => p.id)).toEqual([bo.id]);
  });

  test("tokens: Parachute's own web app is minted one at the member's level; never admin, never another app", async () => {
    const { a, aaron, bo, v } = await scene();
    await letIn(a, aaron.auth, v, bo.email, "write");
    const t = await ownAppToken(bo.id, `vault:${v}:read vault:${v}:write`);
    expect(t.status, String(t.error)).toBe(200);
    // a guest's first sign-in, straight from the invite (no account sign-in before it): no consent page either
    expect((await ownAppToken(bo.id, `vault:${v}:read`, undefined, { fresh: true })).status).toBe(200);
    expect(decodeJwtPayload(t.access)).toMatchObject({ sub: bo.id, aud: `vault.${v}` });
    expect((await refresh(t.client, t.refresh)).status).toBe(200);
    // admin: never
    expect((await ownAppToken(bo.id, `vault:${v}:admin`)).status).not.toBe(200);
    // another app (a stranger's return address): not in this slice
    const other = await seedApprovedClient({ redirectUris: ["https://notes.example/cb"], clientName: "Notes" });
    const { verifier, challenge } = await makePkce();
    const q = { client_id: other.clientId, redirect_uri: "https://notes.example/cb", response_type: "code", scope: `vault:${v}:read`, code_challenge: challenge, code_challenge_method: "S256", state: "st" };
    const res = await handleAuthorizeGet(db(), authorizeGetReq(q, await seedSession(bo.id)), deps());
    expect(res.headers.get("location") ?? "").toContain("invalid_scope");
    void verifier;
    // a read-only member: read, and no write
    const cy = await person("cy");
    await letIn(a, aaron.auth, v, cy.email, "read", "Cy");
    expect((await ownAppToken(cy.id, `vault:${v}:read`)).status).toBe(200);
    expect((await ownAppToken(cy.id, `vault:${v}:read vault:${v}:write`)).status).not.toBe(200);
  });

  test("the day's invite cap holds under a burst to one address (atomic, not read-then-check)", async () => {
    const { a, aaron, bo, v } = await scene();
    // One address: a new invite replaces the open one, so the per-vault PEOPLE_MAX never bites; the day's cap
    // (INVITES_PER_DAY) is the only thing bounding how many mails the victim gets. Fire many at once: before the fix
    // the cap was a plain SELECT before the write, so a parallel burst each read the same low count and each mailed.
    const N = INVITES_PER_DAY + 10;
    const burst = await Promise.all(
      Array.from({ length: N }, () => inviteBy(a, aaron.auth, v, { email: bo.email, name: "Bo", can: "read", from: "A" })),
    );
    const mailed = burst.filter((r) => r.status === 201 && r.json?.sent === true).length;
    // The security property: no burst can mail past the day's cap (was N without the fix).
    expect(mailed).toBeLessThanOrEqual(INVITES_PER_DAY);
    expect(mailed).toBeGreaterThan(0);
    // Every refused request is a clean refusal, never a 5xx (a regression that errored the losers would hide here).
    for (const r of burst) expect([201, 429, 409, 403]).toContain(r.status);
    // and the cap, once reached, keeps refusing
    expect((await inviteBy(a, aaron.auth, v, { email: bo.email, name: "Bo", can: "read", from: "A" })).json.error).toBe("invite_limit");
  });

  test("owner-only doors stay the owner's: a member can't mint the stateless token, make keys, invite or list people", async () => {
    const { a, aaron, bo, v } = await scene();
    await letIn(a, aaron.auth, v, bo.email);
    expect((await a.call(`/account/vaults/${v}/token`, { method: "POST", auth: bo.auth, body: {} })).status).toBe(403);
    expect((await a.call("/account/keys", { method: "POST", auth: bo.auth, body: { name: "bo-key", vault: v, can: "read" } })).status).toBeGreaterThanOrEqual(400);
    expect((await inviteBy(a, bo.auth, v, { email: "mallory@example.com", name: "Mallory" })).status).toBe(404);
    // even with his own Parachute's token for the vault
    expect((await inviteBy(a, await vaultBearer(bo.id, v, ["read", "write"]), v, { email: "mallory@example.com", name: "Mallory" })).status).toBe(404);
    expect((await a.call(`/account/vaults/${v}/people`, { auth: bo.auth })).status).toBe(404);
    // the owner's own Parachute may: the web app's token (a first-party return), or the installed app's reserved client
    const own = await ownAppToken(aaron.id, `vault:${v}:read`);
    expect(own.status).toBe(200);
    expect((await a.call(`/account/vaults/${v}/people`, { auth: `Bearer ${own.access}` })).status).toBe(200);
    // ... another app holding write may not
    expect((await a.call(`/account/vaults/${v}/people`, { auth: await vaultBearer(aaron.id, v, ["read", "write"]) })).status).toBe(200);
    // the installed app's reserved client (a loopback return any program on the device could hold) needs write for it
    expect((await inviteBy(a, await vaultBearer(aaron.id, v, ["read"]), v, { email: "x@example.com", name: "X" })).status).toBe(401);
    expect((await a.call(`/account/vaults/${v}/people`, { auth: await vaultBearer(aaron.id, v, ["read", "write"], "some-dcr-client") })).status).toBe(401);
  });

  test("End: the member's tokens are revoked, their refresh refused, the vault told; their old edits keep their name", async () => {
    const { a, aaron, bo, v } = await scene();
    await letIn(a, aaron.auth, v, bo.email);
    const t = await ownAppToken(bo.id, `vault:${v}:read vault:${v}:write`);
    const jti = String(decodeJwtPayload(t.access).jti);
    expect((await a.call(`/account/vaults/${v}/names?by=${bo.id}&by=${aaron.id}`, { auth: `Bearer ${t.access}` })).json.names).toEqual({
      [bo.id]: { name: "Bo", you: true },
      [aaron.id]: { name: "Aaron", you: false },
    });

    const ended = await a.call(`/account/vaults/${v}/people/${bo.id}`, { method: "DELETE", auth: aaron.auth });
    expect(ended.json).toMatchObject({ id: bo.id, ended: true, cut_now: true });
    expect(a.cuts().filter((c) => c.barred)).toEqual([expect.objectContaining({ subject: bo.id, barred: true })]);
    expect(await revokedList(a)).toContain(jti);
    expect((await refresh(t.client, t.refresh)).status).toBe(400);
    expect((await ownAppToken(bo.id, `vault:${v}:read`)).status).not.toBe(200);
    expect((await a.call(`/account/vaults/${v}/people/${bo.id}`, { method: "DELETE", auth: aaron.auth })).status).toBe(404);
    // the owner still reads Bo's name on what he wrote
    const names = await a.call(`/account/vaults/${v}/names?by=${bo.id}`, { auth: await vaultBearer(aaron.id, v, ["read"]) });
    expect(names.json.names[bo.id]).toEqual({ name: "Bo", you: false });

    // invited again: let in, the vault told, his old token still refused there
    await letIn(a, aaron.auth, v, bo.email);
    expect(a.cuts().at(-1)).toMatchObject({ subject: bo.id, barred: false });
  });

  test("a former owner invited back is let in at the vault too (the handover had barred them there)", async () => {
    const { a, aaron, bo, v } = await scene();
    // Bo owned a vault and handed it to Aaron: the vault bars Bo
    const w = uniq("bos");
    await seedVault(w, bo.id);
    const o = await a.call(`/account/vaults/${w}/handover`, { method: "POST", auth: bo.auth, body: { to: aaron.email } });
    expect((await a.call(`/account/handovers/${o.json.id}/accept`, { method: "POST", auth: aaron.auth })).status).toBe(200);
    void v;
    await letIn(a, aaron.auth, w, bo.email);
    expect(a.cuts().at(-1)).toMatchObject({ subject: bo.id, barred: false });
  });

  test("End from the one list (person:<id>) is the same End", async () => {
    const { a, aaron, bo, v } = await scene();
    await letIn(a, aaron.auth, v, bo.email);
    const r = await a.call(`/account/vaults/${v}/statements/person:${bo.id}`, { method: "DELETE", auth: aaron.auth });
    expect(r.json).toMatchObject({ id: `person:${bo.id}`, state: "revoked" });
    expect((await a.call(`/account/vaults/${v}/people`, { auth: aaron.auth })).json.people).toEqual([]);
    expect(a.cuts().filter((c) => c.barred)).toEqual([expect.objectContaining({ subject: bo.id, barred: true })]);
  });

  test("Leave: a member ends their own membership with their own token; nobody else's", async () => {
    const { a, aaron, bo, v } = await scene();
    const cy = await person("cy");
    await letIn(a, aaron.auth, v, bo.email);
    await letIn(a, aaron.auth, v, cy.email, "write", "Cy");
    const t = await ownAppToken(bo.id, `vault:${v}:read vault:${v}:write`);
    const left = await a.call(`/account/vaults/${v}/membership`, { method: "DELETE", auth: `Bearer ${t.access}` });
    expect(left.json).toMatchObject({ vault: v, left: true });
    expect(await revokedList(a)).toContain(String(decodeJwtPayload(t.access).jti));
    expect((await a.call(`/account/vaults/${v}/people`, { auth: aaron.auth })).json.people.map((p: any) => p.id)).toEqual([cy.id]);
    // the owner can't "leave" (and so be barred from) their own vault
    expect((await a.call(`/account/vaults/${v}/membership`, { method: "DELETE", auth: aaron.auth })).status).toBe(404);
  });

  test("handover ends every member and takes back every open invite (a one-owner assumption)", async () => {
    const { a, aaron, bo, v } = await scene();
    const fern = await person("fern");
    await letIn(a, aaron.auth, v, bo.email);
    const t = await ownAppToken(bo.id, `vault:${v}:read vault:${v}:write`);
    const pending = codeOf(await inviteBy(a, aaron.auth, v, { email: "dee@example.com", name: "Dee" }));
    const o = await a.call(`/account/vaults/${v}/handover`, { method: "POST", auth: aaron.auth, body: { to: fern.email } });
    expect((await a.call(`/account/handovers/${o.json.id}/accept`, { method: "POST", auth: fern.auth })).status).toBe(200);

    expect(await revokedList(a)).toContain(String(decodeJwtPayload(t.access).jti));
    expect((await refresh(t.client, t.refresh)).status).toBe(400);
    expect(a.cuts().filter((c) => c.barred)).toEqual([expect.objectContaining({ subject: bo.id, barred: true })]);
    expect((await a.call(`/account/vaults/${v}/people`, { auth: fern.auth })).json).toMatchObject({ people: [], invites: [] });
    expect((await a.call("/account/invites/look", { method: "POST", body: { code: pending } })).status).toBe(404);
    expect((await a.call("/account/shared", { auth: bo.auth })).json.vaults).toEqual([]);
    expect(await env.DB.prepare("SELECT ended_how FROM vault_members WHERE user_id = ?").bind(bo.id).first<string>("ended_how")).toBe("handover");

    // handed back to Aaron: Bo's old membership doesn't come back with it
    const back = await a.call(`/account/vaults/${v}/handover`, { method: "POST", auth: fern.auth, body: { to: aaron.email } });
    expect((await a.call(`/account/handovers/${back.json.id}/accept`, { method: "POST", auth: aaron.auth })).status).toBe(200);
    expect((await ownAppToken(bo.id, `vault:${v}:read`)).status).not.toBe(200);
    expect((await a.call("/account/invites/look", { method: "POST", body: { code: pending } })).status).toBe(404);
  });

  test("the token endpoint holds the same line: a code for a shared vault issued to another app is never redeemed", async () => {
    const { a, aaron, bo, v } = await scene();
    await letIn(a, aaron.auth, v, bo.email);
    const other = await seedApprovedClient({ redirectUris: ["https://notes.example/cb"], clientName: "Notes" });
    const { verifier, challenge } = await makePkce();
    const code = await issueAuthCode(env.DB, { clientId: other.clientId, userId: bo.id, redirectUri: "https://notes.example/cb", scopes: [`vault:${v}:read`], codeChallenge: challenge, codeChallengeMethod: "S256" });
    const res = await handleToken(db(), tokenReq({ grant_type: "authorization_code", code: code.code, client_id: other.clientId, redirect_uri: "https://notes.example/cb", code_verifier: verifier }), deps());
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toBe("invalid_scope");
  });

  test("a member's account delete ends their memberships; an owner's account delete stops every member's mint", async () => {
    const { a, aaron, bo, v } = await scene();
    await letIn(a, aaron.auth, v, bo.email);
    const t = await ownAppToken(bo.id, `vault:${v}:read vault:${v}:write`);
    const del = await a.call("/account/delete", { method: "POST", auth: bo.auth, body: { confirm: bo.email } });
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    expect(await revokedList(a)).toContain(String(decodeJwtPayload(t.access).jti));
    expect(a.cuts().filter((c) => c.barred)).toEqual([expect.objectContaining({ subject: bo.id, barred: true })]);
    expect((await env.DB.prepare("SELECT ended_how FROM vault_members WHERE user_id = ?").bind(bo.id).first<string>("ended_how"))).toBe("account_deleted");

    const s2 = await scene();
    await letIn(s2.a, s2.aaron.auth, s2.v, s2.bo.email);
    const t2 = await ownAppToken(s2.bo.id, `vault:${s2.v}:read`);
    expect(t2.status).toBe(200);
    await env.DB.prepare("UPDATE users SET deleted_at = ? WHERE id = ?").bind(new Date().toISOString(), s2.aaron.id).run();
    expect((await refresh(t2.client, t2.refresh)).status).toBe(400);
  });

  test("a vault deleted and its name taken again is not the vault a member was let into", async () => {
    const { a, aaron, bo, v } = await scene();
    await letIn(a, aaron.auth, v, bo.email);
    // the name freed and taken by someone else (a new vault_id), as a delete and a new create would leave it
    const eve = await person("eve");
    await env.DB.prepare("UPDATE vaults SET owner_user_id = ?, vault_id = ? WHERE name = ?").bind(eve.id, crypto.randomUUID(), v).run();
    expect((await ownAppToken(bo.id, `vault:${v}:read`)).status).not.toBe(200);
    expect((await a.call("/account/shared", { auth: bo.auth })).json.vaults).toEqual([]);
  });

  test("limits: ten people a vault, with the open invites; an invite to the same address replaces the open one", async () => {
    const { a, aaron, v } = await scene();
    const first = codeOf(await inviteBy(a, aaron.auth, v, { email: "p0@example.com", name: "P0" }));
    expect((await inviteBy(a, aaron.auth, v, { email: "p0@example.com", name: "P0" })).status).toBe(201);
    expect((await a.call("/account/invites/look", { method: "POST", body: { code: first } })).status).toBe(404);
    for (let i = 1; i < 10; i++) expect((await inviteBy(a, aaron.auth, v, { email: `p${i}@example.com`, name: `P${i}` })).status).toBe(201);
    expect((await inviteBy(a, aaron.auth, v, { email: "p10@example.com", name: "P10" })).json.error).toBe("people_limit");
    // at the limit, a new invite to someone already invited replaces theirs (it isn't one more person) ...
    const again = await inviteBy(a, aaron.auth, v, { email: "p9@example.com", name: "P9" });
    expect(again.status).toBe(201);
    // ... and a refused one leaves every open link working
    expect((await inviteBy(a, aaron.auth, v, { email: "p11@example.com", name: "P11" })).status).toBe(403);
    expect((await a.call("/account/invites/look", { method: "POST", body: { code: codeOf(again) } })).status).toBe(200);
    expect((await a.call(`/account/vaults/${v}/people`, { auth: aaron.auth })).json.invites).toHaveLength(10);
    expect((await inviteBy(a, aaron.auth, v, { email: aaron.email, name: "Me" })).json.error).toBe("that_is_you");
    expect((await inviteBy(a, aaron.auth, v, { email: "x@example.com", name: "You" })).json.error).toBe("invalid_name");
    expect((await inviteBy(a, aaron.auth, v, { email: "x@example.com", name: "X\nBcc: y" })).json.error).toBe("invalid_name");
  });

  test("on a single-owner door only its owner invites, and no code is mailed (the door's own way in: cross-door.test.ts)", async () => {
    await person("first"); // the door's first account is its owner's (door-gate.ts); the next one is anyone else
    const other = await person("solo");
    const v = uniq("solo");
    await seedVault(v, other.id);
    const e = { ...env, OWNER_PUBKEY: "a".repeat(64) };
    // An account that isn't the door's owner is a guest there: it invites nobody, even to a vault it holds.
    const res = await worker.fetch(new Request(`${ISSUER}/account/vaults/${v}/invites`, { method: "POST", headers: { authorization: other.auth, "content-type": "application/json" }, body: JSON.stringify({ email: "x@example.com", name: "X" }) }), e as never);
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error).toBe("guest_account");
    const join = await worker.fetch(new Request(`${ISSUER}/account/invites/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "A".repeat(43) }) }), e as never);
    expect(join.status).toBe(409);
    expect(((await join.json()) as any).error).toBe("no_mail");
  });

  test("taken back before anyone accepts, an invite opens nothing", async () => {
    const { a, aaron, bo, v } = await scene();
    const made = await inviteBy(a, aaron.auth, v, { email: bo.email, name: "Bo" });
    expect((await a.call(`/account/vaults/${v}/invites/${made.json.id}`, { method: "DELETE", auth: aaron.auth })).json).toEqual({ id: made.json.id, taken_back: true });
    const code = codeOf(made);
    expect((await a.call("/account/invites/look", { method: "POST", body: { code } })).status).toBe(404);
    expect((await a.call("/account/invites/join", { method: "POST", body: { code } })).status).toBe(404);
    expect((await a.call("/account/invites/accept", { method: "POST", auth: bo.auth, body: { code } })).status).toBe(404);
  });
});

// T-629: the mailed flow's edges, each untested until the beta audit (AUDIT-CLOUD-VAULT-SHARING.md section 5).
describe("the mailed invite's edges (T-629)", { timeout: 60_000 }, () => {
  const look = (a: ReturnType<typeof app>, code: string) => a.call("/account/invites/look", { method: "POST", body: { code } });
  const join = (a: ReturnType<typeof app>, code: string) => a.call("/account/invites/join", { method: "POST", body: { code } });
  const accept = (a: ReturnType<typeof app>, body: Record<string, unknown>, auth?: string) =>
    a.call("/account/invites/accept", { method: "POST", body, origin: ISSUER, ...(auth ? { auth } : {}) });
  const openInvites = async (a: ReturnType<typeof app>, auth: string, v: string) =>
    (await a.call(`/account/vaults/${v}/people`, { auth })).json.invites as unknown[];

  test("the link is the app's own page on the app's origin, the code in the fragment", async () => {
    // The committed production APP_ORIGIN (wrangler.toml [vars]) is what this suite runs with.
    expect(env.APP_ORIGIN).toBe("https://my.parachute.computer");
    const { a, aaron, bo, v } = await scene();
    const made = await inviteBy(a, aaron.auth, v, { email: bo.email, name: "Bo" });
    expect(made.headers.get("x-parachute-dev-invite-link")).toMatch(/^https:\/\/my\.parachute\.computer\/invite#[A-Za-z0-9_-]{43}$/);
  });

  test("a mail that fails: still 201, sent false, one open invite; inviting the same address again replaces it", async () => {
    const { aaron, bo, v } = await scene();
    const a = app();
    const throwing = { ...env, EMAIL: { send: async () => { throw new Error("mail is down"); } }, VAULT_SERVICE: { fetch: async () => Response.json({ ok: true }) } };
    const post = () =>
      worker.fetch(
        new Request(`${ISSUER}/account/vaults/${v}/invites`, { method: "POST", headers: { authorization: aaron.auth, "content-type": "application/json" }, body: JSON.stringify({ email: bo.email, name: "Bo" }) }),
        throwing as never,
      );
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const first = await post();
      expect(first.status).toBe(201);
      expect(((await first.json()) as any).sent).toBe(false);
      const firstCode = first.headers.get("x-parachute-dev-invite-link")!.split("#")[1]!;
      expect(await openInvites(a, aaron.auth, v)).toHaveLength(1);
      const second = await post();
      expect(second.status).toBe(201);
      expect(((await second.json()) as any).sent).toBe(false);
      expect(await openInvites(a, aaron.auth, v)).toHaveLength(1);
      expect((await look(a, firstCode)).status).toBe(404);
      expect((await look(a, second.headers.get("x-parachute-dev-invite-link")!.split("#")[1]!)).status).toBe(200);
    } finally {
      err.mockRestore();
    }
  });

  test("the code mailed by join says where the notebook is after: the app's origin, as the invite's link", async () => {
    const { aaron, v } = await scene();
    const raws: string[] = [];
    const capturing = {
      ...env,
      EMAIL: { send: async (m: Record<string, unknown>) => { raws.push(String(m["EmailMessage::raw"] ?? m.raw ?? "")); return { messageId: "x" }; } },
      VAULT_SERVICE: { fetch: async () => Response.json({ ok: true }) },
    };
    const go = (path: string, init: { auth?: string; body: unknown }) =>
      worker.fetch(
        new Request(`${ISSUER}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(init.auth ? { authorization: init.auth } : {}) }, body: JSON.stringify(init.body) }),
        capturing as never,
      );
    const made = await go(`/account/vaults/${v}/invites`, { auth: aaron.auth, body: { email: `${uniq("dee")}@example.com`, name: "Dee", from: "Aaron" } });
    expect(made.status).toBe(201);
    expect((await go("/account/invites/join", { body: { code: made.headers.get("x-parachute-dev-invite-link")!.split("#")[1]! } })).status).toBe(200);
    expect(raws).toHaveLength(2);
    const [invite, joinCode] = await Promise.all(raws.map((r) => PostalMime.parse(r)));
    const home = `Once you've joined, your notebook is at ${env.APP_ORIGIN}: sign in with this address.`;
    expect(invite!.text).toContain(home);
    expect(joinCode!.subject).toMatch(/^Your code for /);
    expect(joinCode!.text).toContain(home);
    expect(joinCode!.replyTo?.[0]?.address).toBe("hello@parachute.computer");
  });

  test("the link after joining: look and join answer no_invite; accept by the same account answers already", async () => {
    const { a, aaron, bo, v } = await scene();
    const { code } = await letIn(a, aaron.auth, v, bo.email);
    for (const res of [await look(a, code), await join(a, code)]) {
      expect(res.status).toBe(404);
      expect(res.json.error).toBe("no_invite");
    }
    const again = await accept(a, { code }, bo.auth);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ vault: v, already: true });
  });

  test("guess limits: five wrong codes are bad_code; the sixth, right, is too_many_tries; nobody is let in", async () => {
    const { a, aaron, v } = await scene();
    const dee = `${uniq("dee")}@example.com`;
    const code = codeOf(await inviteBy(a, aaron.auth, v, { email: dee, name: "Dee" }));
    const right = (await join(a, code)).headers.get("x-parachute-dev-magic-code")!;
    const wrong = right === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      const res = await accept(a, { code, signin_code: wrong });
      expect(res.status, `try ${i + 1}`).toBe(401);
      expect(res.json.error).toBe("bad_code");
    }
    const locked = await accept(a, { code, signin_code: right });
    expect(locked.status).toBe(429);
    expect(locked.json.error).toBe("too_many_tries");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM vault_members WHERE vault_name = ?").bind(v).first<number>("n")).toBe(0);
  });

  test("the join throttle: six joins all answer 200; five mail a code, the sixth does not", async () => {
    const { a, aaron, v } = await scene();
    const code = codeOf(await inviteBy(a, aaron.auth, v, { email: `${uniq("dee")}@example.com`, name: "Dee" }));
    const mailed: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await join(a, code);
      expect(res.status).toBe(200);
      mailed.push(res.headers.get("x-parachute-dev-magic-code") !== null);
    }
    expect(mailed).toEqual([true, true, true, true, true, false]);
  });

  test("refusals: invalid_email, invalid_can, invalid_from, already_member, vault_busy", async () => {
    const { a, aaron, bo, v } = await scene();
    const refused = async (body: Record<string, unknown>, vault = v) => (await inviteBy(a, aaron.auth, vault, body)).json.error;
    expect(await refused({ email: "not-an-address", name: "X" })).toBe("invalid_email");
    expect(await refused({ email: "x@example.com", name: "X", can: "admin" })).toBe("invalid_can");
    expect(await refused({ email: "x@example.com", name: "X", from: "A\nB" })).toBe("invalid_from");
    await letIn(a, aaron.auth, v, bo.email);
    expect(await refused({ email: bo.email, name: "Bo" })).toBe("already_member");
    const busy = uniq("busy");
    await seedVault(busy, aaron.id);
    await env.DB.prepare("UPDATE vaults SET import_pending_at = ? WHERE name = ?").bind(new Date().toISOString(), busy).run();
    expect(await refused({ email: "x@example.com", name: "X" }, busy)).toBe("vault_busy");
  });

  test("an expired invite: look, join and accept all answer no_invite", async () => {
    const { a, aaron, bo, v } = await scene();
    const made = await inviteBy(a, aaron.auth, v, { email: bo.email, name: "Bo" });
    const code = codeOf(made);
    // join while it's open, so accept has a real code to try once it has run out
    const signin = (await join(a, code)).headers.get("x-parachute-dev-magic-code")!;
    await env.DB.prepare("UPDATE vault_invites SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 60_000).toISOString(), made.json.id).run();
    for (const res of [await look(a, code), await join(a, code), await accept(a, { code, signin_code: signin }), await accept(a, { code }, bo.auth)]) {
      expect(res.status).toBe(404);
      expect(res.json.error).toBe("no_invite");
    }
  });

  test("an invitee with 2FA is let in, but not signed in by the code: no session", async () => {
    const { a, aaron, bo, v } = await scene();
    await env.DB.prepare("UPDATE users SET totp_secret = 'JBSWY3DPEHPK3PXP', totp_enrolled_at = ? WHERE id = ?").bind(new Date().toISOString(), bo.id).run();
    const code = codeOf(await inviteBy(a, aaron.auth, v, { email: bo.email, name: "Bo" }));
    const signin = (await join(a, code)).headers.get("x-parachute-dev-magic-code")!;
    const ok = await accept(a, { code, signin_code: signin });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ vault: v, signed_in: false });
    expect(ok.headers.get("set-cookie")).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM vault_members WHERE vault_name = ? AND user_id = ? AND ended_at IS NULL").bind(v, bo.id).first<number>("n")).toBe(1);
  });
});

// T-476, the fresh-eyes review's finding 2: a token for a vault whose subject isn't its owner says `member: true`, and
// the vault then refuses its holder any change to the vault's shape (workers/vault test/guest-shape.test.ts). Signed at
// the one place tokens are made (tokens.ts signAccessToken), so every path carries it and no caller sets it.
describe("a member's token says member", { timeout: 60_000 }, () => {
  test("the member's own app, at first mint and after a refresh; never the owner's; never a caller's say", async () => {
    const { a, aaron, bo, v } = await scene();
    await letIn(a, aaron.auth, v, bo.email);
    const t = await ownAppToken(bo.id, `vault:${v}:read vault:${v}:write`);
    expect(t.status).toBe(200);
    expect(decodeJwtPayload(t.access)).toMatchObject({ sub: bo.id, aud: `vault.${v}`, member: true });
    const again = (await (await refresh(t.client, t.refresh)).json()) as { access_token: string };
    expect(decodeJwtPayload(again.access_token)).toMatchObject({ sub: bo.id, member: true });
    // the owner: the app's token, and one signed for a vault they own by any path
    const own = await ownAppToken(aaron.id, `vault:${v}:read vault:${v}:write`);
    expect(own.status).toBe(200);
    expect("member" in decodeJwtPayload(own.access)).toBe(false);
    const sign = (sub: string, name: string) =>
      signAccessToken(env.DB, { sub, scopes: [`vault:${name}:write`], audience: `vault.${name}`, clientId: "x", issuer: ISSUER, vaultScope: [name], ttlSeconds: 60 });
    expect("member" in decodeJwtPayload((await sign(aaron.id, v)).token)).toBe(false);
    // anyone else, by any path, and a vault with no row (nobody's)
    expect(decodeJwtPayload((await sign(bo.id, v)).token).member).toBe(true);
    expect(decodeJwtPayload((await sign(aaron.id, `no-such-${v}`)).token).member).toBe(true);
    // the account token reaches no vault by itself: no claim
    const acct = await signAccessToken(env.DB, { sub: bo.id, scopes: [`account:${bo.id}:admin`], audience: ACCOUNT_TOKEN_AUDIENCE, clientId: "x", issuer: ISSUER, vaultScope: [], ttlSeconds: 60 });
    expect("member" in decodeJwtPayload(acct.token)).toBe(false);
  });
});

// T-576: PR #498 moved all hosted web app browsers onto the shared reserved `parachute-web` client id.
// If a collaborator's token also stamps `key.name = "parachute-web"`, the owner's web app sees
// `isSelf("parachute-web", "key:parachute-web") === true` and misattributes the collaborator's edits to "You, here".
describe("a member's parachute-web writes stay attributed to the member, never the owner's 'You, here' (T-576)", { timeout: 60_000 }, () => {
  test("a non-owner collaborator signing in through parachute-web gets a distinct person key (not parachute-web), while the owner keeps parachute-web", async () => {
    const { a, aaron, bo, v } = await scene();
    const cy = await person("cy");
    await letIn(a, aaron.auth, v, bo.email, "write", "Bo");
    await letIn(a, aaron.auth, v, cy.email, "write", "Cy");

    // Owner signing in via parachute-web keeps key.name = "parachute-web", kind = "person" ("You, here" in owner's app).
    const ownerTok = await ownAppToken(aaron.id, `vault:${v}:read vault:${v}:write`);
    expect(ownerTok.status).toBe(200);
    const ownerClaims = decodeJwtPayload(ownerTok.access);
    expect(ownerClaims.client_id).toBe("parachute-web");
    expect(ownerClaims.key).toEqual({ name: "parachute-web", kind: "person" });
    expect(ownerClaims.key_label).toBe("Parachute");
    expect("member" in ownerClaims).toBe(false);

    // Collaborator Bo signing in via parachute-web keeps client_id "parachute-web" and kind "person",
    // but gets his own key name (never "parachute-web"), so the owner's Changes attributes his edits to "Bo".
    const boTok = await ownAppToken(bo.id, `vault:${v}:read vault:${v}:write`);
    expect(boTok.status).toBe(200);
    const boClaims = decodeJwtPayload(boTok.access);
    expect(boClaims.client_id).toBe("parachute-web");
    expect(boClaims.member).toBe(true);
    expect(boClaims.key).toEqual({ name: bo.id, kind: "person" });
    expect(boClaims.key_label).toBe("Parachute");

    // Refresh keeps the exact same member key stamp.
    const boRefreshRes = await refresh(boTok.client, boTok.refresh);
    expect(boRefreshRes.status).toBe(200);
    const boFresh = decodeJwtPayload(((await boRefreshRes.json()) as { access_token: string }).access_token);
    expect(boFresh.client_id).toBe("parachute-web");
    expect(boFresh.member).toBe(true);
    expect(boFresh.key).toEqual({ name: bo.id, kind: "person" });
    expect(boFresh.key_label).toBe("Parachute");

    // Second collaborator Cy gets her own distinct person key (never colliding with owner or Bo).
    const cyTok = await ownAppToken(cy.id, `vault:${v}:read vault:${v}:write`);
    expect(cyTok.status).toBe(200);
    const cyClaims = decodeJwtPayload(cyTok.access);
    expect(cyClaims.key).toEqual({ name: cy.id, kind: "person" });
    expect((cyClaims.key as { name: string }).name).not.toBe((boClaims.key as { name: string }).name);

    // Owner reading /names resolves Bo to "Bo" (you: false) and self to you: true.
    const names = await a.call(`/account/vaults/${v}/names?by=${bo.id}&by=${aaron.id}`, { auth: `Bearer ${ownerTok.access}` });
    expect(names.json.names).toEqual({
      [bo.id]: { name: "Bo", you: false },
      [aaron.id]: { name: "Aaron", you: true },
    });

    // Bo signing into his OWN vault via parachute-web still gets key.name = "parachute-web" ("You, here" in his own vault).
    const boVault = uniq("bohome");
    await seedVault(boVault, bo.id);
    const boOwnTok = await ownAppToken(bo.id, `vault:${boVault}:read vault:${boVault}:write`);
    expect(boOwnTok.status).toBe(200);
    const boOwnClaims = decodeJwtPayload(boOwnTok.access);
    expect(boOwnClaims.key).toEqual({ name: "parachute-web", kind: "person" });
    expect("member" in boOwnClaims).toBe(false);
  });
});
