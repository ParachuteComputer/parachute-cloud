/**
 * Plans — the single source of truth for plan ids, entitlements, and display
 * copy (the pricing-model rewrite, 2026-07-05; supersedes free|parachute|voice).
 *
 * THE LADDER (locked 2026-07-04, Work/cloud-pricing-identity-model; numbers
 * tunable, shape fixed):
 *
 *   entry     1 vault  · 100 MB notes · NO attachments · NO voice   — $1 (qtr/annual)
 *   standard  3 vaults · 250 MB notes · 2 GiB attach   · 60 min     — $3/mo
 *   plus      5 vaults · 500 MB notes · 8 GiB attach   · 300 min    — $5/mo
 *   power     10 vaults· 1 GiB notes  · 50 GiB attach  · 1200 min   — $10/mo
 *
 *   NOTES CAPS ARE DELIBERATELY MODEST (2026-07-06, Aaron): notes are TEXT
 *   (the SQLite graph — attachments are the SEPARATE R2 meter), so 100 MB is
 *   already ~25k+ typical notes. Start small + increase later beats start big +
 *   claw back; the same price points will carry more FEATURES over time, so we
 *   hold higher margins here. Attachments/voice/vault-count unchanged.
 *   trial     mirrors PLUS entitlements — the no-card trial every new account
 *             starts on (full paid experience → stickiness). Length lives in
 *             ONE place: TRIAL_DURATION_DAYS (90 — "three months free",
 *             2026-07-25).
 *   expired   the post-trial FLOOR: 0 new vaults, notes/attach writes FROZEN
 *             (reads + export UNTOUCHED — "your notes are safe"), voice off,
 *             free-tier disaster-recovery snapshot only
 *
 * TWO-METER CAPS (not one sum): each spec carries a `notes_bytes` budget (the
 * SQLite graph — API/MCP + automations can fill it, so it's real not unlimited)
 * AND an `attachment_bytes` budget (the R2 blobs). `attachment_bytes: 0` is a
 * legal value (the Entry "notes-only" tier), not a special case — the vault DO
 * turns a 0 attachment budget into a distinct 403 `attachments_not_included`.
 *
 * THE TRIAL / EXPIRED STATE MACHINE:
 *   signup → plan='trial', pending_plan='expired',
 *   plan_downgrade_at = now + TRIAL_DURATION_DAYS (users.ts createUser). The
 *   hourly billing sweep flips a due trial → expired and pushes `frozen: true`
 *   into the owner's vault DOs (billing-lifecycle.ts). A checkout / promo /
 *   admin comp before the clock strikes clears the pair and lifts the paid caps
 *   — the trial converts, never a data cliff.
 *
 * Everything that speaks about a plan reads THIS module: the console, vault-count
 * enforcement (console.ts), the cap+entitlement push (vault-call.ts), billing
 * (billing*.ts), promo (promo.ts), admin (admin.ts), and the backfill script.
 *
 * Deliberately PURE (no D1, no fetch) so ui.ts can import it for rendering;
 * `canStartCheckout` takes primitives (plan + live-subscription id), never a
 * User, to keep users.ts ↔ plans.ts free of a circular import.
 */

export type PlanId = "entry" | "standard" | "plus" | "power" | "trial" | "expired";

/**
 * THE MONEY SWITCH's three states (billing-config.ts `billingMode` is the one
 * reader of BILLING_MODE). Lives here, not there, so this module stays pure and
 * import-cycle-free for ui.ts.
 *
 *   - "open_beta" — Parachute Cloud's default (T-318): billing dormant, no
 *     expired/frozen floor, Cloud open-beta copy shown.
 *   - "off" — self-hosted personal doors: billing dormant, no expired/frozen
 *     floor, no Cloud open-beta banner or money copy, and the plan's own vault
 *     count is kept (never lifted to Cloud's beta ceiling).
 *   - "paid" — billing active.
 *
 * OPEN BETA AND THE PLAN IDS (T-318): the open beta deliberately REUSES the
 * `trial` id — a clockless trial (pending_plan + plan_downgrade_at NULL) with
 * the trial spec's Plus-level limits, labelled "Open beta" everywhere a person
 * reads it. Not a new `beta` id, because every pre-T-318 build coerces an
 * unknown plan id to `expired` (coercePlanId) and the 03:30 reconciler would
 * then push `frozen: true` to every beta vault on a rollback; a clockless
 * `trial` row is something every older build already treats as "entitled,
 * never swept". `expired` rows still exist in D1 until the lift runs, and in
 * open beta {@link livePlan} reads them as `trial`, so the freeze is
 * unreachable whether or not the data was lifted.
 */
export type BillingMode = "open_beta" | "paid" | "off";

/** The money story, short form (Aaron 10-29; the T-318 shared contract). */
export const OPEN_BETA_SHORT = "Free during the open beta.";
/** The money story, long form — every page, the terms, the refusals. */
export const OPEN_BETA_LONG =
  "Parachute is in open beta, and it's free for now. Before any paid plan, we'll tell you well ahead, and everyone already here gets notice and a fair path.";
