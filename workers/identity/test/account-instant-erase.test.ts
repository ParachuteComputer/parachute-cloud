/**
 * T-751 Step 3 — Cloud self-service "Erase immediately" + `account_deleted` refresh error.
 *
 * Integration tests against real miniflare D1, real router/handlers, and injected
 * vault + Stripe + email seams:
 *   (a) full immediate erase (2 vaults + usage/attachments, connected app, API key,
 *       mock Stripe subscription): 2-step confirmation page → confirm → vaults destroyed,
 *       subscription cancelled, `buildPurgeReport` & `confirmLeftovers` all zero,
 *       plain receipt page + receipt email with NO undo link, session cookie cleared;
 *   (b) any undo link for that account is refused (neutral 400 or 410);
 *   (c) forced vault-destroy failure leaves the account locked + `delete_waived_at` set,
 *       shows "Locked now; erasing is still finishing", sends no premature receipt, and
 *       converges cleanly on the next ordinary sweep (which then mails the receipt);
 *   (d) a session older than `RECENT_SIGN_IN_SECONDS` (10 min) prompts to sign in again
 *       and return to `/console#delete` instead of erasing, and fresh re-login succeeds;
 *   (e) operator account refused (409) on both portal and `requestAccountDeletion`;
 *   (f) refreshing a token for a deleted/tombstoned account returns `account_deleted`,
 *       while ordinary expired/revoked/suspended tokens keep returning `invalid_grant`.
 */
import { env } from "cloudflare:test";
import type Stripe from "stripe";
import { describe, expect, test } from "vitest";
import app from "../src/index.ts";
import { auditRowsFor } from "../src/account-audit.ts";
import { buildPurgeReport } from "../src/account-delete-hooks.ts";
import {
  handleAccountDelete,
  handleAccountDeleteUndo,
  requestAccountDeletion,
  runAccountDeleteSweep,
} from "../src/account-delete.ts";
import { confirmLeftovers } from "../src/account-purge-receipt.ts";
import { mintAppKeyForOwner } from "../src/account-keys.ts";
import type { BillingOverrides } from "../src/billing.ts";
import { handleConsoleDeletePost } from "../src/console-leave.ts";
import { sha256Hex } from "../src/crypto.ts";
import type { EmailSender, OpsEmail, SendResult } from "../src/email.ts";
import type { OAuthDeps } from "../src/oauth-shared.ts";
import { RECENT_SIGN_IN_SECONDS, findActiveSession } from "../src/sessions.ts";
import { getUserById } from "../src/users.ts";
import {
  CSRF,
  ISSUER,
  REDIRECT_URI,
  bridgeTarget,
  consentReq,
  db,
  deps,
  makePkce,
  mintInitialPair,
  refreshAt,
  seedApprovedClient,
  seedOwnWebClient,
  seedSession,
  seedUser,
  seedVault,
} from "./helpers.ts";

type VaultFetch = NonNullable<OAuthDeps["vaultFetch"]>;

const cookie = (sessionId: string) => `parachute_id_csrf=${CSRF}; parachute_id_session=${sessionId}`;

function post(path: string, fields: Record<string, string>, sessionId: string, origin = ISSUER): Request {
  return new Request(`${ISSUER}${path}`, {
    method: "POST",
    body: new URLSearchParams({ __csrf: CSRF, ...fields }),
    headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie: cookie(sessionId) },
  });
}

function recordingSender(): { sender: EmailSender; ops: OpsEmail[] } {
  const ops: OpsEmail[] = [];
  const ok = async (): Promise<SendResult> => ({ ok: true });
  const sender = {
    kind: "devlog",
    sendMagicLink: ok,
    sendDrip: ok,
    async sendOps(msg: OpsEmail): Promise<SendResult> {
      ops.push(msg);
      return { ok: true };
    },
  } as unknown as EmailSender;
  return { sender, ops };
}

