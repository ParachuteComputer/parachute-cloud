/**
 * `GET /.well-known/parachute-account` — the cloud door's self-description (C4,
 * Parachute App campaign #116). Public, wildcard-CORS, no auth. A native app
 * fetches this to learn where to sign up, where the account API lives, which
 * first-party client to use, what the door can do, and its plan ladder — WITHOUT
 * hardcoding any of it. The shared shape + conformance helper live in
 * `@openparachute/door-contract` (`ParachuteAccountDescriptor` /
 * `checkAccountDescriptor`); the self-host hub serves its own twin (advertising
 * `/account/setup`, hub#748) in a follow-up.
 */
import type { AccountCapabilities, AccountPlanSummary, ParachuteAccountDescriptor } from "@openparachute/door-contract";
import { type OAuthDeps, billingModeOf, frontDoorOrigin, jsonResponse, vaultAdvertisedUrl } from "./oauth-shared.ts";
import {
  type BillingMode,
  OPEN_BETA_LONG,
  OPEN_BETA_SHORT,
  PAID_TIERS,
  PLAN_SPECS,
  TIER_PRICE_MONTHLY_USD,
  type TierIntervalAvailability,
  tierIntervals,
} from "./plans.ts";

/**
 * The reserved first-party client id a native app uses against the cloud door.
 * C5 seeds the pre-approved, pinned-redirect client under this id; the descriptor
 * advertises it here so the app never hardcodes.
 */
export const APP_CLIENT_ID = "parachute-app";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
};

/**
 * The additive per-interval extension the descriptor publishes on top of the
 * shared `AccountPlanSummary` shape (door-contract) — F1/F5: cloud already has
 * this truth (`plans.ts` `TIER_INTERVAL_AMOUNTS`, via `tierIntervals`), it just
 * needed publishing so the app can render an interval selector (monthly/
 * quarterly/yearly) showing only the cycles a tier actually has, instead of
 * assuming every tier bills monthly (entry doesn't — Stripe's flat fee eats a
 * $1 monthly charge). `price_month` (the door-contract field) is UNCHANGED —
 * kept for back-compat so any existing reader of the old shape still works;
 * `intervals` is new and purely additive. A door-contract consumer that only
 * knows `AccountPlanSummary` sees exactly the fields it expects; one that
 * knows this shape gets the extra data too.
 */
export interface AccountPlanSummaryWithIntervals extends AccountPlanSummary {
  /** Per-cycle availability/price/label, keyed by the three billing cycles —
   *  {@link TierIntervalAvailability} for each. entry.monthly reads
   *  `{available:false}` (no monthly Price exists for entry). */
  intervals: {
    monthly: TierIntervalAvailability;
    quarterly: TierIntervalAvailability;
    yearly: TierIntervalAvailability;
  };
}

/**
 * The plan ladder the descriptor advertises — `id`/`name`/`vaults` straight
 * from `PLAN_SPECS`, `price_month` from the numeric `TIER_PRICE_MONTHLY_USD`
 * source (not a regex-parse of the `TIER_PRICE_LABEL` display string — the
 * plans.ts note: a future non-integer label like "$2.50/mo" would otherwise
 * corrupt to 250), and the new `intervals` breakdown from `tierIntervals` —
 * all three read the SAME `plans.ts` source of pricing truth.
 */
function planLadder(): AccountPlanSummaryWithIntervals[] {
  return PAID_TIERS.map((tier) => ({
    id: PLAN_SPECS[tier].id,
    name: PLAN_SPECS[tier].label,
    vaults: PLAN_SPECS[tier].vault_count,
    price_month: TIER_PRICE_MONTHLY_USD[tier],
    intervals: tierIntervals(tier),
  }));
}

/**
 * The cloud-only money fields (T-318), additive over the shared door contract
 * (`checkAccountDescriptor` ignores unknown keys; a hub serves none of them):
 *   - `billing_mode` — the money switch, so the front door can tell the open
 *     beta from a priced door without guessing from `plans`;
 *   - `money_line` / `money_story` — the short + long money story, so the copy
 *     travels with the door instead of being hardcoded in the app.
 * In open beta `plans` is EMPTY: there is nothing to buy, and an app that
 * derives "Plans from $X" from the ladder must find no prices to quote.
 */
interface CloudMoneyFields {
  billing_mode: BillingMode;
  /** The one address carries the several-vaults brief (T-476); the app offers it on Cloud only when this is set. */
  account_mcp_brief?: number;
  money_line?: string;
  money_story?: string;
}

/**
 * The cloud's capabilities: the shared door-contract set plus `connections`
 * (T-318) — `GET /account/vaults/<name>/connections` lists the apps connected
 * to a vault and `DELETE …/connections/<client_id>` disconnects one
 * (oauth-connections.ts). Additive, like `AccountPlanSummaryWithIntervals`: a
 * reader that only knows `AccountCapabilities` sees exactly its fields. The
 * key belongs upstream in door-contract eventually; until then the app reads
 * it as an optional extra.
 */
