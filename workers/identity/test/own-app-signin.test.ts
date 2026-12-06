/**
 * Parachute's own web app signs in with no consent page (T-476 picks, "fewer Allows"). A person signing in to the app
 * Cloud serves (my.parachute.computer) saw two Allow pages before the app opened, and two more on every new device: a
 * page asking whether "Parachute in Chrome on Linux" may see their vaults, and a page for the vault they had just made
 * with it. The pages guard against a stranger's app getting a code. A client whose every return address is Cloud's
 * own `/oauth/callback` can't be a stranger's: its code only ever reaches Cloud's own page, which redeems it only with
 * the PKCE secret and state it kept itself. So such a client, with a signed-in session:
 *   - is granted the account page's own defaults (any vault, read & write, may create vaults) without the page, when it
 *     holds no grant yet or holds exactly those;
 *   - gets a code without a page for a vault the person owns, read or write, when its grant covers every vault.
 * Everything else still shows the page: another app (even one named Parachute), the app's loopback return (the
 * installed app, cloud #425), a grant the person narrowed, admin, a vault they don't own, no session.
 *
 * Real D1 and the real authorize / token handlers; nothing of Parachute's is stubbed.
 */
import { describe, expect, test } from "vitest";
import { handleAuthorizeGet, handleAuthorizePost } from "../src/oauth-authorize.ts";
import { handleToken } from "../src/oauth-token.ts";
import { env } from "cloudflare:test";
import { app } from "../src/index.ts";
import { ISSUER, NAVIGATION, REDIRECT_URI, authorizeGetReq, consentReq, loginReq, bridgeTarget, db, deps, makePkce, registerReq, seedApprovedClient, seedOwnWebClient, seedSession, seedUser, seedVault, tokenReq } from "./helpers.ts";

const OWN = `${ISSUER}/oauth/callback`;

async function person() {
  const { id } = await seedUser(`dev-${crypto.randomUUID().slice(0, 8)}@example.com`);
  const v = `notes-${crypto.randomUUID().slice(0, 6)}`;
  await seedVault(v, id);
  return { id, v, sessionId: await seedSession(id) };
}

type Asked = { page: boolean; code: string | null; status: number; verifier: string; q: Record<string, string> };
async function ask(sessionId: string | undefined, clientId: string, scope: string, redirect = OWN, fetchMeta: Record<string, string> = NAVIGATION): Promise<Asked> {
  const { verifier, challenge } = await makePkce();
  const q = { client_id: clientId, redirect_uri: redirect, response_type: "code", scope, code_challenge: challenge, code_challenge_method: "S256", state: "st" };
  const res = await handleAuthorizeGet(db(), authorizeGetReq(q, sessionId, fetchMeta), deps());
  const body = res.status === 200 ? await res.clone().text() : "";
  const location = res.headers.get("location") ?? (body ? bridgeTarget(body) : null);
  const code = location && location.startsWith(redirect) ? new URL(location).searchParams.get("code") : null;
  return { page: res.status === 200 && !bridgeTarget(body), code, status: res.status, verifier, q };
}
async function redeem(a: Asked) {
  const res = await handleToken(db(), tokenReq({ grant_type: "authorization_code", code: a.code!, client_id: a.q.client_id!, redirect_uri: a.q.redirect_uri!, code_verifier: a.verifier }), deps());
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as { scope: string };
}
const grantOf = async (userId: string, clientId: string) => {
  const row = await db().prepare("SELECT scopes FROM grants WHERE user_id = ? AND client_id = ?").bind(userId, clientId).first<{ scopes: string }>();
  return row ? row.scopes.split(" ").filter(Boolean).sort() : null;
};
const ownApp = () => seedOwnWebClient([OWN]);

