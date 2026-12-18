/**
 * Consent per vault on the account door (Parachute 0.9.1 "one multi-vault door", T-446), and "Connect says what it
 * reads". An app asks for the account door (`scope=account:vaults`); the person sets each vault to none, read or write
 * on the consent screen (`account_vault_levels=1`, one `vault_level:<vault>` per vault — the field names the box's
 * door contract posts). The token carries exactly that: `account:<id>:vaults:<v>:<level>` per chosen vault.
 *
 *   - a posted level above write, a vault that isn't the person's, a vault name holding `:`, or every vault at none
 *     gives no code;
 *   - the app can't choose a vault or level itself through the scopes it asks for;
 *   - a later per-vault consent REPLACES the same app's earlier one (never a union), and the earlier refresh token
 *     can't bring the wider levels back;
 *   - the consent screen says in plain words what the connection can read, never less than the grant allows.
 *
 * Real D1, the real authorize / token handlers; nothing of Parachute's is stubbed.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { handleAuthorizeGet, handleAuthorizePost } from "../src/oauth-authorize.ts";
import { handleToken } from "../src/oauth-token.ts";
import {
  REDIRECT_URI,
  authorizeGetReq,
  bridgeTarget,
  consentReq,
  db,
  deps,
  makePkce,
  seedApprovedClient,
  seedSession,
  seedUser,
  seedVault,
  tokenReq,
} from "./helpers.ts";

async function person() {
  const { id } = await seedUser(`mara-${crypto.randomUUID().slice(0, 8)}@example.com`);
  const tag = crypto.randomUUID().slice(0, 6);
  const v = { A: `fern-${tag}`, B: `bake-${tag}`, C: `till-${tag}` };
  for (const name of Object.values(v)) await seedVault(name, id);
  return { id, sessionId: await seedSession(id), ...v };
}

type Outcome = { code: string | null; status: number; location: string | null; verifier: string; q: Record<string, string> };

/** Ask for the account door as `clientId`, then post the consent form with `form`. */
async function consent(sessionId: string, clientId: string, form: Record<string, string>, scope = "account:vaults"): Promise<Outcome> {
  const { verifier, challenge } = await makePkce();
  const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope, code_challenge: challenge, code_challenge_method: "S256", state: "s" };
  await handleAuthorizeGet(db(), authorizeGetReq(q, sessionId), deps());
  const res = await handleAuthorizePost(db(), consentReq({ ...q, ...form }, { sessionId }), deps());
  const location = res.headers.get("location") ?? (res.status === 200 ? bridgeTarget(await res.clone().text()) : null);
  const code = location ? new URL(location).searchParams.get("code") : null;
  return { code, status: res.status, location, verifier, q };
}

async function redeem(o: Outcome): Promise<{ access_token: string; refresh_token: string; scope: string }> {
  const res = await handleToken(db(), tokenReq({ grant_type: "authorization_code", code: o.code!, client_id: o.q.client_id!, redirect_uri: REDIRECT_URI, code_verifier: o.verifier }), deps());
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string; scope: string };
}

const levels = (m: Record<string, string>) => ({ account_vault_levels: "1", ...Object.fromEntries(Object.entries(m).map(([v, l]) => [`vault_level:${v}`, l])) });
const sorted = (scope: string) => scope.split(" ").sort();