function recordingVault(opts: { failDestroy?: Set<string>; r2DeletedPerVault?: number } = {}): {
  vaultFetch: VaultFetch;
  locked: string[];
  destroyed: string[];
} {
  const locked: string[] = [];
  const destroyed: string[] = [];
  const vaultFetch: VaultFetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = (await req.clone().json().catch(() => null)) as Record<string, unknown> | null;
    const vaultName = url.pathname.split("/").find((_, i, a) => a[i - 1] === "vault") ?? url.host.split(".")[0]!;
    if (url.pathname.endsWith("/api/internal/destroy")) {
      const name = String(body?.confirm ?? vaultName);
      if (opts.failDestroy?.has(name)) return Response.json({ error: "vault busy" }, { status: 503 });
      destroyed.push(name);
      return Response.json({ destroyed: true, r2_objects_deleted: opts.r2DeletedPerVault ?? 4 });
    }
    if (url.pathname.endsWith("/api/internal/config") && body?.closed === true) {
      locked.push(vaultName);
    }
    return Response.json({ ok: true });
  };
  return { vaultFetch, locked, destroyed };
}

function makeStripeStub(): {
  stripe: Stripe;
  calls: { updated: string[]; canceled: string[]; deletedCustomers: string[] };
} {
  const calls = { updated: [] as string[], canceled: [] as string[], deletedCustomers: [] as string[] };
  const subs = new Map<string, { cancel_at_period_end: boolean; metadata: Record<string, string> }>();
  const subOf = (id: string) => {
    if (!subs.has(id)) subs.set(id, { cancel_at_period_end: false, metadata: {} });
    return subs.get(id)!;
  };
  const stripe = {
    subscriptions: {
      retrieve: async (id: string) => ({ id, status: "active", ...subOf(id), metadata: { ...subOf(id).metadata } }),
      update: async (id: string, params: { cancel_at_period_end?: boolean; metadata?: Record<string, string> }) => {
        calls.updated.push(id);
        const s = subOf(id);
        if (params.cancel_at_period_end !== undefined) s.cancel_at_period_end = params.cancel_at_period_end;
        for (const [k, v] of Object.entries(params.metadata ?? {})) {
          if (v === "") delete s.metadata[k];
          else s.metadata[k] = v;
        }
        return { id, status: "active", ...s, metadata: { ...s.metadata } };
      },
      cancel: async (id: string) => {
        calls.canceled.push(id);
        return { id, status: "canceled" };
      },
      list: async () => ({ object: "list", data: [], has_more: false, url: "/v1/subscriptions" }),
    },
    customers: {
      del: async (id: string) => {
        calls.deletedCustomers.push(id);
        return { id, object: "customer", deleted: true };
      },
    },
  } as unknown as Stripe;
  return { stripe, calls };
}

