/**
 * T-668 3.1: the Cloud push sender, under workerd with the real D1.
 *
 *   - the first-party gate on /account/push/*: the account token (session-minted, `parachute-account`, admin), the
 *     native app's `account:<id>:push` under `parachute-app`, and the web app's own vault token (`parachute-web`,
 *     admin, a vault the person owns); every other credential 401/403s;
 *   - registration: where an endpoint may point (SSRF), its keys, an endpoint never moving between accounts, the
 *     device cap, unknown fields ignored, `visible_only` as the app sends it (0/1);
 *   - Send Test: the three-state answer, six an hour, 410 prunes, 429 sets quiet_until, 5xx counts a failure;
 *   - delivery (the `Push` entrypoint's work): sealed at 1,638 bytes and opened with the device's keys, `detail`,
 *     `visible_only`, the `read` push, membership and mutes checked at send time, and no words in any log line;
 *   - the vendored @openparachute/push passes its own conformance (RFC 8291 vector, fixed size, none has no words);
 *   - account delete and vault delete leave no push row.
 */
import { SELF, env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { conformance, newReceiver, newVapidKeys, open, SEALED_BYTES, verifyVapid, type Keys, type Receiver } from "@openparachute/push";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import { DELETE_UNDO_WINDOW_MS, handleAccountDelete, runAccountDeleteSweep } from "../src/account-delete.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { APP_CLIENT_ID } from "../src/account-descriptor.ts";
import { WEB_CLIENT_ID } from "../src/clients.ts";
import type { Env } from "../src/env.ts";
import { deliverBatch } from "../src/push-entrypoint.ts";
import { PUSH_TEST_MAX_PER_HOUR, routeAccountPush } from "../src/push-routes.ts";
import { FAIL_BACKOFF_BASE_MS, FAIL_BACKOFF_MAX_MS, MAX_PUSH_DEVICES_PER_USER } from "../src/push-store.ts";
import { DEFAULT_QUIET_MS, MAX_QUIET_MS, MIN_QUIET_MS, PUSH_SEND_CONCURRENCY, PUSH_TIMEOUT_MS } from "../src/push-send.ts";
import { signAccessToken } from "../src/tokens.ts";
import { deleteVaultD1Rows } from "../src/vaults.ts";
import { DRIP_CRON, handleScheduled } from "../src/ops.ts";
import app from "../src/index.ts";
import { CSRF, ISSUER, REDIRECT_URI, db, deps, mintInitialPair, seedApprovedClient, seedOwnWebClient, seedSession, seedUser, seedVault } from "./helpers.ts";

let PENV: Env;
let VAPID_PUBLIC: string;

beforeAll(async () => {
  const k = await newVapidKeys();
  VAPID_PUBLIC = k.publicKey;
  PENV = { ...(env as unknown as Env), PUSH_VAPID_KEYS: JSON.stringify([{ key_id: "k1", public_key: k.publicKey, private_key: k.privateKey }]) };
});

// --- the network a push goes to ---------------------------------------------------------------------------------------

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}
function pushService(answer: (url: string) => Response = () => new Response(null, { status: 201 })) {
  const sent: Sent[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    sent.push({ url: req.url, headers: Object.fromEntries(req.headers), body: new Uint8Array(await req.arrayBuffer()) });
    return answer(req.url);
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

// --- credentials -------------------------------------------------------------------------------------------------------

async function sign(sub: string, scopes: string[], audience: string, clientId: string, extra: { permissions?: Record<string, unknown> } = {}): Promise<string> {
  return (await signAccessToken(db(), { sub, scopes, audience, clientId, issuer: ISSUER, vaultScope: [], ttlSeconds: 600, ...extra })).token;
}
const accountToken = (sub: string, verb = "admin", accountId = sub) => sign(sub, [`account:${accountId}:${verb}`], ACCOUNT_TOKEN_AUDIENCE, ACCOUNT_TOKEN_CLIENT_ID);
const appPushToken = (sub: string) => sign(sub, [`account:${sub}:push`], ACCOUNT_TOKEN_AUDIENCE, APP_CLIENT_ID);
const webVaultToken = (sub: string, vault: string, verb = "admin") => sign(sub, [`vault:${vault}:${verb}`], `vault.${vault}`, WEB_CLIENT_ID);

/** The account token as minted two seconds on: after a sign-out everywhere that just ran (iat is in whole seconds). */
const laterAccountToken = async (sub: string) =>
  (await signAccessToken(db(), { sub, scopes: [`account:${sub}:admin`], audience: ACCOUNT_TOKEN_AUDIENCE, clientId: ACCOUNT_TOKEN_CLIENT_ID, issuer: ISSUER, vaultScope: [], ttlSeconds: 600, now: () => new Date(Date.now() + 2_000) })).token;
async function signOutEverywhere(userId: string): Promise<Response> {
  const sessionId = await seedSession(userId);
  return app.fetch(
    new Request(`${ISSUER}/console/sign-out-everywhere`, {
      method: "POST",
      body: new URLSearchParams({ __csrf: CSRF }),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ISSUER, cookie: `parachute_id_csrf=${CSRF}; parachute_id_session=${sessionId}` },
    }),
    env,
  );
}

let n = 0;
async function person(prefix = "p"): Promise<{ id: string; token: string }> {
  const { id } = await seedUser(`${prefix}-${++n}-${crypto.randomUUID().slice(0, 8)}@example.com`);
  return { id, token: await accountToken(id) };
}

// --- the routes --------------------------------------------------------------------------------------------------------

function call(method: string, path: string, token: string | null, body?: unknown, opts: { env?: Env; fetch?: typeof fetch; now?: () => number } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const req = new Request(`${ISSUER}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return routeAccountPush(db(), req, { oauth: deps(), env: opts.env ?? PENV, fetch: opts.fetch, now: opts.now }).then((r) => r!);
}

interface Device {
  id: string;
  keys: Keys;
  receiver: Receiver;
  endpoint: string;
}
async function register(token: string, over: Record<string, unknown> = {}): Promise<Device & { res: Response; json: any }> {
  const { keys, receiver } = await newReceiver();
  const endpoint = (over.endpoint as string) ?? `https://ntfy.example.org/up${crypto.randomUUID().replace(/-/g, "")}`;
  const res = await call("POST", "/account/push/devices", token, { endpoint, keys, key_id: "k1", platform: "android", label: "Pixel 9", ...over });
  const json = (await res.clone().json()) as any;
  return { id: json.id, keys, receiver, endpoint, res, json };
}

const row = (id: string) => db().prepare("SELECT * FROM push_devices WHERE id = ?").bind(id).first<Record<string, any>>();
const opened = async (s: Sent, r: Receiver) => JSON.parse(new TextDecoder().decode(await open(s.body, r)));

afterEach(() => vi.restoreAllMocks());

describe("the first-party gate", () => {
  test("a missing or foreign bearer is 401", async () => {
    expect((await call("GET", "/account/push/key", null)).status).toBe(401);
    expect((await call("GET", "/account/push/key", "not-a-jwt")).status).toBe(401);
  });

  test("the account token (session-minted, admin) passes, and /key says which key, relay and account", async () => {
    const p = await person();
    const res = await call("GET", "/account/push/key", p.token);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ key_id: "k1", vapid: VAPID_PUBLIC, account_id: p.id, relay: "https://push.parachute.computer", play: "webpush" });
  });

  test("the native app's push token and the web app's own vault token pass", async () => {
    const p = await person();
    expect((await call("GET", "/account/push/key", await appPushToken(p.id))).status).toBe(200);
    await seedVault(`pv${n}`, p.id);
    expect((await call("GET", "/account/push/key", await webVaultToken(p.id, `pv${n}`))).status).toBe(200);
  });

  test("everything else is 403 first_party_required", async () => {
    const p = await person();
    const other = await person();
    const vault = `pg${n}`;
    await seedVault(vault, p.id);
    const thirdParty = (await seedApprovedClient({ clientName: "Some App" })).clientId;
    const refused = [
      await accountToken(p.id, "read"), // read-only account token
      await accountToken(p.id, "admin", other.id), // names another account
      await sign(p.id, [`account:${p.id}:push`], ACCOUNT_TOKEN_AUDIENCE, ACCOUNT_TOKEN_CLIENT_ID), // push scope, wrong client
      await sign(p.id, [`account:${p.id}:admin`], ACCOUNT_TOKEN_AUDIENCE, thirdParty), // an OAuth app at the account door
      await sign(p.id, [`account:${p.id}:admin`], ACCOUNT_TOKEN_AUDIENCE, ACCOUNT_TOKEN_CLIENT_ID, { permissions: { admin_pubkey: "ab".repeat(32) } }), // an owner key's
      await sign(p.id, [`vault:${vault}:admin`], `vault.${vault}`, thirdParty), // an OAuth app's vault token
      await webVaultToken(other.id, vault), // a vault the caller doesn't own
    ];
    for (const t of refused) {
      const res = await call("GET", "/account/push/devices", t);
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).error).toBe("first_party_required");
    }
  });

  test("the web app's ordinary vault token (read or write) passes for its owner and for a member in force; an ended member's is refused", async () => {
    const owner = await person();
    const member = await person();
    const vault = `pm${n}`;
    await seedVault(vault, owner.id);
    expect((await call("GET", "/account/push/devices", await webVaultToken(owner.id, vault, "write"))).status).toBe(200);
    expect((await call("GET", "/account/push/devices", await webVaultToken(owner.id, vault, "read"))).status).toBe(200);
    const vid = (await db().prepare("SELECT vault_id FROM vaults WHERE name = ?").bind(vault).first<{ vault_id: string }>())!.vault_id;
    await db()
      .prepare("INSERT INTO vault_members (vault_id, vault_name, user_id, owner_user_id, name, can, created_at) VALUES (?, ?, ?, ?, 'Guest', 'write', ?)")
      .bind(vid, vault, member.id, owner.id, new Date().toISOString())
      .run();
    const mt = await webVaultToken(member.id, vault, "write");
    expect((await call("GET", "/account/push/devices", mt)).status).toBe(200);
    await db().prepare("UPDATE vault_members SET ended_at = ?, ended_how = 'ended' WHERE vault_id = ? AND user_id = ?").bind(new Date().toISOString(), vid, member.id).run();
    expect((await call("GET", "/account/push/devices", mt)).status).toBe(403);
  });

  test("through the worker, as the app does it: a parachute-web token from the token endpoint registers a device; preflight answers", async () => {
    const p = await person();
    const { clientId } = await seedOwnWebClient([REDIRECT_URI, `${ISSUER}/oauth/callback`]);
    const vault = `pw${n}`;
    const pair = await mintInitialPair(clientId, p.id, { scope: `vault:${vault}:read vault:${vault}:write` });
    const worker = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ISSUER}${path}`, init), PENV);
    const auth = { authorization: `Bearer ${pair.access_token}` };
    const key = await worker("/account/push/key", { headers: auth });
    expect(key.status, await key.clone().text()).toBe(200);
    expect(((await key.json()) as any).account_id).toBe(p.id);
    const { keys } = await newReceiver();
    const reg = await worker("/account/push/devices", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ endpoint: `https://ntfy.example.org/up${crypto.randomUUID()}`, keys, key_id: "k1", platform: "android", label: "Parachute on Android", detail: "preview", visible_only: 0 }),
    });
    expect(reg.status, await reg.clone().text()).toBe(201);
    const pre = await worker("/account/push/devices", { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
  });

  test("a suspended account is 401", async () => {
    const p = await person();
    await db().prepare("UPDATE users SET suspended_at = ? WHERE id = ?").bind(new Date().toISOString(), p.id).run();
    const res = await call("GET", "/account/push/key", p.token);
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error).toBe("account_suspended");
  });

  test("a Cloud with no VAPID keys answers 404 through the worker (the app reads it as: no push here)", async () => {
    const p = await person();
    const res = await SELF.fetch(`${ISSUER}/account/push/key`, { headers: { authorization: `Bearer ${p.token}` } });
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error).toBe("not_found");
  });
});