describe("consent per vault on the account door", () => {
  test("A read, B write, C none: the token carries exactly those levels", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient({ clientName: "Fernhill Portal" });
    const o = await consent(p.sessionId, clientId, levels({ [p.A]: "read", [p.B]: "write", [p.C]: "none" }));
    expect(o.code, `${o.status} ${o.location}`).toBeTruthy();
    const t = await redeem(o);
    expect(sorted(t.scope)).toEqual([`account:${p.id}:vaults:${p.A}:read`, `account:${p.id}:vaults:${p.B}:write`].sort());
  });

  test("the page's own defaults: picking \"only\" and \"Read only\" grants read, never write (review r1)", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient();
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps())).text();
    // What a browser posts for each select left as rendered.
    const defaults = Object.fromEntries(
      [...html.matchAll(/<select name="(vault_level:[^"]+)"[^>]*>([\s\S]*?)<\/select>/g)].map((m) => [m[1]!, /<option value="([^"]+)" selected/.exec(m[2]!)?.[1] ?? /<option value="([^"]+)"/.exec(m[2]!)![1]!]),
    );
    const o = await consent(p.sessionId, clientId, { ...defaults, account_vault_levels: "1", vault_mode: "specific", access_verb: "read" });
    expect(o.code).toBeTruthy();
    expect((await redeem(o)).scope).not.toContain(":write");
    // Even with a select set to write, the "Read only" radio caps it.
    const capped = await consent(p.sessionId, clientId, { ...levels({ [p.A]: "write" }), vault_mode: "specific", access_verb: "read" });
    expect((await redeem(capped)).scope).toBe(`account:${p.id}:vaults:${p.A}:read`);
  });

  test("levels set per vault while \"Any vault\" is still picked, or an access level other than read/write: no code (review r2)", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient();
    const wildWithLevels = await consent(p.sessionId, clientId, { ...levels({ [p.A]: "none", [p.B]: "write" }), vault_mode: "wildcard", access_verb: "write" });
    expect(wildWithLevels.code).toBeNull();
    const adminVerb = await consent(p.sessionId, clientId, { ...levels({ [p.A]: "read" }), vault_mode: "specific", access_verb: "admin" });
    expect(adminVerb.code).toBeNull();
    // The page left as rendered (every select at read) with "Any vault" still connects, as before.
    const plain = await consent(p.sessionId, clientId, { ...levels({ [p.A]: "read", [p.B]: "read", [p.C]: "read" }), vault_mode: "wildcard", access_verb: "read" });
    expect((await redeem(plain)).scope).toBe(`account:${p.id}:vaults:*:read`);
  });

  test("above write, someone else's vault, a name holding ':' or every vault at none: no code", async () => {
    const p = await person();
    const { id: other } = await seedUser(`client-42-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const theirs = `theirs-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(theirs, other);
    const { clientId } = await seedApprovedClient();
    const tries: Record<string, Record<string, string>> = {
      admin: levels({ [p.A]: "admin" }),
      unknown: levels({ [p.A]: "read", "nope-vault-x": "read" }),
      theirs: levels({ [p.A]: "read", [theirs]: "read" }),
      colon: levels({ [`${p.A}:write`]: "read" }),
      levelLike: levels({ write: "read" }),
      allNone: levels({ [p.A]: "none", [p.B]: "none" }),
      nothing: { account_vault_levels: "1" },
    };
    for (const [why, form] of Object.entries(tries)) {
      const o = await consent(p.sessionId, clientId, form);
      expect(o.code, why).toBeNull();
    }
  });

  test("the app can't choose a vault or a level through the scopes it asks for", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient();
    for (const scope of [
      `account:vaults account:${p.id}:vaults:${p.B}:write`,
      `account:${p.id}:vaults:${p.B}:write`,
      `account:${p.id}:vaults:*:write`,
    ]) {
      const o = await consent(p.sessionId, clientId, levels({ [p.A]: "read" }), scope);
      if (o.code) expect((await redeem(o)).scope, scope).not.toContain(p.B);
    }
  });

  test("a later per-vault consent replaces the earlier one for that app, and the old refresh token can't widen it", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient();
    const first = await redeem(await consent(p.sessionId, clientId, levels({ [p.A]: "write", [p.B]: "write" })));
    expect(sorted(first.scope)).toEqual([`account:${p.id}:vaults:${p.A}:write`, `account:${p.id}:vaults:${p.B}:write`].sort());
    const second = await redeem(await consent(p.sessionId, clientId, levels({ [p.A]: "read" })));
    expect(second.scope).toBe(`account:${p.id}:vaults:${p.A}:read`);

    // The refresh token from the first consent: refused, or never more than the second consent allows.
    const res = await handleToken(db(), tokenReq({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId }), deps());
    // This door refuses it outright: the replaced grant's refresh family is gone.
    expect(res.status, await res.clone().text()).toBe(400);
  });

  // The two holes a reviewer found on the box's account door (core #72, after 71129c52), held here as contracts.
  test("after a narrower consent, the earlier consent's refresh token is refused; an equal consent leaves it, and the new one refreshes", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient();
    const wide = levels({ [p.A]: "write", [p.B]: "read" });
    const first = await redeem(await consent(p.sessionId, clientId, wide));
    // The same choice again: nothing moved, so the earlier refresh token still works.
    await redeem(await consent(p.sessionId, clientId, wide));
    const same = await handleToken(db(), tokenReq({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: clientId }), deps());
    expect(same.status, await same.clone().text()).toBe(200);
    const rotated = (await same.json()) as { refresh_token: string };
    // Narrower: A read, B none.
    const second = await redeem(await consent(p.sessionId, clientId, levels({ [p.A]: "read", [p.B]: "none" })));
    expect(second.scope).toBe(`account:${p.id}:vaults:${p.A}:read`);
    const stale = await handleToken(db(), tokenReq({ grant_type: "refresh_token", refresh_token: rotated.refresh_token, client_id: clientId }), deps());
    expect(stale.status, await stale.clone().text()).toBe(400);
    const fresh = await handleToken(db(), tokenReq({ grant_type: "refresh_token", refresh_token: second.refresh_token, client_id: clientId }), deps());
    expect(fresh.status, await fresh.clone().text()).toBe(200);
    expect(((await fresh.json()) as { scope: string }).scope).toBe(`account:${p.id}:vaults:${p.A}:read`);
  });

  test("every vault at none gives no code, and the next plain ask shows the page again instead of replaying the earlier levels", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient();
    expect((await redeem(await consent(p.sessionId, clientId, levels({ [p.A]: "read" })))).scope).toBe(`account:${p.id}:vaults:${p.A}:read`);
    const none = await consent(p.sessionId, clientId, levels({ [p.A]: "none", [p.B]: "none", [p.C]: "none" }));
    expect(none.code).toBeNull();
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const next = await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps());
    expect(next.status, next.headers.get("location") ?? "").toBe(200);
    const html = await next.text();
    expect(html).toContain('name="account_vault_levels" value="1"');
    expect(bridgeTarget(html) ?? "").not.toContain("code=");
  });
});