/** Connect an approved OAuth client through the real consent + token endpoints. */
async function connectApp(clientId: string, sessionId: string, scope: string): Promise<{ refreshToken: string }> {
  const { verifier, challenge } = await makePkce();
  const consent = await app.fetch(
    consentReq(
      {
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        scope,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "s-instant",
      },
      { sessionId },
    ),
    env,
  );
  expect(consent.status).toBe(200);
  const code = new URL(bridgeTarget(await consent.text())!).searchParams.get("code")!;
  const tok = await app.fetch(
    new Request(`${ISSUER}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
      }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
    env,
  );
  expect(tok.status).toBe(200);
  const body = (await tok.json()) as { refresh_token: string };
  return { refreshToken: body.refresh_token };
}

describe("T-751 Step 3 — self-service Erase immediately", () => {
  test("(a) immediate erase with 2 vaults, attachments, connected app, API key & mock subscription leaves buildPurgeReport at zero, cancels billing, returns receipt, and mails receipt with NO undo link", async () => {
    const email = `instant-${crypto.randomUUID()}@example.com`;
    const { id: userId } = await seedUser(email);
    const v1 = `inst-a-${crypto.randomUUID().slice(0, 6)}`;
    const v2 = `inst-b-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(v1, userId);
    await seedVault(v2, userId);
    const sessionId = await seedSession(userId);

    // Seed storage usage (notes + attachment bytes) for both vaults.
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB
        .prepare("INSERT INTO vault_usage (vault_name, day, db_bytes, r2_bytes) VALUES (?, ?, ?, ?)")
        .bind(v1, day, 512 * 1024, 2 * 1024 * 1024),
      env.DB
        .prepare("INSERT INTO vault_usage (vault_name, day, db_bytes, r2_bytes) VALUES (?, ?, ?, ?)")
        .bind(v2, day, 256 * 1024, 1 * 1024 * 1024),
      env.DB
        .prepare("UPDATE users SET stripe_customer_id = ?, stripe_subscription_id = ?, plan = 'standard' WHERE id = ?")
        .bind(`cus_${userId}`, `sub_${userId}`, userId),
    ]);

    // Seed a connected OAuth app on v1.
    const { clientId } = await seedApprovedClient({ clientName: "Claude" });
    await connectApp(clientId, sessionId, `vault:${v1}:read vault:${v1}:write`);

    // Mint a real API key on v2.
    const userRow = (await getUserById(db(), userId))!;
    const keyRes = await mintAppKeyForOwner(db(), deps(), userRow, { name: "sync-script", vault: v2, can: "read" });
    expect(keyRes.status).toBe(201);
    const keyBody = (await keyRes.json()) as { token: string; jti?: string };
    const appKeyRowBefore = await env.DB
      .prepare("SELECT jti FROM app_keys WHERE user_id = ? AND name = 'sync-script'")
      .bind(userId)
      .first<{ jti: string }>();
    expect(appKeyRowBefore?.jti).toBeTruthy();

    // Bystander account must remain completely untouched.
    const bystanderEmail = `bystander-${crypto.randomUUID()}@example.com`;
    const { id: bystanderId } = await seedUser(bystanderEmail);
    const bystanderVault = `byst-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(bystanderVault, bystanderId);

    // 0. Console renders the two-way chooser with 24h as default.
    const consoleRes = await app.fetch(new Request(`${ISSUER}/console`, { headers: { cookie: cookie(sessionId) } }), env);
    expect(consoleRes.status).toBe(200);
    const consoleHtml = await consoleRes.text();
    expect(consoleHtml).toContain("Close now, erase in 24 hours");
    expect(consoleHtml).toContain("Erase immediately");
    expect(consoleHtml).toMatch(/name="mode"\s+value="delayed"\s+checked/);
    expect(consoleHtml).toMatch(/name="mode"\s+value="immediate"/);

    // 1. Step 1 submit (mode=immediate, matching email, fresh session): renders plain second confirmation page, changes nothing.
    const vault = recordingVault({ r2DeletedPerVault: 5 });
    const stripe = makeStripeStub();
    const { sender, ops } = recordingSender();
    const testDeps: OAuthDeps = { ...deps(), vaultFetch: vault.vaultFetch };
    const overrides: BillingOverrides = { stripe: stripe.stripe };

    const step1 = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", confirm: email }, sessionId),
      testDeps,
      sender,
      overrides,
    );
    expect(step1.status).toBe(200);
    const step1Html = await step1.text();
    expect(step1Html).toContain('data-testid="immediate-erase-confirm"');
    expect(step1Html).toContain("This cannot be undone.");
    expect(step1Html).toContain("2 vaults, 3.8 MB, 1 connected app and 1 key will be erased now.");
    expect(step1Html).toContain(v1);
    expect(step1Html).toContain(v2);
    expect(step1Html).toContain('name="step" value="confirm"');
    expect(step1Html).toContain("Erase my account now");
    // Nothing modified yet!
    expect((await getUserById(db(), userId))?.deletedAt).toBeNull();
    expect(vault.destroyed).toEqual([]);
    expect(ops).toEqual([]);

    // 2. Step 2 confirm submit: erases everything right now.
    const step2 = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", step: "confirm", confirm: email }, sessionId),
      testDeps,
      sender,
      overrides,
    );
    expect(step2.status).toBe(200);
    expect(step2.headers.get("set-cookie") ?? "").toMatch(/parachute_id_session=;/);
    const receiptHtml = await step2.text();
    expect(receiptHtml).toContain('data-testid="erase-receipt"');
    expect(receiptHtml).toContain("Your account has been erased");
    expect(receiptHtml).toContain("Account &amp; sign-in sessions</strong> &mdash; 0 left");
    expect(receiptHtml).toContain("Vaults, files &amp; backups</strong> &mdash; 0 left");
    expect(receiptHtml).toContain("Connected apps</strong> &mdash; 0 left");
    expect(receiptHtml).toContain("API keys</strong> &mdash; 0 left");
    expect(receiptHtml).toContain("Billing &amp; subscription</strong> &mdash; 0 left");
    expect(receiptHtml).not.toContain("/account/undo-delete");
    const refMatch = /data-testid="erase-reference">([^<]+)</.exec(receiptHtml);
    expect(refMatch?.[1]).toBeTruthy();
    const referenceId = refMatch![1]!;

    // Both vaults destroyed (DO + R2), Stripe subscription cancelled + customer deleted.
    expect(vault.destroyed.sort()).toEqual([v1, v2].sort());
    expect(stripe.calls.canceled).toEqual([`sub_${userId}`]);
    expect(stripe.calls.deletedCustomers).toEqual([`cus_${userId}`]);
    expect(await findActiveSession(db(), sessionId)).toBeNull();

    // buildPurgeReport AND confirmLeftovers are all zero!
    const report = await buildPurgeReport(db(), { email, userId, vaults: [v1, v2] });
    expect(report.user.exists).toBe(false);
    expect(report.remaining_rows_total).toBe(0);
    expect(report.email_rows_total).toBe(0);
    const leftovers = await confirmLeftovers(db(), report.tables, { email, ids: [userId], vaults: [v1, v2] });
    expect(leftovers.rows_total).toBe(0);

    // The revoked app key jti still stays on the public revocation list (T-414) without retaining user/vault PII.
    const revDoc = (await (await app.fetch(new Request(`${ISSUER}/.well-known/parachute-revocation.json`), env)).json()) as { jtis: string[] };
    expect(revDoc.jtis).toContain(appKeyRowBefore!.jti);

    // Receipt email was sent ONCE with every category "0 left", timestamp, reference id, and NO undo link.
    expect(ops).toHaveLength(1);
    expect(ops[0]!.to).toBe(email);
    expect(ops[0]!.subject).toContain("erased");
    expect(ops[0]!.text).toContain("0 left");
    expect(ops[0]!.text).toContain(referenceId);
    expect(ops[0]!.text).not.toContain("/account/undo-delete");
    expect(ops[0]!.text).not.toContain("restore your account");

    // Audit trail records self immediate delete request + sweep purge with matching referenceId.
    const audit = await auditRowsFor(db(), userId);
    expect(audit.map((a) => [a.actor, a.action])).toEqual([
      ["self", "delete_requested"],
      ["sweep", "purged"],
    ]);
    expect(audit[0]!.note).toMatchObject({ immediate: true, notice_sent: false });
    expect(audit[1]!.note).toMatchObject({ undo_window_waived: true, vaults_destroyed: 2, stripe_customer_deleted: true });
    const auditIdRow = await env.DB.prepare("SELECT id FROM account_audit WHERE id = ?").bind(referenceId).first<{ id: string }>();
    expect(auditIdRow?.id).toBe(referenceId);

    // Bystander untouched.
    expect(await getUserById(db(), bystanderId)).not.toBeNull();
  });

  test("(b) any undo link for an immediately erased account is refused (400 or 410)", async () => {
    const email = `noundo-${crypto.randomUUID()}@example.com`;
    const { id: userId } = await seedUser(email);
    const sessionId = await seedSession(userId);
    const vault = recordingVault();
    const { sender } = recordingSender();
    const testDeps: OAuthDeps = { ...deps(), vaultFetch: vault.vaultFetch };

    const res = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", step: "confirm", confirm: email }, sessionId),
      testDeps,
      sender,
    );
    expect(res.status).toBe(200);
    expect(await getUserById(db(), userId)).toBeNull();

    // Any guessed/random undo token after immediate erase is refused with neutral 400 (GET and POST, HTML and JSON).
    const fakeToken = "fake-undo-token-for-erased-account";
    const getJson = await handleAccountDeleteUndo(
      env,
      new Request(`${ISSUER}/account/undo-delete?token=${fakeToken}`, { headers: { accept: "application/json" } }),
      testDeps,
    );
    expect([400, 410]).toContain(getJson.status);

    const postJson = await handleAccountDeleteUndo(
      env,
      new Request(`${ISSUER}/account/undo-delete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: fakeToken }),
      }),
      testDeps,
    );
    expect([400, 410]).toContain(postJson.status);

    // Even if a tombstoned row somehow holds both delete_undo_hash and delete_waived_at, undo refuses with 410.
    const { id: waivedId } = await seedUser(`waived-tok-${crypto.randomUUID()}@example.com`);
    const rawToken = "previously-held-token-12345";
    const hash = await sha256Hex(rawToken);
    const nowIso = new Date().toISOString();
    await env.DB
      .prepare("UPDATE users SET deleted_at = ?, delete_undo_hash = ?, delete_waived_at = ? WHERE id = ?")
      .bind(nowIso, hash, nowIso, waivedId)
      .run();
    const waivedUndo = await handleAccountDeleteUndo(
      env,
      new Request(`${ISSUER}/account/undo-delete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: rawToken }),
      }),
      testDeps,
    );
    expect(waivedUndo.status).toBe(410);
    expect(((await waivedUndo.json()) as { error: string }).error).toBe("undo_window_expired");
    expect((await getUserById(db(), waivedId))?.deletedAt).not.toBeNull();
  });

  test("(c) forced vault-destroy failure leaves account locked + delete_waived_at set, shows 'Locked now; erasing is still finishing', sends no premature receipt, and finishes cleanly on the next sweep", async () => {
    const email = `stuck-${crypto.randomUUID()}@example.com`;
    const { id: userId } = await seedUser(email);
    const vOk = `stuck-ok-${crypto.randomUUID().slice(0, 6)}`;
    const vFail = `stuck-fail-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vOk, userId);
    await seedVault(vFail, userId);
    const sessionId = await seedSession(userId);

    const failingVault = recordingVault({ failDestroy: new Set([vFail]) });
    const { sender, ops } = recordingSender();
    const t0 = new Date("2026-12-15T12:00:00.000Z");
    await env.DB.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").bind(t0.toISOString(), sessionId).run();

    const res = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", step: "confirm", confirm: email }, sessionId),
      { ...deps(() => t0), vaultFetch: failingVault.vaultFetch },
      sender,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie") ?? "").toMatch(/parachute_id_session=;/);
    const html = await res.text();
    expect(html).toContain('data-testid="erase-finishing"');
    expect(html).toContain("Locked now; erasing is still finishing");
    expect(html).not.toContain("0 left");

    // No premature receipt email was sent!
    expect(ops).toEqual([]);

    // Account is locked + tombstoned + delete_waived_at set + delete_undo_hash NULL + 1 failed purge attempt.
    const mid = await getUserById(db(), userId);
    expect(mid).not.toBeNull();
    expect(mid!.deletedAt).toBe(t0.toISOString());
    expect(mid!.deleteWaivedAt).toBe(t0.toISOString());
    expect(mid!.deleteUndoHash).toBeNull();
    expect(mid!.deletePurgeAttempts).toBe(1);
    expect(await findActiveSession(db(), sessionId, t0)).toBeNull();
    expect(failingVault.destroyed).toEqual([vOk]);

    // Next ORDINARY hourly sweep (NO onlyUserId, NO waiveWindow — only 1 hour later, well inside 24h!)
    // picks it up immediately because delete_waived_at IS NOT NULL, finishes destroying vFail, purges D1, and mails receipt!
    const healthyVault = recordingVault();
    const t1 = new Date(t0.getTime() + 60 * 60 * 1000);
    const retry = await runAccountDeleteSweep(
      env,
      { ...deps(() => t1), vaultFetch: healthyVault.vaultFetch },
      t1,
      { sender },
    );
    expect(retry.purged).toBe(1);
    expect(retry.deferred).toBe(0);
    expect(healthyVault.destroyed).toEqual([vFail]);
    expect(await getUserById(db(), userId)).toBeNull();

    const report = await buildPurgeReport(db(), { email, userId, vaults: [vOk, vFail] });
    expect(report.remaining_rows_total).toBe(0);
    expect(report.email_rows_total).toBe(0);

    // Receipt email sent ONLY now, with 0 left and NO undo link!
    expect(ops).toHaveLength(1);
    expect(ops[0]!.to).toBe(email);
    expect(ops[0]!.text).toContain("0 left");
    expect(ops[0]!.text).not.toContain("/account/undo-delete");
  });

  test("(d) a session older than RECENT_SIGN_IN_SECONDS (10 min) is prompted to sign in again instead of erasing; re-signing in returns to /console#delete and succeeds", async () => {
    const email = `stale-${crypto.randomUUID()}@example.com`;
    const password = "correct horse battery";
    const { id: userId } = await seedUser(email, password);
    const v = `stale-v-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(v, userId);

    const t0 = new Date("2026-12-15T12:00:00.000Z");
    const sessionId = await seedSession(userId);
    await env.DB.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").bind(t0.toISOString(), sessionId).run();
    const staleNow = new Date(t0.getTime() + (RECENT_SIGN_IN_SECONDS + 60) * 1000);
    const vault = recordingVault();
    const { sender, ops } = recordingSender();

    // Step 1 with stale session → 403 prompt to sign in again, nothing erased.
    const step1 = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", confirm: email }, sessionId),
      { ...deps(() => staleNow), vaultFetch: vault.vaultFetch },
      sender,
    );
    expect(step1.status).toBe(403);
    const step1Html = await step1.text();
    expect(step1Html).toContain('data-testid="immediate-erase-reauth"');
    expect(step1Html).toContain("Sign in again");
    expect(step1Html).toContain("/login?next=%2Fconsole%23delete");
    expect((await getUserById(db(), userId))?.deletedAt).toBeNull();

    // Direct step=confirm with stale session is ALSO refused (403) and deletes nothing.
    const step2Stale = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", step: "confirm", confirm: email }, sessionId),
      { ...deps(() => staleNow), vaultFetch: vault.vaultFetch },
      sender,
    );
    expect(step2Stale.status).toBe(403);
    expect((await getUserById(db(), userId))?.deletedAt).toBeNull();
    expect(vault.destroyed).toEqual([]);
    expect(ops).toEqual([]);

    // Following the sign-in link preserves `next=/console#delete` through GET /login -> POST /login.
    const loginGet = await app.fetch(new Request(`${ISSUER}/login?next=%2Fconsole%23delete`), env);
    expect(loginGet.status).toBe(200);
    const loginHtml = await loginGet.text();
    expect(loginHtml).toContain('name="next" value="/console#delete"');

    const loginPost = await app.fetch(
      new Request(`${ISSUER}/login`, {
        method: "POST",
        body: new URLSearchParams({ __csrf: CSRF, email, password, next: "/console#delete" }),
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ISSUER, cookie: `parachute_id_csrf=${CSRF}` },
      }),
      env,
    );
    expect(loginPost.status).toBe(302);
    expect(loginPost.headers.get("location")).toBe("/console#delete");
    const freshSessionId = /parachute_id_session=([^;]+)/.exec(loginPost.headers.get("set-cookie") ?? "")?.[1];
    expect(freshSessionId).toBeTruthy();

    // With the fresh session, immediate erase proceeds cleanly!
    const confirmFresh = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", step: "confirm", confirm: email }, freshSessionId!),
      { ...deps(), vaultFetch: vault.vaultFetch },
      sender,
    );
    expect(confirmFresh.status).toBe(200);
    expect(await confirmFresh.text()).toContain('data-testid="erase-receipt"');
    expect(await getUserById(db(), userId)).toBeNull();
  });

  test("(e) operator account is refused (409) on both portal immediate erase and requestAccountDeletion({ immediate: true })", async () => {
    const email = `op-instant-${crypto.randomUUID()}@example.com`;
    const { id: userId } = await seedUser(email);
    await env.DB.prepare("UPDATE users SET role = 'operator' WHERE id = ?").bind(userId).run();
    const sessionId = await seedSession(userId);
    const vault = recordingVault();
    const { sender, ops } = recordingSender();
    const testDeps: OAuthDeps = { ...deps(), vaultFetch: vault.vaultFetch };

    const resStep1 = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", confirm: email }, sessionId),
      testDeps,
      sender,
    );
    expect(resStep1.status).toBe(409);
    expect(await resStep1.text()).toContain("operator account");

    const resStep2 = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", step: "confirm", confirm: email }, sessionId),
      testDeps,
      sender,
    );
    expect(resStep2.status).toBe(409);

    const opUser = (await getUserById(db(), userId))!;
    const direct = await requestAccountDeletion(env, testDeps, opUser, { actor: "self", immediate: true, sender });
    expect(direct).toMatchObject({ ok: false, status: 409, error: "operator_account" });

    expect((await getUserById(db(), userId))?.deletedAt).toBeNull();
    expect(ops).toEqual([]);
  });

  test("(f) refreshing a token for a deleted/tombstoned account returns `account_deleted`, while expired/revoked/suspended tokens keep returning `invalid_grant`", async () => {
    // The App is the reserved `parachute-web` client: only it learns the reason; a third-party client keeps invalid_grant.
    const { clientId } = await seedOwnWebClient();
    const { clientId: thirdParty } = await seedApprovedClient({ clientName: "Claude" });

    // 1. Account deleted via real 24h delete flow (sets deleted_at AND revokes tokens) → refresh answers `account_deleted`!
    const delEmail = `tok-del-${crypto.randomUUID()}@example.com`;
    const { id: delUserId } = await seedUser(delEmail);
    const delVault = `tok-del-v-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(delVault, delUserId);
    const delPair = await mintInitialPair(clientId, delUserId, { scope: `vault:${delVault}:read` });
    const thirdPair = await mintInitialPair(thirdParty, delUserId, { scope: `vault:${delVault}:read` });
    const { sender } = recordingSender();
    const delUser = (await getUserById(db(), delUserId))!;
    const reqOut = await requestAccountDeletion(env, { ...deps(), vaultFetch: recordingVault().vaultFetch }, delUser, {
      actor: "self",
      sender,
    });
    expect(reqOut.ok).toBe(true);

    const resDeleted = await refreshAt(clientId, delPair.refresh_token, new Date());
    expect(resDeleted.status).toBe(400);
    expect(await resDeleted.json()).toEqual({
      error: "account_deleted",
      error_description: "account has been deleted",
    });
    const resThird = await refreshAt(thirdParty, thirdPair.refresh_token, new Date());
    expect(resThird.status).toBe(400);
    expect(await resThird.json()).toMatchObject({ error: "invalid_grant" });

    // 2. Account tombstoned directly (deleted_at set, token row still unrevoked) → refresh ALSO answers `account_deleted`!
    const tombEmail = `tok-tomb-${crypto.randomUUID()}@example.com`;
    const { id: tombUserId } = await seedUser(tombEmail);
    const tombVault = `tok-tomb-v-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(tombVault, tombUserId);
    const tombPair = await mintInitialPair(clientId, tombUserId, { scope: `vault:${tombVault}:read` });
    await env.DB.prepare("UPDATE users SET deleted_at = ? WHERE id = ?").bind(new Date().toISOString(), tombUserId).run();

    const resTomb = await refreshAt(clientId, tombPair.refresh_token, new Date());
    expect(resTomb.status).toBe(400);
    expect(await resTomb.json()).toEqual({
      error: "account_deleted",
      error_description: "account has been deleted",
    });

    // 3. Ordinary revoked refresh token (live account) → STILL `invalid_grant`!
    const liveEmail = `tok-live-${crypto.randomUUID()}@example.com`;
    const { id: liveUserId } = await seedUser(liveEmail);
    const liveVault = `tok-live-v-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(liveVault, liveUserId);
    const revokedPair = await mintInitialPair(clientId, liveUserId, { scope: `vault:${liveVault}:read` });
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE user_id = ?").bind(new Date().toISOString(), liveUserId).run();
    const resRevoked = await refreshAt(clientId, revokedPair.refresh_token, new Date());
    expect(resRevoked.status).toBe(400);
    expect(await resRevoked.json()).toMatchObject({ error: "invalid_grant" });

    // 4. Ordinary expired refresh token (live account) → STILL `invalid_grant`!
    const expiredPair = await mintInitialPair(clientId, liveUserId, { scope: `vault:${liveVault}:read` });
    const wayLater = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
    const resExpired = await refreshAt(clientId, expiredPair.refresh_token, wayLater);
    expect(resExpired.status).toBe(400);
    expect(await resExpired.json()).toMatchObject({ error: "invalid_grant" });

    // 5. Suspended (not deleted) account → STILL `invalid_grant`!
    const suspEmail = `tok-susp-${crypto.randomUUID()}@example.com`;
    const { id: suspUserId } = await seedUser(suspEmail);
    const suspVault = `tok-susp-v-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(suspVault, suspUserId);
    const suspPair = await mintInitialPair(clientId, suspUserId, { scope: `vault:${suspVault}:read` });
    await env.DB.prepare("UPDATE users SET suspended_at = ? WHERE id = ?").bind(new Date().toISOString(), suspUserId).run();
    const resSusp = await refreshAt(clientId, suspPair.refresh_token, new Date());
    expect(resSusp.status).toBe(400);
    expect(await resSusp.json()).toMatchObject({ error: "invalid_grant" });
  });
});

