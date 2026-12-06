/**
 * T-576 (Mythos phase 2, P0-1 hardening): a live session alone doesn't link a sign-in key or give a vault away. Both
 * take an account token minted from a sign-in at most ten minutes old (account-api.ts requireRecentSignIn): the token
 * carries the session's own sign-in time as `auth_time` (account-token.ts), or now when a key signed the mint itself.
 * A session signed in weeks ago still mints a token, and that token still does everything else; for these two the
 * person signs in again and retries.
 *
 * The real worker router end to end: a password sign-in at POST /login, the cookie exchanged at POST /account/token,
 * then POST /account/pubkeys and POST /account/vaults/<name>/handover. Only the vault worker is stubbed (handover
 * calls nothing on it at offer time); time is moved by ageing the session row.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { schnorr } from "@noble/curves/secp256k1.js";
import worker from "../src/index.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { RECENT_SIGN_IN_SECONDS } from "../src/sessions.ts";
import { signAccessToken } from "../src/tokens.ts";
import { ISSUER, decodeJwtPayload, seedUser, seedVault } from "./helpers.ts";

const CSRF = "csrf-step-up";
const PASSWORD = "correct horse battery";
const e = { ...env, VAULT_SERVICE: { fetch: async () => Response.json({}) } } as never;

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
async function sha256Hex(s: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}
function nostrKey() {
  const secret = schnorr.utils.randomSecretKey();
  return { secret, pubkey: hex(schnorr.getPublicKey(secret)) };
}
type Key = ReturnType<typeof nostrKey>;
async function signEvent(key: Key, tags: string[][]) {
  const unsigned = { pubkey: key.pubkey, created_at: Math.floor(Date.now() / 1000), kind: 27235, tags, content: "" };
  const id = await sha256Hex(JSON.stringify([0, unsigned.pubkey, unsigned.created_at, unsigned.kind, unsigned.tags, unsigned.content]));
  return { ...unsigned, id, sig: hex(schnorr.sign(fromHex(id), key.secret)) };
}
const linkProof = (key: Key, accountId: string) =>
  signEvent(key, [["u", `${ISSUER}/account/pubkeys`], ["method", "POST"], ["account", accountId], ["nonce", hex(crypto.getRandomValues(new Uint8Array(16)))]]);
async function nip98(key: Key, url: string, method: string) {
  const ev = await signEvent(key, [["u", url], ["method", method], ["nonce", hex(crypto.getRandomValues(new Uint8Array(16)))]]);
  return `Nostr ${btoa(JSON.stringify(ev)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

async function call(path: string, init: { method?: string; auth?: string; body?: unknown; cookie?: string } = {}) {
  const res = await worker.fetch(
    new Request(`${ISSUER}${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(init.auth ? { authorization: init.auth } : {}),
        ...(init.cookie ? { cookie: init.cookie, origin: ISSUER } : {}),
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    e,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json };
}

/** A password sign-in at the console's own POST /login, as a browser does it: the new session's id. */
async function signIn(email: string): Promise<string> {
  const res = await worker.fetch(
    new Request(`${ISSUER}/login`, {
      method: "POST",
      body: new URLSearchParams({ __csrf: CSRF, email, password: PASSWORD }),
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: `parachute_id_csrf=${CSRF}`, origin: ISSUER },
    }),
    e,
  );
  const session = /parachute_id_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  expect(session, `sign-in answered ${res.status}`).toBeTruthy();
  return session!;
}

/** The app's exchange of its session cookie for the account token (POST /account/token, CSRF + same origin). */
async function accountToken(sessionId: string): Promise<string> {
  const r = await call("/account/token", { method: "POST", cookie: `parachute_id_session=${sessionId}; parachute_id_csrf=${CSRF}`, body: { __csrf: CSRF } });
  expect(r.status).toBe(200);
  return r.json.token as string;
}

/** The session signed in `minutes` ago (a slide moves only expires_at, so created_at is the sign-in). */
const age = (sessionId: string, minutes: number) =>
  env.DB.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").bind(new Date(Date.now() - minutes * 60_000).toISOString(), sessionId).run();