describe("Parachute's own web app signs in without a page", () => {
  test("first sign-in: the account ask gets a code at once, with the page's own defaults", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    const a = await ask(p.sessionId, clientId, "account:vaults");
    expect(a.page).toBe(false);
    expect(a.code).toBeTruthy();
    expect(await grantOf(p.id, clientId)).toEqual([`account:${p.id}:vault-create`, `account:${p.id}:vaults:*:write`].sort());
    const t = await redeem(a);
    expect(t.scope.split(" ").sort()).toEqual([`account:${p.id}:vault-create`, `account:${p.id}:vaults:*:write`].sort());
  });

  test("then the vault it made: read and write with no second page", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    await redeem(await ask(p.sessionId, clientId, "account:vaults"));
    const b = await ask(p.sessionId, clientId, `vault:${p.v}:read vault:${p.v}:write`);
    expect(b.page).toBe(false);
    expect(b.code).toBeTruthy();
    expect((await redeem(b)).scope.split(" ").sort()).toEqual([`vault:${p.v}:read`, `vault:${p.v}:write`]);
    // As Allow on the page would: the vault's own scopes beside the every-vault grant, which stays.
    expect(await grantOf(p.id, clientId)).toEqual([`account:${p.id}:vault-create`, `account:${p.id}:vaults:*:write`, `vault:${p.v}:read`, `vault:${p.v}:write`].sort());
  });

  test("signing in again on the same device asks nothing", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    await redeem(await ask(p.sessionId, clientId, "account:vaults"));
    // after a full sign-in, the grant holds the vault too: still no page
    await redeem(await ask(p.sessionId, clientId, `vault:${p.v}:read vault:${p.v}:write`));
    const again = await ask(p.sessionId, clientId, "account:vaults");
    expect(again.page).toBe(false);
    expect(again.code).toBeTruthy();
  });

  test("holding a single-vault grant with no account scopes yet still skips the page for account:vaults", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    await db().prepare("INSERT INTO grants (user_id, client_id, scopes, granted_at) VALUES (?, ?, ?, ?)")
      .bind(p.id, clientId, `vault:${p.v}:write`, new Date().toISOString()).run();
    const a = await ask(p.sessionId, clientId, "account:vaults");
    expect(a.page).toBe(false);
    expect(a.code).toBeTruthy();
    const defaults = [`account:${p.id}:vault-create`, `account:${p.id}:vaults:*:write`];
    expect((await redeem(a)).scope.split(" ").sort()).toEqual(defaults.sort());
    expect(await grantOf(p.id, clientId)).toEqual([...defaults, `vault:${p.v}:write`].sort());
  });
});

describe("everything else still shows the page", () => {
  test("another app, even one named Parachute, with a return of its own", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient({ redirectUris: [REDIRECT_URI], clientName: "Parachute helper" });
    const a = await ask(p.sessionId, clientId, "account:vaults", REDIRECT_URI);
    expect(a.page).toBe(true);
    expect(a.code).toBeNull();
    expect(await grantOf(p.id, clientId)).toBeNull();
  });

  test("a client that registered itself with Cloud's own return, before registration stopped minting those (T-576)", async () => {
    const p = await person();
    // As a stranger could, before: a row of its own whose only return is Cloud's page, named like the app.
    const { clientId } = await seedApprovedClient({ redirectUris: [OWN], clientName: "Parachute in Chrome on Linux" });
    const a = await ask(p.sessionId, clientId, "account:vaults");
    expect(a.page).toBe(true);
    expect(a.code).toBeNull();
    expect(await grantOf(p.id, clientId)).toBeNull();
    const b = await ask(p.sessionId, clientId, `vault:${p.v}:read vault:${p.v}:write`);
    expect(b.page).toBe(true);
    expect(b.code).toBeNull();
  });

  test("an app with Cloud's return and another of its own", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient({ redirectUris: [OWN, REDIRECT_URI], clientName: "Parachute in Chrome on Linux" });
    expect((await ask(p.sessionId, clientId, "account:vaults")).page).toBe(true);
  });

  test("the installed app's loopback return (cloud #425 keeps its page)", async () => {
    const p = await person();
    const loop = "http://127.0.0.1:47219/oauth/callback";
    const { clientId } = await seedApprovedClient({ redirectUris: [loop], clientName: "Vault app on Android" });
    expect((await ask(p.sessionId, clientId, "account:vaults", loop)).page).toBe(true);
  });

  test("a grant the person narrowed is never widened by a silent sign-in", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    await db().prepare("INSERT INTO grants (user_id, client_id, scopes, granted_at) VALUES (?, ?, ?, ?)")
      .bind(p.id, clientId, `account:${p.id}:vaults:${p.v}:read`, new Date().toISOString()).run();
    const a = await ask(p.sessionId, clientId, "account:vaults");
    expect(a.page).toBe(true);
    expect(await grantOf(p.id, clientId)).toEqual([`account:${p.id}:vaults:${p.v}:read`]);
    // and its per-vault ask for write isn't covered either
    expect((await ask(p.sessionId, clientId, `vault:${p.v}:read vault:${p.v}:write`)).page).toBe(true);
    // even when a single-vault scope sits beside the narrowed account grant, consent is still shown
    await db().prepare("UPDATE grants SET scopes = ? WHERE user_id = ? AND client_id = ?")
      .bind(`vault:${p.v}:write account:${p.id}:vaults:${p.v}:read`, p.id, clientId).run();
    expect((await ask(p.sessionId, clientId, "account:vaults")).page).toBe(true);
    expect(await grantOf(p.id, clientId)).toEqual([`account:${p.id}:vaults:${p.v}:read`, `vault:${p.v}:write`].sort());
  });

  test("admin, or a vault the person doesn't own", async () => {
    const p = await person();
    const other = await person();
    const { clientId } = await ownApp();
    await redeem(await ask(p.sessionId, clientId, "account:vaults"));
    expect((await ask(p.sessionId, clientId, `vault:${p.v}:read vault:${p.v}:admin`)).code).toBeNull();
    expect((await ask(p.sessionId, clientId, `vault:${other.v}:read vault:${other.v}:write`)).code).toBeNull();
  });

  test("no session: the sign-in page, no grant", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    const a = await ask(undefined, clientId, "account:vaults");
    expect(a.code).toBeNull();
    expect(await grantOf(p.id, clientId)).toBeNull();
  });
});