/** The plan label a beta account shows wherever a plan name appears. */
export const OPEN_BETA_LABEL = "Open beta";
/** The refusal/feedback copy when billing is turned off on a personal door (`BILLING_MODE = "off"`). */
export const BILLING_OFF_MESSAGE = "Billing is turned off on this Parachute.";

/**
 * The plan whose spec a user LIVES on right now, given the money switch. In
 * open beta (and when billing is off on a personal door) the expired floor
 * does not exist: an `expired` row (frozen before the switch, or not yet
 * lifted) reads as `trial` — beta limits, writes on. In paid mode this is the
 * identity. Every vault-count / restore / retention / entitlement read goes
 * through this (directly or via entitlementPlanFor).
 */
export function livePlan(plan: PlanId, mode: BillingMode): PlanId {
  return mode !== "paid" && plan === "expired" ? "trial" : plan;
}

/** The human plan name for a stored plan under the money switch. */
export function planLabel(plan: PlanId, mode: BillingMode): string {
  const live = livePlan(plan, mode);
  if (mode === "open_beta" && live === "trial") return OPEN_BETA_LABEL;
  if (mode === "off" && live === "trial") return "Personal";
  return PLAN_SPECS[live].label;
}

/** The four purchasable tiers, cheapest→dearest (UI + checkout iterate this). */
export type PaidTier = "entry" | "standard" | "plus" | "power";
export const PAID_TIERS: readonly PaidTier[] = ["entry", "standard", "plus", "power"] as const;

/**
 * The no-card trial length in days — the ONE derivation of a new account's trial
 * clock. Signup stamps plan_downgrade_at = now + this (users.ts createUser), and
 * nothing else expresses the length, so changing it here moves the whole product:
 * the clock, `trial_days_left` (account-api.ts), the console trial banner, and
 * the Stripe `trial_end` a converting trialist's subscription carries.
 *
 * WHY 90 — the "three months free" campaign, ratified 2026-07-25. Thirty days is
 * not long enough for a second brain to become someone's second brain: the habit
 * forms over months, and a trialist who never got there had nothing to convert
 * on. Three months is the honest length of the experiment we're asking people to
 * run. NEW SIGNUPS ONLY — this constant does not reach back and re-stamp accounts
 * already on the clock; extending those is a separate operator data-operation.
 *
 * REVISIT once the first 90-day cohort lands (earliest new-signup expiries are
 * ~late October 2026) — that's the first real read on whether the longer runway
 * converts. Headroom is ample: Stripe caps a subscription trial at 730 days (2
 * years), and the floor is STRIPE_MIN_TRIAL_END_MS (48h), under which checkout
 * drops trial_end and bills immediately (billing.ts).
 */
export const TRIAL_DURATION_DAYS = 90;

/** {@link TRIAL_DURATION_DAYS} as user-facing copy — the ONE phrase every
 *  "how long is the trial?" surface renders, so the number and the words can
 *  never drift apart. "3 months", not "90 days": months are how people hold a
 *  span this long. */
export const TRIAL_LENGTH_COPY = "3 months";

/** GFS snapshot retention per rank (the vault worker's snapshots.ts owns the
 *  rotation algorithm; THIS is the per-plan policy fed into it). */
export interface SnapshotRetention {
  daily: number;
  weekly: number;
  monthly: number;
}

