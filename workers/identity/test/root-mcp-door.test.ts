/**
 * The root `/mcp` is the account door (T-573, parachute-cloud#274): one address for every vault a connection reaches,
 * as a box's hub has it. A new connection there is a multi-vault one (`account:vaults`); a connection made before,
 * holding a single vault's token, is handed to the vault worker unchanged, so nobody already connected breaks.
 * `/account/mcp` stays as a quiet alias. Also: OpenAI's app directory domain check.
 *
 * Driven through the real worker. The vault worker is another worker, so it is a recording stub (VAULT_SERVICE) where
 * a test needs one; the account door, the OAuth issuer and D1 are real.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import worker from "../src/index.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { signAccessToken } from "../src/tokens.ts";
import { decodeJwtPayload, makePkce, seedUser, seedVault } from "./helpers.ts";

type Env = typeof env;
const CLOUD = env.ISSUER.replace(/\/$/, "");
const MY = env.APP_ORIGIN!.replace(/\/$/, "");
const ROOT_PRM = `${MY}/.well-known/oauth-protected-resource/mcp`;
const ACCEPT = "application/json, text/event-stream";
const APP_CALLBACK = "http://127.0.0.1:47219/oauth/callback";

function vaultStub() {
  const seen: Request[] = [];
  const fetcher = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      seen.push(req);
      return Response.json({ from: "vault", path: new URL(req.url).pathname, body: await req.text() }, { status: 200 });
    },
    connect: () => {
      throw new Error("not used");
    },
  } as unknown as Fetcher;
  return { fetcher, seen };
}

const withVault = (fetcher: Fetcher | undefined, extra: Partial<Env> = {}) => ({ ...env, VAULT_SERVICE: fetcher, ...extra }) as Env;

function post(path: string, token: string | null, body: unknown, headers: Record<string, string> = {}): Request {
  const h: Record<string, string> = { accept: ACCEPT, "content-type": "application/json", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  return new Request(`${MY}${path}`, { method: "POST", headers: h, body: JSON.stringify(body) });
}
const toolsList = { jsonrpc: "2.0", id: 1, method: "tools/list" };

async function accountToken(userId: string, scopes: string[]): Promise<string> {
  return (
    await signAccessToken(env.DB, {
      sub: userId,
      scopes,
      audience: ACCOUNT_TOKEN_AUDIENCE,
      clientId: ACCOUNT_TOKEN_CLIENT_ID,
      issuer: env.ISSUER,
      vaultScope: [],
      ttlSeconds: 600,
    })
  ).token;
}

async function vaultToken(userId: string, vault: string): Promise<string> {
  return (
    await signAccessToken(env.DB, {
      sub: userId,
      scopes: [`vault:${vault}:read`, `vault:${vault}:write`],
      audience: `vault.${vault}`,
      clientId: "legacy-connector",
      issuer: env.ISSUER,
      vaultScope: [vault],
      ttlSeconds: 600,
    })
  ).token;
}

describe("the root /mcp's document names the account door", () => {
  test("GET /.well-known/oauth-protected-resource/mcp: resource <front door>/mcp, account:vaults, the issuer", async () => {
    const res = await worker.fetch(new Request(ROOT_PRM), withVault(vaultStub().fetcher));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({
      resource: `${MY}/mcp`,
      authorization_servers: [env.ISSUER],
      scopes_supported: ["account:vaults"],
      bearer_methods_supported: ["header"],
      resource_documentation: "https://parachute.computer",
    });
  });

  test("the same on a single-owner door: its own document, never the vault worker's", async () => {
    const { fetcher, seen } = vaultStub();
    const res = await worker.fetch(new Request(ROOT_PRM), withVault(fetcher, { OWNER_PUBKEY: "a".repeat(64) }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { scopes_supported: string[] }).scopes_supported).toEqual(["account:vaults"]);
    expect(seen).toHaveLength(0);
  });
});

describe("POST /mcp dispatches by whom the token was minted for", () => {
  test("no bearer: 401 with wildcard CORS and the challenge naming the root /mcp document", async () => {
    const { fetcher, seen } = vaultStub();
    const res = await worker.fetch(post("/mcp", null, toolsList), withVault(fetcher));
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ROOT_PRM}"`);
    expect(seen).toHaveLength(0);
  });

  test("an account token (aud=account, an account:vaults connection) is served by the account door at /mcp", async () => {
    const { id } = await seedUser(`root-mcp-a-${crypto.randomUUID().slice(0, 6)}@example.com`);
    await seedVault(`rootmcp-a-${id.slice(0, 6)}`, id);
    const token = await accountToken(id, [`account:${id}:vaults`]);
    const { fetcher, seen } = vaultStub();
    const res = await worker.fetch(post("/mcp", token, toolsList), withVault(fetcher));
    expect(res.status).toBe(200);
    const names = ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toContain("list-vaults");
    expect(names).toContain("create-vault");
    expect(seen).toHaveLength(0);
  });

  test("a key in the address is refused beside a good account token, at /mcp and at /account/mcp, each with its own challenge (T-576)", async () => {
    const { id } = await seedUser(`root-mcp-k-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const token = await accountToken(id, [`account:${id}:vaults`]);
    const { fetcher, seen } = vaultStub();
    for (const [path, prm] of [["/mcp", ROOT_PRM], ["/account/mcp", ROOT_PRM.replace(/\/mcp$/, "/account/mcp")]] as const) {
      const res = await worker.fetch(post(`${path}?key=x`, token, toolsList), withVault(fetcher));
      expect(res.status, path).toBe(401);
      expect(res.headers.get("www-authenticate"), path).toBe(`Bearer resource_metadata="${prm}"`);
      expect(((await res.json()) as { error_description: string }).error_description, path).toMatch(/\?key=/);
    }
    expect(seen).toHaveLength(0);
  });

  test("a refused account token at /mcp is challenged with the root document, not /account/mcp's", async () => {
    const { id } = await seedUser(`root-mcp-b-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const readOnly = await accountToken(id, [`account:${id}:read`]); // an account token that opens no MCP door
    const res = await worker.fetch(post("/mcp", readOnly, toolsList), withVault(vaultStub().fetcher));
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ROOT_PRM}"`);
  });

  test("a single vault's token (aud=vault.<name>, a connection made before) goes on to the vault worker, without the cookie", async () => {
    const { id } = await seedUser(`root-mcp-c-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const token = await vaultToken(id, "legacy");
    const { fetcher, seen } = vaultStub();
    const res = await worker.fetch(post("/mcp?x=1", token, toolsList, { cookie: "parachute_id_session=s3cret" }), withVault(fetcher));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ from: "vault", path: "/mcp", body: JSON.stringify(toolsList) });
    expect(seen).toHaveLength(1);
    const got = seen[0]!;
    expect(got.url).toBe(`${MY}/mcp?x=1`);
    expect(got.method).toBe("POST");
    expect(got.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(got.headers.get("cookie")).toBeNull();
  });

  test("an opaque key (not a JWT) is the vault worker's to judge too, and so is /mcp/<sub-path>", async () => {
    const { fetcher, seen } = vaultStub();
    await worker.fetch(post("/mcp", "pvk_opaque", toolsList), withVault(fetcher));
    await worker.fetch(post("/mcp/", "pvk_opaque", toolsList), withVault(fetcher));
    expect(seen.map((r) => new URL(r.url).pathname)).toEqual(["/mcp", "/mcp/"]);
  });

  test("a vault's 401 comes back as the vault said it (its challenge names the root document on the same origin)", async () => {
    const challenge = `Bearer resource_metadata="${ROOT_PRM}"`;
    const fetcher = { fetch: async () => new Response("{}", { status: 401, headers: { "www-authenticate": challenge } }) } as unknown as Fetcher;
    const { id } = await seedUser(`root-mcp-d-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const res = await worker.fetch(post("/mcp", await vaultToken(id, "gone"), toolsList), withVault(fetcher));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(challenge);
  });

  test("no VAULT_SERVICE binding: a vault token gets the loud 503, never the SPA shell; an account request still works", async () => {
    const { id } = await seedUser(`root-mcp-e-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const res = await worker.fetch(post("/mcp", await vaultToken(id, "v"), toolsList), withVault(undefined));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error_type: string }).error_type).toBe("mcp_route_missing");
    const anon = await worker.fetch(post("/mcp", null, toolsList), withVault(undefined));
    expect(anon.status).toBe(401);
  });

  test("a key sent as X-API-Key (the vault worker's other form) goes on to the vault worker (review r1); a key in the address goes nowhere (T-576)", async () => {
    const { fetcher, seen } = vaultStub();
    const viaHeader = await worker.fetch(post("/mcp", null, toolsList, { "x-api-key": "pvk_header" }), withVault(fetcher));
    expect(viaHeader.status).toBe(200);
    // ?key= is refused by both doors (it lands in logs and history), saying so, and never forwarded
    const viaQuery = await worker.fetch(post("/mcp?key=pvk_query", null, toolsList), withVault(fetcher));
    expect(viaQuery.status).toBe(401);
    expect(viaQuery.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ROOT_PRM}"`);
    expect(((await viaQuery.json()) as { error_description: string }).error_description).toMatch(/\?key=/);
    // an empty form carries no key (as the vault's extractApiKey reads it): the account door's challenge
    const empty = await worker.fetch(post("/mcp", null, toolsList, { "x-api-key": "" }), withVault(fetcher));
    expect(empty.status).toBe(401);
    expect(empty.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ROOT_PRM}"`);
    expect(seen.map((r) => [r.headers.get("x-api-key"), new URL(r.url).searchParams.get("key")])).toEqual([["pvk_header", null]]);
  });

  test("a CORS preflight: the vault worker's (every method and header either door takes) when bound, else the account door's", async () => {
    const VAULT_HEADERS = "Content-Type, Authorization, X-API-Key, Mcp-Session-Id";
    const seen: string[] = [];
    const vaultPreflight = {
      fetch: async (r: Request) => {
        seen.push(r.method);
        return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": VAULT_HEADERS } });
      },
    } as unknown as Fetcher;
    const bound = await worker.fetch(new Request(`${MY}/mcp`, { method: "OPTIONS" }), withVault(vaultPreflight));
    expect(seen).toEqual(["OPTIONS"]);
    expect(bound.status).toBe(204);
    expect(bound.headers.get("access-control-allow-headers")).toBe(VAULT_HEADERS);
    // a vault that fails its preflight still leaves the account door callable
    const broken = { fetch: async () => { throw new Error("down"); } } as unknown as Fetcher;
    const fallback = await worker.fetch(new Request(`${MY}/mcp`, { method: "OPTIONS" }), withVault(broken));
    expect(fallback.status).toBe(204);
    expect(fallback.headers.get("access-control-allow-origin")).toBe("*");
    const res = await worker.fetch(new Request(`${MY}/mcp`, { method: "OPTIONS" }), withVault(undefined));
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
  });

  test("the document and challenge name the origin asked on when it is this worker's own (RFC 9728 §3.3), else the front door", async () => {
    const e = withVault(vaultStub().fetcher);
    const atIssuer = (await (await worker.fetch(new Request(`${CLOUD}/.well-known/oauth-protected-resource/mcp`), e)).json()) as { resource: string };
    expect(atIssuer.resource).toBe(`${CLOUD}/mcp`);
    const anon = await worker.fetch(new Request(`${CLOUD}/mcp`, { method: "POST" }), e);
    expect(anon.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${CLOUD}/.well-known/oauth-protected-resource/mcp"`);
    const elsewhere = (await (await worker.fetch(new Request("https://not-ours.example/.well-known/oauth-protected-resource/mcp"), e)).json()) as { resource: string };
    expect(elsewhere.resource).toBe(`${MY}/mcp`);
  });
});

describe("/account/mcp stays a quiet alias", () => {
  test("the same account token works there, and its challenge and document keep naming /account/mcp", async () => {
    const { id } = await seedUser(`root-mcp-f-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const token = await accountToken(id, [`account:${id}:vaults`]);
    const e = withVault(vaultStub().fetcher);
    expect((await worker.fetch(post("/account/mcp", token, toolsList), e)).status).toBe(200);
    const anon = await worker.fetch(post("/account/mcp", null, toolsList), e);
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${MY}/.well-known/oauth-protected-resource/account/mcp"`);
    const prm = (await (await worker.fetch(new Request(`${MY}/.well-known/oauth-protected-resource/account/mcp`), e)).json()) as { resource: string };
    expect(prm.resource).toBe(`${MY}/account/mcp`);
  });
});

describe("GET /.well-known/openai-apps-challenge (OpenAI's app directory domain check)", () => {
  test("unset or empty: 404", async () => {
    for (const v of [undefined, "", "   "]) {
      const res = await worker.fetch(new Request(`${MY}/.well-known/openai-apps-challenge`), { ...env, OPENAI_APPS_CHALLENGE: v } as Env);
      expect(res.status, String(v)).toBe(404);
    }
  });

  test("set: 200, plain text, exactly the token (trimmed)", async () => {
    const res = await worker.fetch(new Request(`${MY}/.well-known/openai-apps-challenge`), { ...env, OPENAI_APPS_CHALLENGE: "  tok-123abc\n" } as Env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe("tok-123abc");
  });
});

// --- OAuth: connecting at /mcp is a multi-vault connection by default --------------------------------------------

/** One browser: host-only cookies per origin (as first-vault-from-app.test.ts drives it). */
function browser(e: Env) {
  const jar = new Map<string, Map<string, string>>();
  return async (url: string, init: { method?: string; body?: BodyInit; headers?: Record<string, string> } = {}, envOverride: Env = e) => {
    const origin = new URL(url).origin;
    const mine = jar.get(origin) ?? new Map<string, string>();
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (mine.size) headers.cookie = [...mine].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await worker.fetch(new Request(url, { method: init.method ?? "GET", body: init.body, headers, redirect: "manual" }), envOverride);
    for (const c of (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      const [k, v] = [pair!.slice(0, i).trim(), pair!.slice(i + 1).trim()];
      if (/max-age=0/i.test(c) || !v) mine.delete(k);
      else mine.set(k, v);
    }
    jar.set(origin, mine);
    return res;
  };
}
const unescape = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const words = (html: string) => unescape(html.replace(/<(style|script)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
/** What a browser posts for a form left as rendered (optionally with a field changed). */
function asRendered(html: string, action: string): URLSearchParams {
  const form = new RegExp(`<form[^>]*action="${action.replace(/\//g, "\\/")}"[^>]*>([\\s\\S]*?)<\\/form>`).exec(html)?.[1];
  if (!form) throw new Error(`no form posting to ${action}`);
  const out = new URLSearchParams();
  for (const m of form.matchAll(/<input\b([^>]*)>/g)) {
    const a = m[1]!, name = /name="([^"]+)"/.exec(a)?.[1], type = /type="([^"]+)"/.exec(a)?.[1] ?? "text";
    if (!name || type === "text" || type === "email" || type === "password") continue;
    if ((type === "checkbox" || type === "radio") && !/\schecked\b/.test(a)) continue;
    out.set(name, unescape(/value="([^"]*)"/.exec(a)?.[1] ?? "on"));
  }
  for (const m of form.matchAll(/<select name="([^"]+)"[\s\S]*?<\/select>/g)) {
    const chosen = /<option value="([^"]*)" selected>/.exec(m[0])?.[1];
    if (chosen !== undefined) out.set(m[1]!, chosen);
  }
  const button = /<button[^>]*name="([^"]+)"[^>]*value="approve"/.exec(form);
  if (button) out.set(button[1]!, "approve");
  return out;
}