describe("Connect says what it reads", () => {
  test("the account consent screen says, per vault, what the connection reads (snapshot)", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient({ clientName: "Fernhill Portal" });
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps())).text();
    const start = html.indexOf('data-testid="account-vaults"');
    const block = html.slice(start, html.indexOf("</p>", html.indexOf('data-testid="account-vaults-reads"')));
    expect(block).toContain(`name="vault_level:${p.A}"`);
    expect(html).toContain('name="account_vault_levels" value="1"');
    const text = block
      .replace(/<option[^>]*>[^<]*<\/option>/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(new RegExp(`${p.A}|${p.B}|${p.C}`, "g"), "<vault>")
      .replace(/\s+/g, " ")
      .trim();
    expect(text).toMatchInlineSnapshot(`"data-testid="account-vaults"> What this connection can do See the vaults in this connection Listing your vaults is part of connecting — always included. Create new vaults Let this app create new vaults in your account. Uncheck to withhold. Which vaults Any vault — current and future Every vault you own now, plus any you create later, at the access level below. Only the vaults you choose, each at its own level None, read or read & write for each of your own vaults. A vault you create later won&#39;t be part of this connection until you reconnect. <vault> <vault> <vault> With “Any vault” picked, these levels don't apply. Pick “Only the vaults you choose” to use them, or set them back to Read. With Read only picked under “Any vault”, no vault here goes above Read. Pick “Any vault” to change it. Access level Read only Read the whole vault: every note, tag and attachment, and its settings. Read & write Read the whole vault, and create, edit and delete its notes, tags and attachments. Read means the whole vault: every note, tag and attachment, and its settings. Read & write reads the whole vault too. What this app reads from your vaults goes to the company that runs it."`);
    expect(html).toContain("What this app reads from your vaults goes to the company that runs it.");
  });

  test("a vault's read and write rows say they read the whole vault", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient();
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: `vault:${p.A}:read vault:${p.A}:write`, code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps())).text();
    const list = (html.match(/<ul class="scopes">([\s\S]*?)<\/ul>/)?.[1] ?? "").replace(new RegExp(p.A, "g"), "<vault>");
    expect(list).toContain("Read the whole vault <vault>: every note, tag and attachment, and its settings");
    expect(list).toContain("Read the whole vault <vault>, and create, edit and delete its notes, tags and attachments");
    expect(html).toContain("What this app reads from your vault goes to the company that runs it.");
  });
});

