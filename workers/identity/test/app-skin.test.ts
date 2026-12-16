/**
 * The sign-in, consent and account pages wear the Parachute app's skin (T-476, call 4: "one skin"). Before this they
 * looked like another product: system serif and Arial, tan pills, browser-blue checkboxes, no top bar. These tests read
 * the pages as served (the real worker, real D1) and fetch the fonts the pages name, so a page that drifts back to the
 * system faces, a face the worker can't serve, or a policy that blocks it fails here.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import app from "../src/index.ts";
import { handleAuthorizeGet } from "../src/oauth-authorize.ts";
import { CSRF, ISSUER, REDIRECT_URI, authorizeGetReq, db, deps, makePkce, seedApprovedClient, seedSession, seedUser, seedVault } from "./helpers.ts";

const cookie = (s: string) => `parachute_id_csrf=${CSRF}; parachute_id_session=${s}`;
const get = (path: string, sessionId?: string) => app.fetch(new Request(`${ISSUER}${path}`, { headers: sessionId ? { cookie: cookie(sessionId) } : {} }), env);
const sheet = (html: string) => html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";

async function person() {
  const { id } = await seedUser(`skin-${crypto.randomUUID().slice(0, 8)}@example.com`);
  await seedVault(`skin-${crypto.randomUUID().slice(0, 6)}`, id);
  return seedSession(id);
}

describe("the app's skin on Cloud's own pages", () => {
  test("every page names the app's three faces, and each face it names is served, same-origin, under the page's policy", async () => {
    const res = await get("/login");
    const css = sheet(await res.text());
    const urls = [...css.matchAll(/@font-face\{font-family:"([^"]+)";src:url\(([^)]+)\)/g)].map((m) => [m[1], m[2]] as const);
    expect(urls.map(([f]) => f).sort()).toEqual(["Fraunces", "Instrument Sans", "Literata"]);
    // what draws the words: Instrument Sans for the page, Fraunces for its name, Literata for reading
    expect(css).toMatch(/--font-sans:"Instrument Sans"/);
    expect(css).toMatch(/--font-display:"Fraunces"/);
    expect(css).toMatch(/--font-read:"Literata"/);
    expect(css).toMatch(/body\{font:[^}]*var\(--font-body\)/);
    expect(css).not.toMatch(/ui-serif|ui-rounded|"Times New Roman"/);
    // the policy lets the page load them from its own origin, and from nowhere else
    expect(res.headers.get("content-security-policy")).toContain("font-src 'self'");
    for (const [, url] of urls) {
      expect(url.startsWith("/console/fonts/")).toBe(true);
      const font = await get(url);
      expect(font.status, url).toBe(200);
      expect(font.headers.get("content-type")).toBe("font/woff2");
      expect(new TextDecoder().decode(new Uint8Array(await font.arrayBuffer()).slice(0, 4))).toBe("wOF2");
    }
    expect((await get("/console/fonts/%2e%2e%2findex.ts")).status).toBe(404);
    expect((await get("/console/fonts/__proto__")).status).toBe(404);
    expect((await get("/console/fonts/nope.woff2")).status).toBe(404);
  });

  test("the warm palette (T-751) in light, dark and a slow screen; ticks drawn in the sky ink, never the browser's blue; nothing moves for stillness", async () => {
    const css = sheet(await (await get("/login")).text());
    // T-751 Step 1: named warm tokens (the sky → paper → sand wash, the card, the ink, coral, canopy), the older names
    // kept as their aliases so every rule that reads them still works
    for (const c of ["--sky:#dcebf3", "--paper:#fbf8f1", "--sand:#f4ecdd", "--card:#ffffff", "--ink:#27221d", "--sky-ink:#36627d", "--coral:#bf4a2a", "--canopy:#d9562f", "--grass:#3d6b47"]) expect(css).toContain(c);
    for (const c of ["--bg:var(--paper)", "--accent:var(--sky-ink)", "--primary:var(--coral)", "--on-primary:var(--on-coral)"]) expect(css).toContain(c);
    expect(css).toMatch(/--wash:linear-gradient\(180deg,var\(--sky\) 0,var\(--paper\) [^,]+,var\(--sand\) 100%\)/);
    expect(css).toMatch(/html\{min-height:100%;background:var\(--paper\) var\(--wash\)/);
    expect(css).toMatch(/@media \(prefers-color-scheme:dark\)\{:root\{\s*--sky:#1f313d;--paper:#1a1814;--sand:#141210;--card:#24211c;--ink:#ede6d9/);
    // a slow (e-ink) or monochrome screen: black on white, no wash, no shadow, no motion
    expect(css).toMatch(/@media \(update:slow\),\(monochrome\)\{:root\{[^}]*--paper:#ffffff;[^}]*--ink:#000000;[^}]*--wash:none;--shadow-lift:none;/);
    expect(css).toMatch(/input\[type=checkbox\],input\[type=radio\]\{appearance:none/);
    expect(css).toContain("input[type=checkbox]:checked{border-color:var(--accent);background:var(--accent)}");
    expect(css).toMatch(/\.primary\{background:var\(--primary\)/);
    expect(css).toMatch(/@media \(prefers-reduced-motion:reduce\)\{\*,\*::before,\*::after\{animation:none!important/);
  });

  test("consent draws its boxes in that sheet, and keeps every field it posts", async () => {
    const sessionId = await person();
    const { clientId } = await seedApprovedClient({ clientName: "Claude" });
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, sessionId), deps())).text();
    expect(sheet(html)).toContain("input[type=checkbox]:checked{border-color:var(--accent)");
    for (const f of ['name="__csrf"', 'name="__action" value="consent"', 'name="single_vault"', 'type="checkbox" name="vault_create"', 'type="checkbox" name="include_future_vaults"', 'name="access_verb"', 'name="decision" value="approve"']) expect(html).toContain(f);

    // Multi-vault consent keeps vault_mode and pure-CSS visibility rules in the sheet.
    const { id: multiId } = await seedUser(`skin-multi-${crypto.randomUUID().slice(0, 8)}@example.com`);
    await seedVault(`skin-a-${crypto.randomUUID().slice(0, 6)}`, multiId);
    await seedVault(`skin-b-${crypto.randomUUID().slice(0, 6)}`, multiId);
    const multiHtml = await (await handleAuthorizeGet(db(), authorizeGetReq(q, await seedSession(multiId)), deps())).text();
    expect(sheet(multiHtml)).toContain('fieldset.vaultinclude:has(input[name=vault_mode][value=specific]:checked)');
    for (const f of ['name="__csrf"', 'name="__action" value="consent"', 'type="checkbox" name="vault_create"', 'name="vault_mode"', 'name="access_verb"', 'name="decision" value="approve"']) expect(multiHtml).toContain(f);
  });

  test("the admin pages keep their chart bars apart from the top bar (two classes, two rules)", async () => {
    const { id } = await seedUser(`skin-op-${crypto.randomUUID().slice(0, 8)}@example.com`);
    await env.DB.prepare("UPDATE users SET role = 'operator' WHERE id = ?").bind(id).run();
    const html = await (await get("/admin", await seedSession(id))).text();
    expect(html).toContain('<header class="topbar"><span class="brand">Parachute</span></header>');
    // the shared sheet styles only the top bar; `.bar` is the admin's own chart bar
    expect(sheet(html)).toMatch(/\.topbar\{position:sticky/);
    expect(sheet(html)).not.toMatch(/\.bar[{>\s,]/);
  });

  test("Security has the app's bar: back to the account page, and the page's name as its heading", async () => {
    const html = await (await get("/console/security", await person())).text();
    const bar = html.match(/<header class="topbar" data-testid="account-bar">.*?<\/header>/s)?.[0] ?? "";
    expect(bar).toMatch(/<a class="bar-back" href="\/console">.*Account<\/a>/);
    expect(bar).toContain('<h1 class="bar-title">Security</h1>');
    expect(html.match(/<h1\b/g)?.length).toBe(1);
  });
});