describe("the app's own writes say they are the person's (kind person, only for it)", () => {
  const claims = (jwt: string) => JSON.parse(atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  test("the own web app's token is a key of kind person; another app's is kind app", async () => {
    const p = await person();
    const own = await ownApp();
    const t1 = (await redeem(await ask(p.sessionId, own.clientId, "account:vaults"))) as unknown as { access_token: string };
    expect(claims(t1.access_token).key).toEqual({ name: own.clientId, kind: "person" });
    const other = await seedApprovedClient({ redirectUris: [REDIRECT_URI], clientName: "Claude" });
    // another app gets its page; allow it as the page would
    const { consentReq } = await import("./helpers.ts");
    const { handleAuthorizePost } = await import("../src/oauth-authorize.ts");
    const { verifier, challenge } = await makePkce();
    const q = { client_id: other.clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: `vault:${p.v}:read vault:${p.v}:write`, code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps());
    const res = await handleAuthorizePost(db(), consentReq(q, { sessionId: p.sessionId }), deps());
    const loc = res.headers.get("location") ?? bridgeTarget(await res.clone().text());
    const code = new URL(loc!).searchParams.get("code")!;
    const tok = await handleToken(db(), tokenReq({ grant_type: "authorization_code", code, client_id: other.clientId, redirect_uri: REDIRECT_URI, code_verifier: verifier }), deps());
    const t2 = (await tok.json()) as { access_token: string };
    expect(claims(t2.access_token).key).toEqual({ name: other.clientId, kind: "app" });
  });
});

describe("first party by id, not by redirect shape (T-576, Mythos 1.1)", () => {
  const claims = (jwt: string) => JSON.parse(atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
  const register = (body: Record<string, unknown>) => app.fetch(registerReq({ token_endpoint_auth_method: "none", ...body }), env);

  test("the app Cloud serves registers as it does today and is answered with the reserved client; it signs in with no page and writes as the person", async () => {
    const p = await person();
    const res = await register({ client_name: "Parachute in Chrome on Linux", redirect_uris: [OWN] });
    expect(res.status).toBe(201);
    const reg = (await res.json()) as { client_id: string; client_name: string; token_endpoint_auth_method: string; redirect_uris: string[] };
    expect(reg.client_id).toBe("parachute-web");
    expect(reg.client_name).toBe("Parachute");
    expect(reg.token_endpoint_auth_method).toBe("none");
    expect(reg.redirect_uris).toContain(OWN);
    // a second device gets the same client: no row of its own is made
    const before = await db().prepare("SELECT COUNT(*) AS n FROM clients").first<{ n: number }>();
    const again = (await (await register({ client_name: "Parachute in Safari on iPhone", redirect_uris: [OWN] })).json()) as { client_id: string };
    expect(again.client_id).toBe("parachute-web");
    expect((await db().prepare("SELECT COUNT(*) AS n FROM clients").first<{ n: number }>())!.n).toBe(before!.n);
    const a = await ask(p.sessionId, reg.client_id, "account:vaults");
    expect(a.page).toBe(false);
    const t = (await redeem(a)) as unknown as { access_token: string };
    expect(claims(t.access_token).key).toEqual({ name: "parachute-web", kind: "person" });
  });

  test("a stranger can't register a client of its own that returns to Cloud's pages", async () => {
    const before = await db().prepare("SELECT COUNT(*) AS n FROM clients").first<{ n: number }>();
    for (const body of [
      { client_name: "Totally Claude", redirect_uris: [OWN, REDIRECT_URI] }, // Cloud's page and one of its own
      { client_name: "Vault Thing", redirect_uris: ["https://my.parachute.computer/vault/attacker/cb"] }, // another path there
      { client_name: "Vault Thing", redirect_uris: [`${ISSUER}/oauth/authorize`] },
      { client_name: "Secret keeper", redirect_uris: [OWN], token_endpoint_auth_method: "client_secret_post" }, // a secret
    ]) {
      const res = await register(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    }
    const after = await db().prepare("SELECT COUNT(*) AS n FROM clients").first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
  });

  test("a registration can't name one of Parachute's own client ids", async () => {
    for (const id of ["parachute-web", "parachute-app", "parachute-console", "parachute-account", "parachute-app-key"]) {
      const res = await register({ client_id: id, client_name: "Claude", redirect_uris: [REDIRECT_URI] });
      expect(res.status, id).toBe(400);
    }
  });

  test("a look-alike row registered before (each device of the app once had one): its page, then invalid_client at the token endpoint; the app registers again and lands on the reserved client", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient({ redirectUris: [OWN], clientName: "Parachute in Chrome on Linux" });
    const { consentReq } = await import("./helpers.ts");
    const { handleAuthorizePost } = await import("../src/oauth-authorize.ts");
    const { verifier, challenge } = await makePkce();
    const q = { client_id: clientId, redirect_uri: OWN, response_type: "code", scope: `vault:${p.v}:read vault:${p.v}:write`, code_challenge: challenge, code_challenge_method: "S256", state: "s" };
    const shown = await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps());
    expect(shown.status).toBe(200);
    expect(bridgeTarget(await shown.text())).toBeFalsy();
    const res = await handleAuthorizePost(db(), consentReq(q, { sessionId: p.sessionId }), deps());
    const loc = res.headers.get("location") ?? bridgeTarget(await res.clone().text());
    const code = new URL(loc!).searchParams.get("code")!;
    // never a token for it, of any kind: the app forgets a client refused invalid_client (parachute vault/oauth.ts)
    const tok = await handleToken(db(), tokenReq({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: OWN, code_verifier: verifier }), deps());
    expect(tok.status).toBe(401);
    expect(((await tok.json()) as { error: string }).error).toBe("invalid_client");
    const refresh = await handleToken(db(), tokenReq({ grant_type: "refresh_token", refresh_token: "whatever", client_id: clientId }), deps());
    expect(((await refresh.json()) as { error: string }).error).toBe("invalid_client");
    // ...and its next registration is the reserved client, which signs in with no page and writes as the person
    const reg = (await (await register({ client_name: "Parachute in Chrome on Linux", redirect_uris: [OWN] })).json()) as { client_id: string };
    expect(reg.client_id).toBe("parachute-web");
    const t = (await redeem(await ask(p.sessionId, reg.client_id, "account:vaults"))) as unknown as { access_token: string };
    expect(claims(t.access_token).key).toEqual({ name: "parachute-web", kind: "person" });
  });

  test("a return dropped from BOUND_ORIGINS gets no code, and the app's other returns keep working with no page", async () => {
    const p = await person();
    const dropped = "https://app.parachute.computer/oauth/callback";
    const { clientId } = await seedOwnWebClient([OWN, dropped]);
    // deps() binds only the issuer: app. is no longer first party here
    const gone = await ask(p.sessionId, clientId, "account:vaults", dropped);
    expect(gone.status).toBe(400);
    expect(gone.code).toBeNull();
    const kept = await ask(p.sessionId, clientId, "account:vaults");
    expect(kept.page).toBe(false);
    expect(kept.code).toBeTruthy();
  });

  test("the reserved web client's returns are exactly Cloud's callback pages: a query or fragment is refused, so nobody can grow its list", async () => {
    for (const uri of [`${OWN}?n=1`, `${OWN}#x`, `${OWN}?`]) {
      const res = await register({ client_name: "Parachute in Chrome on Linux", redirect_uris: [uri] });
      expect(res.status, uri).toBe(400);
    }
    const row = await db().prepare("SELECT redirect_uris FROM clients WHERE client_id = 'parachute-web'").first<{ redirect_uris: string }>();
    expect((JSON.parse(row?.redirect_uris ?? "[]") as string[]).every((u) => !u.includes("?") && !u.includes("#"))).toBe(true);
  });

  test("a registration never re-approves the web client an operator suspended", async () => {
    await seedOwnWebClient([OWN]);
    await db().prepare("UPDATE clients SET status = 'pending' WHERE client_id = 'parachute-web'").run();
    await register({ client_name: "Parachute in Chrome on Linux", redirect_uris: [OWN] });
    const row = await db().prepare("SELECT status FROM clients WHERE client_id = 'parachute-web'").first<{ status: string }>();
    expect(row!.status).toBe("pending");
    // ...nor does a person's sign-in: the app stays paused until the operator approves it again
    const p = await person();
    const paused = await ask(p.sessionId, "parachute-web", "account:vaults");
    expect(paused.status).toBe(503);
    expect(paused.code).toBeNull();
    expect((await db().prepare("SELECT status FROM clients WHERE client_id = 'parachute-web'").first<{ status: string }>())!.status).toBe("pending");
    await db().prepare("UPDATE clients SET status = 'approved' WHERE client_id = 'parachute-web'").run();
  });

  test("Parachute's other reserved clients are never taken for a retired look-alike, whatever their returns", async () => {
    const { isRetiredWebLookalike, RESERVED_CLIENT_IDS } = await import("../src/clients.ts");
    const { APP_CLIENT_ID } = await import("../src/account-descriptor.ts");
    const { CONSOLE_CLIENT_ID } = await import("../src/drip.ts");
    const { ACCOUNT_TOKEN_CLIENT_ID } = await import("../src/account-token.ts");
    const { APP_KEY_CLIENT_ID } = await import("../src/account-keys.ts");
    expect([...RESERVED_CLIENT_IDS].sort()).toEqual(["parachute-web", APP_CLIENT_ID, CONSOLE_CLIENT_ID, ACCOUNT_TOKEN_CLIENT_ID, APP_KEY_CLIENT_ID].sort());
    for (const id of RESERVED_CLIENT_IDS) expect(isRetiredWebLookalike({ clientId: id, redirectUris: [OWN] }, [ISSUER]), id).toBe(false);
    expect(isRetiredWebLookalike({ clientId: "3f1c0c7e-uuid", redirectUris: [OWN] }, [ISSUER])).toBe(true);
  });

  test("two first registrations on different origins at once both keep their return", async () => {
    const { ensureWebClient } = await import("../src/clients.ts");
    const a = `${ISSUER}/oauth/callback`;
    const b = "https://my.parachute.computer/oauth/callback";
    await db().prepare("DELETE FROM clients WHERE client_id = 'parachute-web'").run();
    await Promise.all([ensureWebClient(db(), [a]), ensureWebClient(db(), [b]), ensureWebClient(db(), [a])]);
    const row = await db().prepare("SELECT redirect_uris FROM clients WHERE client_id = 'parachute-web'").first<{ redirect_uris: string }>();
    expect((JSON.parse(row!.redirect_uris) as string[]).sort()).toEqual([a, b].sort());
  });
});

describe("every code says which issuer gave it (RFC 9207)", () => {
  test("a skipped page's code carries iss, so a sign-in started with another hub refuses it", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    const { verifier, challenge } = await makePkce();
    void verifier;
    const q = { client_id: clientId, redirect_uri: OWN, response_type: "code", scope: "account:vaults", code_challenge: challenge, code_challenge_method: "S256", state: "st" };
    const res = await handleAuthorizeGet(db(), authorizeGetReq(q, p.sessionId), deps());
    const loc = res.headers.get("location") ?? bridgeTarget(await res.clone().text());
    expect(new URL(loc!).searchParams.get("iss")).toBe(deps().issuer);
  });
});

