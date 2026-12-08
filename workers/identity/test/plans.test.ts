/**
 * Plans — the pricing-model entitlement layer (the new ladder + two-meter caps
 * + the trial state machine; payments are billing.test.ts).
 *
 * Pins:
 *   - PLAN_SPECS carries the ratified ladder numbers (entry|standard|plus|power)
 *     and is the SINGLE SOURCE the console renders from,
 *   - EVERY new signup starts on the no-card TRIAL, TRIAL_DURATION_DAYS long
 *     (90 — "three months free", 2026-07-25): plan='trial',
 *     pending_plan='expired', plan_downgrade_at ≈ now+90d; a legacy/garbage plan
 *     coerces to the 'expired' FLOOR (never grants unknown entitlements),
 *   - vault-count enforcement at create with the friendly per-plan message —
 *     including the GRANDFATHER contract,
 *   - the TWO-METER entitlement push on creation through the real transport
 *     (fetchMock over global fetch): a first-party 60s `vault:<name>:admin`
 *     token PUTs `{ caps:{notes_bytes,attachment_bytes}, transcription, frozen }`
 *     — and is BEST-EFFORT (a 500 / unreachable vault never fails creation),
 *     with bounded retry-at-push-time for transient failures,
 *   - applyPlanToVaults — the plan-change seam admin/Stripe/promo/sweep call.
 */
import { env, fetchMock } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import app from "../src/index.ts";
import { validateAccessToken } from "../src/tokens.ts";
import {
  PLAN_SPECS,
  TRIAL_DURATION_DAYS,
  TRIAL_LENGTH_COPY,
  canStartCheckout,
  cheapestInterval,
  coercePlanId,
  entitlementPlanFor,
  livePlan,
  planLabel,
  formatPlanBytes,
  formatUsageBytes,
  isEntitled,
  isPaidTier,
  planEntitlement,
  planLine,
  tierCapSummary,
  tierIntervalPricing,
  tierIntervals,
  planTotalBytes,
  upgradeTeaser,
  liftedByBeta,
  vaultCapMessage,
  vaultLimitFor,
  vaultUsageLine,
} from "../src/plans.ts";
import { FIRST_PARTY_CLIENT_ID, applyPlanToVaults, pushVaultCap } from "../src/vault-call.ts";
import { getUserByEmail, setUserPlan } from "../src/users.ts";
import {
  CANONICAL_ORIGIN,
  CSRF,
  ISSUER,
  VAULT_BASE,
  bridgeTarget,
  decodeJwtPayload,
  deps,
  mintInitialPair,
  passwordSignup,
  seedApprovedClient,
  seedSession,
  seedUser,
  seedVault,
} from "./helpers.ts";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

function post(path: string, fields: Record<string, string>, cookie: string): Request {
  return new Request(`${ISSUER}${path}`, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ISSUER, cookie },
  });
}

function sessionCookie(sessionId: string): string {
  return `parachute_id_csrf=${CSRF}; parachute_id_session=${sessionId}`;
}

async function consoleHtml(sessionId: string, testEnv: typeof env = env): Promise<string> {
  // Render on the CANONICAL origin (my.): under a PRODUCTION-shaped testEnv the
  // legacy cloud. front door 301s /console, so the page renders on my. (which
  // serves it in every env). Byte-identical console HTML either way.
  const res = await app.fetch(
    new Request(`${CANONICAL_ORIGIN}/console`, { headers: { cookie: sessionCookie(sessionId) } }),
    testEnv,
  );
  expect(res.status).toBe(200);
  return res.text();
}

/**
 * PRODUCTION env (no Stripe): the plain test env pins ENVIRONMENT="test", which
 * auto-enables the interim mock billing path (billing-config.ts) — so a
 * checkout-eligible user's console shows the mock tier buttons, NOT the teaser.
 * The teaser is the PRODUCTION-no-keys state; render it under a prod env.
 */
const PROD_ENV = { ...env, ENVIRONMENT: "production" };