const OAUTH_PARAMS = new Set(["client_id", "redirect_uri", "response_type", "scope", "code_challenge", "code_challenge_method", "state", "resource", "vault"]);
/** What a browser posts for a form left as rendered: hidden inputs, checked boxes and radios, each select's chosen option. */
function asRendered(html: string): Record<string, string> {
  const form = /<form[^>]*action="\/oauth\/authorize"[^>]*>([\s\S]*?)<\/form>/.exec(html)?.[1] ?? "";
  const out: Record<string, string> = {};
  for (const m of form.matchAll(/<input\b([^>]*)>/g)) {
    const a = m[1]!, name = /name="([^"]+)"/.exec(a)?.[1], value = /value="([^"]*)"/.exec(a)?.[1] ?? "on", type = /type="([^"]+)"/.exec(a)?.[1] ?? "text";
    // the OAuth request itself is the caller's (consent() posts its own); only what the person chooses is taken
    if (!name || name === "__csrf" || name === "__action" || OAUTH_PARAMS.has(name)) continue;
    if ((type === "checkbox" || type === "radio") && !/\schecked\b/.test(a)) continue;
    if (type === "text" || type === "email") continue;
    out[name] = value;
  }
  for (const m of form.matchAll(/<select name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) out[m[1]!] = /<option value="([^"]+)" selected/.exec(m[2]!)?.[1] ?? /<option value="([^"]+)"/.exec(m[2]!)![1]!;
  return out;
}

describe("a person with no vault yet (T-476: a new person who starts in the Parachute app)", () => {
  test("the account door's page offers to let the app make their first vault, and Allow as rendered grants that", async () => {
    const { id } = await seedUser(`new-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const sessionId = await seedSession(id);
    const { clientId } = await seedApprovedClient({ clientName: "Parachute app" });
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, sessionId), deps())).text();
    expect(html).toContain("can make your first vault");
    expect(html).not.toContain("then reconnect");
    const o = await consent(sessionId, clientId, asRendered(html));
    expect(o.code, `${o.status} ${o.location}`).toBeTruthy();
    expect(sorted((await redeem(o)).scope)).toEqual([`account:${id}:vault-create`, `account:${id}:vaults:*:write`]);
  });

  test("unticked, the app gets no way to make one", async () => {
    const { id } = await seedUser(`new-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const sessionId = await seedSession(id);
    const { clientId } = await seedApprovedClient();
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const form = asRendered(await (await handleAuthorizeGet(db(), authorizeGetReq(q, sessionId), deps())).text());
    delete form.vault_create;
    const o = await consent(sessionId, clientId, form);
    expect(o.code, `${o.status} ${o.location}`).toBeTruthy();
    // unticked: no making vaults, and the read and write the page says still stands (review r1)
    expect((await redeem(o)).scope).toBe(`account:${id}:vaults:*:write`);
  });
});

describe("multi-vault pure-CSS visibility & form handling (T-799)", () => {
  test("multi-vault render hides per-vault selects until specific is checked, hides Access level in specific mode, and has zero inline scripts", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient({ clientName: "ChatGPT" });
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps())).text();
    const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    // Hidden only where :has() works; elsewhere both modes' controls show, as before (the server's guards hold either way).
    const at = css.indexOf("@supports selector(:has(*)){");
    expect(at).toBeGreaterThan(0);
    expect(css.slice(0, at)).not.toMatch(/account-vaults-(boxes|access)"\]\{display:none/);
    // The two server guards show on the page when they apply, as warnings, worded to read true either way.
    expect(html).toContain('<p class="warn levelnote" data-testid="account-vaults-unused">With “Any vault” picked');
    expect(html).toContain('<p class="warn levelnote" data-testid="account-vaults-capped">With Read only picked');
    // Only a browser with :has() hides them (until they apply); one without shows them, never hides them for good.
    expect(css.slice(0, at)).not.toMatch(/\.levelnote\{[^}]*display:none/);
    expect(css.slice(at)).toMatch(/fieldset\.vaultinclude \.levelnote\{display:none\}/);
    // A vault row wraps on a narrow phone: no fixed name width, the select never wider than the box (T-799, 390px).
    expect(html).toMatch(/<label class="vaultlevel"><span>[^<]+<\/span><select name="vault_level:[^"]+" class="field">/);
    expect(css).toMatch(/\.vaultlevel\{display:flex;flex-wrap:wrap/);
    expect(css).toMatch(/\.vaultlevel select\.field\{[^}]*max-width:100%/);
    expect(html).not.toContain("min-width:8rem");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("never above the access level below");
  });

  test("multi-vault POST as rendered (wildcard) grants wildcard write + create, and specific mode with hidden default access_verb=write grants exact per-vault levels", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient({ clientName: "ChatGPT" });
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps())).text();

    // As rendered: wildcard + access_verb=write + vault_create=1 + default read selects.
    const wild = await consent(p.sessionId, clientId, asRendered(html));
    expect(wild.code, `${wild.status} ${wild.location}`).toBeTruthy();
    expect(sorted((await redeem(wild)).scope)).toEqual([`account:${p.id}:vault-create`, `account:${p.id}:vaults:*:write`]);

    // Switching to specific: browser posts hidden default access_verb=write alongside per-vault selects.
    const specForm = { ...asRendered(html), vault_mode: "specific", [`vault_level:${p.A}`]: "read", [`vault_level:${p.B}`]: "write", [`vault_level:${p.C}`]: "none" };
    const spec = await consent(p.sessionId, clientId, specForm);
    expect(spec.code, `${spec.status} ${spec.location}`).toBeTruthy();
    expect(sorted((await redeem(spec)).scope)).toEqual([
      `account:${p.id}:vault-create`,
      `account:${p.id}:vaults:${p.A}:read`,
      `account:${p.id}:vaults:${p.B}:write`,
    ].sort());

    // "Any vault" with a level changed (shown on the page, never guessed): still fails closed with 400.
    const conflict = await consent(p.sessionId, clientId, { ...asRendered(html), vault_mode: "wildcard", [`vault_level:${p.B}`]: "write" });
    expect(conflict.status).toBe(400);
    expect(conflict.code).toBeNull();
  });
});