export interface PlanSpec {
  id: PlanId;
  /** Display name ("Entry", "Standard", "Trial"). */
  label: string;
  /** How many vaults the plan includes (creation is refused at the cap). */
  vault_count: number;
  /** Notes (SQLite graph) budget in bytes — pushed as caps.notes_bytes. */
  notes_bytes: number;
  /** Attachment (R2) budget in bytes — pushed as caps.attachment_bytes.
   *  0 = the "notes-only" tier: attachment uploads 403 `attachments_not_included`. */
  attachment_bytes: number;
  /** Nightly GFS snapshot retention (paid + trial keep 14/8/12; expired keeps
   *  ONE rolling weekly — an internal disaster-recovery artifact, never surfaced). */
  snapshot_retention: SnapshotRetention;
  /** Whether the console surfaces restore points + restore-to-a-new-vault. */
  restore: boolean;
  /** Whether the plan includes voice transcription (pushed as
   *  transcription.enabled; Notes gates the mic on the vault landing's flag). */
  voice_enabled: boolean;
  /** Monthly voice-transcription budget in minutes (0 when voice is off). */
  transcribe_minutes: number;
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

// Paid retention: 14 daily / 8 weekly / 12 monthly restore points.
const PAID_RETENTION: SnapshotRetention = { daily: 14, weekly: 8, monthly: 12 };
// Frozen/expired retention: ONE rolling weekly (internal DR only).
const FLOOR_RETENTION: SnapshotRetention = { daily: 0, weekly: 1, monthly: 0 };

export const PLAN_SPECS: Record<PlanId, PlanSpec> = {
  entry: {
    id: "entry",
    label: "Entry",
    vault_count: 1,
    notes_bytes: 100 * MiB,
    attachment_bytes: 0, // notes only — attachment uploads 403 attachments_not_included
    snapshot_retention: PAID_RETENTION,
    restore: true,
    voice_enabled: false,
    transcribe_minutes: 0,
  },
  standard: {
    id: "standard",
    label: "Standard",
    vault_count: 3,
    notes_bytes: 250 * MiB,
    attachment_bytes: 2 * GiB,
    snapshot_retention: PAID_RETENTION,
    restore: true,
    voice_enabled: true,
    transcribe_minutes: 60,
  },
  plus: {
    id: "plus",
    label: "Plus",
    vault_count: 5,
    notes_bytes: 500 * MiB,
    attachment_bytes: 8 * GiB,
    snapshot_retention: PAID_RETENTION,
    restore: true,
    voice_enabled: true,
    transcribe_minutes: 300,
  },
  power: {
    id: "power",
    label: "Power",
    vault_count: 10,
    notes_bytes: 1 * GiB,
    attachment_bytes: 50 * GiB,
    snapshot_retention: PAID_RETENTION,
    restore: true,
    voice_enabled: true,
    transcribe_minutes: 1200,
  },
  // The no-card trial (TRIAL_DURATION_DAYS long) mirrors PLUS entitlements
  // exactly (best taste → best conversion) — the only difference is the clock
  // (pending_plan='expired').
  trial: {
    id: "trial",
    label: "Trial",
    vault_count: 5,
    notes_bytes: 500 * MiB,
    attachment_bytes: 8 * GiB,
    snapshot_retention: PAID_RETENTION,
    restore: true,
    voice_enabled: true,
    transcribe_minutes: 300,
  },
  // The post-trial floor. Caps mirror Plus for DISPLAY continuity ("your data is
  // safe"), but `frozen` (pushed by the sweep) is what actually blocks writes —
  // it fires BEFORE any cap math, so these numbers never gate an expired vault.
  expired: {
    id: "expired",
    label: "Expired",
    vault_count: 0, // no new vaults
    notes_bytes: 500 * MiB,
    attachment_bytes: 8 * GiB,
    snapshot_retention: FLOOR_RETENTION,
    restore: false,
    voice_enabled: false,
    transcribe_minutes: 0,
  },
};

/** Headline "from" price copy per purchasable tier — the effective monthly rate
 *  (its quarterly cycle for entry — yearly is cheaper still — its monthly for
 *  the rest). The honest
 *  per-interval breakdown ({@link tierIntervalPricing}) sits beside it on the
 *  card so the "$1/mo" entry headline can't read as a monthly cycle that doesn't
 *  exist. The ACTUAL amounts live on the Stripe Prices — keep dashboard + copy
 *  in step. Entry has no monthly (Stripe's $0.30 flat fee eats a $1 charge) — it
 *  bills quarterly/annually. */
/** The headline monthly price per purchasable tier, in whole USD — the NUMERIC
 *  source `account-api` reads for `price_monthly_usd`, rather than regex-stripping
 *  TIER_PRICE_LABEL (a future non-integer like "$2.50/mo" would corrupt to 250).
 *  Keep in sync with TIER_PRICE_LABEL. */
export const TIER_PRICE_MONTHLY_USD: Record<PaidTier, number> = {
  entry: 1,
  standard: 3,
  plus: 5,
  power: 10,
};

export const TIER_PRICE_LABEL: Record<PaidTier, string> = {
  entry: "$1/mo",
  standard: "$3/mo",
  plus: "$5/mo",
  power: "$10/mo",
};

/**
 * The billed amount per cycle, per tier — the number Stripe actually charges for
 * monthly / quarterly / yearly. These MIRROR the Stripe Prices: each
 * `STRIPE_PRICE_<TIER>_<INTERVAL>` id in `workers/identity/wrangler.toml` carries
 * its dollar amount in a trailing comment, and this table must stay in step when
 * a Price changes (the id itself is opaque, so the amount can only live here in
 * code). `monthly: null` = no such cycle (entry — Stripe's flat fee eats a $1
 * monthly charge, so entry bills quarterly/yearly only). Source of truth for the
 * honest per-interval copy that answers "how do the intervals differ?" (#98).
 */
const TIER_INTERVAL_AMOUNTS: Record<
  PaidTier,
  { monthly: string | null; quarterly: string; yearly: string }
> = {
  entry: { monthly: null, quarterly: "$3", yearly: "$10" },
  standard: { monthly: "$3", quarterly: "$7", yearly: "$25" },
  plus: { monthly: "$5", quarterly: "$12", yearly: "$40" },
  power: { monthly: "$10", quarterly: "$25", yearly: "$80" },
};

/**
 * The per-interval price breakdown for a tier's card — e.g.
 * "$3/mo · $7 / 3 mo · $25/yr" (standard), or "$3 / 3 mo · $10/yr" (entry, which
 * has no monthly cycle). Shows the real billed amounts so a reader can see how
 * the intervals differ (and that the yearly cycle costs less per month) without
 * doing the arithmetic. Amounts from {@link TIER_INTERVAL_AMOUNTS}.
 */
export function tierIntervalPricing(tier: PaidTier): string {
  const a = TIER_INTERVAL_AMOUNTS[tier];
  const parts: string[] = [];
  if (a.monthly) parts.push(`${a.monthly}/mo`);
  parts.push(`${a.quarterly} / 3 mo`);
  parts.push(`${a.yearly}/yr`);
  return parts.join(" · ");
}

/** One billing cycle's availability + billed amount for a tier's card — the
 *  per-interval shape both the account descriptor (account-descriptor.ts,
 *  `GET /.well-known/parachute-account`) and `cheapestInterval` below read.
 *  `price` is the WHOLE-DOLLAR amount actually billed for that CYCLE (not a
 *  monthly-equivalent rate — entry's quarterly reads `price: 3`, the $3 charged
 *  once a quarter, not $1); `label` is a short display string ("$3/quarter").
 *  Both are present only when `available`. */
export interface TierIntervalAvailability {
  available: boolean;
  price?: number;
  label?: string;
}

const INTERVAL_SUFFIX = { monthly: "mo", quarterly: "quarter", yearly: "yr" } as const;

function intervalAvailability(amount: string | null, suffix: string): TierIntervalAvailability {
  if (!amount) return { available: false };
  return { available: true, price: Number.parseInt(amount.replace(/[^0-9]/g, ""), 10), label: `${amount}/${suffix}` };
}

/**
 * Availability + numeric price + a short label for each of a tier's three
 * billing cycles (F1/F5 — the per-interval data the app needs to render an
 * interval selector showing only the cycles a tier actually has). Derived from
 * {@link TIER_INTERVAL_AMOUNTS}, the SAME table {@link tierIntervalPricing}
 * renders as prose — one source of truth for both. Entry's `monthly` reads
 * `{available:false}` (no such Price; Stripe's flat fee eats a $1 monthly
 * charge, so entry bills quarterly/yearly only).
 */
export function tierIntervals(tier: PaidTier): Record<"monthly" | "quarterly" | "yearly", TierIntervalAvailability> {
  const a = TIER_INTERVAL_AMOUNTS[tier];
  return {
    monthly: intervalAvailability(a.monthly, INTERVAL_SUFFIX.monthly),
    quarterly: intervalAvailability(a.quarterly, INTERVAL_SUFFIX.quarterly),
    yearly: intervalAvailability(a.yearly, INTERVAL_SUFFIX.yearly),
  };
}

/**
 * The cheapest billing cycle a tier actually sells, monthly→quarterly→yearly
 * order — checkout's default when a caller omits `interval` (billing.ts's
 * `handleCheckoutPost` + `handleAccountBillingCheckoutPost`): a bare
 * `{tier:"entry"}` now resolves to "quarterly" (entry's actual cheapest cycle)
 * instead of the flat "monthly" every tier used to default to, which 400'd for
 * entry (no such Price — F1). Relies on the same coupling billing-config.ts's
 * ANCHOR Prices already assume: each tier's cheapest cycle here is always one
 * of the four guaranteed-configured anchors, so this never picks an interval
 * whose Price might be absent from a given deployment.
 */
export function cheapestInterval(tier: PaidTier): "monthly" | "quarterly" | "yearly" {
  const intervals = tierIntervals(tier);
  if (intervals.monthly.available) return "monthly";
  if (intervals.quarterly.available) return "quarterly";
  return "yearly";
}

export function isPlanId(raw: string): raw is PlanId {
  return (
    raw === "entry" ||
    raw === "standard" ||
    raw === "plus" ||
    raw === "power" ||
    raw === "trial" ||
    raw === "expired"
  );
}

/** A purchasable tier (entry|standard|plus|power) — NOT trial/expired. */
export function isPaidTier(plan: PlanId): plan is PaidTier {
  return plan === "entry" || plan === "standard" || plan === "plus" || plan === "power";
}

/**
 * The plans an operator may COMP a user to via the admin lever: the paid tiers
 * plus the expired floor. `trial` is deliberately EXCLUDED — the comp lever
 * clears pending_plan + plan_downgrade_at (admin.ts), so a comped 'trial' would
 * be an eternal clockless trial: it never converts and never expires. To grant
 * the full trial experience, comp to `plus` (trial mirrors plus's entitlements);
 * to floor a user, comp to `expired`.
 */
export function isCompPlan(plan: PlanId): boolean {
  return isPaidTier(plan) || plan === "expired";
}

/**
 * Whether the plan grants live entitlements (writes, its caps, its voice).
 * trial = yes (full paid experience); expired = no (writes frozen); every paid
 * tier = yes. The replacement for the OLD isPaidPlan on the "does this plan
 * have room / can it write" axis.
 */
export function isEntitled(plan: PlanId): boolean {
  return plan !== "expired";
}

/**
 * Whether this account may START a checkout / redeem a promo — the OTHER half
 * of the old isPaidPlan split. A trial or expired account qualifies; a paid tier
 * changes plans through the Customer Portal instead.
 *
 * WHY plan-only (NOT gated on stripe_subscription_id): a trial/expired account
 * NEVER has a LIVE subscription — checkout.session.completed sets the paid plan
 * AND the subscription id atomically, so if the plan is still trial/expired the
 * id is null too. The ONE non-null case is a CHURNED subscriber: subscription
 * .deleted → the sweep flips them to the expired floor but leaves the STALE id
 * (nothing clears it — the #73 lesson). Those users MUST stay able to
 * re-subscribe / redeem, so gating on `!stripeSubscriptionId` here would
 * re-introduce the #73 lockout. The genuine double-bill belt (a webhook-in-
 * flight race) lives in billing.ts as a Stripe active-subscription list.
 */
export function canStartCheckout(plan: PlanId): boolean {
  return plan === "trial" || plan === "expired";
}

/**
 * An EXISTING paying subscriber: a paid tier AND a recorded Stripe
 * subscription (the admin-growth definition — the plan half matters because a
 * churned row keeps its stale subscription id on the floor). In open beta these
 * are the only accounts that keep a billing door (the Stripe portal), so nobody
 * is ever stuck paying for something they can't see or cancel.
 */
export function isExistingSubscriber(plan: PlanId, stripeSubscriptionId: string | null): boolean {
  return isPaidTier(plan) && stripeSubscriptionId !== null;
}

/** The two-meter storage caps a plan pushes into a vault DO. */
export interface PlanCaps {
  notes_bytes: number;
  attachment_bytes: number;
}

/** The full per-vault entitlement the Identity Worker pushes (vault-call.ts):
 *  two-meter caps + the voice entitlement + the frozen flag. `frozen` is the
 *  expired floor — the DO returns 402 plan_required on writes when it's true. */
export interface VaultEntitlement {
  caps: PlanCaps;
  transcription: { enabled: boolean; minutes_limit: number };
  frozen: boolean;
}

/**
 * The plan whose SPEC drives a user's live entitlements — "try any plan free
 * for three months": a TRIAL user's entitlement mirrors the tier they CHOSE
 * (`pending_plan` when it names a purchasable tier — an Entry trialist
 * experiences Entry (no attachments: an honest preview, no data-loss trap at
 * conversion), a Power trialist experiences Power). When no tier is chosen —
 * signup stamps pending_plan='expired', the end-of-trial floor, which is NOT a
 * chosen tier — the trial keeps its plus-mirroring spec (PLAN_SPECS.trial).
 * Every non-trial plan is its own spec. Callers: applyPlanToVaults
 * (vault-call.ts) + the console's vault-creation cap pushes.
 */
export function entitlementPlanFor(plan: PlanId, pendingPlan: PlanId | null, mode: BillingMode): PlanId {
  const live = livePlan(plan, mode);
  if (mode !== "paid") {
    // Open beta / billing off: everyone on a trial row gets the trial (Plus-level)
    // limits — an Entry/Standard pick made during the old trial must not leave
    // someone notes-only with no picker to change it. The one exception keeps
    // a person from shrinking: whoever was trying Power keeps Power.
    if (live === "trial" && plan === "trial" && pendingPlan === "power") return "power";
    return live;
  }
  if (live === "trial" && pendingPlan !== null && isPaidTier(pendingPlan)) return pendingPlan;
  return live;
}

/**
 * Where a PAYING subscriber lands when their subscription ends during the open
 * beta (T-318 night, "stop charging existing subscribers"): the beta's plan id
 * (`trial`, clockless), with the Power marker kept for a Power subscriber so
 * nobody shrinks (entitlementPlanFor honours `trial` + pending `power` in open
 * beta). Every other tier is at or below the beta's Plus-level limits, so the
 * beta is the same or more for them. Returns the `pending_plan` to store.
 */
export function openBetaLandingPending(plan: PlanId, pendingPlan: PlanId | null): PlanId | null {
  return plan === "power" || (plan === "trial" && pendingPlan === "power") ? "power" : null;
}

/**
 * The plan whose `vault_count` gates creating a NEW vault. Paid mode keeps the
 * stored plan's own count (a trialist's tier pick never changed it). In open
 * beta it follows the entitlement, so a former Power subscriber (or a lifted
 * Power trialist) keeps Power's ten, matching the caps their vaults get.
 */
export function vaultLimitPlan(plan: PlanId, pendingPlan: PlanId | null, mode: BillingMode): PlanId {
  return mode !== "paid" ? entitlementPlanFor(plan, pendingPlan, mode) : livePlan(plan, mode);
}

/** What {@link vaultLimitFor} reads off an account (a `User` fits). */
export interface VaultLimitHolder {
  plan: PlanId;
  pendingPlan: PlanId | null;
  /** The operator's limit (migration 0033); null = the plan's count. */
  vaultLimitOverride: number | null;
}

/**
 * The operator's limit when it applies, else null. It applies whenever it is set, except on the ended plan in paid
 * mode: that account's writes are frozen, so it gets no new vaults whatever the override says (open beta lifts the
 * ended plan to the beta, and the override applies there as everywhere else).
 */
export function activeVaultLimitOverride(user: VaultLimitHolder, mode: BillingMode): number | null {
  if (user.vaultLimitOverride === null) return null;
  return livePlan(user.plan, mode) === "expired" ? null : user.vaultLimitOverride;
}

/**
 * How many vaults an account may own before a NEW one is refused — the one number every door that makes a vault
 * compares against (`owned >= limit` refuses; existing vaults are never touched), and the number the console, the
 * account summary and the refusals show. The operator's override (T-505) when it applies, else the plan's count, which
 * in open beta is never below the beta's own ceiling (T-629).
 */
export function vaultLimitFor(user: VaultLimitHolder, mode: BillingMode, door: Door = "cloud"): number {
  const override = activeVaultLimitOverride(user, mode);
  if (override !== null) return override;
  const planCount = PLAN_SPECS[vaultLimitPlan(user.plan, user.pendingPlan, mode)].vault_count;
  // T-629: while Cloud's beta pauses plan changes (billing-config.ts), a plan bought before it (Entry 1, Standard 3)
  // can't be upgraded, so it never holds anyone below the beta's own ceiling. Power keeps its ten. A personal door runs
  // with billing "off" (oauth-shared.ts billingModeOf); its OWNER_PLAN is the owner's own choice of count, kept.
  return mode === "open_beta" && door === "cloud" ? Math.max(planCount, OPEN_BETA_VAULT_COUNT) : planCount;
}

/**
 * Which door this is, for the vault limit: Parachute Cloud, or a personal (single-owner) door (`OWNER_PUBKEY` set,
 * oauth-shared.ts doorOf), whose owner's plan is fixed by its operator.
 */
export type Door = "cloud" | "personal";

/** The vault ceiling of the open beta: the beta plan's (`trial`'s) count, which every account gets at least. */
export const OPEN_BETA_VAULT_COUNT = PLAN_SPECS.trial.vault_count;

/**
 * True when Cloud's open beta lifted this account's vault limit above its own plan's count (T-629: a pre-beta Entry or
 * Standard plan). Never for an operator's limit, which is the account's own. The words then say whose the count is.
 */
export function liftedByBeta(user: VaultLimitHolder, mode: BillingMode, door: Door = "cloud"): boolean {
  if (mode !== "open_beta" || door !== "cloud" || activeVaultLimitOverride(user, mode) !== null) return false;
  return PLAN_SPECS[vaultLimitPlan(user.plan, user.pendingPlan, mode)].vault_count < OPEN_BETA_VAULT_COUNT;
}

/** The entitlement pushed to every vault DO for a plan (vault-call.ts). */
export function planEntitlement(plan: PlanId): VaultEntitlement {
  const spec = PLAN_SPECS[plan];
  return {
    caps: { notes_bytes: spec.notes_bytes, attachment_bytes: spec.attachment_bytes },
    transcription: { enabled: spec.voice_enabled, minutes_limit: spec.transcribe_minutes },
    // Only the expired floor freezes writes; everything else (trial + paid) writes.
    frozen: plan === "expired",
  };
}

/** The voice entitlement pushed to a vault DO for a plan — `{ enabled,
 *  minutes_limit }`, the shape the DO's internal-config seam validates. */
export function transcriptionEntitlement(plan: PlanId): { enabled: boolean; minutes_limit: number } {
  const spec = PLAN_SPECS[plan];
  return { enabled: spec.voice_enabled, minutes_limit: spec.transcribe_minutes };
}

/** notes + attachment budget summed — the legacy single `cap_bytes` view, kept
 *  for the admin vaults table + the vault landing's back-compat `cap_bytes`. */
export function planTotalBytes(plan: PlanId): number {
  const spec = PLAN_SPECS[plan];
  return spec.notes_bytes + spec.attachment_bytes;
}

/**
 * Coerce a stored plan value to a known PlanId. Unknown/garbage values (a
 * legacy 'free'/'parachute'/'voice' row not yet migrated, a future plan id read
 * by old code, a hand-edited row) degrade to 'expired' — the NEW floor and the
 * safe direction: never grant entitlements the code doesn't know, and writes
 * stay frozen until a real plan is resolved.
 */
export function coercePlanId(raw: string | null | undefined): PlanId {
  return raw && isPlanId(raw) ? raw : "expired";
}

/**
 * Human byte copy for plan sizes. Whole-GiB values render as GiB, everything
 * else as whole MiB rendered "MB" (the everyday label). Plan sizes are always
 * defined on these boundaries.
 */
export function formatPlanBytes(n: number): string {
  // Whole GiB → "8 GiB"; a fractional GiB (a two-meter SUM like 500 MB notes +
  // 8 GiB attach = 8.5 GiB) → one decimal, never "8692 MB"; sub-GiB → whole MB.
  if (n >= GiB) return n % GiB === 0 ? `${n / GiB} GiB` : `${(n / GiB).toFixed(1)} GiB`;
  return `${Math.round(n / MiB)} MB`;
}

/**
 * Human copy for LIVE usage numbers (vault_usage rollup rows): one decimal, MB
 * below a GiB, GB from there ("2.3 MB", "1.2 GB"). Binary units under the
 * everyday labels — the same convention as {@link formatPlanBytes}.
 */
export function formatUsageBytes(n: number): string {
  if (n >= GiB) return `${(n / GiB).toFixed(1)} GB`;
  return `${(n / MiB).toFixed(1)} MB`;
}

/** The console plan line — entitlement-descriptive. trial/expired read
 *  distinctly; paid tiers read "<Label> plan — N vaults, NOTES + ATTACH". */
export function planLine(plan: PlanId, mode: BillingMode, vaultLimit: number | null = null, betaLifted = false): string {
  plan = livePlan(plan, mode);
  const spec = PLAN_SPECS[plan];
  if (plan === "expired") {
    return "Trial ended — your notes are safe to read and export; pick a plan to write again";
  }
  // `vaultLimit`: the account's own limit (vaultLimitFor: an operator's, or the beta's ceiling); else the plan's.
  const count = vaultLimit ?? spec.vault_count;
  // `betaLifted` (liftedByBeta): the count is the beta's, not the plan's, and goes back to the plan's after it (T-629)
  const vaults = `${count} vault${count === 1 ? "" : "s"}${betaLifted ? " during the open beta" : ""}`;
  // "per vault" (T-476): each vault gets the plan's caps whole and its own Durable Object enforces them against its
  // own usage (vault-call.ts applyPlanToVaults pushes the same caps to every vault). Nothing totals them across an
  // account; the words said "across your vaults" until T-476 and were wrong.
  const attach = spec.attachment_bytes > 0 ? ` + ${formatPlanBytes(spec.attachment_bytes)} attachments per vault` : " per vault (notes only)";
  const body = `${vaults}, ${formatPlanBytes(spec.notes_bytes)} notes${attach}`;
  if (plan === "trial") {
    if (mode === "open_beta") return `${OPEN_BETA_LABEL} — ${body}. ${OPEN_BETA_SHORT}`;
    if (mode === "off") return `Personal — ${body}`;
    return `Free trial — ${body}`;
  }
  return `${spec.label} plan — ${body}`;
}

/**
 * One vault card's storage line: TWO meters, each against its OWN plan budget
 * (#107). Reads "This vault: notes 0.1 MB of 500 MB · attachments 0.1 MB of
 * 8 GiB".
 *
 * WHY NOT a single "Using X of Y": the two budgets are separate caps the vault
 * DO enforces separately (PlanCaps), so a sum hides which one is full.
 *
 * PER VAULT (T-476): the denominators are this vault's own caps. Every vault
 * gets the plan's caps whole and enforces them against its own usage; nothing
 * totals them across the account. Until T-476 this line ended "pooled across
 * your vaults", which the code never did.
 *
 * `attachment_bytes: 0` (the Entry notes-only tier) renders "attachments not
 * included" — never a meter over a zero budget.
 */
export function vaultUsageLine(plan: PlanId, notesUsedBytes: number, attachmentUsedBytes: number): string {
  const spec = PLAN_SPECS[plan];
  const notes = `notes ${formatUsageBytes(notesUsedBytes)} of ${formatPlanBytes(spec.notes_bytes)}`;
  const attach =
    spec.attachment_bytes > 0
      ? `attachments ${formatUsageBytes(attachmentUsedBytes)} of ${formatPlanBytes(spec.attachment_bytes)}`
      : "attachments not included";
  return `This vault: ${notes} · ${attach}`;
}

/**
 * The console teaser shown while billing is UNCONFIGURED (the NEITHER state —
 * no Stripe keys, no mock). Honest: paid plans are arriving, and the launch
 * promo box ("Have a code?") sits directly below.
 */
export function upgradeTeaser(): string {
  return "Paid plans from $1/mo — pick a plan to keep writing after your trial. Have a code? Redeem it below.";
}

/** One tier's key caps as a short "5 vaults, each with 500 MB notes · 8 GiB
 *  attachments · 300 voice min/mo" line — the plan card body + the pick-a-plan
 *  confirmation both read it. The caps after the count are each vault's own. */
export function tierCapSummary(tier: PaidTier): string {
  const spec = PLAN_SPECS[tier];
  const vaults = `${spec.vault_count} vault${spec.vault_count === 1 ? "" : "s"}`;
  const attach = spec.attachment_bytes > 0 ? `${formatPlanBytes(spec.attachment_bytes)} attachments` : "notes only";
  const voice = spec.voice_enabled ? `${spec.transcribe_minutes} voice min/mo` : "no voice";
  // Per vault (T-476): every vault gets these caps whole and enforces its own (vault-call.ts applyPlanToVaults).
  return `${vaults}, each with ${formatPlanBytes(spec.notes_bytes)} notes · ${attach} · ${voice}`;
}

/**
 * The confirmation copy after a TRIAL user picks/changes their tier with no
 * Stripe (POST /console/plan) — the trial now mirrors this tier's caps for the
 * rest of the trial (the clock is unchanged; the expiry sweep still floors).
 */
export function trialTierChosenMessage(tier: PaidTier): string {
  return `You're now trying ${PLAN_SPECS[tier].label} — ${tierCapSummary(tier)} — for the rest of your trial.`;
}

/**
 * The trial-tier BANNER on the plan line: which tier the trial currently mirrors
 * (entitlementPlanFor, mapped back to a label) + days left. `isDefault` = the
 * signup default (pending='expired'/null → mirrors Plus, an honest "you haven't
 * picked yet"), rendered distinctly from an explicit choice.
 */
export function trialBannerLine(tierLabel: string, isDefault: boolean, daysLeft: number | null): string {
  const days =
    daysLeft === null ? "" : ` — ${daysLeft} day${daysLeft === 1 ? "" : "s"} left`;
  if (isDefault) {
    return `Free trial — trying ${tierLabel} (default)${days}. Pick the plan that fits.`;
  }
  return `You're trying ${tierLabel} free${days}.`;
}

/**
 * The friendly refusal when a restore would need a vault slot the plan doesn't
 * have (restore always creates a NEW vault — it never overwrites).
 */
export function restoreAtCapMessage(
  plan: PlanId,
  mode: BillingMode,
  pendingPlan: PlanId | null = null,
  vaultLimitOverride: number | null = null,
  door: Door = "cloud",
): string {
  const holder = { plan, pendingPlan, vaultLimitOverride };
  const limit = vaultLimitFor(holder, mode, door);
  // Billing off (a personal door): the same words as Cloud's, without anybody to write to (T-1137).
  if (mode === "off") return `Restoring creates a new vault, and ${offLimitHolder(holder, mode)} is at its ${limit}-vault limit. Free up a slot first.`;
  if (activeVaultLimitOverride(holder, mode) !== null) {
    return `Restoring creates a new vault, and your account is at its ${limit}-vault limit. Free up a slot first, or write hello@parachute.computer.`;
  }
  plan = livePlan(plan, mode);
  const spec = { ...PLAN_SPECS[plan], vault_count: limit };
  if ((mode === "open_beta" && plan === "trial") || liftedByBeta(holder, mode, door)) {
    return `Restoring creates a new vault, and your account is at its ${spec.vault_count}-vault limit for the open beta. Free up a slot first, or write hello@parachute.computer.`;
  }
  return `Restoring creates a new vault, and your ${spec.label} plan is at its ${spec.vault_count}-vault limit. Free up a slot first, or write hello@parachute.computer.`;
}

/** Whose limit it is, with billing off: the plan's when the owner lives on a paid tier, else the account's. */
function offLimitHolder(holder: { plan: PlanId; pendingPlan: PlanId | null; vaultLimitOverride: number | null }, mode: BillingMode): string {
  const live = livePlan(holder.plan, mode);
  return activeVaultLimitOverride(holder, mode) === null && isPaidTier(live) ? `your ${PLAN_SPECS[live].label} plan` : "your account";
}

/**
 * The friendly at-cap message for vault creation. Existing users OVER a cap
 * (grandfathered) see the same message: they keep everything they have — the
 * cap only refuses NEW creation until they're under it.
 */
export function vaultCapMessage(
  plan: PlanId,
  mode: BillingMode,
  pendingPlan: PlanId | null = null,
  vaultLimitOverride: number | null = null,
  door: Door = "cloud",
): string {
  const holder = { plan, pendingPlan, vaultLimitOverride };
  const limit = vaultLimitFor(holder, mode, door);
  // Billing off (a personal door): the same words as Cloud's, without anybody to write to (T-1137).
  if (mode === "off") {
    const whose = offLimitHolder(holder, mode);
    return `Y${whose.slice(1)} includes ${limit} vault${limit === 1 ? "" : "s"} — that's the current ceiling.`;
  }
  if (activeVaultLimitOverride(holder, mode) !== null) {
    // The operator set this account's limit (T-505): it is the account's, not the plan's.
    return `Your account includes ${limit} vault${limit === 1 ? "" : "s"} — that's the current ceiling. Need more? Write hello@parachute.computer.`;
  }
  plan = livePlan(plan, mode);
  const spec = { ...PLAN_SPECS[plan], vault_count: limit };
  if ((mode === "open_beta" && plan === "trial") || liftedByBeta(holder, mode, door)) {
    const n = `${spec.vault_count} vault${spec.vault_count === 1 ? "" : "s"}`;
    return `During the open beta your account includes ${n} — that's the current ceiling. Need more? Write hello@parachute.computer.`;
  }
  if (plan === "expired") {
    return "Your trial has ended — pick a plan to create vaults again. Your existing notes stay readable and exportable anytime.";
  }
  const vaults = `${spec.vault_count} vault${spec.vault_count === 1 ? "" : "s"}`;
  if (plan === "trial") {
    return `Your trial includes ${vaults} — that's the current ceiling. Pick a plan for more room.`;
  }
  return `Your ${spec.label} plan includes ${vaults} — that's the current ceiling. Need more? Write hello@parachute.computer.`;
}
