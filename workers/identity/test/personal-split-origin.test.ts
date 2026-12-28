/**
 * T-1137 (0.9.2): a personal door with a public name. deploy/personal/render.sh with PUBLIC_DOMAIN keeps the issuer
 * on the identity worker's workers.dev name and puts the public name on the same worker as a Custom Domain, in
 * BOUND_ORIGINS and VAULT_PUBLIC_ORIGIN. The Parachute app may be given either name; it signs NIP-98 over the exact
 * URL it sends, follows no redirects, and checks that a session link is on the door it was given. A browser uses the
 * public name.
 *
 * Driven through the whole router (`worker.fetch`) in the rendered config's shape (the [vars] render.sh writes, the
 * production-only ones removed), with a real NIP-98 signature and a per-origin cookie jar. Hosted Cloud's own shape
 * (the committed wrangler.toml) is checked beside it, so a personal-door change can't move it.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { schnorr } from "@noble/curves/secp256k1.js";
import worker from "../src/index.ts";
import type { EmailSender } from "../src/email.ts";
import { DRIP_CRON, handleScheduled } from "../src/ops.ts";
import { BILLING_OFF_MESSAGE, OPEN_BETA_LONG, restoreAtCapMessage, vaultCapMessage } from "../src/plans.ts";
import { SESSION_COOKIE } from "../src/sessions.ts";
import { validateAccessToken } from "../src/tokens.ts";
import { ISSUER, decodeJwtPayload, makePkce, seedVault } from "./helpers.ts";

const ID = ISSUER.replace(/\/$/, "");
const PUBLIC = "https://alice.example.dev";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

// --- NIP-98, computed here so the test stands apart from the code it checks -----------------------------------------

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
function nostrKey() {
  const secret = schnorr.utils.randomSecretKey();
  return { secret, pubkey: hex(schnorr.getPublicKey(secret)) };
}
type Key = ReturnType<typeof nostrKey>;
async function sha256Hex(s: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}
async function nip98(key: Key, url: string, method: string) {
  const tags = [["u", url], ["method", method], ["nonce", hex(crypto.getRandomValues(new Uint8Array(16)))]];
  const unsigned = { pubkey: key.pubkey, created_at: Math.floor(Date.now() / 1000), kind: 27235, tags, content: "" };
  const id = await sha256Hex(JSON.stringify([0, unsigned.pubkey, unsigned.created_at, unsigned.kind, unsigned.tags, unsigned.content]));
  const ev = { ...unsigned, id, sig: hex(schnorr.sign(fromHex(id), key.secret)) };
  return `Nostr ${btoa(JSON.stringify(ev)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

// --- the door, as render.sh writes it ---------------------------------------------------------------------------------

type Env = typeof env;
/** Production [vars] the personal template does not write (CONSOLE_REDIRECT_HOST would bounce /console to Cloud). */
const PROD_ONLY = ["CONSOLE_REDIRECT_HOST", "CROSS_DOOR", "CANARY_VAULT_NAME", "EMAIL_FROM", "OPERATOR_ALERT_EMAIL"];
function personalEnv(ownerPubkey: string, over: Record<string, string | undefined> = {}): Env {
  const e: Record<string, unknown> = { ...env };
  for (const k of PROD_ONLY) delete e[k];
  for (const k of Object.keys(e)) if (k.startsWith("STRIPE_")) delete e[k];
  return {
    ...e,
    ISSUER: ID,
    APP_ORIGIN: ID,
    VAULT_PUBLIC_ORIGIN: PUBLIC,
    BOUND_ORIGINS: PUBLIC,
    ENVIRONMENT: "production",
    BILLING_MODE: "off",
    OWNER_PUBKEY: ownerPubkey,
    OWNER_PLAN: "power",
    ...over,
  } as Env;
}

