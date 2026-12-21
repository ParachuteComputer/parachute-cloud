/**
 * The Cloud Account Portal at /console (T-751 Step 1). Read as served, through the real worker and real D1:
 *
 *   1. the page: one heading; overview, vaults, connected apps & API keys, sign out everywhere and the danger zone,
 *      in that order; "Open Parachute" goes to the app; every in-page anchor lands on an element, every same-origin
 *      link answers, and every form posts to a route this worker serves (no broken links);
 *   2. the name the person goes by: saved, refused by the API's own rules, cleared;
 *   3. the same name from the app's own origin: PUT /account/display-name and its preflight carry CORS any origin can
 *      read, bearer only (no credentials), on success and on refusal;
 *   4. sign out everywhere: every session of the account ends and every token Parachute's own clients hold is revoked,
 *      nobody else's, and no connected app's; a foreign Origin ends nothing;
 *   5. one vault deleted from the page: the retype, the 24-hour window, Undo listed;
 *   6. API keys: made from the page (shown once, on a no-store page), never admin, never for an unverified address;
 *      listed; ended ("revoke" in the API, "End key" on the page).
 *
 * The vault worker is reached through the injected `vaultFetch` seam, as vault-soft-delete.test.ts does.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import app from "../src/index.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import { APP_CLIENT_ID } from "../src/account-descriptor.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { WEB_CLIENT_ID } from "../src/clients.ts";
import { handleConsoleKeyRevokePost, handleConsoleVaultDeletePost } from "../src/console-portal.ts";
import type { OAuthDeps } from "../src/oauth-shared.ts";
import { findActiveSession } from "../src/sessions.ts";
import { signAccessToken } from "../src/tokens.ts";
import { getUserById } from "../src/users.ts";
import { getVault } from "../src/vaults.ts";
import { CSRF, ISSUER, db, deps, seedApprovedClient, seedSession, seedUser, seedVault } from "./helpers.ts";

const APP_ORIGIN = "https://app.parachute.computer";
let seq = 0;
const uniq = (p: string) => `${p}-${Date.now().toString(36)}${seq++}`;
const cookie = (sessionId: string) => `parachute_id_csrf=${CSRF}; parachute_id_session=${sessionId}`;

function post(path: string, fields: Record<string, string>, sessionId: string, opts: { csrf?: boolean; origin?: string } = {}): Request {
  return new Request(`${ISSUER}${path}`, {
    method: "POST",
    body: new URLSearchParams(opts.csrf === false ? fields : { __csrf: CSRF, ...fields }),
    headers: { "content-type": "application/x-www-form-urlencoded", origin: opts.origin ?? ISSUER, cookie: cookie(sessionId) },
  });
}

/** A live token row (access + refresh share one row) for one user and client; returns its jti. */
async function seedTokenRow(userId: string, clientId: string): Promise<string> {
  const jti = uniq("jti");
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO tokens (jti, user_id, subject, client_id, scopes, refresh_token_hash, family_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(jti, userId, userId, clientId, "vault:read", uniq("rh"), uniq("fam"), new Date(now + 30 * 86400_000).toISOString(), new Date(now).toISOString())
    .run();
  return jti;
}

const revokedAt = async (jti: string) =>
  (await env.DB.prepare("SELECT revoked_at FROM tokens WHERE jti = ?").bind(jti).first<{ revoked_at: string | null }>())?.revoked_at ?? null;

async function consolePage(sessionId: string): Promise<{ res: Response; html: string }> {
  const res = await app.fetch(new Request(`${ISSUER}/console`, { headers: { cookie: cookie(sessionId) } }), env);
  return { res, html: await res.text() };
}

/** A person with one vault (or the names given) and a session. */
async function person(vaults: string[] = [uniq("pv")]) {
  const email = `${uniq("portal")}@example.com`;
  const { id } = await seedUser(email);
  for (const v of vaults) await seedVault(v, id);
  return { id, email, vaults, sessionId: await seedSession(id) };
}

/** A stand-in vault worker: answers every first-party call with 200, and records what it was told. */
function okVaults() {
  const calls: { method: string; path: string }[] = [];
  const vaultFetch: NonNullable<OAuthDeps["vaultFetch"]> = async (input, init) => {
    const req = new Request(input, init);
    calls.push({ method: req.method, path: new URL(req.url).pathname.replace(/^\/vault\/[^/]+/, "") });
    return Response.json({ ok: true });
  };
  return { calls, deps: { ...deps(), vaultFetch } as OAuthDeps };
}

const textOf = (html: string) => html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "");

