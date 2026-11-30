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
import { handleAuthorizeGet } from "../src/oauth-authorize.ts";
import { handleToken } from "../src/oauth-token.ts";
import { ISSUER, REDIRECT_URI, authorizeGetReq, bridgeTarget, db, deps, makePkce, seedApprovedClient, seedSession, seedUser, seedVault, tokenReq } from "./helpers.ts";

const OWN = `${ISSUER}/oauth/callback`;

async function person() {
  const { id } = await seedUser(`dev-${crypto.randomUUID().slice(0, 8)}@example.com`);
  const v = `notes-${crypto.randomUUID().slice(0, 6)}`;
  await seedVault(v, id);
  return { id, v, sessionId: await seedSession(id) };
}

type Asked = { page: boolean; code: string | null; status: number; verifier: string; q: Record<string, string> };
async function ask(sessionId: string | undefined, clientId: string, scope: string, redirect = OWN): Promise<Asked> {
  const { verifier, challenge } = await makePkce();
  const q = { client_id: clientId, redirect_uri: redirect, response_type: "code", scope, code_challenge: challenge, code_challenge_method: "S256", state: "st" };
  const res = await handleAuthorizeGet(db(), authorizeGetReq(q, sessionId), deps());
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
const ownApp = () => seedApprovedClient({ redirectUris: [OWN], clientName: "Parachute in Chrome on Linux" });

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