/**
 * A connector's whole sign-in at `resource`: it registers itself (DCR), sends the person to authorize, the person signs
 * in by the emailed link (a new email makes the account; dev echo), Allows the page as rendered (after `beforeAllow`,
 * e.g. making a vault), and the connector redeems the code at the issuer.
 */
async function connectAt(opts: { resource?: string; scope?: string; vaults?: string[]; pick?: string }) {
  const e = withVault(vaultStub().fetcher, { ENVIRONMENT: "production" });
  const browse = browser(e);
  const reg = await worker.fetch(
    new Request(`${CLOUD}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Chat app", redirect_uris: [APP_CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    }),
    e,
  );
  expect(reg.status, await reg.clone().text()).toBe(201);
  const clientId = ((await reg.json()) as { client_id: string }).client_id;
  const { verifier, challenge } = await makePkce();
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: APP_CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state: "s" });
  if (opts.resource) q.set("resource", opts.resource);
  if (opts.scope) q.set("scope", opts.scope);

  const email = `conn-${crypto.randomUUID().slice(0, 8)}@example.com`;
  if (opts.vaults?.length) {
    const { id } = await seedUser(email);
    for (const v of opts.vaults) await seedVault(v, id);
  }
  let res = await browse(`${CLOUD}/oauth/authorize?${q}`);
  if (res.status === 302) res = await browse(res.headers.get("location")!);
  const login = await res.text();
  const send = asRendered(login, "/auth/magic");
  send.set("email", email);
  // the test env's dev echo hands back the emailed link (production never echoes it)
  const sent = await browse(`${MY}/auth/magic`, { method: "POST", body: send, headers: { "content-type": "application/x-www-form-urlencoded", origin: MY } }, withVault(vaultStub().fetcher));
  const link = sent.headers.get("x-parachute-dev-magic-link");
  expect(link, `send ${sent.status}`).toBeTruthy();
  res = await browse(link!);
  for (let i = 0; i < 4 && res.status >= 300 && res.status < 400; i++) res = await browse(new URL(res.headers.get("location")!, MY).toString());
  const consent = await res.text();
  const fields = asRendered(consent, "/oauth/authorize");
  if (opts.pick) fields.set("vault_pick", opts.pick);
  const allow = await browse(`${MY}/oauth/authorize`, { method: "POST", body: fields, headers: { "content-type": "application/x-www-form-urlencoded", origin: MY } });
  const back = allow.headers.get("location") ?? JSON.parse(/location\.replace\(("[^"]+")\)/.exec(await allow.text())?.[1] ?? '""');
  const code = back ? new URL(back).searchParams.get("code") : null;
  expect(code, `allow ${allow.status}: ${back}`).toBeTruthy();
  const tok = await worker.fetch(
    new Request(`${CLOUD}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: code!, code_verifier: verifier, redirect_uri: APP_CALLBACK, client_id: clientId }),
    }),
    e,
  );
  expect(tok.status, await tok.clone().text()).toBe(200);
  const { access_token, scope } = (await tok.json()) as { access_token: string; scope: string };
  return { consent: words(consent), token: access_token, scope, aud: decodeJwtPayload(access_token).aud, env: e };
}