describe("the account portal at /console (T-751)", () => {
  test("its sections, in order, under one heading; Open Parachute goes to the app; the warm sheet", async () => {
    const p = await person();
    const { res, html } = await consolePage(p.sessionId);
    expect(res.status).toBe(200);
    const order = ["section-nav", "section-overview", "section-vaults", "section-apps", "section-sessions", "section-danger"].map((t) =>
      html.indexOf(`data-testid="${t}"`),
    );
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html.match(/<h1\b/g)?.length).toBe(1);
    expect(html).toContain(">Your account</h1>");
    expect(html).toContain('<body class="portal-page">');
    // the way into the app (the app's own origin, the same one the bar's way back goes to), and that way back
    const open = html.match(/<a class="primary open-app" href="([^"]+)" data-testid="open-parachute">Open Parachute/)?.[1];
    const back = html.match(/<a class="bar-back" href="([^"]+)" data-testid="back-to-app">/)?.[1];
    expect(back).toMatch(/^https:\/\/[^/]+\/settings#account$/);
    expect(open).toBe(`${new URL(back!).origin}/`);
    // each part the brief names
    for (const t of ["display-name-form", "vault-count", "vault-usage", "vault-export", "vault-delete", "connected-apps", "api-keys", "mint-key", "delete-account"]) {
      expect(html, t).toContain(`data-testid="${t}"`);
    }
    expect(html).toContain(">1 of ");
    expect(textOf(html)).toContain("Connected apps &amp; API keys");
    expect(textOf(html)).toContain("Sign out everywhere");
    expect(textOf(html)).toContain("Danger zone");
    // the warm palette's named tokens, in light, dark and a slow screen
    const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    for (const t of ["--sky:", "--paper:", "--sand:", "--card:", "--ink:", "--coral:", "--canopy:", "--wash:"]) expect(css).toContain(t);
    expect(css).toMatch(/@media \(prefers-color-scheme:dark\)\{:root\{/);
    expect(css).toMatch(/@media \(update:slow\),\(monochrome\)\{:root\{/);
    expect(css).toMatch(/@media \(min-width:60rem\)\{\s*body\.portal-page\{max-width:68rem\}/);
  });

  test("no broken links: every anchor lands, every same-origin link answers, every form posts to a served route", async () => {
    const p = await person([uniq("la"), uniq("lb")]);
    const { html } = await consolePage(p.sessionId);
    const body = textOf(html);
    const ids = new Set([...body.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const hrefs = [...body.matchAll(/\shref="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
    expect(hrefs.length).toBeGreaterThan(5);
    for (const href of hrefs) {
      if (href.startsWith("#")) {
        expect(ids.has(href.slice(1)), `anchor ${href}`).toBe(true);
      } else if (href.startsWith("/")) {
        const res = await app.fetch(new Request(`${ISSUER}${href}`, { headers: { cookie: cookie(p.sessionId) } }), env);
        expect(res.status, href).toBeLessThan(400);
        await res.body?.cancel();
      } else {
        // off-site: a real https address (the app, the guides, Claude's connectors)
        expect(new URL(href).protocol, href).toBe("https:");
      }
    }
    const actions = [...new Set([...body.matchAll(/<form[^>]*\saction="([^"]+)"/g)].map((m) => m[1]!))];
    // The key form lands back on its own card (#keys), where the new key is shown once (T-799).
    for (const a of ["/console/display-name", "/console/vaults/delete", "/console/keys#keys", "/console/sign-out-everywhere", "/console/delete", "/console/vaults/export"]) {
      expect(actions).toContain(a);
    }
    // Every action is a route this worker serves: without a CSRF token each one refuses in its own way, never the
    // router's 404. (Sent from another session, so nothing on this page's account changes.)
    const other = await person();
    for (const a of actions) {
      const res = await app.fetch(post(a, {}, other.sessionId, { csrf: false }), env);
      expect(res.status, a).not.toBe(404);
      await res.body?.cancel();
    }
    expect((await findActiveSession(env.DB, other.sessionId)) !== null).toBe(true);
  });

  test("the zero-vault page keeps its first-run hero, and the danger zone", async () => {
    const p = await person([]);
    const { html } = await consolePage(p.sessionId);
    expect(html).toContain("Name your vault");
    expect(html).toContain('data-testid="section-danger"');
    expect(html).toContain('data-testid="delete-account"');
  });
});

describe("the name the person goes by", () => {
  test("saved from the page, refused by the API's rules, cleared", async () => {
    const p = await person();
    const saved = await app.fetch(post("/console/display-name", { display_name: "  Ada   Lovelace " }, p.sessionId), env);
    expect(saved.status).toBe(200);
    const html = await saved.text();
    expect(html).toContain("Your name is saved: Ada Lovelace.");
    expect(html).toContain('value="Ada Lovelace"');
    expect((await getUserById(env.DB, p.id))?.displayName).toBe("Ada Lovelace");

    const refused = await (await app.fetch(post("/console/display-name", { display_name: "You" }, p.sessionId), env)).text();
    expect(refused).toContain('data-testid="portal-alert"');
    expect((await getUserById(env.DB, p.id))?.displayName).toBe("Ada Lovelace");

    const noCsrf = await (await app.fetch(post("/console/display-name", { display_name: "Eve" }, p.sessionId, { csrf: false }), env)).text();
    expect(noCsrf).toContain("Your session expired");
    expect((await getUserById(env.DB, p.id))?.displayName).toBe("Ada Lovelace");

    await app.fetch(post("/console/display-name", { display_name: "" }, p.sessionId), env);
    expect((await getUserById(env.DB, p.id))?.displayName).toBeNull();
  });

  test("PUT /account/display-name from the app's origin: preflight and answer carry CORS any origin reads, without credentials", async () => {
    const p = await person();
    const pre = await app.fetch(
      new Request(`${ISSUER}/account/display-name`, {
        method: "OPTIONS",
        headers: { origin: APP_ORIGIN, "access-control-request-method": "PUT", "access-control-request-headers": "authorization, content-type" },
      }),
      env,
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-methods")).toContain("PUT");
    expect(pre.headers.get("access-control-allow-headers")).toContain("authorization");
    expect(pre.headers.get("access-control-allow-headers")).toContain("content-type");

    const bearer = (await signAccessToken(env.DB, {
      sub: p.id,
      scopes: [`account:${p.id}:admin`],
      audience: ACCOUNT_TOKEN_AUDIENCE,
      clientId: ACCOUNT_TOKEN_CLIENT_ID,
      issuer: ISSUER,
      vaultScope: [],
      ttlSeconds: 600,
      emailVerified: true,
    })).token;
    const put = (auth: string | null, body: unknown) =>
      app.fetch(
        new Request(`${ISSUER}/account/display-name`, {
          method: "PUT",
          headers: { origin: APP_ORIGIN, "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
          body: JSON.stringify(body),
        }),
        env,
      );
    const ok = await put(bearer, { display_name: "Grace" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ display_name: "Grace" });
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    expect(ok.headers.get("cache-control")).toBe("no-store");
    // a refusal is readable too, so the app can say what went wrong
    const noAuth = await put(null, { display_name: "Grace" });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("access-control-allow-origin")).toBe("*");
    const bad = await put(bearer, { display_name: "You" });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("access-control-allow-origin")).toBe("*");
    expect((await getUserById(env.DB, p.id))?.displayName).toBe("Grace");
  });
});

describe("sign out everywhere", () => {
  test("every session of the account ends, this browser's cookie too; nobody else's", async () => {
    const p = await person();
    const second = await seedSession(p.id);
    const bystander = await person();
    const res = await app.fetch(post("/console/sign-out-everywhere", {}, p.sessionId), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toMatch(/parachute_id_session=;.*Max-Age=0/);
    expect(await res.text()).toContain('data-testid="signed-out-everywhere"');
    expect(await findActiveSession(env.DB, p.sessionId)).toBeNull();
    expect(await findActiveSession(env.DB, second)).toBeNull();
    expect(await findActiveSession(env.DB, bystander.sessionId)).not.toBeNull();
    // the page now sends the browser to sign in
    expect((await consolePage(p.sessionId)).res.status).toBe(302);
  });

  test("Parachute's own clients are signed out too (a lost phone's app); a connected app and anyone else's tokens stay", async () => {
    const p = await person();
    const bystander = await person();
    const own = await Promise.all([WEB_CLIENT_ID, APP_CLIENT_ID].map((c) => seedTokenRow(p.id, c)));
    const thirdParty = await seedTokenRow(p.id, "some-connected-app");
    const theirs = await seedTokenRow(bystander.id, WEB_CLIENT_ID);
    expect((await app.fetch(post("/console/sign-out-everywhere", {}, p.sessionId), env)).status).toBe(200);
    for (const jti of own) expect(await revokedAt(jti)).not.toBeNull();
    expect(await revokedAt(thirdParty)).toBeNull();
    expect(await revokedAt(theirs)).toBeNull();
  });

  test("a valid CSRF token from another origin ends nothing", async () => {
    const p = await person();
    const own = await seedTokenRow(p.id, WEB_CLIENT_ID);
    const res = await app.fetch(post("/console/sign-out-everywhere", {}, p.sessionId, { origin: "https://evil.example" }), env);
    expect(await res.text()).toContain("Your session expired");
    expect(await findActiveSession(env.DB, p.sessionId)).not.toBeNull();
    expect(await revokedAt(own)).toBeNull();
  });

  test("without the CSRF token nothing ends", async () => {
    const p = await person();
    const res = await app.fetch(post("/console/sign-out-everywhere", {}, p.sessionId, { csrf: false }), env);
    expect(await res.text()).toContain("Your session expired");
    expect(await findActiveSession(env.DB, p.sessionId)).not.toBeNull();
  });
});

describe("a key over several vaults", () => {
  test("its line says each vault's own access, not the strongest for all", async () => {
    const p = await person([uniq("ra"), uniq("rb")]);
    const [A, B] = p.vaults as [string, string];
    const bearer = (await signAccessToken(env.DB, {
      sub: p.id,
      scopes: [`account:${p.id}:admin`],
      audience: ACCOUNT_TOKEN_AUDIENCE,
      clientId: ACCOUNT_TOKEN_CLIENT_ID,
      issuer: ISSUER,
      vaultScope: [],
      ttlSeconds: 600,
      emailVerified: true,
    })).token;
    const minted = await app.fetch(
      new Request(`${ISSUER}/account/keys`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ name: uniq("two"), vaults: { [A]: "read", [B]: "write" } }),
      }),
      env,
    );
    expect(minted.status).toBe(201);
    const line = textOf((await consolePage(p.sessionId)).html).match(/data-testid="app-key">[\s\S]*?<\/li>/)?.[0] ?? "";
    expect(line).toContain(`reads and writes ${B}; reads ${A}`);
  });
});

describe("one vault deleted from the page", () => {
  test("the retype is the vault's name; then its 24 hours start, and Undo is listed", async () => {
    const p = await person([uniq("del")]);
    const name = p.vaults[0]!;
    const v = okVaults();
    const wrong = await (await handleConsoleVaultDeletePost(db(), post("/console/vaults/delete", { vault: name, confirm: "nope" }, p.sessionId), v.deps)).text();
    expect(wrong).toContain("Nothing was deleted.");
    expect((await getVault(env.DB, name))?.deletedAt).toBeNull();

    const done = await (await handleConsoleVaultDeletePost(db(), post("/console/vaults/delete", { vault: name, confirm: ` ${name.toUpperCase()} ` }, p.sessionId), v.deps)).text();
    expect(done).toContain(`&quot;${name}&quot; is deleted. You can undo it until`);
    expect(done).toContain('data-testid="deleted-vaults"');
    expect(done).toContain('data-testid="undo-vault-delete"');
    expect((await getVault(env.DB, name))?.deletedAt).not.toBeNull();
    // the vault worker was told, as the API tells it
    expect(v.calls.some((c) => c.method === "PUT" && c.path === "/api/internal/config")).toBe(true);
  });

  test("someone else's vault gets the same answer as no vault", async () => {
    const owner = await person([uniq("theirs")]);
    const p = await person();
    const v = okVaults();
    for (const vault of [owner.vaults[0]!, uniq("nosuch")]) {
      const html = await (await handleConsoleVaultDeletePost(db(), post("/console/vaults/delete", { vault, confirm: vault }, p.sessionId), v.deps)).text();
      expect(html).toContain("That vault isn&#39;t one of yours.");
    }
    expect((await getVault(env.DB, owner.vaults[0]!))?.deletedAt).toBeNull();
    expect(v.calls).toEqual([]);
  });
});

describe("API keys from the page", () => {
  test("made (shown once, on a no-store page), listed, ended", async () => {
    const p = await person([uniq("keys")]);
    const vault = p.vaults[0]!;
    const made = await app.fetch(post("/console/keys", { name: "notes-sync", vault, can: "read" }, p.sessionId), env);
    expect(made.status).toBe(200);
    expect(made.headers.get("cache-control")).toBe("no-store");
    const html = await made.text();
    const token = html.match(/data-testid="minted-key"[\s\S]*?<pre>([^<]+)<\/pre>/)?.[1];
    expect(token).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(html).toContain("shown only this once");
    // It says where the key works and how to send it (T-799): the vault's REST address and the Bearer header.
    const use = html.slice(html.indexOf('data-testid="minted-key"'));
    expect(use).toContain("Authorization: Bearer &lt;key&gt;");
    expect(use).toMatch(new RegExp(`<pre>https://[^<]+/vault/${vault}/api</pre>`));
    // The answer lands on the key's own card, not the top of a long page.
    expect(html).toContain('action="/console/keys#keys"');
    expect(html).toContain('id="keys"');
    const row = await env.DB.prepare("SELECT vault_name, can, revoked_at FROM app_keys WHERE user_id = ? AND name = ?").bind(p.id, "notes-sync").first<{ vault_name: string; can: string; revoked_at: string | null }>();
    expect(row).toEqual({ vault_name: vault, can: "read", revoked_at: null });

    // the plain page lists it, active, and never shows the token again
    const { res: again, html: listed } = await consolePage(p.sessionId);
    expect(again.headers.get("cache-control")).toBe("no-store"); // every signed-in page is (oauth-shared.ts htmlResponse)
    expect(listed).toContain('data-testid="app-key"');
    expect(listed).toContain('<span class="keystate on">working</span>');
    expect(listed).not.toContain(token!);
    expect(listed).not.toContain('data-testid="minted-key"');

    const v = okVaults();
    const revoked = await (await handleConsoleKeyRevokePost(db(), post("/console/keys/revoke", { name: "notes-sync" }, p.sessionId), v.deps)).text();
    expect(revoked).toContain("The key &quot;notes-sync&quot; is ended.");
    expect(revoked).toContain('<span class="keystate">ended</span>');
    expect(v.calls.some((c) => c.path === "/api/internal/keys/revoke")).toBe(true);
    const after = await env.DB.prepare("SELECT revoked_at FROM app_keys WHERE user_id = ? AND name = ?").bind(p.id, "notes-sync").first<string>("revoked_at");
    expect(after).not.toBeNull();
  });

  test("never admin, never another account's vault, never a name used twice, never for an unverified address", async () => {
    const p = await person([uniq("kr")]);
    const vault = p.vaults[0]!;
    const other = await person([uniq("kother")]);
    const refuse = async (fields: Record<string, string>, sessionId = p.sessionId) => {
      const html = await (await app.fetch(post("/console/keys", fields, sessionId), env)).text();
      expect(html, JSON.stringify(fields)).toContain("The key wasn&#39;t made");
      expect(html).not.toContain('data-testid="minted-key"');
      // The form returns to #keys, so the refusal sits in that card, where the page opens (T-799).
      const card = html.slice(html.indexOf('id="keys"'));
      expect(card).toContain('data-testid="key-alert"');
      expect(card.indexOf('data-testid="key-alert"')).toBeLessThan(card.indexOf('data-testid="mint-key"'));
    };
    // An account left with no live vault (another tab deleted the last one) still sees why: that page has no keys card.
    const none = await person([]);
    const bare = await (await app.fetch(post("/console/keys", { name: "k0", vault: "gone", can: "read" }, none.sessionId), env)).text();
    expect(bare).toContain("The key wasn&#39;t made");
    await refuse({ name: "k1", vault, can: "admin" });
    await refuse({ name: "k2", vault: other.vaults[0]!, can: "read" });
    expect((await app.fetch(post("/console/keys", { name: "k3", vault, can: "write" }, p.sessionId), env)).status).toBe(200);
    await refuse({ name: "k3", vault, can: "read" });
    await env.DB.prepare("UPDATE users SET email_verified = 0 WHERE id = ?").bind(p.id).run();
    await refuse({ name: "k4", vault, can: "read" });
    const names = (await env.DB.prepare("SELECT name FROM app_keys WHERE user_id = ? ORDER BY name").bind(p.id).all<{ name: string }>()).results.map((r) => r.name);
    expect(names).toEqual(["k3"]);
  });
});

describe("T-592 /console polish (F1, F2, P2, P3)", () => {
  async function shareVaultWith(ownerId: string, vault: string, memberId: string, opts: { can?: "read" | "write"; aiCan?: "read" | "write"; ended?: boolean } = {}) {
    const row = await env.DB.prepare("SELECT vault_id FROM vaults WHERE name = ?").bind(vault).first<{ vault_id: string }>();
    await env.DB.prepare(
      "INSERT INTO vault_members (vault_id, vault_name, user_id, owner_user_id, name, can, ai_can, created_at, ended_at) VALUES (?, ?, ?, ?, 'Member', ?, ?, ?, ?)",
    )
      .bind(
        row!.vault_id,
        vault,
        memberId,
        ownerId,
        opts.can ?? "write",
        opts.aiCan ?? "read",
        new Date().toISOString(),
        opts.ended ? new Date().toISOString() : null,
      )
      .run();
  }

  test("F1: Connect your AI uses account-level /mcp and current ChatGPT Plugins › Add › Add custom MCP server steps (no Developer mode or Apps & Connectors)", async () => {
    const p = await person([uniq("f1v")]);
    const { html } = await consolePage(p.sessionId);
    expect(html).toContain("<pre>https://my.parachute.computer/mcp</pre>");
    expect(html).toContain('data-copy="https://my.parachute.computer/mcp"');
    expect(html).not.toContain(`/vault/${p.vaults[0]!}/mcp`);
    expect(html).toContain("<strong>Plugins</strong> › <strong>Add</strong> › <strong>Add custom MCP server</strong>");
    expect(html).not.toContain("Developer mode");
    expect(html).not.toContain("Apps &amp; Connectors");
    expect(html).not.toContain("Apps & Connectors");
  });

  test("F2: 0-owned-vault collaborator sees 'Shared with you' with role/AI access summary, Parachute link, and working /account/shared-vault link", async () => {
    const owner = await person([uniq("f2sh")]);
    const collab = await person([]);
    const shared = owner.vaults[0]!;
    await shareVaultWith(owner.id, shared, collab.id, { can: "write", aiCan: "read" });

    const { res, html } = await consolePage(collab.sessionId);
    expect(res.status).toBe(200);
    expect(html).toContain('data-testid="shared-vaults"');
    expect(html).toContain("<h2>Shared with you</h2>");
    expect(html).toContain(`<strong>${shared}</strong>`);
    expect(html).toContain("Read &amp; write &middot; AI: read only");
    expect(html).toMatch(new RegExp(`href="https://[^"]+/account/shared-vault\\?vault=${encodeURIComponent(shared)}"`));
    expect(html).toContain('data-testid="shared-vault-open"');
    expect(html).not.toContain(">Name your vault</h1>");
    expect(html).toContain(">Your account</h1>");
    // The manage link itself answers 200 for the signed-in collaborator.
    const manageRes = await app.fetch(
      new Request(`${ISSUER}/account/shared-vault?vault=${encodeURIComponent(shared)}`, { headers: { cookie: cookie(collab.sessionId) } }),
      env,
    );
    expect(manageRes.status).toBe(200);
    await manageRes.body?.cancel();
  });

  test("F2: a member whose email isn't verified sees the vault and how to open it, with no links that would fail", async () => {
    const owner = await person([uniq("f2uv")]);
    const collab = await person([]);
    const shared = owner.vaults[0]!;
    await shareVaultWith(owner.id, shared, collab.id, { can: "write", aiCan: "write" });
    await env.DB.prepare("UPDATE users SET email_verified = 0 WHERE id = ?").bind(collab.id).run();
    const { html } = await consolePage(collab.sessionId);
    expect(html).toContain('data-testid="shared-vaults"');
    expect(html).toContain(`<strong>${shared}</strong>`);
    expect(html).toContain("Read &amp; write &middot; AI: not yet");
    expect(html).toContain('data-testid="shared-vault-verify"');
    expect(html).not.toContain('data-testid="shared-vault-open"');
    expect(html).not.toContain('data-testid="shared-vault-manage"');
    expect(html).toContain(">Your account</h1>");
  });

  test("F2: 1+-owned-vault user with an active shared vault sees both their owned vault and 'Shared with you' (ended memberships excluded)", async () => {
    const owner = await person([uniq("f2live"), uniq("f2ended")]);
    const member = await person([uniq("f2own")]);
    const [liveShared, endedShared] = owner.vaults as [string, string];
    await shareVaultWith(owner.id, liveShared, member.id, { can: "write", aiCan: "write" });
    await shareVaultWith(owner.id, endedShared, member.id, { can: "read", aiCan: "read", ended: true });

    const { html } = await consolePage(member.sessionId);
    expect(html).toContain(member.vaults[0]!);
    expect(html).toContain('data-testid="shared-vaults"');
    expect(html).toContain(`<strong>${liveShared}</strong>`);
    expect(html).toContain("Read &amp; write &middot; AI: read &amp; write");
    expect(html).toMatch(new RegExp(`href="https://[^"]+/account/shared-vault\\?vault=${encodeURIComponent(liveShared)}"`));
    expect(html).not.toContain(endedShared);
  });

  test("P2: Connect your AI checklist item ticks when any vault has an active OAuth connection or API key, and Notion import bullet is omitted on Cloud", async () => {
    const p = await person([uniq("p2a"), uniq("p2b")]);
    const [, secondVault] = p.vaults as [string, string];

    // Before any AI connection or API key: connect-ai is unchecked, and Notion bullet is absent.
    const before = (await consolePage(p.sessionId)).html;
    expect(before).toContain('data-item="connect-ai" data-done="0"');
    expect(before).not.toContain("Bring in your Notion workspace");
    expect(before).not.toContain('data-item="import-notes"');

    // Grant a third-party OAuth app access ONLY to the second vault: connect-ai ticks across multi-vault accounts.
    const { clientId: appClientId } = await seedApprovedClient({ clientName: "Claude" });
    await env.DB.prepare("INSERT INTO grants (user_id, client_id, scopes, granted_at) VALUES (?, ?, ?, ?)")
      .bind(p.id, appClientId, `vault:${secondVault}:read`, new Date().toISOString())
      .run();
    const withOauth = (await consolePage(p.sessionId)).html;
    expect(withOauth).toContain('data-item="connect-ai" data-done="1"');

    // Remove the OAuth grant and test with an active API key on the second vault instead.
    await env.DB.prepare("DELETE FROM grants WHERE user_id = ? AND client_id = ?").bind(p.id, appClientId).run();
    expect((await consolePage(p.sessionId)).html).toContain('data-item="connect-ai" data-done="0"');
    const minted = await app.fetch(post("/console/keys", { name: "multi-key", vault: secondVault, can: "read" }, p.sessionId), env);
    expect(minted.status).toBe(200);
    expect((await consolePage(p.sessionId)).html).toContain('data-item="connect-ai" data-done="1"');
  });

  test("P3: Preparing spinner script hides Danger Zone while creating a vault", async () => {
    const p = await person([]);
    const { html } = await consolePage(p.sessionId);
    expect(html).toContain('document.querySelector(\'[data-testid="section-danger"]\')');
    expect(html).toContain('danger.style.display="none"');
  });
});