const linked = (pubkey: string) => env.DB.prepare("SELECT user_id FROM user_pubkeys WHERE pubkey = ?").bind(pubkey).first<string>("user_id");

let seq = 0;
async function person(name: string) {
  const email = `${name}-${Date.now().toString(36)}${seq++}@example.com`;
  const { id } = await seedUser(email, PASSWORD);
  return { id, email };
}

describe("linking a sign-in key takes a recent sign-in", () => {
  test("a session signed in weeks ago is refused step_up_required and links nothing; signing in again links it", async () => {
    const p = await person("old-session");
    const session = await signIn(p.email);
    await age(session, 60 * 24 * 21);
    const stale = await accountToken(session);
    // The token is still the account's: it lists the keys.
    expect((await call("/account/pubkeys", { auth: `Bearer ${stale}` })).status).toBe(200);
    expect(decodeJwtPayload(stale).auth_time).toBeLessThan(Math.floor(Date.now() / 1000) - RECENT_SIGN_IN_SECONDS);

    const key = nostrKey();
    const refused = await call("/account/pubkeys", { method: "POST", auth: `Bearer ${stale}`, body: { event: await linkProof(key, p.id) } });
    expect(refused.status).toBe(403);
    expect(refused.json).toMatchObject({ error: "step_up_required", max_age: RECENT_SIGN_IN_SECONDS });
    expect(refused.json.message).toMatch(/sign in again/);
    expect(await linked(key.pubkey)).toBeNull();

    // The step-up is a sign-in: a password here (an emailed code or link does the same, each makes a new session).
    const fresh = await accountToken(await signIn(p.email));
    const ok = await call("/account/pubkeys", { method: "POST", auth: `Bearer ${fresh}`, body: { event: await linkProof(key, p.id) } });
    expect(ok.status).toBe(201);
    expect(await linked(key.pubkey)).toBe(p.id);
  });

  test("a sign-in just now links at once: the first run is not slowed", async () => {
    const p = await person("first-run");
    const token = await accountToken(await signIn(p.email));
    const key = nostrKey();
    expect((await call("/account/pubkeys", { method: "POST", auth: `Bearer ${token}`, body: { event: await linkProof(key, p.id) } })).status).toBe(201);
  });

  test("the window's edge: nine minutes links, eleven doesn't", async () => {
    const p = await person("edge");
    const session = await signIn(p.email);
    await age(session, 9);
    const k1 = nostrKey();
    expect((await call("/account/pubkeys", { method: "POST", auth: `Bearer ${await accountToken(session)}`, body: { event: await linkProof(k1, p.id) } })).status).toBe(201);
    await age(session, 11);
    const k2 = nostrKey();
    expect((await call("/account/pubkeys", { method: "POST", auth: `Bearer ${await accountToken(session)}`, body: { event: await linkProof(k2, p.id) } })).status).toBe(403);
  });

  test("a key's own sign-in is recent: the owner of a linked key links a spare with no session", async () => {
    const p = await person("key-owner");
    const main = nostrKey();
    await env.DB.prepare("INSERT INTO user_pubkeys (pubkey, user_id, label, created_at) VALUES (?, ?, 'main', ?)").bind(main.pubkey, p.id, new Date().toISOString()).run();
    const minted = await call("/account/token", { method: "POST", auth: await nip98(main, `${ISSUER}/account/token`, "POST") });
    expect(minted.status).toBe(200);
    const spare = nostrKey();
    expect((await call("/account/pubkeys", { method: "POST", auth: `Bearer ${minted.json.token}`, body: { event: await linkProof(spare, p.id) } })).status).toBe(201);
  });

  test("a token with no auth_time (minted before it existed) is refused the same way", async () => {
    const p = await person("no-auth-time");
    const s = await signAccessToken(env.DB, {
      sub: p.id,
      scopes: [`account:${p.id}:admin`],
      audience: ACCOUNT_TOKEN_AUDIENCE,
      clientId: ACCOUNT_TOKEN_CLIENT_ID,
      issuer: ISSUER,
      vaultScope: [],
      ttlSeconds: 600,
      emailVerified: true,
    });
    const key = nostrKey();
    const r = await call("/account/pubkeys", { method: "POST", auth: `Bearer ${s.token}`, body: { event: await linkProof(key, p.id) } });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("step_up_required");
  });

  test("removing a key needs no step-up: an old session can still take a key off", async () => {
    const p = await person("unlink");
    const key = nostrKey();
    await env.DB.prepare("INSERT INTO user_pubkeys (pubkey, user_id, label, created_at) VALUES (?, ?, 'x', ?)").bind(key.pubkey, p.id, new Date().toISOString()).run();
    const session = await signIn(p.email);
    await age(session, 60 * 24);
    expect((await call(`/account/pubkeys/${key.pubkey}`, { method: "DELETE", auth: `Bearer ${await accountToken(session)}` })).status).toBe(200);
    expect(await linked(key.pubkey)).toBeNull();
  });
});