async function call(e: Env, token: string, name: string, args: Record<string, unknown>) {
  const res = await worker.fetch(post("/mcp", token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), e);
  return { status: res.status, text: await res.text() };
}

describe("connecting at /mcp", () => {
  test("a newcomer with no vault (a connector sends only resource=/mcp): Allow, then the AI makes and uses their first vault at /mcp", async () => {
    const c = await connectAt({ resource: `${MY}/mcp` });
    expect(c.consent).toContain("You don't have a vault yet. Allow, and Chat app can make your first vault with you.");
    expect(c.aud).toBe("account");
    expect(c.scope).toMatch(/account:[^ ]+:vault-create/);
    const name = `first-${crypto.randomUUID().slice(0, 6)}`;
    const made = await call(c.env, c.token, "create-vault", { name });
    expect(made.status, made.text).toBe(200);
    expect(made.text).not.toContain('"isError":true');
    expect((await call(c.env, c.token, "list-vaults", {})).text).toContain(name);
  });

  test("a person with one vault: the calm single-vault consent (that vault, read and write, create), aud=account", async () => {
    const v = `solo-${crypto.randomUUID().slice(0, 6)}`;
    const c = await connectAt({ resource: `${MY}/mcp`, vaults: [v] });
    expect(c.consent).toContain(`Your vault: ${v}`);
    expect(c.consent).toContain("Also include vaults I create later");
    expect(c.consent).not.toContain("Any vault — current and future");
    expect(c.aud).toBe("account");
    expect(c.scope).toContain(`:vaults:${v}:write`);
    expect(c.scope).not.toContain(":vaults:*:");
    expect((await call(c.env, c.token, "list-vaults", {})).text).toContain(v);
  });

  test("a person with vaults: the multi-vault consent (every vault, read and write, create), aud=account", async () => {
    const v = `mine-${crypto.randomUUID().slice(0, 6)}`;
    const v2 = `more-${crypto.randomUUID().slice(0, 6)}`;
    const c = await connectAt({ resource: `${MY}/mcp`, vaults: [v, v2] });
    expect(c.consent).toContain("Any vault — current and future");
    expect(c.aud).toBe("account");
    expect((await call(c.env, c.token, "list-vaults", {})).text).toContain(v);
  });

  test("resource=/mcp with scope=account:vaults mints aud=account, never invalid_target (#274)", async () => {
    const c = await connectAt({ resource: `${MY}/mcp`, scope: "account:vaults" });
    expect(c.aud).toBe("account");
  });

  test("resource=/mcp with account:vaults plus generic OIDC scopes is still the account connection", async () => {
    const c = await connectAt({ resource: `${MY}/mcp`, scope: "account:vaults openid offline_access" });
    expect(c.aud).toBe("account");
    expect(c.scope).not.toContain("openid");
  });

  test("resource=/mcp with an explicit vault:read vault:write (an older client): one picked vault, and its token still works at /mcp", async () => {
    const v = `old-${crypto.randomUUID().slice(0, 6)}`;
    const c = await connectAt({ resource: `${MY}/mcp`, scope: "vault:read vault:write", vaults: [v], pick: v });
    expect(c.aud).toBe(`vault.${v}`);
    expect(c.scope).toContain(`vault:${v}:write`);
    const { fetcher, seen } = vaultStub();
    const res = await worker.fetch(post("/mcp", c.token, toolsList), withVault(fetcher));
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("a vault's own resource is unchanged: a single-vault connection bound to it", async () => {
    const v = `one-${crypto.randomUUID().slice(0, 6)}`;
    const c = await connectAt({ resource: `${MY}/vault/${v}/mcp`, vaults: [v] });
    expect(c.aud).toBe(`vault.${v}`);
  });
});