describe("T-751 Step 3 — review fixes", () => {
  test("purged but the leftover check still finds a record: no '0 left', no receipt to the holder, the operator is paged", async () => {
    const email = `leftover-${crypto.randomUUID()}@example.com`;
    const { id: userId } = await seedUser(email);
    await seedVault(`left-${crypto.randomUUID().slice(0, 6)}`, userId);
    const sessionId = await seedSession(userId);
    // A row naming the address that the purge does not delete (an alert key carries it, not the account id).
    await env.DB.prepare("INSERT INTO ops_alerts (key, last_alert_at) VALUES (?, ?)")
      .bind(`planted:${email}`, new Date().toISOString())
      .run();
    const vault = recordingVault();
    const { sender, ops } = recordingSender();
    const res = await handleConsoleDeletePost(
      env,
      post("/console/delete", { mode: "immediate", step: "confirm", confirm: email }, sessionId),
      { ...deps(), vaultFetch: vault.vaultFetch },
      sender,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-testid="erase-cleanup"');
    expect(html).not.toContain("0 left");
    expect(html).not.toContain("will retry automatically");
    expect(await getUserById(db(), userId)).toBeNull();
    expect(ops.filter((m) => m.to === email)).toEqual([]);
    const alerts = ops.filter((m) => m.subject.includes("left 1 rows behind"));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.text).not.toContain(email);
  });

  test("the hourly sweep leaves a just-waived account to its own inline pass for 10 minutes, then retries it", async () => {
    const email = `grace-${crypto.randomUUID()}@example.com`;
    const { id: userId } = await seedUser(email);
    const t0 = new Date("2026-12-15T12:00:00.000Z");
    const user = await getUserById(db(), userId);
    const out = await requestAccountDeletion(env, deps(() => t0), user!, { actor: "self", immediate: true });
    expect(out.ok).toBe(true);
    const t1 = new Date(t0.getTime() + 60 * 1000);
    const early = await runAccountDeleteSweep(env, deps(() => t1), t1, {});
    expect(early.purged).toBe(0);
    expect(await getUserById(db(), userId)).not.toBeNull();
    const t2 = new Date(t0.getTime() + 11 * 60 * 1000);
    const later = await runAccountDeleteSweep(env, deps(() => t2), t2, {});
    expect(later.purged).toBe(1);
    expect(await getUserById(db(), userId)).toBeNull();
  });
});