describe("handing a vault over takes a recent sign-in", () => {
  test("an old session's offer is refused and makes no offer; a fresh sign-in's goes through", async () => {
    const p = await person("giver");
    const to = await person("taker");
    const vault = `gift-${Date.now().toString(36)}${seq++}`;
    await seedVault(vault, p.id);
    const session = await signIn(p.email);
    await age(session, 60 * 24 * 3);
    const stale = await call(`/account/vaults/${vault}/handover`, { method: "POST", auth: `Bearer ${await accountToken(session)}`, body: { to: to.email } });
    expect(stale.status).toBe(403);
    expect(stale.json.error).toBe("step_up_required");
    expect((await call("/account/handovers", { auth: `Bearer ${await accountToken(session)}` })).json.outgoing).toEqual([]);

    const ok = await call(`/account/vaults/${vault}/handover`, { method: "POST", auth: `Bearer ${await accountToken(await signIn(p.email))}`, body: { to: to.email } });
    expect(ok.status).toBe(201);
    // Withdrawing it is not gated: taking an offer back is the safe direction.
    expect((await call(`/account/vaults/${vault}/handover`, { method: "DELETE", auth: `Bearer ${await accountToken(session)}` })).status).toBe(200);
  });
});

// The review's chain (T-576 round 1): an old cookie sets a password it knows, signs in with it, and holds a fresh
// session. Setting a password is itself a way to make a sign-in, so it takes a recent sign-in too.
describe("setting a password takes a recent sign-in", () => {
  const setPassword = (sessionId: string, password: string) =>
    worker.fetch(
      new Request(`${ISSUER}/console/security`, {
        method: "POST",
        body: new URLSearchParams({ __csrf: CSRF, action: "set-password", password }),
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: `parachute_id_session=${sessionId}; parachute_id_csrf=${CSRF}`, origin: ISSUER },
      }),
      e,
    );
  const passwordSignIn = (email: string, password: string) =>
    worker.fetch(
      new Request(`${ISSUER}/login`, {
        method: "POST",
        body: new URLSearchParams({ __csrf: CSRF, email, password }),
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: `parachute_id_csrf=${CSRF}`, origin: ISSUER },
      }),
      e,
    );

  test("an old cookie can't set a password and sign in fresh with it; a recent sign-in can set one", async () => {
    const p = await person("old-cookie");
    const session = await signIn(p.email);
    await age(session, 60 * 24 * 21);
    const refused = await setPassword(session, "thief-chosen-pw1");
    expect(refused.status).toBe(200);
    expect(await refused.text()).toContain("sign in again first");
    expect((await passwordSignIn(p.email, "thief-chosen-pw1")).headers.get("set-cookie") ?? "").not.toContain("parachute_id_session=");
    // so the old cookie still mints only a stale token, which links nothing
    const key = nostrKey();
    expect((await call("/account/pubkeys", { method: "POST", auth: `Bearer ${await accountToken(session)}`, body: { event: await linkProof(key, p.id) } })).status).toBe(403);

    const fresh = await signIn(p.email);
    const ok = await setPassword(fresh, "owner-chosen-pw1");
    expect(await ok.text()).toContain("Password updated");
    expect((await passwordSignIn(p.email, "owner-chosen-pw1")).headers.get("set-cookie") ?? "").toContain("parachute_id_session=");
  });
});