async function vaultRowCount(userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM vaults WHERE owner_user_id = ?")
    .bind(userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

// --- the ratified ladder (single source of truth) ----------------------------

describe("PLAN_SPECS — the ratified ladder", () => {
  test("the four purchasable tiers carry the locked numbers", () => {
    expect(PLAN_SPECS.entry.vault_count).toBe(1);
    expect(PLAN_SPECS.entry.notes_bytes).toBe(100 * MiB);
    expect(PLAN_SPECS.entry.attachment_bytes).toBe(0); // notes-only

    expect(PLAN_SPECS.standard.vault_count).toBe(3);
    expect(PLAN_SPECS.standard.notes_bytes).toBe(250 * MiB);
    expect(PLAN_SPECS.standard.attachment_bytes).toBe(2 * GiB);
    expect(PLAN_SPECS.standard.transcribe_minutes).toBe(60);

    expect(PLAN_SPECS.plus.vault_count).toBe(5);
    expect(PLAN_SPECS.plus.notes_bytes).toBe(500 * MiB);
    expect(PLAN_SPECS.plus.attachment_bytes).toBe(8 * GiB);
    expect(PLAN_SPECS.plus.transcribe_minutes).toBe(300);

    expect(PLAN_SPECS.power.vault_count).toBe(10);
    expect(PLAN_SPECS.power.notes_bytes).toBe(1 * GiB);
    expect(PLAN_SPECS.power.attachment_bytes).toBe(50 * GiB);
    expect(PLAN_SPECS.power.transcribe_minutes).toBe(1200);
  });

  test("trial mirrors PLUS entitlements; expired is the frozen floor", () => {
    expect(PLAN_SPECS.trial.vault_count).toBe(PLAN_SPECS.plus.vault_count);
    expect(PLAN_SPECS.trial.notes_bytes).toBe(PLAN_SPECS.plus.notes_bytes);
    expect(PLAN_SPECS.trial.attachment_bytes).toBe(PLAN_SPECS.plus.attachment_bytes);
    expect(PLAN_SPECS.trial.voice_enabled).toBe(true);

    expect(PLAN_SPECS.expired.vault_count).toBe(0);
    expect(PLAN_SPECS.expired.voice_enabled).toBe(false);
    expect(planEntitlement("expired").frozen).toBe(true);
    expect(planEntitlement("trial").frozen).toBe(false);
    expect(planEntitlement("standard").frozen).toBe(false);
  });

  test("planEntitlement carries the two-meter caps + voice + frozen", () => {
    expect(planEntitlement("standard")).toEqual({
      caps: { notes_bytes: 250 * MiB, attachment_bytes: 2 * GiB },
      transcription: { enabled: true, minutes_limit: 60 },
      frozen: false,
    });
    expect(planEntitlement("entry")).toEqual({
      caps: { notes_bytes: 100 * MiB, attachment_bytes: 0 },
      transcription: { enabled: false, minutes_limit: 0 },
      frozen: false,
    });
  });

  test("formatPlanBytes + formatUsageBytes render binary units under everyday labels", () => {
    expect(formatPlanBytes(250 * MiB)).toBe("250 MB");
    expect(formatPlanBytes(1 * GiB)).toBe("1 GiB");
    expect(formatPlanBytes(50 * GiB)).toBe("50 GiB");
    expect(formatUsageBytes(0)).toBe("0.0 MB");
    expect(formatUsageBytes(209_715)).toBe("0.2 MB");
    expect(formatUsageBytes(1_288_490_189)).toBe("1.2 GB");
  });

  test("display copy derives from the specs", () => {
    expect(planLine("entry", "paid")).toBe("Entry plan — 1 vault, 100 MB notes per vault (notes only)");
    expect(planLine("standard", "paid")).toBe("Standard plan — 3 vaults, 250 MB notes + 2 GiB attachments per vault");
    expect(planLine("trial", "paid")).toBe("Free trial — 5 vaults, 500 MB notes + 8 GiB attachments per vault");
    expect(planLine("expired", "paid")).toBe(
      "Trial ended — your notes are safe to read and export; pick a plan to write again",
    );
    expect(upgradeTeaser()).toContain("from $1/mo");
    expect(vaultCapMessage("entry", "paid")).toContain("Entry plan includes 1 vault");
    expect(vaultCapMessage("expired", "paid")).toContain("trial has ended");
  });

  test("tierIntervalPricing — the honest per-interval breakdown, entry omits monthly (#98)", () => {
    // Amounts mirror the Stripe Prices (wrangler.toml STRIPE_PRICE_<TIER>_<INTERVAL>).
    expect(tierIntervalPricing("entry")).toBe("$3 / 3 mo · $10/yr"); // no monthly cycle
    expect(tierIntervalPricing("standard")).toBe("$3/mo · $7 / 3 mo · $25/yr");
    expect(tierIntervalPricing("plus")).toBe("$5/mo · $12 / 3 mo · $40/yr");
    expect(tierIntervalPricing("power")).toBe("$10/mo · $25 / 3 mo · $80/yr");
    // Entry never advertises a monthly cycle it doesn't sell.
    expect(tierIntervalPricing("entry")).not.toContain("/mo");
  });

  test("tierIntervals — F1: entry's monthly is unavailable; quarterly/yearly carry numeric price + label", () => {
    expect(tierIntervals("entry")).toEqual({
      monthly: { available: false },
      quarterly: { available: true, price: 3, label: "$3/quarter" },
      yearly: { available: true, price: 10, label: "$10/yr" },
    });
    expect(tierIntervals("standard")).toEqual({
      monthly: { available: true, price: 3, label: "$3/mo" },
      quarterly: { available: true, price: 7, label: "$7/quarter" },
      yearly: { available: true, price: 25, label: "$25/yr" },
    });
    expect(tierIntervals("plus")).toEqual({
      monthly: { available: true, price: 5, label: "$5/mo" },
      quarterly: { available: true, price: 12, label: "$12/quarter" },
      yearly: { available: true, price: 40, label: "$40/yr" },
    });
    expect(tierIntervals("power")).toEqual({
      monthly: { available: true, price: 10, label: "$10/mo" },
      quarterly: { available: true, price: 25, label: "$25/quarter" },
      yearly: { available: true, price: 80, label: "$80/yr" },
    });
  });

  test("cheapestInterval — F1: entry's cheapest available cycle is quarterly (no monthly Price); everyone else is monthly", () => {
    expect(cheapestInterval("entry")).toBe("quarterly");
    expect(cheapestInterval("standard")).toBe("monthly");
    expect(cheapestInterval("plus")).toBe("monthly");
    expect(cheapestInterval("power")).toBe("monthly");
  });

  test("entitlementPlanFor — the trial mirrors the CHOSEN tier (pending_plan), else its plus-mirroring self", () => {
    // "Try any plan free for 30 days": an Entry trialist experiences Entry,
    // a Power trialist Power.
    expect(entitlementPlanFor("trial", "entry", "paid")).toBe("entry");
    expect(entitlementPlanFor("trial", "power", "paid")).toBe("power");
    // No chosen tier (signup stamps pending_plan='expired' — the day-30 floor,
    // not a choice) → the trial spec (mirrors plus).
    expect(entitlementPlanFor("trial", "expired", "paid")).toBe("trial");
    expect(entitlementPlanFor("trial", null, "paid")).toBe("trial");
    // Non-trial plans are their own spec — pending never leaks entitlements
    // (a paid user with a scheduled cancel keeps their paid spec until the sweep).
    expect(entitlementPlanFor("standard", "expired", "paid")).toBe("standard");
    expect(entitlementPlanFor("expired", "power", "paid")).toBe("expired");
  });

  test("open beta (T-318) — the expired floor is unreachable and nobody shrinks", () => {
    // A row frozen before the switch (or never lifted) lives on the beta.
    expect(livePlan("expired", "open_beta")).toBe("trial");
    expect(livePlan("expired", "paid")).toBe("expired");
    expect(entitlementPlanFor("expired", null, "open_beta")).toBe("trial");
    expect(planEntitlement(entitlementPlanFor("expired", null, "open_beta")).frozen).toBe(false);
    expect(planEntitlement(entitlementPlanFor("expired", null, "paid")).frozen).toBe(true);
    // An old-trial tier pick doesn't leave anyone notes-only in the beta...
    expect(entitlementPlanFor("trial", "entry", "open_beta")).toBe("trial");
    expect(entitlementPlanFor("trial", "expired", "open_beta")).toBe("trial");
    // ...and whoever was trying Power keeps Power.
    expect(entitlementPlanFor("trial", "power", "open_beta")).toBe("power");
    // Paid tiers (comps, subscribers) keep their own entitlement in the switch...
    expect(entitlementPlanFor("standard", "expired", "open_beta")).toBe("standard");
    // ...but not a vault count below the beta's (T-629): the beta pauses plan changes, so an Entry (1) or Standard (3)
    // account bought before it could never get past it, while a beta account gets 5. Power keeps its ten; paid mode
    // keeps every plan's own count.
    const holder = (plan: "entry" | "standard" | "power") => ({ plan, pendingPlan: null, vaultLimitOverride: null });
    expect(vaultLimitFor(holder("entry"), "open_beta")).toBe(5);
    expect(vaultLimitFor(holder("standard"), "open_beta")).toBe(5);
    expect(vaultLimitFor(holder("power"), "open_beta")).toBe(10);
    expect(vaultLimitFor(holder("entry"), "paid")).toBe(1);
    expect(vaultLimitFor(holder("standard"), "paid")).toBe(3);
    // An operator's limit still wins, lower or higher.
    expect(vaultLimitFor({ ...holder("entry"), vaultLimitOverride: 2 }, "open_beta")).toBe(2);
    expect(vaultLimitFor({ ...holder("entry"), vaultLimitOverride: 8 }, "open_beta")).toBe(8);
    // The refusal and the console's plan line name the beta's ceiling as the beta's, not the plan's.
    expect(vaultCapMessage("entry", "open_beta")).toContain("During the open beta your account includes 5 vaults");
    expect(vaultCapMessage("entry", "paid")).toContain("Your Entry plan includes 1 vault");
    expect(liftedByBeta(holder("entry"), "open_beta")).toBe(true);
    expect(planLine("entry", "open_beta", 5, true)).toContain("5 vaults during the open beta");
    expect(liftedByBeta(holder("power"), "open_beta")).toBe(false);
    expect(liftedByBeta(holder("entry"), "paid")).toBe(false);
    // an operator's limit is the account's own, never the beta's
    expect(liftedByBeta({ ...holder("entry"), vaultLimitOverride: 5 }, "open_beta")).toBe(false);
    // A personal door runs open_beta only to turn billing off: its OWNER_PLAN count is the operator's choice, kept.
    expect(vaultLimitFor(holder("entry"), "open_beta", "personal")).toBe(1);
    expect(vaultLimitFor(holder("standard"), "open_beta", "personal")).toBe(3);
    expect(liftedByBeta(holder("entry"), "open_beta", "personal")).toBe(false);
    expect(vaultCapMessage("entry", "open_beta", null, null, "personal")).toContain("Your Entry plan includes 1 vault");
    // The copy a beta account reads.
    expect(planLabel("trial", "open_beta")).toBe("Open beta");
    expect(planLabel("expired", "open_beta")).toBe("Open beta");
    expect(planLine("expired", "open_beta")).toContain("Free during the open beta.");
    expect(vaultCapMessage("expired", "open_beta")).toContain("5 vaults");
  });

  test("the entitlement/checkout split — isEntitled, canStartCheckout, isPaidTier", () => {
    expect(isEntitled("trial")).toBe(true);
    expect(isEntitled("plus")).toBe(true);
    expect(isEntitled("expired")).toBe(false);

    expect(canStartCheckout("trial")).toBe(true);
    expect(canStartCheckout("expired")).toBe(true); // incl. a churned subscriber w/ a stale id (#73)
    expect(canStartCheckout("standard")).toBe(false); // a paid tier changes via the portal
    expect(canStartCheckout("power")).toBe(false);

    expect(isPaidTier("standard")).toBe(true);
    expect(isPaidTier("trial")).toBe(false);
    expect(isPaidTier("expired")).toBe(false);
  });
});

// --- signup → trial; coercion → the expired floor ----------------------------

describe("plan defaults — signup starts the three-months-free trial", () => {
  // THE CAMPAIGN PIN (2026-07-25): the trial is THREE MONTHS, not thirty days.
  // A literal, not `TRIAL_DURATION_DAYS`, so silently editing the constant can
  // never silently move the offer — the number and this test change together.
  test("TRIAL_DURATION_DAYS is 90 — the one derivation of every trial clock", () => {
    expect(TRIAL_DURATION_DAYS).toBe(90);
  });

  test("a fresh signup lands on plan 'trial' with pending_plan='expired' + a ~90d clock (NOT 30)", async () => {
    const res = await passwordSignup(app, "trialstart@example.com", "longenough1");
    expect(res.status).toBe(302);
    const row = await env.DB.prepare("SELECT plan, pending_plan, plan_downgrade_at FROM users WHERE email = ?")
      .bind("trialstart@example.com")
      .first<{ plan: string; pending_plan: string | null; plan_downgrade_at: string | null }>();
    expect(row!.plan).toBe("trial");
    expect(row!.pending_plan).toBe("expired");
    const daysOut = (Date.parse(row!.plan_downgrade_at!) - Date.now()) / 86_400_000;
    expect(daysOut).toBeGreaterThan(89);
    expect(daysOut).toBeLessThan(91);
    // The regression this replaces: a 30-day clock would land here.
    expect(daysOut).toBeGreaterThan(31);
    const user = await getUserByEmail(env.DB, "trialstart@example.com");
    expect(user!.plan).toBe("trial");
  });

  // --- the OFFER COPY, pinned at every surface that states a length ----------

  test("TRIAL_LENGTH_COPY is the '3 months' phrase every length-claiming surface renders", () => {
    expect(TRIAL_LENGTH_COPY).toBe("3 months");
  });

  test("the signup page's price pill says '3 months free', never '30 days free'", async () => {
    // GET /signup 302s to the front-door SPA (console.ts handleSignupGet), so
    // the server-rendered signup page reaches a human on the ERROR re-render —
    // still a real, user-visible surface, and the one that carries the pill.
    const res = await app.fetch(
      post("/signup", { __csrf: CSRF, email: "not-an-email", password: "longenough1" }, `parachute_id_csrf=${CSRF}`),
      env,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-testid="signup-pricing"');
    expect(html).toContain("From $1/mo · 3 months free · no card to start");
    expect(html).not.toContain("30 days free");
  });

  test("the console's no-card line states 3 months, never '30-day'", async () => {
    const { id } = await seedUser("nocardcopy@example.com"); // seedUser → trial
    await seedVault("nocardcopy-box", id);
    // PROD_ENV carries no Stripe keys → the calm no-card stand-in renders.
    const html = await consoleHtml(await seedSession(id), PROD_ENV);
    expect(html).toContain('data-testid="no-card-line"');
    expect(html).toContain("You're on your free trial — 3 months free, no card needed.");
    expect(html).not.toContain("30-day free trial");
  });

  test("a legacy-shaped INSERT (no plan named) reads back the 'expired' floor (coercion; DEFAULT is 'free')", async () => {
    await env.DB.prepare(
      "INSERT INTO users (id, email, password_hash, created_at) VALUES ('legacy-1', 'legacy@example.com', '', ?)",
    )
      .bind(new Date().toISOString())
      .run();
    const raw = await env.DB.prepare("SELECT plan FROM users WHERE email = ?")
      .bind("legacy@example.com")
      .first<{ plan: string }>();
    expect(raw!.plan).toBe("free"); // the un-migrated column DEFAULT
    const user = await getUserByEmail(env.DB, "legacy@example.com");
    expect(user!.plan).toBe("expired"); // coerced to the safe floor
  });

  test("an unknown stored plan value coerces to 'expired' (never grants unknown entitlements)", async () => {
    const { id } = await seedUser("weirdplan@example.com");
    await env.DB.prepare("UPDATE users SET plan = 'enterprise-mega' WHERE id = ?").bind(id).run();
    const user = await getUserByEmail(env.DB, "weirdplan@example.com");
    expect(user!.plan).toBe("expired");
    expect(coercePlanId("enterprise-mega")).toBe("expired");
    expect(coercePlanId("free")).toBe("expired"); // legacy id → floor
  });
});

// --- console rendering (from PLAN_SPECS) --------------------------------------

describe("console plan display", () => {
  test("trial user (prod, no keys): the trial banner + the ALWAYS-VISIBLE plan cards render from PLAN_SPECS (no Stripe needed)", async () => {
    const { id } = await seedUser("planline@example.com"); // seedUser → trial
    await seedVault("planline-box", id);
    const html = await consoleHtml(await seedSession(id), PROD_ENV);
    expect(html).toContain('data-testid="plan-line"');
    // The trial banner names the mirrored tier (default Plus — pending='expired').
    expect(html).toContain('data-testid="trial-banner"');
    expect(html).toContain("trying Plus (default)");
    // The four plan cards render with their price + caps, no Stripe.
    expect(html).toContain('data-testid="plans"');
    expect(html).toContain('data-testid="plan-card-power"');
    expect(html).toContain("$1/mo");
    expect(html).toContain("1 GiB notes"); // Power's caps, from PLAN_SPECS
    // The honest per-interval price breakdown rides each card (#98).
    expect(html).toContain('data-testid="interval-pricing-power"');
    expect(html).toContain("$10/mo · $25 / 3 mo · $80/yr");
    expect(html).toContain('data-testid="interval-pricing-entry"');
    expect(html).toContain("$3 / 3 mo · $10/yr"); // entry, no monthly
    expect(html).toContain('action="/console/plan"'); // pick a tier — no card
    expect(html).not.toContain("stripe");
    expect(html).not.toContain("/billing/checkout");
  });

  test("standard user: their plan line, no teaser", async () => {
    const { id } = await seedUser("planline2@example.com");
    await setUserPlan(env.DB, id, "standard");
    await seedVault("planline2-box", id);
    const html = await consoleHtml(await seedSession(id));
    expect(html).toContain("Standard plan — 3 vaults, 250 MB notes + 2 GiB attachments");
    expect(html).not.toContain("from $1/mo");
  });

  test("entry user at the vault cap: the create form yields to the friendly note", async () => {
    const { id } = await seedUser("atcap@example.com");
    await setUserPlan(env.DB, id, "entry"); // 1-vault tier
    await seedVault("atcap-box", id);
    const html = await consoleHtml(await seedSession(id));
    expect(html).toContain('data-testid="vault-cap"');
    expect(html).toContain("Entry plan includes 1 vault");
    expect(html).not.toContain('id="name" name="name"');
  });

  test("plus user under the cap still sees the create form", async () => {
    const { id } = await seedUser("undercap@example.com");
    await setUserPlan(env.DB, id, "plus");
    await seedVault("undercap-box", id);
    const html = await consoleHtml(await seedSession(id));
    expect(html).not.toContain('data-testid="vault-cap"');
    expect(html).toContain('id="name" name="name"');
  });
});

// --- the card's two-meter usage copy (#107) ----------------------------------

describe("vaultUsageLine — two meters, each of this vault's OWN budget", () => {
  test("renders one meter per budget, both denominators straight from PLAN_SPECS", () => {
    const spec = PLAN_SPECS.plus;
    const line = vaultUsageLine("plus", 1_048_576, 3_145_728);
    expect(line).toContain(`notes ${formatUsageBytes(1_048_576)} of ${formatPlanBytes(spec.notes_bytes)}`);
    expect(line).toContain(`attachments ${formatUsageBytes(3_145_728)} of ${formatPlanBytes(spec.attachment_bytes)}`);
  });

  test("NEVER the two budgets summed — that denominator was the #107 double-count", () => {
    for (const plan of ["entry", "standard", "plus", "power", "trial", "expired"] as const) {
      const line = vaultUsageLine(plan, 1_048_576, 1_048_576);
      // planTotalBytes = notes + attachments summed into one number. It is the
      // legacy single-cap view (admin + back-compat) and must not reach a card.
      const summed = formatPlanBytes(planTotalBytes(plan));
      if (PLAN_SPECS[plan].attachment_bytes > 0) expect(line).not.toContain(`of ${summed}`);
    }
  });

  test("the copy names the numerator as THIS vault and never calls the caps pooled (they are per vault)", () => {
    const line = vaultUsageLine("standard", 1_048_576, 1_048_576);
    expect(line).toContain("This vault:"); // numerators = this vault
    // T-476: each vault gets the caps whole (planEntitlement, pushed to every vault); nothing pools them.
    expect(line).not.toMatch(/pooled|across your vaults/);
    // The old wording implied the whole budget belonged to this one card.
    expect(line).not.toMatch(/^Using /);
  });

  test("a 0 attachment budget (Entry, notes-only) reads 'not included', never a meter over zero", () => {
    expect(PLAN_SPECS.entry.attachment_bytes).toBe(0);
    const line = vaultUsageLine("entry", 1_048_576, 0);
    expect(line).toContain("attachments not included");
    expect(line).not.toContain("of 0 MB");
    expect(line).toContain(`notes ${formatUsageBytes(1_048_576)} of ${formatPlanBytes(PLAN_SPECS.entry.notes_bytes)}`);
  });

  test("usage OVER a meter's pool stays visible (the summed line used to hide it)", () => {
    const overNotes = PLAN_SPECS.power.notes_bytes * 3;
    const line = vaultUsageLine("power", overNotes, 0);
    // 3 GiB of notes against power's 1 GiB notes pool — legible as over only
    // because the meters are split; summed against 51 GiB it read as fine.
    expect(line).toContain(`notes ${formatUsageBytes(overNotes)} of ${formatPlanBytes(PLAN_SPECS.power.notes_bytes)}`);
    expect(overNotes).toBeGreaterThan(PLAN_SPECS.power.notes_bytes);
  });
});

// --- vault-count enforcement + the two-meter entitlement push -----------------

describe("vault-count enforcement + entitlement push", () => {
  beforeAll(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
  });
  afterEach(() => fetchMock.assertNoPendingInterceptors());

  test("first create pushes the two-meter entitlement (entry, notes-only); the 2nd is refused", async () => {
    const { id: userId } = await seedUser("capflow@example.com");
    await setUserPlan(env.DB, userId, "entry"); // 1-vault, notes-only tier
    const sessionId = await seedSession(userId);

    let auth: string | undefined;
    let body: string | undefined;
    fetchMock
      .get(env.VAULT_ORIGIN!)
      .intercept({
        path: "/vault/capflow-box/api/internal/config",
        method: "PUT",
        headers: (h: Record<string, string>) => {
          auth = h.authorization ?? h.Authorization;
          return true;
        },
        body: (raw: string) => {
          body = raw;
          return true;
        },
      })
      .reply(
        200,
        { name: "capflow-box", resolved_cap_bytes: 100 * MiB, used_bytes: 0 },
        { headers: { "content-type": "application/json" } },
      );

    const created = await app.fetch(
      post("/console/vaults", { __csrf: CSRF, name: "capflow-box" }, sessionCookie(sessionId)),
      env,
    );
    // The app deep-link is cross-origin from the issuer, so the create-vault
    // no-JS redirect bridges (P0 REVENUE fix, console.ts appDeepLinkRedirect).
    expect(created.status).toBe(200);
    expect(bridgeTarget(await created.text())).toBe(
      "https://my.parachute.computer/?add=https%3A%2F%2Fmy.parachute.computer%2Fvault%2Fcapflow-box",
    );

    // The pushed body is the TWO-METER entitlement (entry: 100 MB notes, 0
    // attachments, voice off, not frozen).
    expect(JSON.parse(body!)).toEqual({
      caps: { notes_bytes: 100 * MiB, attachment_bytes: 0 },
      transcription: { enabled: false, minutes_limit: 0 },
      frozen: false,
    });

    // The mint seam, pinned end-to-end: first-party client, ADMIN verb,
    // aud-pinned, vault_scope-pinned, 60s TTL — a real issuer-signed JWT.
    const token = auth!.replace(/^Bearer /, "");
    const { payload } = await validateAccessToken(env.DB, token, ISSUER);
    expect(payload.aud).toBe("vault.capflow-box");
    expect(payload.scope).toBe("vault:capflow-box:admin");
    expect(payload.vault_scope).toEqual(["capflow-box"]);
    expect(payload.sub).toBe(userId);
    expect(payload.client_id).toBe(FIRST_PARTY_CLIENT_ID);
    expect((payload.exp as number) - (payload.iat as number)).toBe(60);

    // Second create: refused BEFORE any row or outbound call.
    const refused = await app.fetch(
      post("/console/vaults", { __csrf: CSRF, name: "capflow-two" }, sessionCookie(sessionId)),
      env,
    );
    expect(refused.status).toBe(200);
    expect(await refused.text()).toContain("Entry plan includes 1 vault");
    expect(await vaultRowCount(userId)).toBe(1);
  });

  test("plus: 5 vaults fit, the 6th is refused with the paid-plan message", async () => {
    const { id: userId } = await seedUser("fiveboxes@example.com");
    await setUserPlan(env.DB, userId, "plus");
    for (let i = 1; i <= 5; i++) await seedVault(`fiver-${i}`, userId);
    const sessionId = await seedSession(userId);
    const refused = await app.fetch(
      post("/console/vaults", { __csrf: CSRF, name: "fiver-6" }, sessionCookie(sessionId)),
      env,
    );
    expect(refused.status).toBe(200);
    const html = await refused.text();
    expect(html).toContain(vaultCapMessage("plus", "paid").replace(/'/g, "&#39;").slice(0, 40));
    expect(await vaultRowCount(userId)).toBe(5);
  });

  test("GRANDFATHER: an entry user already over the cap keeps everything — list, token mint — but can't create", async () => {
    const { id: userId } = await seedUser("grandfathered@example.com");
    await setUserPlan(env.DB, userId, "entry"); // cap is 1
    for (const name of ["gf-alpha", "gf-beta", "gf-gamma"]) await seedVault(name, userId);
    const sessionId = await seedSession(userId);

    const html = await consoleHtml(sessionId);
    for (const name of ["gf-alpha", "gf-beta", "gf-gamma"]) expect(html).toContain(name);
    expect(html).toContain('data-testid="vault-cap"');

    const { clientId } = await seedApprovedClient();
    const pair = await mintInitialPair(clientId, userId, { scope: "vault:gf-beta:read vault:gf-beta:write" });
    expect(pair.access_token).toBeTruthy();
    expect(decodeJwtPayload(pair.access_token).aud).toBe("vault.gf-beta");

    const refused = await app.fetch(
      post("/console/vaults", { __csrf: CSRF, name: "gf-delta" }, sessionCookie(sessionId)),
      env,
    );
    expect(refused.status).toBe(200);
    expect(await refused.text()).toContain("Entry plan includes 1 vault");
    expect(await vaultRowCount(userId)).toBe(3);
  });

  test("an ENTRY trialist's vault creation pushes entry's spec (trial mirrors the chosen tier at the console seam too)", async () => {
    const { id: userId } = await seedUser("trialpick@example.com"); // trial
    await env.DB.prepare("UPDATE users SET pending_plan = 'entry' WHERE id = ?").bind(userId).run();
    const sessionId = await seedSession(userId);
    let body: string | undefined;
    fetchMock
      .get(env.VAULT_ORIGIN!)
      .intercept({
        path: "/vault/trialpick-box/api/internal/config",
        method: "PUT",
        body: (raw: string) => {
          body = raw;
          return true;
        },
      })
      .reply(200, { ok: true }, { headers: { "content-type": "application/json" } });
    const created = await app.fetch(
      post("/console/vaults", { __csrf: CSRF, name: "trialpick-box" }, sessionCookie(sessionId)),
      env,
    );
    expect(created.status).toBe(200);
    expect(JSON.parse(body!)).toEqual({
      caps: { notes_bytes: 100 * MiB, attachment_bytes: 0 },
      transcription: { enabled: false, minutes_limit: 0 },
      frozen: false,
    });
  });

  test("BEST-EFFORT: a 500 from the vault worker on the push never fails creation", async () => {
    const { id: userId } = await seedUser("pushfail@example.com");
    await setUserPlan(env.DB, userId, "plus");
    const sessionId = await seedSession(userId);
    const warn = vi.spyOn(console, "warn");
    // .persist(): a single-shot interceptor would only answer PUT #1 — PUTs
    // #2-3 (the retry loop, cloud#186 review D4) would then hit "Mock
    // dispatch not matched" (a TRANSPORT error), not a second/third 500, so
    // this test would pass without ever actually exercising a real 5xx
    // retry-then-exhaust. Persisting the mock answers every attempt with the
    // same 500, so `attempts=3 status=500` below pins the real behavior.
    fetchMock
      .get(env.VAULT_ORIGIN!)
      .intercept({ path: "/vault/pushfail-box/api/internal/config", method: "PUT" })
      .reply(500, { error: "Internal server error" }, { headers: { "content-type": "application/json" } })
      .persist();
    const res = await app.fetch(
      post("/console/vaults", { __csrf: CSRF, name: "pushfail-box" }, sessionCookie(sessionId)),
      env,
    );
    expect(res.status).toBe(200);
    expect(bridgeTarget(await res.text())).toBe(
      "https://my.parachute.computer/?add=https%3A%2F%2Fmy.parachute.computer%2Fvault%2Fpushfail-box",
    );
    expect(await vaultRowCount(userId)).toBe(1);
    expect(
      warn.mock.calls.some((c) => String(c[0]).includes("event=plan_cap_push_failed") && String(c[0]).includes("status=500") && String(c[0]).includes("attempts=3")),
    ).toBe(true);
    // Every one of the 3 attempts hit the SAME persisted 500 — never a
    // transport error from a mock running out of answers.
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("event=plan_cap_push_retry")).length).toBe(2);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("event=plan_cap_push_retry") && String(c[0]).includes("error="))).toBe(false);
    warn.mockRestore();
  });

  test("RETRY: a transient cap-push failure heals inside the same pushVaultCap call", async () => {
    const { id: userId } = await seedUser("push-retry@example.com");
    const responses = [new Response("transient", { status: 503 }), Response.json({ ok: true })];
    let calls = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await pushVaultCap(
        env.DB,
        {
          ...deps(),
          vaultFetch: async () => {
            calls++;
            return responses.shift() ?? Response.json({ ok: true });
          },
        },
        userId,
        "push-retry-box",
        planEntitlement("standard"),
      );

      expect(calls).toBe(2);
      expect(result).toMatchObject({ vault: "push-retry-box", ok: true, status: 200, attempts: 2 });
      expect(warn.mock.calls.some((c) => String(c[0]).includes("event=plan_cap_push_retry"))).toBe(true);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("event=plan_cap_push_failed"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("FAIL-FAST: a 400 from the vault worker is never retried (deterministic client error, cloud#186 review D4)", async () => {
    const { id: userId } = await seedUser("push-400@example.com");
    let calls = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await pushVaultCap(
        env.DB,
        {
          ...deps(),
          vaultFetch: async () => {
            calls++;
            // A 400 would repeat identically on every attempt (this code
            // produced a malformed body) — retrying it 3x, as the pre-D4
            // code did, only burns the budget for a guaranteed-repeat
            // failure.
            return new Response("bad request", { status: 400 });
          },
        },
        userId,
        "push-400-box",
        planEntitlement("standard"),
      );

      expect(calls).toBe(1); // never retried
      expect(result).toMatchObject({ vault: "push-400-box", ok: false, status: 400, attempts: 1 });
      expect(warn.mock.calls.some((c) => String(c[0]).includes("event=plan_cap_push_retry"))).toBe(false);
      expect(
        warn.mock.calls.some(
          (c) => String(c[0]).includes("event=plan_cap_push_failed") && String(c[0]).includes("reason=non_retryable_status"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("EXHAUSTION: 3 persisted 5xx attempts burn the whole retry budget with a clean failure result", async () => {
    const { id: userId } = await seedUser("push-exhaust@example.com");
    let calls = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await pushVaultCap(
        env.DB,
        {
          ...deps(),
          vaultFetch: async () => {
            calls++;
            return new Response("boom", { status: 503 });
          },
        },
        userId,
        "push-exhaust-box",
        planEntitlement("standard"),
      );

      expect(calls).toBe(3);
      const ent = planEntitlement("standard");
      expect(result).toEqual({
        vault: "push-exhaust-box",
        capBytes: ent.caps.notes_bytes + ent.caps.attachment_bytes,
        ok: false,
        status: 503,
        attempts: 3,
      });
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("event=plan_cap_push_retry")).length).toBe(2);
      expect(
        warn.mock.calls.some(
          (c) => String(c[0]).includes("event=plan_cap_push_failed") && String(c[0]).includes("status=503") && String(c[0]).includes("attempts=3"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("BEST-EFFORT: an UNREACHABLE vault worker never fails creation (logged)", async () => {
    const { id: userId } = await seedUser("pushgone@example.com");
    await setUserPlan(env.DB, userId, "plus");
    const sessionId = await seedSession(userId);
    const warn = vi.spyOn(console, "warn");
    const res = await app.fetch(
      post("/console/vaults", { __csrf: CSRF, name: "pushgone-box" }, sessionCookie(sessionId)),
      env,
    );
    expect(res.status).toBe(200);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("event=plan_cap_push_failed"))).toBe(true);
    warn.mockRestore();
  });
});

// --- applyPlanToVaults (the plan-change seam) ---------------------------------

describe("applyPlanToVaults — the seam admin/Stripe/promo/sweep call", () => {
  test("pushes the owner's CURRENT plan entitlement to every owned vault via the bound dispatcher", async () => {
    const { id: userId } = await seedUser("applier@example.com");
    await setUserPlan(env.DB, userId, "standard");
    await seedVault("apply-one", userId);
    await seedVault("apply-two", userId);

    const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
    const boundDeps = {
      ...deps(),
      vaultFetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : null,
          auth: new Headers(init?.headers).get("authorization"),
        });
        return Response.json({ ok: true });
      },
    };

    const results = await applyPlanToVaults(env.DB, boundDeps, userId);
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.ok)).toBe(true);
    // capBytes = the two-meter budgets summed (notes + attachment).
    const standardSum = PLAN_SPECS.standard.notes_bytes + PLAN_SPECS.standard.attachment_bytes;
    expect(results.map((r) => r.capBytes)).toEqual([standardSum, standardSum]);

    expect(calls.map((c) => c.url).sort()).toEqual([
      `https://apply-one.${VAULT_BASE}/api/internal/config`,
      `https://apply-two.${VAULT_BASE}/api/internal/config`,
    ]);
    for (const c of calls) {
      expect(c.method).toBe("PUT");
      expect(c.body).toEqual({
        caps: { notes_bytes: 250 * MiB, attachment_bytes: 2 * GiB },
        transcription: { enabled: true, minutes_limit: 60 },
        frozen: false,
      });
      const payload = decodeJwtPayload(c.auth!.replace(/^Bearer /, ""));
      expect(payload.client_id).toBe(FIRST_PARTY_CLIENT_ID);
      expect(String(payload.scope)).toMatch(/^vault:apply-(one|two):admin$/);
    }
  });

  test("expired owner: the push carries frozen:true (the sweep's un-write flip)", async () => {
    const { id: userId } = await seedUser("expiredapply@example.com");
    await setUserPlan(env.DB, userId, "expired");
    await seedVault("expired-box", userId);
    let body: unknown;
    const boundDeps = {
      ...deps(),
      vaultFetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = init?.body ? JSON.parse(String(init.body)) : null;
        return Response.json({ ok: true });
      },
    };
    await applyPlanToVaults(env.DB, boundDeps, userId);
    expect((body as { frozen: boolean }).frozen).toBe(true);
    expect((body as { transcription: { enabled: boolean } }).transcription.enabled).toBe(false);
  });

  test("reports per-vault failures without throwing (the caller can retry)", async () => {
    const { id: userId } = await seedUser("applier2@example.com");
    await setUserPlan(env.DB, userId, "plus");
    await seedVault("apply-ok", userId);
    await seedVault("apply-bad", userId);
    const boundDeps = {
      ...deps(),
      vaultFetch: async (input: RequestInfo | URL) =>
        String(input).includes("apply-bad")
          ? new Response("boom", { status: 500 })
          : Response.json({ ok: true }),
    };
    const results = await applyPlanToVaults(env.DB, boundDeps, userId);
    expect(results).toHaveLength(2);
    const byVault = Object.fromEntries(results.map((r) => [r.vault, r]));
    expect(byVault["apply-ok"]!.ok).toBe(true);
    expect(byVault["apply-bad"]!.ok).toBe(false);
    expect(byVault["apply-bad"]!.status).toBe(500);
    const plusSum = PLAN_SPECS.plus.notes_bytes + PLAN_SPECS.plus.attachment_bytes;
    expect(byVault["apply-ok"]!.capBytes).toBe(plusSum);
  });

  test("unknown user → empty result set", async () => {
    expect(await applyPlanToVaults(env.DB, deps(), "no-such-user")).toEqual([]);
  });

  // cloud#234: the DO-push seam itself refuses a tombstone, so a forgotten
  // caller (not just the webhook family) cannot wake a deleted owner's vault.
  // The dispatcher is a tripwire — if this test starts seeing a PUT, the
  // skip is gone.
  test("tombstoned owner → empty result set, dispatcher never called", async () => {
    const { id: userId } = await seedUser("apply-tombstone@example.com");
    await setUserPlan(env.DB, userId, "standard");
    await seedVault("apply-tombstone-box", userId);
    await env.DB.prepare("UPDATE users SET deleted_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), userId)
      .run();
    let called = 0;
    const boundDeps = {
      ...deps(),
      vaultFetch: async () => {
        called += 1;
        return Response.json({ ok: true });
      },
    };
    expect(await applyPlanToVaults(env.DB, boundDeps, userId)).toEqual([]);
    expect(called).toBe(0);
  });

  test("TRIAL MIRRORS THE CHOSEN TIER: an ENTRY trialist's push is entry's spec (no attachments, no voice — the honest preview)", async () => {
    const { id: userId } = await seedUser("trial-entry@example.com"); // trial
    await env.DB.prepare("UPDATE users SET pending_plan = 'entry' WHERE id = ?").bind(userId).run();
    await seedVault("trial-entry-box", userId);
    let body: unknown;
    const boundDeps = {
      ...deps(),
      vaultFetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = init?.body ? JSON.parse(String(init.body)) : null;
        return Response.json({ ok: true });
      },
    };
    await applyPlanToVaults(env.DB, boundDeps, userId);
    expect(body).toEqual(planEntitlement("entry"));
    expect((body as { frozen: boolean }).frozen).toBe(false); // trialing, not expired
    expect((body as { caps: { attachment_bytes: number } }).caps.attachment_bytes).toBe(0);
  });

  test("TRIAL MIRRORS THE CHOSEN TIER: a POWER trialist's push is power's spec", async () => {
    const { id: userId } = await seedUser("trial-power@example.com");
    await env.DB.prepare("UPDATE users SET pending_plan = 'power' WHERE id = ?").bind(userId).run();
    await seedVault("trial-power-box", userId);
    let body: unknown;
    const boundDeps = {
      ...deps(),
      vaultFetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = init?.body ? JSON.parse(String(init.body)) : null;
        return Response.json({ ok: true });
      },
    };
    await applyPlanToVaults(env.DB, boundDeps, userId);
    expect(body).toEqual(planEntitlement("power"));
  });

  test("a DEFAULT trial (pending_plan='expired' from signup) still pushes the plus-mirroring trial spec", async () => {
    const { id: userId } = await seedUser("trial-default@example.com"); // pending 'expired'
    await seedVault("trial-default-box", userId);
    let body: unknown;
    const boundDeps = {
      ...deps(),
      vaultFetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = init?.body ? JSON.parse(String(init.body)) : null;
        return Response.json({ ok: true });
      },
    };
    await applyPlanToVaults(env.DB, boundDeps, userId);
    expect(body).toEqual(planEntitlement("trial")); // NOT the expired floor
    expect((body as { frozen: boolean }).frozen).toBe(false);
  });
});

// --- the words match the caps that apply (T-476) ------------------------------

describe("storage caps are per vault, and every line says so", () => {
  test("each vault is pushed the plan's caps whole, and the plan copy says per vault, never across your vaults", () => {
    for (const plan of ["entry", "standard", "plus", "power", "trial"] as const) {
      const spec = PLAN_SPECS[plan];
      // What one vault's Durable Object enforces (vault-call.ts applyPlanToVaults pushes this to every vault): the
      // whole budget, not a share of an account total.
      expect(planEntitlement(plan).caps).toEqual({ notes_bytes: spec.notes_bytes, attachment_bytes: spec.attachment_bytes });
      const line = planLine(plan, "paid");
      expect(line).toContain("per vault");
      expect(line).not.toMatch(/across (all )?your vaults|pooled|shared total/);
    }
    for (const tier of ["entry", "standard", "plus", "power"] as const) {
      expect(tierCapSummary(tier)).toMatch(/vaults?, each with /);
    }
  });
});