async function call(e: Env, url: string, init: { method?: string; auth?: string; body?: unknown } = {}) {
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  const res = await worker.fetch(
    new Request(url, {
      method: init.method ?? "GET",
      headers: { ...(init.auth ? { authorization: init.auth } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body,
    }),
    e as never,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

/** The owner signs in at `origin` with a signature over exactly the URL it posts to. */
async function signIn(e: Env, key: Key, origin: string) {
  const url = `${origin}/account/token`;
  const r = await call(e, url, { method: "POST", auth: await nip98(key, url, "POST") });
  expect(r.status, r.text).toBe(200);
  return { token: r.json.token as string, id: String(decodeJwtPayload(r.json.token).sub) };
}

/** A browser: one cookie jar per origin (the worker's cookies are host-only). */
class Browser {
  private jar = new Map<string, Map<string, string>>();
  constructor(private e: Env) {}
  cookie(origin: string, name: string) {
    return this.jar.get(origin)?.get(name);
  }
  async go(url: string, init: { method?: string; body?: BodyInit; headers?: Record<string, string> } = {}) {
    const origin = new URL(url).origin;
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    const cookies = [...(this.jar.get(origin) ?? new Map()).entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookies) headers.cookie = cookies;
    const res = await worker.fetch(new Request(url, { method: init.method ?? "GET", body: init.body, headers }), this.e as never);
    for (const c of (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()) {
      const pair = c.split(";")[0]!;
      const i = pair.indexOf("=");
      const m = this.jar.get(origin) ?? new Map<string, string>();
      if (/max-age=0/i.test(c) || pair.slice(i + 1).trim() === "") m.delete(pair.slice(0, i).trim());
      else m.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      this.jar.set(origin, m);
    }
    return res;
  }
}

function hidden(html: string, name: string): string {
  const m = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`no hidden field ${name}`);
  return m[1]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

afterEach(() => vi.restoreAllMocks());

describe("the account descriptor names one door on both of its names", () => {
  test("both names bound, no Cloud money or sign-up, the same bytes on either name", async () => {
    const e = personalEnv(nostrKey().pubkey);
    const a = await call(e, `${ID}/.well-known/parachute-account`);
    const b = await call(e, `${PUBLIC}/.well-known/parachute-account`);
    expect(a.status).toBe(200);
    expect(b.text).toBe(a.text);
    const d = a.json;
    expect(d.issuer).toBe(ID);
    expect(d.account_endpoint).toBe(`${ID}/account`);
    expect(d.door).toBe("cloud"); // what released apps need: any other word reads as a box (account-descriptor.ts)
    expect(d.bound_origins).toEqual([ID, PUBLIC]);
    expect(d.account_mcp_endpoint).toBe(`${PUBLIC}/account/mcp`);
    expect(d.vault_url_template).toBe(`${PUBLIC}/vault/{name}`);
    expect(d.billing_mode).toBe("off");
    expect(d.plans).toEqual([]);
    expect(d).not.toHaveProperty("money_line");
    expect(d).not.toHaveProperty("money_story");
    expect(d).not.toHaveProperty("signup_path");
  });

  test("a config rendered before BILLING_MODE=off (open_beta, or unset) reads as off on a personal door", async () => {
    for (const mode of ["open_beta", undefined]) {
      const d = (await call(personalEnv(nostrKey().pubkey, { BILLING_MODE: mode }), `${ID}/.well-known/parachute-account`)).json;
      expect(d.billing_mode, String(mode)).toBe("off");
      expect(d).not.toHaveProperty("money_story");
    }
  });

  test("without a public name there is nothing to bind: bound_origins is left out", async () => {
    const d = (await call(personalEnv(nostrKey().pubkey, { BOUND_ORIGINS: undefined, VAULT_PUBLIC_ORIGIN: ID }), `${ID}/.well-known/parachute-account`)).json;
    expect(d).not.toHaveProperty("bound_origins");
  });

  test("a bound entry that is not an https origin is never advertised", async () => {
    const e = personalEnv(nostrKey().pubkey, {
      BOUND_ORIGINS: `${PUBLIC}/x, https://evil@alice.example.dev, http://alice.example.dev, ${PUBLIC}/, HTTPS://ALICE.example.dev:443`,
    });
    expect((await call(e, `${ID}/.well-known/parachute-account`)).json.bound_origins).toEqual([ID, PUBLIC]);
  });

  test("hosted Cloud (the committed config) is unchanged: door cloud, sign-up, no bound_origins", async () => {
    const d = (await call(env, `${ID}/.well-known/parachute-account`)).json;
    expect(d.door).toBe("cloud");
    expect(d.signup_path).toBe("/signup");
    expect(d).not.toHaveProperty("bound_origins");
    expect(d.billing_mode).toBe("paid"); // this vitest project pins BILLING_MODE=paid; open-beta/ has its twin
  });
});

describe("NIP-98 on both names: the signature covers the exact URL sent", () => {
  test("the owner signs in on either name with a signature over that name; a signature over the other name is refused", async () => {
    const key = nostrKey();
    const e = personalEnv(key.pubkey);
    const pub = await signIn(e, key, PUBLIC);
    const id = await signIn(e, key, ID);
    expect(pub.id).toBe(id.id);
    // Tokens are the issuer's, wherever they were asked for.
    expect(decodeJwtPayload(pub.token).iss).toBe(ID);

    const crossed = await call(e, `${PUBLIC}/account/token`, { method: "POST", auth: await nip98(key, `${ID}/account/token`, "POST") });
    expect(crossed.status).toBe(401);
    expect(crossed.text).toContain("url_mismatch");
    const slash = await call(e, `${PUBLIC}/account/token`, { method: "POST", auth: await nip98(key, `${PUBLIC}/account/token/`, "POST") });
    expect(slash.status).toBe(401);
  });
});

describe("/account/mcp names the name it was asked on", () => {
  test("personal door: the 401 challenge and the PRM agree on each name, the authorization server stays the issuer", async () => {
    const e = personalEnv(nostrKey().pubkey);
    for (const origin of [ID, PUBLIC]) {
      const r = await call(e, `${origin}/account/mcp`, { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "initialize" } });
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/account/mcp"`);
      const prm = (await call(e, `${origin}/.well-known/oauth-protected-resource/account/mcp`)).json;
      expect(prm.resource).toBe(`${origin}/account/mcp`);
      expect(prm.authorization_servers).toEqual([ID]);
    }
  });

  test("a name that is not the door's falls back to the front door, never echoed", async () => {
    const e = personalEnv(nostrKey().pubkey);
    const prm = (await call(e, `https://evil.example/.well-known/oauth-protected-resource/account/mcp`)).json;
    expect(prm.resource).toBe(`${PUBLIC}/account/mcp`);
  });

  test("hosted Cloud keeps /account/mcp on its front door, whichever name was asked", async () => {
    const front = (env.VAULT_PUBLIC_ORIGIN ?? ID).replace(/\/$/, "");
    for (const origin of [ID, front]) {
      const prm = (await call(env, `${origin}/.well-known/oauth-protected-resource/account/mcp`)).json;
      expect(prm.resource).toBe(`${front}/account/mcp`);
    }
  });
});

describe("a session link opens on the name the app was given", () => {
  async function registerClient(e: Env, origin: string): Promise<string> {
    const r = await call(e, `${origin}/oauth/register`, {
      method: "POST",
      body: { client_name: "Claude", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
    });
    expect(r.status).toBe(201);
    return r.json.client_id;
  }

  test("public name: link, cookie, consent and approval all stay on it; the code trades at the issuer", async () => {
    const key = nostrKey();
    const e = personalEnv(key.pubkey);
    const { token, id } = await signIn(e, key, PUBLIC);
    const vault = `so-${crypto.randomUUID().slice(0, 8)}`;
    await seedVault(vault, id);
    const clientId = await registerClient(e, ID);
    const { verifier, challenge } = await makePkce();
    const resource = `${PUBLIC}/vault/${vault}/mcp`;
    const next = `/oauth/authorize?${new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge,
      code_challenge_method: "S256", state: "s-1", scope: "vault:read vault:write", resource,
    })}`;

    const minted = await call(e, `${PUBLIC}/account/session-link`, { method: "POST", auth: `Bearer ${token}`, body: { next } });
    expect(minted.status, minted.text).toBe(200);
    const link = new URL(minted.json.url);
    expect(link.origin).toBe(PUBLIC);
    expect(link.pathname).toBe("/auth/verify");

    const browser = new Browser(e);
    const opened = await browser.go(link.toString());
    expect(opened.status).toBe(302);
    expect(opened.headers.get("location")).toBe(next);
    expect(browser.cookie(PUBLIC, SESSION_COOKIE)).toBeTruthy();
    expect(browser.cookie(ID, SESSION_COOKIE)).toBeUndefined();

    const consent = await browser.go(`${PUBLIC}${next}`);
    expect(consent.status).toBe(200);
    const html = await consent.text();
    expect(html).toContain('name="decision"');
    const form = new URLSearchParams();
    for (const name of ["client_id", "redirect_uri", "response_type", "scope", "code_challenge", "code_challenge_method", "state", "resource", "__csrf"]) {
      form.set(name, hidden(html, name));
    }
    form.set("__action", "consent");
    form.set("decision", "approve");
    const approved = await browser.go(`${PUBLIC}/oauth/authorize`, {
      method: "POST",
      body: form,
      headers: { "content-type": "application/x-www-form-urlencoded", origin: PUBLIC },
    });
    const target =
      approved.status === 302
        ? approved.headers.get("location")!
        : JSON.parse(/location\.replace\(("[^"]+")\)/.exec(await approved.text())![1]!.replace(/\\u003c/g, "<"));
    const back = new URL(target);
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    const code = back.searchParams.get("code")!;

    const tok = await worker.fetch(
      new Request(`${ID}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: clientId, resource }),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }),
      e as never,
    );
    expect(tok.status).toBe(200);
    const { access_token } = (await tok.json()) as { access_token: string };
    const { payload } = await validateAccessToken(env.DB, access_token, ID);
    expect(payload.sub).toBe(id);
    expect(payload.aud).toBe(`vault.${vault}`);
  });

  test("issuer name: the link stays on the issuer (unchanged)", async () => {
    const key = nostrKey();
    const e = personalEnv(key.pubkey);
    const { token } = await signIn(e, key, ID);
    const r = await call(e, `${ID}/account/session-link`, { method: "POST", auth: `Bearer ${token}`, body: { next: "/console" } });
    expect(r.status).toBe(200);
    expect(new URL(r.json.url).origin).toBe(ID);
  });

  test("on the public name an absolute next is refused: it would leave the cookie behind", async () => {
    const key = nostrKey();
    const e = personalEnv(key.pubkey);
    const { token } = await signIn(e, key, PUBLIC);
    const r = await call(e, `${PUBLIC}/account/session-link`, { method: "POST", auth: `Bearer ${token}`, body: { next: `${ID}/console` } });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("invalid_next");
  });

  test("a used link on the public name answers the error page, not a redirect to an app page the door doesn't serve", async () => {
    const key = nostrKey();
    const e = personalEnv(key.pubkey);
    const { token } = await signIn(e, key, PUBLIC);
    const { json } = await call(e, `${PUBLIC}/account/session-link`, { method: "POST", auth: `Bearer ${token}`, body: { next: "/console" } });
    const browser = new Browser(e);
    expect((await browser.go(json.url)).status).toBe(302);
    const again = await new Browser(e).go(json.url);
    expect(again.status).toBe(400);
    expect(again.headers.get("location")).toBeNull();
  });
});

describe("billing is off on a personal door, and hosted Cloud keeps its own", () => {
  test("checkout refuses with the personal door's words, not Cloud's open-beta story", async () => {
    const key = nostrKey();
    const e = personalEnv(key.pubkey);
    const { token } = await signIn(e, key, ID);
    const r = await call(e, `${ID}/account/billing/checkout`, { method: "POST", auth: `Bearer ${token}`, body: { tier: "plus" } });
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ error: "billing_paused", message: BILLING_OFF_MESSAGE });
  });

  test("the summary says off and carries no money story; the owner's plan and limit hold", async () => {
    const key = nostrKey();
    const e = personalEnv(key.pubkey);
    const { token } = await signIn(e, key, ID);
    const r = await call(e, `${ID}/account/summary`, { auth: `Bearer ${token}` });
    expect(r.status, r.text).toBe(200);
    expect(r.text).not.toContain(OPEN_BETA_LONG);
    expect(JSON.stringify(r.json)).toContain('"billing_mode":"off"');
    expect(r.json.plan.tier).toBe("power");
    expect(r.json.plan.vault_limit).toBe(10);
  });

  test("at the vault limit the owner is told the limit, never to write to Parachute Cloud", () => {
    for (const override of [null, 3]) {
      const create = vaultCapMessage("power", "off", null, override, "personal");
      const restore = restoreAtCapMessage("power", "off", null, override, "personal");
      expect(create).toBe(override === null ? "Your Power plan includes 10 vaults — that's the current ceiling." : "Your account includes 3 vaults — that's the current ceiling.");
      expect(restore).toBe(`Restoring creates a new vault, and ${override === null ? "your Power plan" : "your account"} is at its ${override ?? 10}-vault limit. Free up a slot first.`);
    }
    // hosted Cloud keeps its words
    expect(vaultCapMessage("power", "paid")).toContain("hello@parachute.computer");
  });

  test("the hourly tick skips Cloud's drip and billing sweep on a personal door and still runs the purges", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
    const sender = { kind: "devlog", sendMagicLink: async () => ({ ok: true }), sendOps: async () => ({ ok: true }), sendDrip: async () => ({ ok: true }) } as unknown as EmailSender;
    await handleScheduled(DRIP_CRON, personalEnv(nostrKey().pubkey), sender);
    expect(logs).toContain("event=drip_skipped reason=personal_door");
    expect(logs).toContain("event=billing_sweep_skipped reason=personal_door");
    expect(logs.some((l) => l.startsWith("event=auth_retention_purge "))).toBe(true);
    expect(logs.some((l) => l.startsWith("event=push_device_purge "))).toBe(true);
    expect(logs.filter((l) => /_failed /.test(l))).toEqual([]);
  });

  test("the hourly tick finishes a deleted vault and a deleted account after 24 hours, and touches nothing before", async () => {
    const key = nostrKey();
    const destroyed: string[] = [];
    const e = personalEnv(key.pubkey);
    (e as unknown as Record<string, unknown>).VAULT_SERVICE = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(new Request(input, init).url);
        const m = /^\/vault\/([^/]+)\/api\/internal\/destroy$/.exec(pathname);
        if (!m) return Response.json({ ok: true });
        destroyed.push(m[1]!);
        return Response.json({ destroyed: true, r2_objects_deleted: 0 });
      },
    };
    const sender = { kind: "devlog", sendMagicLink: async () => ({ ok: true }), sendOps: async () => ({ ok: true }), sendDrip: async () => ({ ok: true }) } as unknown as EmailSender;
    const tick = (at: number) => handleScheduled(DRIP_CRON, e, sender, { now: () => new Date(at) });
    const HOUR = 3_600_000;
    const vaults = async () => (await env.DB.prepare("SELECT name FROM vaults ORDER BY name").all<{ name: string }>()).results.map((r) => r.name);
    const { token, id } = await signIn(e, key, ID);
    const auth = `Bearer ${token}`;
    await seedVault("tick-gone", id);
    await seedVault("tick-kept", id);

    // one vault
    const start = Date.now();
    const del = await call(e, `${ID}/account/vaults/tick-gone`, { method: "DELETE", auth, body: { confirm: "tick-gone" } });
    expect(del.status, del.text).toBe(202);
    await tick(start + 23 * HOUR);
    expect(destroyed).toEqual([]);
    expect(await vaults()).toEqual(["tick-gone", "tick-kept"]);
    await tick(start + 25 * HOUR);
    expect(destroyed).toEqual(["tick-gone"]);
    expect(await vaults()).toEqual(["tick-kept"]);

    // the whole account, with the vault that is left
    const gone = await call(e, `${ID}/account/delete`, { method: "DELETE", auth, body: { confirm: `${key.pubkey}@nostr.invalid` } });
    expect(gone.status, gone.text).toBe(200);
    const closed = Date.now();
    await tick(closed + 23 * HOUR);
    expect(destroyed).toEqual(["tick-gone"]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n")).toBe(1);
    await tick(closed + 25 * HOUR);
    expect(destroyed).toEqual(["tick-gone", "tick-kept"]);
    expect(await vaults()).toEqual([]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM user_pubkeys").first<number>("n")).toBe(0);
  });
});