describe("the person claim (T-668: who a vault writes a notification for)", () => {
  test("a user's token carries person = sub; a subject that isn't a user gets none", async () => {
    const p = await person();
    const claims = (t: string) => JSON.parse(atob(t.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims(p.token).person).toBe(p.id);
    expect(claims(await webVaultToken(p.id, "anyvault")).person).toBe(p.id);
    expect(claims(await sign("svc-principal-not-a-user", [], ACCOUNT_TOKEN_AUDIENCE, ACCOUNT_TOKEN_CLIENT_ID))).not.toHaveProperty("person");
  });
});

describe("registering a device", () => {
  test("201, then the same endpoint renews (200, same id); unknown fields are ignored; list and delete", async () => {
    const p = await person();
    const d = await register(p.token, { some_future_field: { x: 1 }, visible_only: 0 });
    expect(d.res.status).toBe(201);
    expect(d.json.expires_at).toBeGreaterThan(Date.now());
    const again = await call("POST", "/account/push/devices", p.token, { endpoint: d.endpoint, keys: d.keys, key_id: "k1", platform: "android", label: "Pixel 9 (renamed)" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as any).id).toBe(d.id);
    const list = (await (await call("GET", "/account/push/devices", p.token)).json()) as any;
    expect(list.devices).toHaveLength(1);
    expect(list.devices[0]).toMatchObject({ id: d.id, platform: "android", label: "Pixel 9 (renamed)", visible_only: false, detail: "preview" });
    expect(JSON.stringify(list)).not.toContain(d.keys.auth);
    expect(JSON.stringify(list)).not.toContain(d.endpoint);
    expect((await call("DELETE", `/account/push/devices/${d.id}`, p.token)).status).toBe(200);
    expect(await row(d.id)).toBeNull();
  });

  test("an endpoint never moves to another account (409); another account can't see or delete a device", async () => {
    const a = await person();
    const b = await person();
    const d = await register(a.token);
    const before = await row(d.id);
    const theirs = (await newReceiver()).keys;
    const taken = await call("POST", "/account/push/devices", b.token, { endpoint: d.endpoint, keys: theirs, key_id: "k1", platform: "android", label: "Mine now" });
    expect(taken.status).toBe(409);
    expect(((await taken.json()) as any).error).toBe("endpoint_in_use");
    // nothing of the refused write landed: same owner, same keys, same name
    expect(await row(d.id)).toEqual(before);
    expect((await call("DELETE", `/account/push/devices/${d.id}`, b.token)).status).toBe(404);
    expect((await call("POST", `/account/push/devices/${d.id}/test`, b.token)).status).toBe(404);
  });

  test("where an endpoint may point: public https on 443, never private, never Parachute's own, a browser's service for web, the relay for Apple", async () => {
    const p = await person();
    const bad: [string, string][] = [
      ["android", "http://ntfy.example.org/x"],
      ["android", "https://10.0.0.7/x"],
      ["android", "https://127.0.0.1/x"],
      ["android", "https://[::1]/x"],
      ["android", "https://localhost/x"],
      ["android", "https://ntfy.example.org:8443/x"],
      ["android", "https://user:pw@ntfy.example.org/x"],
      ["android", "https://my.parachute.computer/x"],
      ["android", `${ISSUER}/account/push/devices`],
      ["web", "https://ntfy.example.org/x"],
      ["ios", "https://ntfy.example.org/x"],
    ];
    for (const [platform, endpoint] of bad) {
      const { res, json } = await register(p.token, { platform, endpoint });
      expect(res.status, `${platform} ${endpoint}`).toBe(400);
      expect(json.error, `${platform} ${endpoint}`).toBe("invalid_endpoint");
    }
    const web = await register(p.token, { platform: "web", endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`, visible_only: false });
    expect(web.res.status).toBe(201);
    expect((await row(web.id))!.visible_only).toBe(1); // a browser is visible-only whatever it says
    const ios = await register(p.token, { platform: "ios", endpoint: `https://push.parachute.computer/apns/${crypto.randomUUID()}` });
    expect(ios.res.status).toBe(201);
  });

  test("keys, key_id, label and detail are checked", async () => {
    const p = await person();
    const cases: [Record<string, unknown>, string][] = [
      [{ keys: { p256dh: "A".repeat(87), auth: "A".repeat(22) } }, "invalid_keys"],
      [{ keys: { p256dh: (await newReceiver()).keys.p256dh, auth: "short" } }, "invalid_keys"],
      [{ key_id: "k9" }, "unknown_key_id"],
      [{ label: "" }, "invalid_request"],
      [{ label: "bell\u0007" }, "invalid_request"],
      [{ detail: "everything" }, "invalid_request"],
      [{ visible_only: "yes" }, "invalid_request"],
      [{ platform: "symbian" }, "invalid_request"],
    ];
    for (const [over, code] of cases) {
      const { res, json } = await register(p.token, over);
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(json.error, JSON.stringify(over)).toBe(code);
    }
  });

  test(`at most ${MAX_PUSH_DEVICES_PER_USER} devices an account (429 push_device_limit); renewing one still works`, async () => {
    const p = await person();
    const ds: Device[] = [];
    for (let i = 0; i < MAX_PUSH_DEVICES_PER_USER; i++) ds.push(await register(p.token));
    const over = await register(p.token);
    expect(over.res.status).toBe(429);
    expect(over.json.error).toBe("push_device_limit");
    const renew = await call("POST", "/account/push/devices", p.token, { endpoint: ds[0]!.endpoint, keys: ds[0]!.keys, key_id: "k1", platform: "android", label: "Pixel" });
    expect(renew.status).toBe(200);
  });
});

describe("Send Test", () => {
  test("sent: one sealed 1,638-byte push, VAPID-signed by the live key, that opens to the test envelope; last_ok_at set", async () => {
    const p = await person();
    const d = await register(p.token);
    const net = pushService();
    const res = await call("POST", `/account/push/devices/${d.id}/test`, p.token, undefined, { fetch: net.fetch });
    expect(await res.json()).toEqual({ status: "sent" });
    expect(net.sent).toHaveLength(1);
    const s = net.sent[0]!;
    expect(s.url).toBe(d.endpoint);
    expect(s.body.length).toBe(SEALED_BYTES);
    expect(SEALED_BYTES).toBe(1638);
    expect(s.headers["content-encoding"]).toBe("aes128gcm");
    const v = await verifyVapid(s.headers.authorization!, { endpoint: d.endpoint });
    expect(v.ok && v.publicKey).toBe(VAPID_PUBLIC);
    const env2 = await opened(s, d.receiver);
    expect(env2).toMatchObject({ v: 2, kind: "test", to: p.id, title: "Test notification" });
    expect((await row(d.id))!.last_ok_at).toBeGreaterThan(0);
  });

  test("410 refuses and removes the device; 429 is unreachable and quiets it until Retry-After; 5xx counts a failure", async () => {
    const p = await person();
    const gone = await register(p.token);
    expect(await (await call("POST", `/account/push/devices/${gone.id}/test`, p.token, undefined, { fetch: pushService(() => new Response(null, { status: 410 })).fetch })).json()).toEqual({ status: "refused" });
    expect(await row(gone.id)).toBeNull();

    const busy = await register(p.token);
    const now = Date.now();
    const r429 = await call("POST", `/account/push/devices/${busy.id}/test`, p.token, undefined, {
      fetch: pushService(() => new Response(null, { status: 429, headers: { "retry-after": "120" } })).fetch,
      now: () => now,
    });
    expect(await r429.json()).toEqual({ status: "unreachable" });
    expect((await row(busy.id))!.quiet_until).toBe(now + 120_000);

    const down = await register(p.token);
    expect(await (await call("POST", `/account/push/devices/${down.id}/test`, p.token, undefined, { fetch: pushService(() => new Response(null, { status: 503 })).fetch })).json()).toEqual({ status: "unreachable" });
    expect((await row(down.id))!.fail_count).toBe(1);
  });

  test(`at most ${PUSH_TEST_MAX_PER_HOUR} test pushes an hour per person`, async () => {
    const p = await person();
    const d = await register(p.token);
    const net = pushService();
    for (let i = 0; i < PUSH_TEST_MAX_PER_HOUR; i++) expect((await call("POST", `/account/push/devices/${d.id}/test`, p.token, undefined, { fetch: net.fetch })).status).toBe(200);
    const seventh = await call("POST", `/account/push/devices/${d.id}/test`, p.token, undefined, { fetch: net.fetch });
    expect(seventh.status).toBe(429);
    expect(Number(seventh.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(net.sent).toHaveLength(PUSH_TEST_MAX_PER_HOUR);
  });
});

describe("mutes", () => {
  test("a vault the person reaches mutes and unmutes; one they don't is 404", async () => {
    const p = await person();
    const other = await person();
    await seedVault(`mv${n}`, p.id);
    await seedVault(`mo${n}`, other.id);
    expect((await call("PUT", "/account/push/mutes", p.token, { vault: `mv${n}`, source: "key:reminders", extra: true })).status).toBe(200);
    expect(((await (await call("GET", "/account/push/mutes", p.token)).json()) as any).mutes).toEqual([expect.objectContaining({ vault: `mv${n}`, source: "key:reminders" })]);
    expect((await call("PUT", "/account/push/mutes", p.token, { vault: `mo${n}` })).status).toBe(404);
    expect((await call("DELETE", "/account/push/mutes", p.token, { vault: `mv${n}`, source: "key:reminders" })).status).toBe(200);
    expect(((await (await call("GET", "/account/push/mutes", p.token)).json()) as any).mutes).toEqual([]);
    // a vault in its 24 hours before erasure: its mutes stay (an undo brings them back) but aren't listed
    expect((await call("PUT", "/account/push/mutes", p.token, { vault: `mv${n}` })).status).toBe(200);
    await db().prepare("UPDATE vaults SET deleted_at = ? WHERE name = ?").bind(new Date().toISOString(), `mv${n}`).run();
    expect(((await (await call("GET", "/account/push/mutes", p.token)).json()) as any).mutes).toEqual([]);
  });
});

// --- delivery: the Push entrypoint's work ----------------------------------------------------------------------------

const WORDS = { title: "Zephyrine harvest", body: "Obsidianfeather secret plans" };

async function vaultWithOwner(): Promise<{ owner: { id: string; token: string }; vault: string }> {
  const owner = await person("own");
  const vault = `dv${n}`;
  await seedVault(vault, owner.id);
  return { owner, vault };
}
const notice = (forId: string, over: Record<string, unknown> = {}) => ({ kind: "notice", id: `n-${crypto.randomUUID()}`, for: forId, ts: Date.now(), source: "key:reminders", ...WORDS, group: "g1", priority: "normal", ...over });

describe("delivery", () => {
  test("no VAPID keys: pushing:false, so the vault empties its outbox", async () => {
    expect(await deliverBatch(env as unknown as Env, { vault: "x", events: [notice("u")] } as never)).toEqual({ pushing: false, results: [] });
  });

  test("a notice to every device: sealed, opened with the device's keys, at each device's detail; never a word in a log line", async () => {
    const { owner, vault } = await vaultWithOwner();
    const preview = await register(owner.token, { detail: "preview" });
    const none = await register(owner.token, { detail: "none" });
    const web = await register(owner.token, { platform: "web", endpoint: `https://updates.push.services.mozilla.com/wpush/v2/${crypto.randomUUID()}` });
    const net = pushService();
    const logs: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
    const ev = notice(owner.id);
    const out = await deliverBatch(PENV, { vault, events: [ev] } as never, net.fetch);
    expect(out.pushing).toBe(true);
    expect(out.results[0]).toMatchObject({ id: ev.id, kind: "notice", sent: 3, refused: 0, unreachable: 0, retry: false });
    expect(net.sent.map((s) => s.body.length)).toEqual([SEALED_BYTES, SEALED_BYTES, SEALED_BYTES]);
    const by = (d: Device) => net.sent.find((s) => s.url === d.endpoint)!;
    const p = await opened(by(preview), preview.receiver);
    expect(p).toMatchObject({ v: 2, kind: "notice", to: owner.id, title: WORDS.title, body: WORDS.body, from: { vault } });
    expect(by(preview).headers.urgency).toBe("normal");
    const z = await opened(by(none), none.receiver);
    expect(z.kind).toBe("notice");
    expect(JSON.stringify(z)).not.toContain("Zephyrine");
    expect(JSON.stringify(z)).not.toContain("Obsidianfeather");
    const w = await opened(by(web), web.receiver);
    expect(JSON.stringify(w)).toContain("Zephyrine"); // a browser shows it itself
    expect(logs.join("\n")).not.toMatch(/Zephyrine|Obsidianfeather/);
    expect(logs.join("\n")).toContain("event=push_deliver");
  });

  test("a read goes silently to every device but the visible-only ones", async () => {
    const { owner, vault } = await vaultWithOwner();
    const phone = await register(owner.token);
    const web = await register(owner.token, { platform: "web", endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}` });
    const net = pushService();
    const out = await deliverBatch(PENV, { vault, events: [{ kind: "read", id: "n-1", for: owner.id, ts: Date.now(), source: null, group: "g1" }] } as never, net.fetch);
    expect(out.results[0]).toMatchObject({ sent: 1, passed: 1 });
    expect(net.sent.map((s) => s.url)).toEqual([phone.endpoint]);
    const r = await opened(net.sent[0]!, phone.receiver);
    expect(r.kind).toBe("read");
    expect(r).not.toHaveProperty("title");
    void web;
  });

  test("membership is checked at send time: a member is sent to; once their membership ends, nothing goes", async () => {
    const { owner, vault } = await vaultWithOwner();
    const member = await person("mem");
    const vid = (await db().prepare("SELECT vault_id FROM vaults WHERE name = ?").bind(vault).first<{ vault_id: string }>())!.vault_id;
    await db()
      .prepare("INSERT INTO vault_members (vault_id, vault_name, user_id, owner_user_id, name, can, created_at) VALUES (?, ?, ?, ?, 'Guest', 'write', ?)")
      .bind(vid, vault, member.id, owner.id, new Date().toISOString())
      .run();
    await register(member.token);
    const net = pushService();
    expect((await deliverBatch(PENV, { vault, events: [notice(member.id)] } as never, net.fetch)).results[0]!.sent).toBe(1);
    await db().prepare("UPDATE vault_members SET ended_at = ?, ended_how = 'ended' WHERE vault_id = ? AND user_id = ?").bind(new Date().toISOString(), vid, member.id).run();
    const after = await deliverBatch(PENV, { vault, events: [notice(member.id)] } as never, net.fetch);
    expect(after.results[0]).toMatchObject({ sent: 0, skipped: "not_member", retry: false });
    expect(net.sent).toHaveLength(1);
    // someone who never reached the vault: the same
    const stranger = await person("str");
    await register(stranger.token);
    expect((await deliverBatch(PENV, { vault, events: [notice(stranger.id)] } as never, net.fetch)).results[0]!.skipped).toBe("not_member");
    expect(net.sent).toHaveLength(1);
  });

  test("a mute of the vault or of one sender, a quiet device, a low-priority notice and a removed device send nothing", async () => {
    const { owner, vault } = await vaultWithOwner();
    const d = await register(owner.token);
    const net = pushService();
    await call("PUT", "/account/push/mutes", owner.token, { vault, source: "key:reminders" });
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, net.fetch)).results[0]!.skipped).toBe("muted");
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id, { source: "key:other" })] } as never, net.fetch)).results[0]!.sent).toBe(1);
    await call("PUT", "/account/push/mutes", owner.token, { vault });
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id, { source: "key:other" })] } as never, net.fetch)).results[0]!.skipped).toBe("muted");
    await call("DELETE", "/account/push/mutes", owner.token, { vault });
    await call("DELETE", "/account/push/mutes", owner.token, { vault, source: "key:reminders" });
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id, { priority: "low" })] } as never, net.fetch)).results[0]!.skipped).toBe("low");
    await db().prepare("UPDATE push_devices SET quiet_until = ? WHERE id = ?").bind(Date.now() + 60_000, d.id).run();
    // quiet after a 429: nothing sent now, and the vault is asked to try again later rather than drop it
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, net.fetch)).results[0]).toMatchObject({ sent: 0, passed: 1, retry: true });
    await call("DELETE", `/account/push/devices/${d.id}`, owner.token); // sign-out
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, net.fetch)).results[0]!.skipped).toBe("no_devices");
    expect(net.sent).toHaveLength(1);
  });

  test("at names only a note id (a ULID), at every detail: a path, slug or title target never rides a push", async () => {
    const { owner, vault } = await vaultWithOwner();
    const none = await register(owner.token, { detail: "none" });
    const preview = await register(owner.token, { detail: "preview" });
    const ULID = "01HZY3K8Q4N5V6W7X8Y9Z0ABCD";
    for (const target of ["Projects-zephyrine-plan", "zephyrine", "Notes/zephyrine plan", "01hzy3k8q4n5v6w7x8y9z0abcd"]) {
      const net = pushService();
      await deliverBatch(PENV, { vault, events: [notice(owner.id, { target })] } as never, net.fetch);
      for (const d of [none, preview]) {
        const e = await opened(net.sent.find((s) => s.url === d.endpoint)!, d.receiver);
        expect(e).not.toHaveProperty("at");
        if (d === none) expect(JSON.stringify(e).toLowerCase()).not.toContain("zephyrine");
      }
    }
    const net = pushService();
    await deliverBatch(PENV, { vault, events: [notice(owner.id, { target: ULID })] } as never, net.fetch);
    for (const d of [none, preview]) expect((await opened(net.sent.find((s) => s.url === d.endpoint)!, d.receiver)).at).toBe(ULID);
  });

  test("a read still goes when its source or the whole vault was muted since, on the notice's own thread", async () => {
    const { owner, vault } = await vaultWithOwner();
    const phone = await register(owner.token);
    const net = pushService();
    const ev = notice(owner.id);
    await deliverBatch(PENV, { vault, events: [ev] } as never, net.fetch);
    const thread = (await opened(net.sent[0]!, phone.receiver)).thread;
    const read = { kind: "read", id: ev.id, for: owner.id, ts: Date.now(), source: ev.source, group: ev.group };
    await call("PUT", "/account/push/mutes", owner.token, { vault, source: "reminders" });
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, net.fetch)).results[0]!.skipped).toBe("muted");
    expect((await deliverBatch(PENV, { vault, events: [read] } as never, net.fetch)).results[0]).toMatchObject({ kind: "read", sent: 1 });
    await call("PUT", "/account/push/mutes", owner.token, { vault });
    expect((await deliverBatch(PENV, { vault, events: [read] } as never, net.fetch)).results[0]).toMatchObject({ kind: "read", sent: 1 });
    const reads = net.sent.slice(1);
    expect(reads).toHaveLength(2);
    for (const s of reads) expect(await opened(s, phone.receiver)).toMatchObject({ kind: "read", thread });
  });

  test("Mute this source: the source the app's inbox names (its label for the write stamp) silences that sender", async () => {
    const { owner, vault } = await vaultWithOwner();
    await register(owner.token);
    const net = pushService();
    const named = await seedApprovedClient({ clientName: "Garden Helper" });
    const long = `k${"x".repeat(90)}`;
    // [the stamp's via, what App #409's inbox sourceLabel(via) writes as the mute's source]
    const cases: [string, string][] = [
      ["key:reminders", "reminders"],
      [`key:${named.clientId}`, named.clientId], // an OAuth client: the push says its name, the inbox its id
      ["key:parachute-web", 'an app calling itself "parachute-web"'],
      [`key:${long}`, long.slice(0, 80)],
    ];
    for (const [via, label] of cases) {
      expect((await call("PUT", "/account/push/mutes", owner.token, { vault, source: label })).status).toBe(200);
      expect((await deliverBatch(PENV, { vault, events: [notice(owner.id, { source: via })] } as never, net.fetch)).results[0]!.skipped).toBe("muted");
      await call("DELETE", "/account/push/mutes", owner.token, { vault, source: label });
      expect((await deliverBatch(PENV, { vault, events: [notice(owner.id, { source: via })] } as never, net.fetch)).results[0]!.sent).toBe(1);
    }
    // another sender in the same vault still reaches the person; an OAuth app that named itself "reminders" too
    await call("PUT", "/account/push/mutes", owner.token, { vault, source: "reminders" });
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id, { source: "key:other" })] } as never, net.fetch)).results[0]!.sent).toBe(1);
    const lookalike = await seedApprovedClient({ clientName: "reminders" });
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id, { source: `key:${lookalike.clientId}` })] } as never, net.fetch)).results[0]!.sent).toBe(1);
    // "An app" (what the inbox names a stamp without a key) mutes those, never a named key
    await call("DELETE", "/account/push/mutes", owner.token, { vault, source: "reminders" });
    await call("PUT", "/account/push/mutes", owner.token, { vault, source: "An app" });
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id, { source: "mcp" })] } as never, net.fetch)).results[0]!.skipped).toBe("muted");
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id, { source: "key:reminders" })] } as never, net.fetch)).results[0]!.sent).toBe(1);
  });

  test("404 prunes the device; a push service that is down asks the vault to retry", async () => {
    const { owner, vault } = await vaultWithOwner();
    const d = await register(owner.token);
    const down = await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, pushService(() => new Response(null, { status: 502 })).fetch);
    expect(down.results[0]).toMatchObject({ unreachable: 1, retry: true });
    // The failure makes the device wait (T-668 D-3); the next try comes after that wait.
    const gone = await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, pushService(() => new Response(null, { status: 404 })).fetch, () => Date.now() + 60 * 60_000);
    expect(gone.results[0]).toMatchObject({ refused: 1, retry: false });
    expect(await row(d.id)).toBeNull();
  });

  test("a D1 fault after the push service accepted it never makes a delivered push a retry", async () => {
    const { owner, vault } = await vaultWithOwner();
    await register(owner.token);
    const real = (env as unknown as Env).DB;
    const flaky = new Proxy(real, {
      get(t, k) {
        if (k === "prepare") return (sql: string) => (/^UPDATE push_devices SET last_ok_at/.test(sql) ? { bind: () => ({ run: async () => { throw new Error("D1 blip"); } }) } : real.prepare(sql));
        const v = (t as any)[k];
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await deliverBatch({ ...PENV, DB: flaky } as Env, { vault, events: [notice(owner.id)] } as never, pushService().fetch);
    expect(out.results[0]).toMatchObject({ sent: 1, retry: false });
  });

  test("an event that isn't the outbox's shape is dropped, never sent", async () => {
    const { owner, vault } = await vaultWithOwner();
    await register(owner.token);
    const net = pushService();
    const out = await deliverBatch(PENV, { vault, events: [{ kind: "signal", id: "x", for: owner.id, ts: 1 }, { kind: "notice", id: "", for: owner.id, ts: 1 }, null] } as never, net.fetch);
    expect(out.results).toEqual([]);
    expect(net.sent).toHaveLength(0);
  });
});

describe("the sender's limits (T-668 D-3)", () => {
  test(`at most ${PUSH_SEND_CONCURRENCY} devices are sent to at once; every device still gets it`, async () => {
    const { owner, vault } = await vaultWithOwner();
    for (let i = 0; i < 9; i++) await register(owner.token);
    let inFlight = 0;
    let most = 0;
    const net = pushService();
    const slow = (async (input: RequestInfo | URL, init?: RequestInit) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      return net.fetch(input, init);
    }) as typeof fetch;
    const out = await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, slow);
    expect(out.results[0]).toMatchObject({ sent: 9, retry: false });
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(PUSH_SEND_CONCURRENCY);
  });

  test(`a push service that never answers is given up on after ${PUSH_TIMEOUT_MS / 1000} s: unreachable, and the vault retries`, async () => {
    const { owner, vault } = await vaultWithOwner();
    await register(owner.token);
    let waited = 0;
    const hang = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const start = Date.now();
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => {
          waited = Date.now() - start;
          reject(new DOMException("timed out", "TimeoutError"));
        }),
      );
    }) as typeof fetch;
    const out = await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, hang);
    expect(out.results[0]).toMatchObject({ sent: 0, unreachable: 1, retry: true });
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThanOrEqual(PUSH_TIMEOUT_MS + 1000);
    expect(PUSH_TIMEOUT_MS).toBeLessThan(10_000);
  }, 20_000);

  test("Retry-After is held between a floor and a cap", async () => {
    const p = await person();
    const now = Date.now();
    for (const [header, want] of [["1", MIN_QUIET_MS], ["0", MIN_QUIET_MS], [new Date(now - 60_000).toUTCString(), MIN_QUIET_MS], ["soon", DEFAULT_QUIET_MS], [String(7 * 86400), MAX_QUIET_MS], ["120", 120_000]] as const) {
      const d = await register(p.token);
      await call("POST", `/account/push/devices/${d.id}/test`, p.token, undefined, { fetch: pushService(() => new Response(null, { status: 429, headers: { "retry-after": header } })).fetch, now: () => now });
      expect((await row(d.id))!.quiet_until, `Retry-After: ${header}`).toBe(now + want);
    }
    expect(MIN_QUIET_MS).toBeGreaterThanOrEqual(30_000);
  });

  test("each failure in a row passes the device over for twice as long, up to a cap; a success clears it", async () => {
    const { owner, vault } = await vaultWithOwner();
    const d = await register(owner.token);
    const now = Date.now();
    const down = pushService(() => new Response(null, { status: 503 }));
    for (let i = 0; i < 3; i++) {
      await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, down.fetch, () => now + i * 10 * 60_000);
      const r = (await row(d.id))!;
      expect(r.fail_count).toBe(i + 1);
      expect(r.quiet_until).toBe(now + i * 10 * 60_000 + FAIL_BACKOFF_BASE_MS * 2 ** i);
    }
    // While it waits, nothing is sent to it, and the vault keeps the event for later.
    const sentBefore = down.sent.length;
    const waiting = await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, down.fetch, () => now + 20 * 60_000 + 1);
    expect(waiting.results[0]).toMatchObject({ sent: 0, passed: 1, retry: true });
    expect(down.sent.length).toBe(sentBefore);
    // Many failures: the wait stops growing at the cap.
    await db().prepare("UPDATE push_devices SET fail_count = 40, quiet_until = NULL WHERE id = ?").bind(d.id).run();
    await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, down.fetch, () => now);
    expect((await row(d.id))!.quiet_until).toBe(now + FAIL_BACKOFF_MAX_MS);
    // A success clears the count and the wait.
    await db().prepare("UPDATE push_devices SET quiet_until = NULL WHERE id = ?").bind(d.id).run();
    const ok = await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, pushService().fetch, () => now);
    expect(ok.results[0]).toMatchObject({ sent: 1 });
    expect(await row(d.id)).toMatchObject({ fail_count: 0, quiet_until: null });
  });

  test("a refusal waiting won't fix counts, but doesn't make the device wait or the vault retry", async () => {
    const { owner, vault } = await vaultWithOwner();
    const d = await register(owner.token);
    const out = await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, pushService(() => new Response(null, { status: 400 })).fetch);
    expect(out.results[0]).toMatchObject({ sent: 0, refused: 1, retry: false });
    expect(await row(d.id)).toMatchObject({ fail_count: 1, quiet_until: null });
  });

  test("events go out in the order the vault handed them over", async () => {
    const { owner, vault } = await vaultWithOwner();
    const d = await register(owner.token);
    const net = pushService();
    const slowFirst = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const n = net.sent.length;
      if (n === 0) await new Promise((r) => setTimeout(r, 30));
      return net.fetch(input, init);
    }) as typeof fetch;
    const a = notice(owner.id);
    const b = { kind: "read", id: a.id, for: owner.id, ts: Date.now(), source: null, group: "g1" };
    const out = await deliverBatch(PENV, { vault, events: [a, b] } as never, slowFirst);
    expect(out.results.map((r) => r.kind)).toEqual(["notice", "read"]);
    expect(await Promise.all(net.sent.map(async (s) => (await opened(s, d.receiver)).kind))).toEqual(["notice", "read"]);
  });
});

describe("the vendored @openparachute/push", () => {
  test("passes its own conformance under workerd (RFC 8291's vector, 1,638 bytes every time, none carries no words)", async () => {
    const r = await conformance();
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe("deleting leaves no push row", () => {
  test("account delete: devices go at once (severance), mutes with the purge", async () => {
    const { owner, vault } = await vaultWithOwner();
    const { id: email } = { id: (await db().prepare("SELECT email FROM users WHERE id = ?").bind(owner.id).first<{ email: string }>())!.email };
    await register(owner.token);
    await call("PUT", "/account/push/mutes", owner.token, { vault });
    const count = async (t: string) => (await db().prepare(`SELECT COUNT(*) AS c FROM ${t} WHERE user_id = ?`).bind(owner.id).first<{ c: number }>())!.c;
    expect([await count("push_devices"), await count("push_mutes")]).toEqual([1, 1]);
    const vaultFetch = async () => Response.json({ destroyed: true, r2_objects_deleted: 0 });
    const del = await handleAccountDelete(
      env as unknown as Env,
      new Request(`${ISSUER}/account/delete`, { method: "DELETE", headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" }, body: JSON.stringify({ confirm: email }) }),
      { ...deps(), vaultFetch },
    );
    expect(del.status, await del.clone().text()).toBeLessThan(300);
    expect(await count("push_devices")).toBe(0);
    await runAccountDeleteSweep(env as unknown as Env, { ...deps(), vaultFetch }, new Date(Date.now() + DELETE_UNDO_WINDOW_MS + 60_000), { onlyUserId: owner.id });
    expect([await count("push_devices"), await count("push_mutes")]).toEqual([0, 0]);
  });

  test("sign out everywhere: every device of the account goes at once, so a lost phone gets nothing; anyone else's stay (T-668 S2-F2)", async () => {
    const { owner, vault } = await vaultWithOwner();
    const lost = await register(owner.token);
    const other = await register(owner.token, { platform: "web", endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}` });
    const bystander = await person("by");
    const theirs = await register(bystander.token);
    const net = pushService();
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, net.fetch)).results[0]!.sent).toBe(2);
    const sessionId = await seedSession(owner.id);
    const res = await app.fetch(
      new Request(`${ISSUER}/console/sign-out-everywhere`, {
        method: "POST",
        body: new URLSearchParams({ __csrf: CSRF }),
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ISSUER, cookie: `parachute_id_csrf=${CSRF}; parachute_id_session=${sessionId}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect([await row(lost.id), await row(other.id)]).toEqual([null, null]);
    expect(await row(theirs.id)).not.toBeNull();
    const after = await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, net.fetch);
    expect(after.results[0]).toMatchObject({ sent: 0, skipped: "no_devices" });
    expect(net.sent).toHaveLength(2);
    // signed in again (a token minted after the sign-out), the app registers its device as it does after any
    // sign-in, and pushes go to it
    const back = await register(await laterAccountToken(owner.id));
    expect(back.res.status).toBe(201);
    expect((await deliverBatch(PENV, { vault, events: [notice(owner.id)] } as never, net.fetch)).results[0]!.sent).toBe(1);
  });

  test("sign out everywhere: a credential from before it can't reach the push routes, a stateless account token included (T-668 D-2)", async () => {
    const { owner, vault } = await vaultWithOwner();
    const before = { account: owner.token, app: await appPushToken(owner.id), web: await webVaultToken(owner.id, vault) };
    for (const t of Object.values(before)) expect((await call("GET", "/account/push/key", t)).status).toBe(200);
    expect((await signOutEverywhere(owner.id)).status).toBe(200);
    for (const [kind, t] of Object.entries(before)) {
      const res = await call("GET", "/account/push/key", t);
      expect(res.status, kind).toBe(401);
      expect(await res.json()).toMatchObject({ error: "invalid_token" });
      expect((await register(t)).res.status, `${kind} registers a device after the sign-out`).toBe(401);
    }
    expect((await db().prepare("SELECT COUNT(*) AS c FROM push_devices WHERE user_id = ?").bind(owner.id).first<{ c: number }>())!.c).toBe(0);
    // a credential minted after the sign-out works, and another person's from before is untouched
    expect((await call("GET", "/account/push/key", await laterAccountToken(owner.id))).status).toBe(200);
    const bystander = await person("by");
    expect((await call("GET", "/account/push/key", bystander.token)).status).toBe(200);
  });

  test("a sign out everywhere or an account claim landing while a device registers or a mute is set: nothing is written (T-668 D-1, D-2)", async () => {
    // The route has checked the credential; the sign-out (or the claim) commits just before its write.
    const racing = (land: (userId: string) => Promise<unknown>, userId: string) =>
      new Proxy(db(), {
        get(target, prop, receiver) {
          if (prop === "batch") return async (stmts: D1PreparedStatement[]) => (await land(userId), target.batch(stmts));
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    const registerRacing = async (token: string, d: D1Database) => {
      const { keys } = await newReceiver();
      const req = new Request(`${ISSUER}/account/push/devices`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ endpoint: `https://ntfy.example.org/up${crypto.randomUUID().replace(/-/g, "")}`, keys, key_id: "k1", platform: "android", label: "Pixel 9" }),
      });
      return (await routeAccountPush(d, req, { oauth: deps(), env: PENV }))!;
    };
    const devices = async (u: string) => (await db().prepare("SELECT COUNT(*) AS c FROM push_devices WHERE user_id = ?").bind(u).first<{ c: number }>())!.c;

    const signedOut = await person();
    const signOut = (u: string) => db().prepare("UPDATE users SET signed_out_at = ? WHERE id = ?").bind(Math.floor(Date.now() / 1000), u).run();
    const a = await registerRacing(signedOut.token, racing(signOut, signedOut.id));
    expect(a.status).toBe(401);
    expect(await a.json()).toMatchObject({ error: "invalid_token" });
    expect(await devices(signedOut.id)).toBe(0);

    const planted = await person();
    await db().prepare("UPDATE users SET email_verified = 0 WHERE id = ?").bind(planted.id).run();
    const claim = (u: string) => db().prepare("UPDATE users SET email_verified = 1 WHERE id = ?").bind(u).run();
    const b = await registerRacing(await accountToken(planted.id), racing(claim, planted.id));
    expect(b.status).toBe(401);
    expect(await devices(planted.id)).toBe(0);

    // a mute the old holder sets while the owner's claim lands doesn't survive it either
    const { owner: plantedOwner, vault: plantedVault } = await vaultWithOwner();
    await db().prepare("UPDATE users SET email_verified = 0 WHERE id = ?").bind(plantedOwner.id).run();
    const muteReq = (token: string) =>
      new Request(`${ISSUER}/account/push/mutes`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ vault: plantedVault }) });
    const m = (await routeAccountPush(racing(claim, plantedOwner.id), muteReq(await accountToken(plantedOwner.id)), { oauth: deps(), env: PENV }))!;
    expect(m.status).toBe(401);
    expect((await db().prepare("SELECT COUNT(*) AS c FROM push_mutes WHERE user_id = ?").bind(plantedOwner.id).first<{ c: number }>())!.c).toBe(0);

    // nothing landing: the same requests register and mute
    const fine = await person();
    expect((await registerRacing(fine.token, db())).status).toBe(201);
    expect((await routeAccountPush(db(), muteReq(await accountToken(plantedOwner.id)), { oauth: deps(), env: PENV }))!.status).toBe(200);
  });

  test("the hourly tick removes devices past their 60 days, and only those", async () => {
    const p = await person();
    const stale = await register(p.token);
    const fresh = await register(p.token);
    await db().prepare("UPDATE push_devices SET renewed_at = 1, expires_at = 2 WHERE id = ?").bind(stale.id).run();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await handleScheduled(DRIP_CRON, env as unknown as Env, { sendDrip: async () => ({ ok: true }) } as never, {});
    expect(await row(stale.id)).toBeNull();
    expect(await row(fresh.id)).not.toBeNull();
  });

  test("vault delete: the mutes of that vault go with its rows", async () => {
    const { owner, vault } = await vaultWithOwner();
    await call("PUT", "/account/push/mutes", owner.token, { vault });
    await deleteVaultD1Rows(db(), owner.id, vault);
    expect((await db().prepare("SELECT COUNT(*) AS c FROM push_mutes WHERE user_id = ?").bind(owner.id).first<{ c: number }>())!.c).toBe(0);
  });

  test("the migration's own rules: an endpoint once, https only, expiry after renewal, and the user's rows cascade", async () => {
    const p = await person();
    const ins = (id: string, endpoint: string, renewed = 1, expires = 2) =>
      db()
        .prepare("INSERT INTO push_devices (id, user_id, platform, label, endpoint, p256dh, auth, key_id, client_id, created_at, renewed_at, expires_at) VALUES (?, ?, 'android', 'x', ?, ?, ?, 'k1', 'c', 1, ?, ?)")
        .bind(id, p.id, endpoint, "A".repeat(87), "A".repeat(22), renewed, expires)
        .run();
    await ins("a".repeat(22), "https://e.example/1");
    await expect(ins("b".repeat(22), "https://e.example/1")).rejects.toThrow();
    await expect(ins("c".repeat(22), "http://e.example/2")).rejects.toThrow();
    await expect(ins("d".repeat(22), "https://e.example/3", 5, 5)).rejects.toThrow();
    await db().prepare("INSERT INTO push_mutes (user_id, vault_id, source, created_at) VALUES (?, 'v', '', 1)").bind(p.id).run();
    await db().prepare("DELETE FROM users WHERE id = ?").bind(p.id).run();
    expect((await db().prepare("SELECT COUNT(*) AS c FROM push_devices WHERE user_id = ?").bind(p.id).first<{ c: number }>())!.c).toBe(0);
    expect((await db().prepare("SELECT COUNT(*) AS c FROM push_mutes WHERE user_id = ?").bind(p.id).first<{ c: number }>())!.c).toBe(0);
  });
});
