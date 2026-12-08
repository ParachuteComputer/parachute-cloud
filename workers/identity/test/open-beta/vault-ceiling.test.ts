/**
 * T-629: in Cloud's open beta no account is held below the beta's 5 vaults, a plan bought before the beta included
 * (Entry 1, Standard 3; plan changes are paused, so they could never get past it). A personal door runs with
 * BILLING_MODE open_beta only to turn billing off, and keeps its OWNER_PLAN's count. Through the real router, under
 * this project's BILLING_MODE="open_beta".
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import worker from "../../src/index.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "../../src/account-auth.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../../src/account-token.ts";
import { signAccessToken } from "../../src/tokens.ts";
import { ISSUER, seedSession, seedUser } from "../helpers.ts";

let lastId = "";

/** An account on `plan`, and its own account token. */
async function accountOn(plan: "entry" | "standard", email: string): Promise<string> {
  const { id } = await seedUser(email);
  lastId = id;
  await env.DB.prepare("UPDATE users SET plan = ?, pending_plan = NULL WHERE id = ?").bind(plan, id).run();
  const s = await signAccessToken(env.DB, { sub: id, scopes: [`account:${id}:admin`], audience: ACCOUNT_TOKEN_AUDIENCE, clientId: ACCOUNT_TOKEN_CLIENT_ID, issuer: ISSUER, vaultScope: [], ttlSeconds: 600, emailVerified: true, authTime: new Date() });
  return `Bearer ${s.token}`;
}

function door(extra: Record<string, unknown> = {}) {
  const e = { ...env, ...extra, VAULT_SERVICE: { fetch: async () => Response.json({ ok: true }) } };
  const call = async (path: string, auth: string, body?: unknown) => {
    const res = await worker.fetch(
      new Request(`${ISSUER}${path}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
      e as never,
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  return { create: (auth: string, name: string) => call("/account/vaults", auth, { name }), summary: (auth: string) => call("/account/summary", auth) };
}

describe("the open beta's vault ceiling (T-629)", () => {
  test("Cloud: a pre-beta Entry account makes up to 5 vaults, and the refusal names the beta's ceiling", async () => {
    const d = door();
    const auth = await accountOn("entry", "pre-beta-entry@example.com");
    expect((await d.summary(auth)).json.plan.vault_limit).toBe(5);
    for (let i = 1; i <= 5; i++) expect((await d.create(auth, `entry-vault-${i}`)).status, `vault ${i}`).toBe(201);
    const sixth = await d.create(auth, "entry-vault-6");
    expect(sixth.status).toBe(403);
    expect(sixth.json.error).toBe("vault_limit_reached");
    expect(JSON.stringify(sixth.json)).toContain("During the open beta your account includes 5 vaults");
    // the console says whose the 5 is
    const page = await worker.fetch(new Request(`${ISSUER}/console`, { headers: { cookie: `parachute_id_session=${await seedSession(lastId)}` } }), {
      ...env,
      VAULT_SERVICE: { fetch: async () => Response.json({ ok: true }) },
    } as never);
    expect(await page.text()).toContain("5 vaults during the open beta");
  });

  test("a personal door: OWNER_PLAN entry keeps its one vault", async () => {
    const d = door({ OWNER_PUBKEY: "a".repeat(64) });
    // the door's first account is its owner's (door-gate.ts)
    const auth = await accountOn("entry", "personal-owner@example.com");
    expect((await d.summary(auth)).json.plan.vault_limit).toBe(1);
    expect((await d.create(auth, "personal-one")).status).toBe(201);
    const second = await d.create(auth, "personal-two");
    expect(second.status).toBe(403);
    expect(second.json.error).toBe("vault_limit_reached");
    expect(JSON.stringify(second.json)).toContain("Your Entry plan includes 1 vault");
  });
});