export interface CloudAccountCapabilities extends AccountCapabilities {
  connections: boolean;
  /** The whole-account door (`POST /account/delete` + `/account/undo-delete`). */
  account_delete: boolean;
  /**
   * A published record has a public page at `<vault url>/view/<idOrPath>` (T-476, vault worker view.ts), as on a box.
   * The app gives a published record's link only where this is true; an older Cloud door has no such page.
   */
  published_view: boolean;
}

export function accountDescriptor(deps: OAuthDeps): Response {
  const iss = deps.issuer;
  const mode = billingModeOf(deps);
  const capabilities: CloudAccountCapabilities = {
    vault_create: true,
    vault_rename: false,
    vault_delete: true,
    account_delete: true,
    connections: true,
    published_view: true,
  };
  const body: ParachuteAccountDescriptor & CloudMoneyFields = {
    issuer: iss,
    door: "cloud",
    account_endpoint: `${iss}/account`,
    // `/login` is the ceremony page that carries magic-link + password + `next`
    // support; the app never hops there for magic_link (it posts /auth/magic
    // in-app), but the field must be honest for any client that does.
    auth: { methods: ["magic_link"], signin_path: "/login" },
    signup_path: "/signup",
    // `app_client_id` is deliberately NOT advertised here (hub-parity P3,
    // Q-approved C4-C5 §7.6): the hosted flow never OAuths its home door. The
    // APP_CLIENT_ID constant stays exported below — the C5 seeded client and
    // any cross-origin native flow still use it; only the advertisement goes.
    // Cloud v1: create yes; rename NO (the vault name is the immutable global
    // slug / DO address / URL); delete YES since cloud#226 — `DELETE
    // /account/vaults/<name>` is a real teardown (since T-700 F3 after a 24-hour
    // undo window: 202 `{undo_until}`, then the hourly purge's vault-worker
    // destroy and identity-side D1 sweep), so the door advertises the capability
    // it actually has. A client that reads this flag is what turns the endpoint
    // into a user-facing affordance; leaving it false would ship the route dark.
    // `account_delete` (T-318): the WHOLE-ACCOUNT door (cloud#226 A-3,
    // `POST /account/delete` + `/account/undo-delete`) is advertised as an
    // ADDITIVE cloud extension of the shared `AccountCapabilities` (the same
    // pattern as `AccountPlanSummaryWithIntervals` below): a door-contract
    // consumer that only knows the shared keys sees exactly what it expects,
    // and the app turns this bit into its Delete-account section. Folding the
    // key into the shared contract upstream (parachute-hub door-contract) is a
    // follow-up; the self-host hub simply never sends it, so its app shows no
    // such section.
    capabilities,
    // The account-level MCP endpoint (Wave A PR3) — one connection across the
    // account's vaults (list-vaults / create-vault / query-records, a vault's other tools and
    // docs (T-573), plus the record writes and manage-types for a connection that can write somewhere). Advertised at
    // the FRONT DOOR origin (`my.` in prod, self-referential in staging), where
    // the endpoint actually lands, NOT `iss` (which stays `cloud.` through Phase
    // 4). Its RFC 9728 PRM sits at `<frontDoor>/.well-known/oauth-protected-
    // resource/account/mcp`. Since T-573 the same door also answers at `<frontDoor>/mcp` (the default address people
    // are given); this field stays on the alias until the vault worker's my./mcp zone routes are gone in production,
    // because until then my./mcp is still the vault worker's and refuses an account token.
    account_mcp_endpoint: `${frontDoorOrigin(deps)}/account/mcp`,
    // T-476 several vaults: this door's one address tells an AI which vault is the person's main one, which are
    // shared and what each is for, and carries the record tools. The Parachute app offers "All your vaults" on Cloud
    // only when it reads this (an older Cloud gave a line about the tools and nothing else).
    account_mcp_brief: 1,
    plans: mode === "paid" ? planLadder() : [],
    billing_mode: mode,
    ...(mode === "open_beta" ? { money_line: OPEN_BETA_SHORT, money_story: OPEN_BETA_LONG } : {}),
    // A `{name}`-placeholder template the app substitutes to preview a vault's
    // address pre-creation. Derived from the SAME vaultAdvertisedUrl the real
    // console/account URLs come from (the PUBLIC origin — `my.` in prod, path
    // form in staging, subdomain otherwise), so the two never disagree —
    // `{name}` isn't URL-encoded there, so it survives as a placeholder.
    vault_url_template: vaultAdvertisedUrl("{name}", deps),
  };
  return jsonResponse(body, 200, CORS);
}