describe("single-vault calm consent (T-799)", () => {
  async function singlePerson() {
    const { id } = await seedUser(`solo-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const vault = `notes-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vault, id);
    return { id, sessionId: await seedSession(id), vault };
  }

  test("single-vault render names the vault, defaults to Read & write with Create new vaults unticked, offers unchecked future-vaults box, and omits wildcard/per-vault controls", async () => {
    const p = await singlePerson();
    const { clientId } = await seedApprovedClient({ clientName: "ChatGPT" });
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps())).text();
    expect(html).toContain('data-testid="account-vaults"');
    expect(html).toContain('data-testid="account-vaults-single"');
    expect(html).toContain(`Your vault: ${p.vault}`);
    expect(html).toContain(`<input type="hidden" name="single_vault" value="${p.vault}">`);
    expect(html).toContain('name="access_verb" value="write" checked');
    expect(html).toContain('name="access_verb" value="read"');
    // Unticked, like "Also include vaults I create later": an app given only this vault can't use a vault it makes.
    expect(html).toContain('type="checkbox" name="vault_create" value="1">');
    expect(html).not.toContain('name="vault_create" value="1" checked');
    expect(html).toContain('type="checkbox" name="include_future_vaults" value="1">');
    expect(html).not.toContain('name="include_future_vaults" value="1" checked');
    expect(html).toContain("Also include vaults I create later");
    const body = html.slice(html.indexOf("</style>"));
    expect(body).not.toContain("Any vault — current and future");
    expect(body).not.toContain('name="vault_mode"');
    expect(body).not.toContain('name="account_vault_levels"');
    expect(body).not.toContain(`name="vault_level:${p.vault}"`);
    expect(body).not.toContain('value="admin"');
    expect(html).not.toContain("<script");
    // One vault, one vault's words: never "the vaults in your account" or "your vaults".
    expect(body).toContain(`wants to see and work with your vault <strong>${p.vault}</strong>.`);
    expect(body).toContain(`Work with your vault ${p.vault}, as you choose below`);
    expect(body).toContain(`What this app reads from ${p.vault} goes to the company that runs it.`);
    for (const plural of ["the vaults in your account", "search across the vaults", "from your vaults"]) expect(body).not.toContain(plural);
  });

  test("one vault of their own but a vault shared with them: the full page stays, since only \"Any vault\" reaches shared vaults", async () => {
    const p = await singlePerson();
    const { id: owner } = await seedUser(`sharer-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const shared = `shared-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(shared, owner);
    const v = await env.DB.prepare("SELECT vault_id FROM vaults WHERE name = ?").bind(shared).first<{ vault_id: string }>();
    await env.DB.prepare("INSERT INTO vault_members (vault_id, vault_name, user_id, owner_user_id, name, can, created_at) VALUES (?, ?, ?, ?, 'Dee', 'write', ?)")
      .bind(v!.vault_id, shared, p.id, owner, new Date().toISOString())
      .run();
    const { clientId } = await seedApprovedClient({ clientName: "ChatGPT" });
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps())).text();
    expect(html).not.toContain('data-testid="account-vaults-single"');
    expect(html).toContain('name="vault_mode" value="wildcard" checked');
    // The page names the shared vault and what the AI may do there (read only until the person allows writing),
    // and "Any vault" says it includes vaults shared with them; "Only the vaults you choose" says it doesn't.
    const shared$ = html.slice(html.indexOf('data-testid="account-vaults-shared"'));
    expect(shared$).toMatch(new RegExp(`^data-testid="account-vaults-shared"[^>]*>Shared with you: <strong>${shared}</strong> \\(read only\\)\\. Only “Any vault” reaches them\\.`));
    expect(html).toContain("plus any you create later, at the access level below; and the vaults shared with you, each up to what you let your AI do there.");
    expect(html).toContain("Vaults shared with you are not included.");
    const o = await consent(p.sessionId, clientId, asRendered(html));
    expect(sorted((await redeem(o)).scope)).toEqual([`account:${p.id}:vault-create`, `account:${p.id}:vaults:*:write`]);
  });

  test("single-vault POST without include_future_vaults grants ONLY that specific vault (never wildcard); with include_future_vaults=1 grants wildcard", async () => {
    const p = await singlePerson();
    const { clientId } = await seedApprovedClient({ clientName: "ChatGPT" });
    const { challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps())).text();

    // Default submit (as rendered): that vault at write, no vault-create (it couldn't reach a vault it made), NO wildcard.
    const def = await consent(p.sessionId, clientId, asRendered(html));
    expect(def.code, `${def.status} ${def.location}`).toBeTruthy();
    const defScope = (await redeem(def)).scope;
    expect(defScope).toBe(`account:${p.id}:vaults:${p.vault}:write`);
    expect(defScope).not.toContain(":vaults:*:");

    // Read only, without vault_create, without include_future_vaults.
    const readOnly = await consent(p.sessionId, clientId, { single_vault: p.vault, access_verb: "read" });
    expect(readOnly.code, `${readOnly.status} ${readOnly.location}`).toBeTruthy();
    expect((await redeem(readOnly)).scope).toBe(`account:${p.id}:vaults:${p.vault}:read`);

    // With include_future_vaults=1 and Create new vaults ticked: wildcard + vault-create.
    const future = await consent(p.sessionId, clientId, { ...asRendered(html), include_future_vaults: "1", vault_create: "1" });
    expect(future.code, `${future.status} ${future.location}`).toBeTruthy();
    expect(sorted((await redeem(future)).scope)).toEqual([`account:${p.id}:vault-create`, `account:${p.id}:vaults:*:write`]);

    // With include_future_vaults=1 + read only, no vault_create.
    const futureRead = await consent(p.sessionId, clientId, { single_vault: p.vault, access_verb: "read", include_future_vaults: "1" });
    expect(futureRead.code, `${futureRead.status} ${futureRead.location}`).toBeTruthy();
    expect((await redeem(futureRead)).scope).toBe(`account:${p.id}:vaults:*:read`);
  });

  test("single-vault POST refuses tampered vault names, admin/invalid verbs, bad future-vaults values, and ambiguous mixed forms", async () => {
    const p = await singlePerson();
    const { id: other } = await seedUser(`solo-other-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const theirs = `theirs-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(theirs, other);
    const { clientId } = await seedApprovedClient();

    // Tampered single_vault (unowned / nonexistent / colon / wildcard), even if include_future_vaults=1 is set.
    for (const [why, form] of Object.entries<Record<string, string>>({
      theirs: { single_vault: theirs, access_verb: "write" },
      theirsWithFuture: { single_vault: theirs, access_verb: "write", include_future_vaults: "1" },
      unknown: { single_vault: "no-such-vault", access_verb: "read" },
      colon: { single_vault: `${p.vault}:write`, access_verb: "read" },
      star: { single_vault: "*", access_verb: "write" },
    })) {
      const o = await consent(p.sessionId, clientId, form);
      expect(o.code, why).toBeNull();
      expect(o.location ? new URL(o.location).searchParams.get("error") : null, why).toBe("invalid_scope");
    }

    // Invalid verb / admin / empty vault / bad include_future_vaults / mixed multi-vault fields → 400, no code.
    for (const [why, form] of Object.entries<Record<string, string>>({
      adminVerb: { single_vault: p.vault, access_verb: "admin" },
      emptyVerb: { single_vault: p.vault, access_verb: "" },
      missingVerb: { single_vault: p.vault },
      emptyVault: { single_vault: "", access_verb: "read" },
      badFutureVal: { single_vault: p.vault, access_verb: "read", include_future_vaults: "0" },
      mixedMode: { single_vault: p.vault, access_verb: "write", vault_mode: "wildcard" },
      mixedLevels: { single_vault: p.vault, access_verb: "write", account_vault_levels: "1" },
      mixedVaultLevel: { single_vault: p.vault, access_verb: "write", [`vault_level:${p.vault}`]: "write" },
    })) {
      const o = await consent(p.sessionId, clientId, form);
      expect(o.status, why).toBe(400);
      expect(o.code, why).toBeNull();
    }
  });
});