// T-576 (Mythos phase 2, P0-1): never for a script. A script's fetch() of the authorize address (an XSS on a Parachute
// page, say) carries Fetch Metadata other than a page load's, in every current browser, and is refused.
describe("a script's request never gets the app in (Fetch Metadata)", () => {
  const SCRIPT_FETCHES: Record<string, string>[] = [
    { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
    { "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty" },
    { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" },
    { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
    { "sec-fetch-mode": "navigate" },
    { "sec-fetch-dest": "document" },
  ];

  test("a script's fetch() of the account ask is refused: no code, no grant", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    for (const meta of SCRIPT_FETCHES) {
      const a = await ask(p.sessionId, clientId, "account:vaults", OWN, meta);
      expect(a.status, JSON.stringify(meta)).toBe(403);
      expect(a.code, JSON.stringify(meta)).toBeNull();
    }
    expect(await grantOf(p.id, clientId)).toBeNull();
  });

  test("a script's fetch() of a vault ask is refused, even with the every-vault grant", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    await redeem(await ask(p.sessionId, clientId, "account:vaults"));
    for (const meta of SCRIPT_FETCHES) {
      const a = await ask(p.sessionId, clientId, `vault:${p.v}:read vault:${p.v}:write`, OWN, meta);
      expect(a.status, JSON.stringify(meta)).toBe(403);
      expect(a.code, JSON.stringify(meta)).toBeNull();
    }
  });

  test("no Fetch Metadata at all (no browser's script: a program holding the cookie, as the door contracts sign in): as before", async () => {
    const p = await person();
    const { clientId } = await ownApp();
    const first = await ask(p.sessionId, clientId, "account:vaults", OWN, {});
    expect(first.page).toBe(false);
    expect(first.code).toBeTruthy();
  });

  test("another app is not affected: a script's request still gets its consent page", async () => {
    const p = await person();
    const { clientId } = await seedApprovedClient({ redirectUris: [REDIRECT_URI] });
    const a = await ask(p.sessionId, clientId, `vault:${p.v}:read`, REDIRECT_URI, SCRIPT_FETCHES[0]!);
    expect(a.status).toBe(200);
    expect(a.page).toBe(true);
  });
});

// Round 1 of the review (T-576): the same rule on the two posts that end in a code. Allow is a person's click (a form
// post, `navigate` + `document`); a script that read the page's CSRF token and posts it is refused, for every app. A
// password sign-in posted by a script carries its Fetch Metadata into the flow it resumes.
describe("a script's post never gets a code either", () => {
  const asScript = (req: Request) => {
    req.headers.set("sec-fetch-mode", "cors");
    req.headers.set("sec-fetch-dest", "empty");
    return req;
  };
  const codeIn = async (res: Response) => {
    const loc = res.headers.get("location") ?? (res.status === 200 ? bridgeTarget(await res.clone().text()) : null);
    return loc ? new URL(loc, ISSUER).searchParams.get("code") : null;
  };
  const fields = async (clientId: string, redirect: string, scope: string) => {
    const { challenge } = await makePkce();
    return { client_id: clientId, redirect_uri: redirect, response_type: "code", scope, code_challenge: challenge, code_challenge_method: "S256", state: "st" };
  };

  test("Allow posted by a script: refused for the own web app and for another app; the page's own post goes through", async () => {
    const p = await person();
    const own = (await ownApp()).clientId;
    const other = (await seedApprovedClient({ redirectUris: [REDIRECT_URI] })).clientId;
    for (const [clientId, redirect, scope] of [[own, OWN, "account:vaults"], [other, REDIRECT_URI, `vault:${p.v}:read`]] as const) {
      const res = await handleAuthorizePost(db(), asScript(consentReq(await fields(clientId, redirect, scope), { sessionId: p.sessionId })), deps());
      expect(res.status, clientId).toBe(403);
      expect(await codeIn(res), clientId).toBeNull();
    }
    expect(await grantOf(p.id, other)).toBeNull();
    const page = await handleAuthorizePost(db(), consentReq(await fields(other, REDIRECT_URI, `vault:${p.v}:read`), { sessionId: p.sessionId }), deps());
    expect(await codeIn(page)).toBeTruthy();
  });

  test("a password sign-in posted by a script gets no code for the own web app; the page's own post does", async () => {
    const email = `pw-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const { id } = await seedUser(email, "correct horse");
    await seedVault(`notes-${crypto.randomUUID().slice(0, 6)}`, id);
    const own = (await ownApp()).clientId;
    const script = await handleAuthorizePost(db(), asScript(loginReq(await fields(own, OWN, "account:vaults"), { email, password: "correct horse" })), deps());
    expect(script.status).toBe(403);
    expect(await codeIn(script)).toBeNull();
    const page = await handleAuthorizePost(db(), loginReq(await fields(own, OWN, "account:vaults"), { email, password: "correct horse" }), deps());
    expect(await codeIn(page)).toBeTruthy();
  });
});
