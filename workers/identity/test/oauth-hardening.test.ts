/**
 * The OAuth door against a caller who writes their own requests: a consent answered for a paused app or a request no
 * code is issued for, a sign-in posted from another site, credentials left in a cache, a registration that is too big,
 * too often or not what it says, and a code guessed at or sent twice. Real handlers, D1 and limiter; each refusal also
 * checks that nothing was written.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { app } from "../src/index.ts";
import { issueAuthCode } from "../src/auth-codes.ts";
import { WEB_CLIENT_ID } from "../src/clients.ts";
import { handleAuthorizeGet, handleAuthorizePost } from "../src/oauth-authorize.ts";
import { handleRegister } from "../src/oauth-register.ts";
import { handleToken } from "../src/oauth-token.ts";
import { findRefreshToken } from "../src/tokens.ts";
import {
  ISSUER,
  REDIRECT_URI,
  type TokenPair,
  authorizeGetReq,
  bridgeTarget,
  consentReq,
  db,
  deps,
  loginReq,
  makePkce,
  refreshAt,
  registerReq,
  seedApprovedClient,
  seedOwnWebClient,
  seedSession,
  seedUser,
  seedVault,
  tokenReq,
} from "./helpers.ts";

const count = async (table: "grants" | "auth_codes" | "clients" | "sessions") => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n")) ?? -1;
const noStored = (res: Response) => {
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("pragma")).toBe("no-cache");
};

async function person(redirectUri = REDIRECT_URI) {
  const { id: userId } = await seedUser("ada@example.com");
  await seedVault("field-notes", userId);
  const sessionId = await seedSession(userId);
  const { clientId } = await seedApprovedClient({ redirectUris: [redirectUri], clientName: "Notes Helper" });
  const { verifier, challenge } = await makePkce();
  const q = { client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "vault:field-notes:read", code_challenge: challenge, code_challenge_method: "S256", state: "st" };
  return { userId, sessionId, clientId, verifier, q };
}

describe("consent submit holds what the page was drawn for", () => {
  test("a request no code is issued for: refused back to the app, with no grant and no code", async () => {
    const p = await person();
    for (const [change, error] of [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "too-short" }, "invalid_request"],
      [{ code_challenge: `${p.q.code_challenge}=` }, "invalid_request"],
    ] as const) {
      const res = await handleAuthorizePost(db(), consentReq({ ...p.q, ...change }, { sessionId: p.sessionId }), deps());
      const back = new URL(bridgeTarget(await res.text())!);
      expect(back.searchParams.get("error"), JSON.stringify(change)).toBe(error);
      expect(back.searchParams.get("code")).toBeNull();
      expect(back.searchParams.get("state")).toBe("st");
    }
    expect(await count("grants")).toBe(0);
    expect(await count("auth_codes")).toBe(0);
  });

  test("a paused app: 503, with no grant and no code, for Parachute's own client and any other; Deny still answers the app", async () => {
    const own = `${ISSUER}/oauth/callback`;
    await seedOwnWebClient([own]);
    const p = await person();
    await env.DB.prepare("UPDATE clients SET status = 'pending'").run();
    for (const q of [p.q, { ...p.q, client_id: WEB_CLIENT_ID, redirect_uri: own }]) {
      const res = await handleAuthorizePost(db(), consentReq(q, { sessionId: p.sessionId }), deps());
      expect(res.status).toBe(503);
    }
    expect(await count("grants")).toBe(0);
    expect(await count("auth_codes")).toBe(0);
    const deny = await handleAuthorizePost(db(), consentReq(p.q, { sessionId: p.sessionId, decision: "deny" }), deps());
    expect(new URL(bridgeTarget(await deny.text())!).searchParams.get("error")).toBe("access_denied");
  });

  test("a malformed code_challenge is refused before the page is drawn", async () => {
    const p = await person();
    const res = await handleAuthorizeGet(db(), authorizeGetReq({ ...p.q, code_challenge: "abc" }, p.sessionId), deps());
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });
});

describe("sign-in on the authorize page", () => {
  test("a post from another site, or with no origin, is refused and makes no session; the page's own signs in", async () => {
    const { clientId } = await seedApprovedClient();
    await seedUser("ada@example.com", "correct horse");
    const { challenge } = await makePkce();
    const fields = { client_id: clientId, redirect_uri: REDIRECT_URI, response_type: "code", scope: "vault:read", code_challenge: challenge, code_challenge_method: "S256" };
    const post = (origin: string | null) => {
      const req = loginReq(fields, { email: "ada@example.com", password: "correct horse" });
      const headers = new Headers(req.headers);
      headers.delete("origin");
      if (origin) headers.set("origin", origin);
      return handleAuthorizePost(db(), new Request(req, { headers }), deps());
    };
    for (const origin of ["https://evil.example", "null", null]) {
      const res = await post(origin);
      expect(res.status, String(origin)).toBe(403);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    expect(await count("sessions")).toBe(0);
    expect((await post(ISSUER)).status).toBe(200);
    expect(await count("sessions")).toBe(1);
  });
});

describe("nothing that carries a credential is stored by a cache", () => {
  test("the code redirect, the pages, the token answers and a registration's secret", async () => {
    const p = await person();
    // the sign-in page, the Allow page, and the page that hands the code back
    noStored(await handleAuthorizeGet(db(), authorizeGetReq(p.q), deps()));
    noStored(await handleAuthorizeGet(db(), authorizeGetReq(p.q, p.sessionId), deps()));
    noStored(await handleAuthorizePost(db(), consentReq(p.q, { sessionId: p.sessionId }), deps()));
    // the grant covers the request now: a plain 302 with the code
    const direct = await handleAuthorizeGet(db(), authorizeGetReq(p.q, p.sessionId), deps());
    expect(direct.status).toBe(302);
    const code = new URL(direct.headers.get("location")!).searchParams.get("code")!;
    expect(code).toBeTruthy();
    noStored(direct);
    // through the router, so the CORS wrapper keeps the headers
    const fetchToken = (fields: Record<string, string>) => app.fetch(tokenReq(fields), env);
    const token = await fetchToken({ grant_type: "authorization_code", code, client_id: p.clientId, redirect_uri: REDIRECT_URI, code_verifier: p.verifier });
    expect(token.status).toBe(200);
    noStored(token);
    const refreshed = await fetchToken({ grant_type: "refresh_token", refresh_token: ((await token.json()) as TokenPair).refresh_token, client_id: p.clientId });
    expect(refreshed.status).toBe(200);
    noStored(refreshed);
    const reg = await app.fetch(registerReq({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "client_secret_post" }), env);
    expect(reg.status).toBe(201);
    expect(((await reg.json()) as { client_secret?: string }).client_secret).toBeTruthy();
    noStored(reg);
  });
});

describe("registration", () => {
  const register = (over: Record<string, unknown>, d = deps(), headers: Record<string, string> = {}) =>
    handleRegister(db(), registerReq({ client_name: "Notes Helper", redirect_uris: [REDIRECT_URI], ...over }, headers), d);

  test("what is too big, blank or not supported is refused, and nothing is stored", async () => {
    const uris = (n: number) => Array.from({ length: n }, (_, i) => `https://app.example/cb/${i}`);
    for (const [over, status, error] of [
      [{ logo_uri: `https://app.example/${"x".repeat(17_000)}` }, 413, "invalid_client_metadata"],
      [{ redirect_uris: uris(21) }, 400, "invalid_redirect_uri"],
      [{ redirect_uris: [`https://app.example/${"x".repeat(2048)}`] }, 400, "invalid_redirect_uri"],
      [{ scope: "vault:read ".repeat(200) }, 400, "invalid_client_metadata"],
      [{ client_name: "" }, 400, "invalid_client_metadata"],
      [{ client_name: " \u00a0\u2800" }, 400, "invalid_client_metadata"],
      [{ client_name: "\ufe0f\u034f" }, 400, "invalid_client_metadata"],
      [{ token_endpoint_auth_method: "client_secret_basic" }, 400, "invalid_client_metadata"],
      [{ token_endpoint_auth_method: "private_key_jwt" }, 400, "invalid_client_metadata"],
      [{ grant_types: ["client_credentials"] }, 400, "invalid_client_metadata"],
      [{ grant_types: "authorization_code" }, 400, "invalid_client_metadata"],
      [{ grant_types: ["authorization_code", 7] }, 400, "invalid_client_metadata"],
      [{ response_types: ["token"] }, 400, "invalid_client_metadata"],
      [{ response_types: [] }, 400, "invalid_client_metadata"],
    ] as const) {
      const res = await register(over);
      const said = JSON.stringify(over).slice(0, 80);
      expect(res.status, said).toBe(status);
      expect(((await res.json()) as { error: string }).error, said).toBe(error);
    }
    expect(await count("clients")).toBe(0);
  });

  test("a body with no declared length is still cut off, not read to its end", async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 4096;
        if (sent > 1024 * 1024) return c.close();
        c.enqueue(new Uint8Array(4096).fill(32));
      },
    });
    const res = await handleRegister(db(), new Request(`${ISSUER}/oauth/register`, { method: "POST", body, headers: { "content-type": "application/json" } }), deps());
    expect(res.status).toBe(413);
    expect(sent).toBeLessThan(512 * 1024);
  });

  test("return addresses: https anywhere, http only on this device, no fragment, no half-made scheme", async () => {
    for (const good of [
      "https://claude.ai/api/mcp/auth_callback",
      "http://localhost:51234/callback",
      "http://127.0.0.1/",
      "http://127.0.0.1:33418",
      "http://[::1]:8080/cb",
      "com.example.notes:/oauth2redirect",
      "com.1example.my-app://cb",
      "cursor://anysphere.cursor-mcp/oauth/callback",
    ]) expect((await register({ redirect_uris: [good] })).status, good).toBe(201);
    for (const bad of [
      "http://app.example/cb",
      "http://192.168.1.4/cb",
      "http://localhost.evil.example/cb",
      "http://127.0.0.1.evil.example/cb",
      "https://app.example/cb#frag",
      "https://app.example/cb#",
      "http://localhost:51234/cb#frag",
      "a.:/cb",
      "a..b:/cb",
      "com.example.:/cb",
      "..:/cb",
    ]) {
      const res = await register({ redirect_uris: [bad] });
      expect(res.status, bad).toBe(400);
      expect(((await res.json()) as { error: string }).error, bad).toBe("invalid_redirect_uri");
    }
  });

  test("an app that lists the device flow beside the code flow registers, and is told what it got", async () => {
    const res = await register({ grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"], response_types: ["code"], token_endpoint_auth_method: "none" });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
  });

  test("60 in ten minutes from one address, then 429 with a time to wait and no row; another address isn't held up", async () => {
    const from = (ip: string) => register({}, deps(), { "cf-connecting-ip": ip });
    // a refused registration costs nothing and isn't counted
    for (let i = 0; i < 5; i++) expect((await register({ client_name: "" }, deps(), { "cf-connecting-ip": "203.0.113.7" })).status).toBe(400);
    for (let i = 0; i < 60; i++) expect((await from("203.0.113.7")).status).toBe(201);
    const over = await from("203.0.113.7");
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await count("clients")).toBe(60);
    expect((await from("203.0.113.8")).status).toBe(201);
  });

  test("with the limiter down, no stranger's row is stored; Parachute's own app still gets its client", async () => {
    const down = {
      idFromName: (name: string) => ({ toString: () => name }) as unknown as DurableObjectId,
      get: () => {
        throw new Error("simulated DO outage");
      },
    };
    expect((await register({}, { ...deps(), rateLimiter: down })).status).toBe(429);
    expect(await count("clients")).toBe(0);
    const own = await register({ redirect_uris: [`${ISSUER}/oauth/callback`] }, { ...deps(), rateLimiter: down });
    expect(own.status).toBe(201);
    expect(((await own.json()) as { client_id: string }).client_id).toBe(WEB_CLIENT_ID);
  });
});

describe("a code takes one try", () => {
  async function coded() {
    const p = await person();
    const issue = async () =>
      (await issueAuthCode(env.DB, { clientId: p.clientId, userId: p.userId, redirectUri: REDIRECT_URI, scopes: ["vault:field-notes:read"], codeChallenge: p.q.code_challenge, codeChallengeMethod: "S256" })).code;
    const spend = (code: string, verifier: string) =>
      handleToken(db(), tokenReq({ grant_type: "authorization_code", code, client_id: p.clientId, redirect_uri: REDIRECT_URI, code_verifier: verifier }), deps());
    return { ...p, issue, spend };
  }

  test("a wrong verifier spends the code: the right one afterwards gets nothing", async () => {
    const { issue, spend, verifier } = await coded();
    for (const wrong of [(await makePkce()).verifier, "too-short", `${verifier}!`, "a".repeat(129)]) {
      const code = await issue();
      const first = await spend(code, wrong);
      expect(first.status).toBe(400);
      expect(((await first.json()) as { error: string }).error).toBe("invalid_grant");
      expect((await spend(code, verifier)).status, wrong.slice(0, 20)).toBe(400);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens").first<number>("n")).toBe(0);
  });

  test("many guesses at once are one guess: one is judged, the rest find the code spent", async () => {
    const { issue, spend } = await coded();
    const code = await issue();
    const guesses = await Promise.all(Array.from({ length: 8 }, async () => (await spend(code, (await makePkce()).verifier)).json() as Promise<{ error_description: string }>));
    const said = guesses.map((g) => g.error_description).sort();
    expect(said).toEqual([...Array<string>(7).fill("code already redeemed"), "code_verifier mismatch"]);
  });

  test("a short verifier is refused even when its hash matches", async () => {
    const p = await coded();
    const { sha256Base64url } = await import("../src/crypto.ts");
    const code = (await issueAuthCode(env.DB, { clientId: p.clientId, userId: p.userId, redirectUri: REDIRECT_URI, scopes: ["vault:field-notes:read"], codeChallenge: await sha256Base64url("short"), codeChallengeMethod: "S256" })).code;
    expect((await p.spend(code, "short")).status).toBe(400);
  });

  test("a replay with the verifier revokes what the code gave, rotated tokens too; the app's other sign-ins stay", async () => {
    const { clientId, issue, spend, verifier } = await coded();
    const other = (await (await spend(await issue(), verifier)).json()) as TokenPair;
    const code = await issue();
    const pair = (await (await spend(code, verifier)).json()) as TokenPair;
    const rotated = (await (await refreshAt(clientId, pair.refresh_token, new Date())).json()) as TokenPair;
    expect((await findRefreshToken(db(), rotated.refresh_token))!.revokedAt).toBeNull();
    const replay = await spend(code, verifier);
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe("invalid_grant");
    expect((await findRefreshToken(db(), rotated.refresh_token))!.revokedAt).not.toBeNull();
    expect((await refreshAt(clientId, rotated.refresh_token, new Date())).status).toBe(400);
    expect((await refreshAt(clientId, other.refresh_token, new Date())).status).toBe(200);
  });

  test("someone who only saw the code can't sign the app out with it", async () => {
    const { clientId, issue, spend, verifier } = await coded();
    const code = await issue();
    const pair = (await (await spend(code, verifier)).json()) as TokenPair;
    expect((await spend(code, (await makePkce()).verifier)).status).toBe(400);
    expect((await refreshAt(clientId, pair.refresh_token, new Date())).status).toBe(200);
  });
});