describe("0-owned-vault collaborator consent with shared vault(s) (B2, T-592)", () => {
  async function seedCollaborator(opts: { can: "read" | "write"; aiCan: "read" | "write" }) {
    const { id: userId } = await seedUser(`collab-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const { id: ownerId } = await seedUser(`owner-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const shared = `team-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(shared, ownerId);
    const v = await env.DB.prepare("SELECT vault_id FROM vaults WHERE name = ?").bind(shared).first<{ vault_id: string }>();
    await env.DB.prepare(
      "INSERT INTO vault_members (vault_id, vault_name, user_id, owner_user_id, name, can, ai_can, created_at) VALUES (?, ?, ?, ?, 'Collaborator', ?, ?, ?)",
    )
      .bind(v!.vault_id, shared, userId, ownerId, opts.can, opts.aiCan, new Date().toISOString())
      .run();
    return { userId, sessionId: await seedSession(userId), shared };
  }

  test("0 owned + 1 shared (read-only collaborator): defaults access_verb to read and leaves vault_create unchecked (NEW-5)", async () => {
    const c = await seedCollaborator({ can: "read", aiCan: "read" });
    const { clientId } = await seedApprovedClient({ clientName: "Claude AI" });
    const { challenge } = await makePkce();
    const q = {
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: "account:vaults",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
    };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, c.sessionId), deps())).text();
    expect(html).not.toContain("You don't have a vault yet");
    expect(html).not.toContain('data-testid="account-vaults-none"');
    expect(html).toContain('data-testid="account-vaults-shared-only"');
    expect(html).toContain(`<strong>${c.shared}</strong> (read only)`);
    expect(html).toContain('name="access_verb" value="read" checked');
    expect(html).not.toContain('name="access_verb" value="write" checked');
    expect(html).toContain('type="checkbox" name="vault_create" value="1">');
    expect(html).not.toContain('name="vault_create" value="1" checked');

    // Submitting as rendered grants ONLY wildcard read (no write, no vault-create).
    const approved = await consent(c.sessionId, clientId, asRendered(html));
    expect(approved.code, `${approved.status} ${approved.location}`).toBeTruthy();
    expect((await redeem(approved)).scope).toBe(`account:${c.userId}:vaults:*:read`);
  });

  test("0 owned + 1 shared (read-only AI cap): names the shared vault with 'read only', defaults to read without vault_create, and still allows opting into write", async () => {
    const c = await seedCollaborator({ can: "write", aiCan: "read" });
    const { clientId } = await seedApprovedClient({ clientName: "ChatGPT" });
    const { challenge } = await makePkce();
    const q = {
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: "account:vaults",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
    };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, c.sessionId), deps())).text();
    expect(html).not.toContain("You don't have a vault yet");
    expect(html).not.toContain('data-testid="account-vaults-none"');
    expect(html).toContain('data-testid="account-vaults-shared-only"');
    expect(html).toContain(`<strong>${c.shared}</strong> (read only)`);
    expect(html).toContain('name="access_verb" value="read" checked');
    expect(html).not.toContain('name="access_verb" value="write" checked');
    expect(html).not.toContain('name="vault_create" value="1" checked');
    expect(html).toContain('value="deny"');
    expect(html).toContain('value="approve"');

    // Submitting as rendered grants ONLY wildcard read (no write, no vault-create).
    const readDefault = await consent(c.sessionId, clientId, asRendered(html));
    expect(readDefault.code, `${readDefault.status} ${readDefault.location}`).toBeTruthy();
    expect((await redeem(readDefault)).scope).toBe(`account:${c.userId}:vaults:*:read`);

    // Explicitly opting into Read & write and Create new vaults still grants both.
    const optedIn = await consent(c.sessionId, clientId, { ...asRendered(html), access_verb: "write", vault_create: "1" });
    expect(optedIn.code, `${optedIn.status} ${optedIn.location}`).toBeTruthy();
    expect(sorted((await redeem(optedIn)).scope)).toEqual([
      `account:${c.userId}:vault-create`,
      `account:${c.userId}:vaults:*:write`,
    ]);

    // Explicit Deny redirects with access_denied.
    const denied = await handleAuthorizePost(
      db(),
      consentReq({ ...q, decision: "deny" }, { sessionId: c.sessionId }),
      deps(),
    );
    const target = denied.headers.get("location") ?? bridgeTarget(await denied.text());
    expect(new URL(target!).searchParams.get("error")).toBe("access_denied");
  });

  test("0 owned + 1 shared (AI write allowed): names the shared vault with 'up to read & write' and keeps write + vault_create checked by default", async () => {
    const c = await seedCollaborator({ can: "write", aiCan: "write" });
    const { clientId } = await seedApprovedClient({ clientName: "Claude" });
    const { challenge } = await makePkce();
    const q = {
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: "account:vaults",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
    };
    const html = await (await handleAuthorizeGet(db(), authorizeGetReq(q, c.sessionId), deps())).text();
    expect(html).not.toContain("You don't have a vault yet");
    expect(html).toContain('data-testid="account-vaults-shared-only"');
    expect(html).toContain(`<strong>${c.shared}</strong> (up to read &amp; write)`);
    expect(html).toContain('name="access_verb" value="write" checked');
    expect(html).not.toContain('name="access_verb" value="read" checked');
    expect(html).toContain('name="vault_create" value="1" checked');

    const approved = await consent(c.sessionId, clientId, asRendered(html));
    expect(approved.code, `${approved.status} ${approved.location}`).toBeTruthy();
    expect(sorted((await redeem(approved)).scope)).toEqual([
      `account:${c.userId}:vault-create`,
      `account:${c.userId}:vaults:*:write`,
    ]);
  });
});
