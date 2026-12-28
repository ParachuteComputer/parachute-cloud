/**
 * The `/account/*` vault-lifecycle REST surface (C3, Parachute App campaign
 * #116) — the HOSTED door's twin of the self-host hub's H2. Bearer-gated by the
 * account credential C2 mints (`POST /account/token`) and C1 validates
 * (account-auth.ts): every route pulls an `Authorization: Bearer <account
 * token>`, runs it through {@link validateAccountToken}, and gates on
 * {@link hasAccountScope} — `read` for the GETs, `admin` for the mutations. The
 * account id is taken from the TOKEN, never a request body: user A's token can
 * only ever list, create under, mint for, or delete user A's vaults. Tenant
 * safety is THE property this surface must hold.
 *
 * WRAP, DON'T REIMPLEMENT. These handlers drive the SAME machinery the
 * cookie-authed console already runs, only the outer auth boundary differs
 * (Bearer account token here vs session cookie + CSRF + same-origin there):
 *   - create → `createVault` + the account's vault limit (vaultLimitFor /
 *     countVaultsForOwner, IDENTICAL to handleCreateVaultPost) + `pushVaultCap`;
 *   - list   → `listVaultsForOwner` + the daily rollup's `vault_usage` rows;
 *   - mint   → the `vault-call.ts` first-party mint seam's `signAccessToken`,
 *     ownership-gated (`userOwnsVault`), scope-validated to this one vault.
 *   - delete → a 24-hour undo window (vault-delete.ts, T-700 F3); the hourly
 *     purge then makes the same first-party destroy call, followed by the
 *     explicit identity-side D1 sweep (the vault worker is always first).
 *
 * THE TENANT-FACING VAULT TOKEN'S client_id — a deliberate divergence from the
 * plan's literal `client_id="parachute-console"`, and it is security-load-
 * bearing. The vault tokens this surface mints carry `client_id="parachute-
 * account"` ({@link ACCOUNT_TOKEN_CLIENT_ID}), NOT the `"parachute-console"`
 * FIRST_PARTY_CLIENT_ID the vault worker's internal cap/snapshot/restore seam is
 * gated on (workers/vault/src/vault-do.ts `internalForbidden`). Stamping the
 * first-party id on a token handed to the browser — an ADMIN-scoped one from the
 * per-vault mint especially — would let a tenant drive the PLATFORM's internal
 * controls (push arbitrary caps, restore, snapshot). The distinct id keeps these
 * tokens exactly as powerful as a vault token the owner can already mint through
 * public OAuth, and no more; the internal seam stays first-party-only.
 *
 * The audience is pinned to `vault.<name>` and `vault_scope` to the one vault,
 * so a token minted for vault A can never be spent against vault B or the
 * account surface — belt-and-suspenders with the account-token's `aud="account"`
 * pin (account-auth.ts).
 */
import { isDoorGuest } from "./door-gate.ts";
import { RECENT_SIGN_IN_SECONDS, signedInRecently } from "./sessions.ts";
import { validateVaultScopes } from "@openparachute/door-contract";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import {
  type AccountVerb,
  hasAccountScope,
  validateAccountToken,
} from "./account-auth.ts";
import {
  type OAuthDeps,
  buildServicesCatalog,
  jsonResponse,
  vaultAdvertisedUrl,
  billingModeOf, doorOf,
} from "./oauth-shared.ts";
import {
  PLAN_SPECS,
  TIER_PRICE_MONTHLY_USD,
  entitlementPlanFor,
  livePlan,
  vaultLimitFor,
  OPEN_BETA_LONG,
  planLabel,
  isPaidTier,
  planEntitlement,
  planTotalBytes,
  vaultCapMessage,
} from "./plans.ts";
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken } from "./tokens.ts";
import {
  HandleAlreadySetError,
  HandleInvalidError,
  HandleTakenError,
  claimHandle,
  getOwnerHandle,
  handleIsAvailable,
  suggestHandleFromEmail,
  validateHandle,
} from "./handles.ts";
import { type User, getUserById, setDisplayName } from "./users.ts";
import { cleanName } from "./validation.ts";
import { callVaultDestroy, markVaultBare, pushVaultCap, readDestroyOutcome } from "./vault-call.ts";
import {
  VaultNameInvalidError,
  VaultNameTakenError,
  countVaultsForOwner,
  createVault,
  deleteVaultD1Rows,
  isActiveVault,
  listVaultsForOwner,
  userOwnsVault,
} from "./vaults.ts";
import { deletedVaultsOf, handleVaultDeleteRequest, handleVaultUndoDelete } from "./vault-delete.ts";
import type { EmailSender } from "./email.ts";
import { latestUsageForVaults } from "./usage.ts";
import { FORMAT_1_RESTORE_NOTE, isKnownSnapshot, listSnapshotsForVaults } from "./snapshots.ts";
import { restoreSnapshotCore } from "./console.ts";

/** TTL for the tenant-facing vault tokens this surface mints — the standard
 *  access-token lifetime. Stateless (no registry row, no refresh, like the
 *  vault-call.ts mints); the SDK re-mints via `POST /account/vaults/<name>/token`
 *  when it lapses. */
export const ACCOUNT_VAULT_TOKEN_TTL_SECONDS = ACCESS_TOKEN_TTL_SECONDS;

/**
 * OAuth-style auth-failure body (`{ error, error_description }`), matching
 * account-token.ts — used for the token/scope gates (401/403).
 */
function authError(status: number, error: string, description: string): Response {
  return jsonResponse({ error, error_description: description }, status, { "cache-control": "no-store" });
}

/**
 * REST/business-error body (`{ error, message }`), matching the vault-call
 * response shape — used for resource-level failures (invalid name, taken,
 * at-cap, not-owned, and teardown failures).
 */
function restError(status: number, error: string, message: string): Response {
  return jsonResponse({ error, message }, status, { "cache-control": "no-store" });
}

/** Pull the `Bearer <token>` value from the Authorization header, or null. */
export function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1]!.trim() : null;
}

/** Parse a JSON request body into an object, tolerant of an absent/malformed
 *  body. Exported for the sibling account-API billing doors (billing.ts). */
export async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await req.json()) as unknown;
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The Bearer gate every `/account/*` route runs first, in order:
 *   1. extract + validate the token (C1 — kid + iss + jti-revocation +
 *      `aud="account"` pin) → 401 on missing/invalid;
 *   2. resolve the account owner, and REFUSE A DELETED OR SUSPENDED OWNER —
 *      the read-time refusal chokepoint. C1's validator is stateless by
 *      design (SCOPE-d), so both are enforced HERE: the account bearer is the
 *      account-admin equivalent of a session, and the session path already
 *      refuses deleted/suspended owners read-time (findActiveSession).
 *      Applying the same chokepoint to the bearer means a moderation suspend
 *      (or a self-serve delete, migration 0023) severs the account surface
 *      immediately, not after the token's short TTL lapses. A deleted owner
 *      gets the SAME 401 `invalid_token` body as a missing row (no oracle,
 *      not even the distinguishable `account_suspended` a suspended owner
 *      gets); (this is stricter than the "OAuth tokens expire naturally" note
 *      on migration 0011, deliberately so — that note governs VAULT tokens
 *      spent at the vault RS, which has no user table to consult; the
 *      account surface runs at the issuer, which can and does check.)
 *   3. require `verb`-or-higher account authority → 403 on an underscoped token.
 *
 * Returns the account id AND the loaded owner (so callers needing the plan don't
 * re-read) on success, or a typed error Response. The account id is the ONLY
 * tenant key downstream — never a body/path field.
 *
 * Exported so sibling `/account/*` surfaces outside this file — the Bearer-
 * gated billing endpoints (billing.ts `handleAccountBillingPortalPost` /
 * `handleAccountBillingCheckoutPost`) — share the SAME auth gate rather than
 * re-deriving it. Every `/account/*` route must resolve auth through this one
 * function so the tenant-scoping property (bearer `sub` = the only account a
 * caller can act on) holds in exactly one place.
 */
export async function requireAccount(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
  verb: AccountVerb,
  /** `guest: true` only on the few routes a single-owner door's guest may use (door-gate.ts); default deny. */
  opts: { guest?: boolean } = {},
): Promise<{ ok: true; accountId: string; user: User; clientId: string | null; adminPubkey: string | null; authTime: number | null } | { ok: false; response: Response }> {
  const token = bearerToken(req);
  if (!token) {
    return { ok: false, response: authError(401, "invalid_token", "missing bearer token") };
  }
  const result = await validateAccountToken(db, token, { issuer: deps.issuer });
  if (!result.ok) {
    return { ok: false, response: authError(result.status, result.error, result.message) };
  }
  const accountId = result.token.accountId;
  const user = await getUserById(db, accountId);
  // A DELETED account (migration 0023) gets the exact SAME response as a
  // missing row — no oracle, and deliberately NOT the distinguishable
  // `account_suspended` a live-but-suspended owner gets below: deletion is a
  // stronger, one-way fact than suspension, so it degrades all the way to
  // "doesn't exist" rather than to a named refusal.
  if (!user || user.deletedAt !== null) {
    return { ok: false, response: authError(401, "invalid_token", "account not found") };
  }
  if (user.suspendedAt !== null) {
    return { ok: false, response: authError(401, "account_suspended", "this account is suspended") };
  }
  // Minted while the address was unproven, and the account has since been
  // claimed by the address owner (auth-handlers.ts claimUnverifiedAccount):
  // the token belongs to whoever held the account before the proof. The claim
  // drops every session and registry token; this is the same cut for the
  // stateless account token, using the row already read above.
  if (result.token.payload.email_verified === false && user.emailVerified) {
    return { ok: false, response: authError(401, "invalid_token", "token predates the account's address proof") };
  }
  if (!hasAccountScope(result.token.scopes, accountId, verb)) {
    return {
      ok: false,
      response: authError(403, "insufficient_scope", `account:${accountId}:${verb} required`),
    };
  }
  // A single-owner door's guest (door-gate.ts): refused everywhere but the routes that say a guest may come in.
  if (!opts.guest && (await isDoorGuest(db, deps, user))) {
    return { ok: false, response: authError(403, "guest_account", "this Parachute has one owner; a guest reaches only the vaults shared with them") };
  }
  const clientId = typeof result.token.payload.client_id === "string" ? result.token.payload.client_id : null;
  // Signed in with an ADMIN_PUBKEYS key (account-token.ts), not the owner's own.
  const perms = result.token.payload.permissions as { admin_pubkey?: unknown } | undefined;
  const adminPubkey = typeof perms?.admin_pubkey === "string" ? perms.admin_pubkey : null;
  const authTime = typeof result.token.payload.auth_time === "number" ? result.token.payload.auth_time : null;
  return { ok: true, accountId, user, clientId, adminPubkey, authTime };
}

/**
 * Step-up for the few account actions an ordinary session must not be enough for (T-576, Mythos phase 2 P0-1): linking a
 * sign-in key (account-pubkeys.ts: it signs in on its own, through logout and a password change), offering a vault to
 * another account (vault-handover.ts), and a single-owner door's session link (account-session-link.ts: it makes a new
 * session). The account token's `auth_time` (account-token.ts) must be at most {@link RECENT_SIGN_IN_SECONDS} old: the
 * session's sign-in (a password, an emailed code or link), or a key's signature made for the mint itself. A cookie
 * months old mints a token, but not one these accept: the person signs in again and retries. A token without
 * `auth_time` (one minted before it existed) is refused the same way.
 */
export function requireRecentSignIn(auth: { authTime: number | null }, deps: OAuthDeps, action: string): Response | null {
  if (signedInRecently(auth.authTime, deps.now?.() ?? new Date())) return null;
  return jsonResponse(
    {
      error: "step_up_required",
      message: `${action} needs a sign-in from the last ${RECENT_SIGN_IN_SECONDS / 60} minutes: sign in again, then try once more`,
      max_age: RECENT_SIGN_IN_SECONDS,
    },
    403,
    { "cache-control": "no-store" },
  );
}

/** The vault name segment from `/account/vaults/<name>[/token]`, lowercased, or
 *  null if the path doesn't match (defensive — the router guarantees a match). */
function vaultNameFromPath(req: Request, suffix: "" | "/token" | "/snapshots" | "/restore" | "/undo-delete"): string | null {
  const path = new URL(req.url).pathname;
  const m = new RegExp(`^/account/vaults/([^/]+)${suffix}/?$`).exec(path);
  return m ? decodeURIComponent(m[1]!).toLowerCase() : null;
}

// --- GET /account/vaults — list the account's vaults -------------------------

/**
 * List every vault the account owns, with its URL, creation time, and latest
 * recorded storage split (the daily rollup's `vault_usage` row — absent when no
 * row exists yet, e.g. a vault created since the last rollup). One batched usage
 * query, so the list stays cheap. Scope: `account:<id>:read`.
 */
export async function handleAccountVaultsList(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "read");
  if (!auth.ok) return auth.response;

  // Live vaults in `vaults`; soft-deleted ones (T-700 F3) apart in `deleted_vaults`, each with when its undo closes.
  const all = await listVaultsForOwner(db, auth.accountId);
  const vaults = all.filter(isActiveVault);
  const usage = await latestUsageForVaults(
    db,
    vaults.map((v) => v.name),
  );
  const list = vaults.map((v) => {
    const row = usage.get(v.name);
    return {
      name: v.name,
      // The immutable identity behind `name` (migration 0020, handles/sharing
      // groundwork) — additive; `name` stays the wire identifier everywhere
      // else (scopes, URLs, DO addressing) for now. Null only for a legacy row
      // predating the migration's backfill (shouldn't happen once applied).
      vault_id: v.vaultId,
      url: vaultAdvertisedUrl(v.name, deps),
      // The ONE address to paste into an AI (T-318): the advertised origin's
      // MCP endpoint — my.parachute.computer/vault/<name>/mcp in production.
      // The app's Connect AI shows this instead of deriving from the token's
      // services URL (u.…, the machine origin, which keeps working forever).
      mcp_url: `${vaultAdvertisedUrl(v.name, deps)}/mcp`,
      created_at: v.createdAt,
      // dbBytes → notes graph, r2Bytes → attachment binaries (the two-meter
      // split the plan caps push mirrors). Null until the first rollup lands.
      usage: row ? { notes_bytes: row.dbBytes, attachment_bytes: row.r2Bytes } : null,
    };
  });
  const deleted = deletedVaultsOf(all, deps.now?.() ?? new Date()).map((d) => ({
    name: d.name,
    deleted_at: d.deletedAt,
    undo_until: d.undoUntil,
    ...(d.erasing ? { erasing: true } : {}),
  }));
  // Only when there is one: every other account's list keeps its exact shape.
  return jsonResponse({ vaults: list, ...(deleted.length > 0 ? { deleted_vaults: deleted } : {}) }, 200, { "cache-control": "no-store" });
}

// --- GET /account/summary — the account's plan + usage summary --------------

/**
 * The account-level plan/usage summary the app's Account screen renders — the
 * app-as-manager door. Bearer-gated `account:<id>:read` (the SAME requireAccount
 * gate as GET /account/vaults). Every plan limit/used field is OPTIONAL: we emit
 * only what we honestly meter, and the app renders what's present (never fakes a
 * number). Matches the app's canonical `AccountSummary` type. Scope: read.
 */
export async function handleAccountSummary(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "read");
  if (!auth.ok) return auth.response;
  const { user } = auth;
  const now = deps.now?.() ?? new Date();

  // The tier whose LIMITS apply — a trial mirrors its chosen tier (or Plus),
  // exactly as the vault-cap push resolves it (entitlementPlanFor).
  const mode = billingModeOf(deps);
  const effective = entitlementPlanFor(user.plan, user.pendingPlan, mode);
  // The plan the account LIVES on (open beta reads a not-yet-lifted `expired`
  // row as the beta — never "frozen" on the wire either).
  const live = livePlan(user.plan, mode);
  const spec = PLAN_SPECS[effective];

  // vaults_used + account-wide storage_used — one batched usage query (the list
  // handler's pattern). storage collapses the two-meter split (notes + attach)
  // into the single number the app's summary shows. Live vaults only: a soft-deleted one (T-700 F3) holds no slot.
  const vaults = (await listVaultsForOwner(db, user.id)).filter(isActiveVault);
  const usage = await latestUsageForVaults(
    db,
    vaults.map((v) => v.name),
  );
  let storageUsed = 0;
  for (const v of vaults) {
    const row = usage.get(v.name);
    if (row) storageUsed += row.dbBytes + row.r2Bytes;
  }

  const plan: {
    tier: string;
    label: string;
    price_monthly_usd?: number;
    vault_limit?: number;
    vaults_used?: number;
    storage_used_bytes?: number;
    storage_limit_bytes?: number;
    trial_days_left?: number;
  } = {
    tier: live,
    label: mode === "open_beta" || mode === "off" ? planLabel(live, mode) : live === "trial" ? "Free trial" : PLAN_SPECS[live].label,
    // The one number the create gates compare against (plans.ts vaultLimitFor): the operator's limit when set (T-505),
    // else the effective tier's count, never below the beta's ceiling in open beta (T-629).
    vault_limit: vaultLimitFor(user, mode, doorOf(deps)),
    vaults_used: vaults.length,
    storage_used_bytes: storageUsed,
    // The effective tier's total (notes + attachment) budget — the same sum the
    // cap push computes; call the helper rather than re-inlining it.
    storage_limit_bytes: planTotalBytes(effective),
  };
  // A current monthly price only for a paid tier (trial/expired aren't charged).
  // Read the numeric source directly — no regex-strip of the display label.
  // In open beta only a live subscription pays: a comped tier shows no price.
  if (isPaidTier(user.plan) && (mode === "paid" || user.stripeSubscriptionId !== null)) {
    plan.price_monthly_usd = TIER_PRICE_MONTHLY_USD[user.plan];
  }
  // No countdown in open beta, even for a row the lift hasn't cleared yet.
  if (mode === "paid" && user.plan === "trial" && user.planDowngradeAt) {
    const msLeft = new Date(user.planDowngradeAt).getTime() - now.getTime();
    plan.trial_days_left = Math.max(0, Math.ceil(msLeft / (24 * 60 * 60 * 1000)));
  }

  // The account's claimed handle (migration 0022, the GitHub owner-model) or
  // null — additive, so the app can render "@handle" beside the email and its
  // claim CTA when null. A single-hop owners lookup (null ownerId → no query).
  const handle = await getOwnerHandle(db, user.ownerId);

  return jsonResponse(
    {
      email: user.email,
      account_created_at: user.createdAt,
      handle,
      // The name the person goes by (migration 0038, T-641): shown beside their writes in a vault they share, where
      // that vault's invites carry no name of their own. Null = none given. Set with PUT /account/display-name.
      display_name: user.displayName,
      plan,
      // Honest capability signal for the app's "Manage plan & billing"
      // section — NOT a URL anymore (billing.ts's Bearer-gated
      // `/account/billing/{portal,checkout}` doors replace the old
      // `manage_billing_url: <issuer>/console` cross-origin hop this field
      // used to carry: the app now calls those directly with the account
      // bearer it already holds and redirects straight to Stripe, no
      // console/re-login round-trip). True when EITHER the real Stripe
      // config is present OR the interim mock path is active (mirrors the
      // console's OWN `checkoutAvailable = billingConfigured ||
      // mockBillingEnabled`, ui.ts) — staging (mock, no real keys) still
      // shows the section so the no-relogin flow is exercisable there;
      // production with neither hides it, matching the console's own
      // teaser-only state.
      // OPEN BETA (T-318): always false, whatever Stripe keys exist —
      // depsForEnv folds the mode into billingConfigured, and the mock is off
      // outside paid mode; the explicit `mode` check is the belt.
      billing_enabled: mode === "paid" && (deps.billingConfigured === true || deps.mockBillingEnabled === true),
      // The money switch itself — "open_beta" | "off" | "paid". The app renders the
      // open-beta story (no plan grid, no Upgrade, no countdown) when this is
      // "open_beta"; `money_story` is the one sentence to show. Personal doors
      // emit "off" with no Cloud money_story.
      billing_mode: mode,
      ...(mode === "open_beta" ? { money_story: OPEN_BETA_LONG } : {}),
      // Whether this account has a Stripe customer to MANAGE — lets the app
      // decide the billing CTA up front: show "Manage billing" (→ POST
      // /account/billing/portal) only when true; otherwise "Upgrade" (→ POST
      // /account/billing/checkout). Without this the app would blind-tap the
      // portal for a comped/mock paid account (no Stripe customer) and hit its
      // reactive 409 `no_billing_customer`. Mirrors the console's own
      // `hasBillingAccount` gate on the Manage-billing button (ui.ts).
      has_billing_customer: !!user.stripeCustomerId,
    },
    200,
    { "cache-control": "no-store" },
  );
}

// --- the name the person goes by (migration 0038, T-641) ---------------------

/**
 * PUT /account/display-name `{display_name}` → 200 `{display_name}`: the name the person goes by, shown beside their
 * writes in a vault they share where that vault's invites carry no name of their own (vault-members.ts namesFor). Held
 * to an invite's name rules (validation.ts cleanName: 1 to 40 characters you can see, not "You"); null or "" clears
 * it. The person's own account token only (the account's admin, first-party): an app the person connected never names
 * them. Read back on GET /account/summary.
 */
export async function handleAccountDisplayNamePut(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "admin");
  if (!auth.ok) return auth.response;
  if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return restError(403, "insufficient_scope", "your name is set in Parachute, not by an app");
  const body = await readJsonBody(req);
  if (!("display_name" in body)) return restError(400, "invalid_request", "send {display_name}: your name, or null to clear it");
  const raw = body.display_name;
  const clear = raw === null || (typeof raw === "string" && raw.trim() === "");
  const name = clear ? null : cleanName(raw);
  if (!clear && name === null) return restError(400, "invalid_name", "Your name: 1 to 40 characters you can see, and not “You”.");
  await setDisplayName(db, auth.accountId, name);
  return jsonResponse({ display_name: name }, 200, { "cache-control": "no-store" });
}

// --- handles (migration 0022, the GitHub owner-model) ------------------------

/**
 * GET /account/handle — the account's claimed handle (or null) plus a friendly
 * email-derived suggestion the app can prefill its claim field with. Scope:
 * `account:<id>:read` (same requireAccount gate as the other GETs). Additive,
 * inert on the wire until later waves serve `/u/<handle>` URLs.
 */
export async function handleAccountHandleGet(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "read");
  if (!auth.ok) return auth.response;
  const handle = await getOwnerHandle(db, auth.user.ownerId);
  return jsonResponse(
    { handle, suggested: suggestHandleFromEmail(auth.user.email) },
    200,
    { "cache-control": "no-store" },
  );
}

/**
 * GET /account/handle/check?handle= — is a candidate handle claimable? Returns
 * `{ available, reason? }`: `reason` is `invalid` (fails the shape rules),
 * `reserved` (a first-party/platform word), or `taken` (already claimed).
 * Availability is public information GitHub-style, but the endpoint STAYS behind
 * the account bearer (`read`) per the plan — a signed-in gate, not an open one.
 * The `handle` is canonicalized (trim + lowercase) before every check, so a
 * caller learns availability for the same handle a claim would actually take.
 */
export async function handleAccountHandleCheck(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "read");
  if (!auth.ok) return auth.response;

  const raw = new URL(req.url).searchParams.get("handle") ?? "";
  const check = validateHandle(raw);
  if (!check.ok) {
    return jsonResponse({ available: false, reason: check.reason }, 200, { "cache-control": "no-store" });
  }
  const available = await handleIsAvailable(db, check.handle);
  return jsonResponse(
    available ? { available: true } : { available: false, reason: "taken" },
    200,
    { "cache-control": "no-store" },
  );
}

/**
 * POST /account/handle — claim a handle (claim-once; rename is Wave E). Scope:
 * `account:<id>:admin` (a write on the account). Body `{ handle }`. Wraps
 * `claimHandle` (handles.ts) — the same core the console door will call — and
 * maps its typed failures onto the wire:
 *   - 400 `invalid_handle` / `reserved` (HandleInvalidError, by reason),
 *   - 409 `handle_taken` (HandleTakenError — claimed concurrently by another),
 *   - 409 `handle_already_set` (HandleAlreadySetError — this account already
 *     holds one; a rename is not yet supported).
 * On success answers `{ handle }` — the canonical (lowercased) handle claimed.
 */
export async function handleAccountHandleClaim(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "admin");
  if (!auth.ok) return auth.response;

  const body = await readJsonBody(req);
  const rawHandle = typeof body.handle === "string" ? body.handle : "";
  try {
    const { handle } = await claimHandle(db, auth.accountId, rawHandle, deps.now?.() ?? new Date());
    return jsonResponse({ handle }, 200, { "cache-control": "no-store" });
  } catch (err) {
    if (err instanceof HandleInvalidError) {
      return err.reason === "reserved"
        ? restError(400, "reserved", "That handle is reserved. Please choose another.")
        : restError(
            400,
            "invalid_handle",
            "Use 3–30 characters: lowercase letters, numbers, and hyphens (not starting or ending with a hyphen).",
          );
    }
    if (err instanceof HandleTakenError) {
      return restError(409, "handle_taken", "That handle is already taken.");
    }
    if (err instanceof HandleAlreadySetError) {
      return restError(409, "handle_already_set", "This account already has a handle.");
    }
    throw err;
  }
}

// --- POST /account/vaults — create (the hinge: lands you IN the vault) -------

/**
 * Create a vault and return a ready-to-use vault token, so the app lands the
 * user straight IN the new vault with zero extra OAuth round-trips (the D2
 * hinge). Wraps the SAME create path the console's `handleCreateVaultPost` runs:
 * the account's vault limit (vaultLimitFor; IDENTICAL gate — a Bearer create is refused at-cap
 * exactly as a cookie create is), `createVault` (slug + reserved + PK-collision
 * validation), and the best-effort `pushVaultCap`. Then it additionally mints a
 * `vault:<name>:{read,write}` token (aud-pinned, `client_id="parachute-account"`
 * — see the module note) and returns it. Scope: `account:<id>:admin`.
 *
 * Errors: 400 `invalid_name`/`reserved` (VaultNameInvalidError), 409
 * `vault_taken` (VaultNameTakenError), 403 `vault_limit_reached` (plan cap —
 * the same friendly message the console shows).
 */
export async function handleAccountVaultCreate(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "admin");
  if (!auth.ok) return auth.response;
  const user = auth.user;

  // Plan vault-count gate — IDENTICAL to handleCreateVaultPost (console.ts): the
  // `>=` grandfathers users already over a cap (they keep every vault they own;
  // only NEW creation is refused). An expired plan has vault_count=0, so it is
  // refused here with the same at-cap message the console gives.
  if ((await countVaultsForOwner(db, user.id)) >= vaultLimitFor(user, billingModeOf(deps), doorOf(deps))) {
    return restError(403, "vault_limit_reached", vaultCapMessage(user.plan, billingModeOf(deps), user.pendingPlan, user.vaultLimitOverride, doorOf(deps)));
  }

  const body = await readJsonBody(req);
  const rawName = typeof body.name === "string" ? body.name : "";
  // `bare: true` (T-414, 0.9.1): no welcome or guide notes — an app's vault (Taste Arcade) brings its own types.
  // Since T-476 every new vault starts empty, so bare makes the same vault; still accepted.
  if (body.bare !== undefined && typeof body.bare !== "boolean") {
    return restError(400, "invalid_request", '"bare" must be true or false');
  }
  const bare = body.bare === true;
  let name: string;
  let vaultId: string | null;
  try {
    const vault = await createVault(db, rawName, user.id, deps.now?.() ?? new Date());
    name = vault.name;
    vaultId = vault.vaultId;
  } catch (err) {
    if (err instanceof VaultNameInvalidError) {
      return err.reason === "reserved"
        ? restError(400, "reserved", "That name is reserved. Please choose another.")
        : restError(
            400,
            "invalid_name",
            "Use 2–63 characters: lowercase letters, numbers, and hyphens (starting with a letter or number).",
          );
    }
    if (err instanceof VaultNameTakenError) {
      return restError(409, "vault_taken", "That vault name is already taken.");
    }
    throw err;
  }

  // Bare: the marker must be the vault's FIRST Durable Object request (the DO refuses it once a vault is set up).
  // Since T-476 no vault is seeded either way, so bare makes the same empty vault; it stays for apps that ask for it.
  // If the vault can't be told, the create is undone rather than handing back a vault that wasn't made bare.
  if (bare && !(await markVaultBare(db, deps, user.id, name))) {
    // Undo the create, but only drop the D1 rows (the only record of who owns this name's storage) once the DO
    // confirms it is destroyed — the rule every other delete follows. Otherwise the vault stays the caller's.
    const destroyed = await callVaultDestroy(db, deps, user.id, name, { ifUnwritten: true })
      .then(readDestroyOutcome)
      .catch(() => ({ ok: false as const }));
    if (destroyed.ok) {
      await deleteVaultD1Rows(db, user.id, name, deps.now?.() ?? new Date());
      return restError(503, "vault_unavailable", "Couldn't set up a bare vault just now; nothing was created. Try again.");
    }
    return restError(
      503,
      "vault_unavailable",
      `Couldn't set up "${name}" as a bare vault, and it couldn't be removed; it is yours but may not be bare. Delete it and try again.`,
    );
  }

  // Push the plan's storage cap + voice entitlement into the new vault's DO —
  // best-effort by the same contract as the console (a hiccup leaves the DO on
  // the more-generous env default; applyPlanToVaults / the backfill reconcile).
  await pushVaultCap(db, deps, user.id, name, planEntitlement(entitlementPlanFor(user.plan, user.pendingPlan, billingModeOf(deps))));

  const scopes = [`vault:${name}:read`, `vault:${name}:write`];
  const minted = await mintVaultToken(db, deps, user.id, name, scopes, user.emailVerified);
  return jsonResponse(
    {
      name,
      // The immutable identity behind `name` (migration 0020, handles/sharing
      // groundwork) — additive; see the /account/vaults list handler's note.
      vault_id: vaultId,
      url: vaultAdvertisedUrl(name, deps),
      vault_token: minted.token,
      // `url` and `services` name the same public address (T-672: my. in production).
      services: buildServicesCatalog(scopes, deps),
    },
    201,
    { "cache-control": "no-store" },
  );
}

// --- DELETE /account/vaults/<name> — delete, 24 hours to undo (T-700 F3) ----

/**
 * Delete an owned vault through the hosted door: the Bearer account gate (admin) and the retype-the-name guard, then
 * a 24-hour undo window (vault-delete.ts). Answers `202 { deleted, name, deleted_at, undo_until, undo_token,
 * undo_url, notice_sent }`. Nothing is erased until the hourly purge, which destroys the DO and its R2 prefix and
 * then runs the identity-side cascade (vaults.ts `deleteVaultD1Rows`). An unknown vault and another person's share
 * one 403 `not_owner`; a vault already deleted answers 409 `already_deleted` with its `undo_until`.
 *
 * Before T-700 this destroyed at once and answered 200 `{ destroyed: true, … }`; the retype confirm was the only guard.
 */
export async function handleAccountVaultDelete(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
  sender?: EmailSender,
): Promise<Response> {
  const name = vaultNameFromPath(req, "");
  if (!name) return restError(404, "not_found", "no such vault route");
  return handleVaultDeleteRequest(db, req, deps, name, sender);
}

/** `POST /account/vaults/<name>/undo-delete` — bring a deleted vault back inside its window (vault-delete.ts). */
export async function handleAccountVaultUndoDelete(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const name = vaultNameFromPath(req, "/undo-delete");
  if (!name) return restError(404, "not_found", "no such vault route");
  return handleVaultUndoDelete(db, req, deps, name);
}

// --- POST /account/vaults/<name>/token — per-vault mint ----------------------

/**
 * Mint a vault token for an OWNED vault — the OAuth-redirect bypass, and the
 * fallback for a create whose inline `vault_token` was empty. Ownership-gated
 * (`userOwnsVault` — an unowned OR unknown vault gets ONE 403, no existence
 * oracle) and scope-validated (`@openparachute/door-contract`'s
 * `validateVaultScopes`, hub-parity P3): every requested scope must be exactly
 * `vault:<thisName>:{read,write,admin}` (a foreign vault name, a non-vault
 * scope, or a bad verb → 400 `invalid_scope`, blocking injection). Absent,
 * `null`, OR an explicit empty array all default to `read write` — BEHAVIOR
 * DELTA (P3): cloud used to 400 `invalid_scope` on an explicit `[]`; the
 * P0-pinned shared semantics now treat it the same as omitting `scopes`
 * entirely (hub's prior lenient reading). Scope: `account:<id>:admin`.
 */
export async function handleAccountVaultTokenMint(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "admin");
  if (!auth.ok) return auth.response;

  const name = vaultNameFromPath(req, "/token");
  if (!name) return restError(404, "not_found", "no such vault route");

  // Ownership: false for BOTH "owned by someone else" and "doesn't exist" — one
  // 403 for both, so the response is not an existence oracle.
  if (!(await userOwnsVault(db, auth.accountId, name))) {
    return restError(403, "not_owner", `You do not own a vault named "${name}".`);
  }

  const body = await readJsonBody(req);
  // R2-P2-13: refuse `scoped_tags` (top-level or under `permissions.scoped_tags`) openly with 400
  // instead of silently ignoring it and returning an unscoped token that can read the whole vault.
  // T-668 A1: any value present is refused, empty (`[]`, `""`) or malformed too, so no caller can take an empty
  // scoped_tags for a scoped key. Omitted or null (unscoped, as everywhere else: account-mcp-http.ts) mints.
  const permsScopedTags =
    body.permissions && typeof body.permissions === "object" && !Array.isArray(body.permissions)
      ? (body.permissions as Record<string, unknown>).scoped_tags
      : undefined;
  if (body.scoped_tags != null || permsScopedTags != null) {
    return restError(
      400,
      "scoped_tags_unsupported",
      "Tag-scoped vault keys are not yet supported on Cloud; remove scoped_tags or mint a key on a self-hosted box.",
    );
  }
  const scopeResult = validateVaultScopes(body.scopes, name);
  if (!scopeResult.ok) {
    // Map the shared canon's two rejection reasons onto cloud's PRE-EXISTING
    // single wire response (hub-parity P3). Cloud's own validator never
    // distinguished a structural failure (non-array / non-string entry) from a
    // content failure (well-formed but wrong scope) — both hit exactly this one
    // 400 `invalid_scope` `{error, message}` shape (verified against cloud's own
    // prior `validateVaultScopes` + the existing test suite, which only ever
    // asserted `invalid_scope`). So BOTH `invalid_request` and `invalid_scope`
    // from the shared validator land here unchanged — this preserves "cloud's
    // HTTP error codes are unchanged", not a new split cloud never had.
    return restError(400, "invalid_scope", `scopes must each be vault:${name}:{read,write,admin}`);
  }

  const minted = await mintVaultToken(db, deps, auth.accountId, name, scopeResult.scopes, auth.user.emailVerified);
  return jsonResponse(
    {
      vault_token: minted.token,
      expires_at: minted.expiresAt,
      services: buildServicesCatalog(scopeResult.scopes, deps),
    },
    200,
    { "cache-control": "no-store" },
  );
}

// `validateVaultScopes` is now the ONE shared implementation
// (`@openparachute/door-contract`, hub-parity P3) replacing this file's former
// local copy — re-exported here so existing importers (`test/account-api.test.ts`)
// don't need to retarget their import path. Behavior delta from cloud's prior
// local version: explicit `[]` now maps to the vault's default read+write pair
// instead of rejecting (the P0-pinned semantics; see the call site's comment for
// how the resulting reason still lands on cloud's unchanged 400 `invalid_scope`).
export { validateVaultScopes };

/**
 * Mint one tenant-facing vault token: `aud=vault.<name>`, `vault_scope=[name]`,
 * `client_id="parachute-account"` (NOT the first-party console id — see the
 * module note), the standard access-token TTL, stateless (no registry row). The
 * same `signAccessToken` the vault-call.ts seam uses, but returned to the caller
 * instead of spent server-side.
 */
async function mintVaultToken(
  db: D1Database,
  deps: OAuthDeps,
  userId: string,
  vaultName: string,
  scopes: string[],
  /** The account's address proof when minted: a vault admin credential from before a claim is refused after it
   *  (account-keys.ts vaultAdminCredential), as an account token is (requireAccount). */
  emailVerified: boolean,
): Promise<{ token: string; expiresAt: string }> {
  const signed = await signAccessToken(db, {
    sub: userId,
    scopes,
    audience: `vault.${vaultName}`,
    clientId: ACCOUNT_TOKEN_CLIENT_ID,
    issuer: deps.issuer,
    vaultScope: [vaultName],
    ttlSeconds: ACCOUNT_VAULT_TOKEN_TTL_SECONDS,
    now: deps.now,
    emailVerified,
  });
  return { token: signed.token, expiresAt: signed.expiresAt };
}

// --- snapshots and restore (T-430, door/0.9) ----------------------------------

/**
 * `GET /account/vaults/<name>/snapshots` — the vault's restore points, newest first: the nightly snapshots
 * (snapshots.ts, 04:00 UTC, the plan's GFS retention) the console's History section lists. `account:<id>:read`.
 */
export async function handleAccountVaultSnapshots(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "read");
  if (!auth.ok) return auth.response;
  const name = vaultNameFromPath(req, "/snapshots");
  if (!name || !(await userOwnsVault(db, auth.accountId, name))) {
    return restError(403, "not_owner", `You do not own a vault named "${name ?? ""}".`);
  }
  const rows = (await listSnapshotsForVaults(db, [name])).get(name) ?? [];
  return Response.json(
    { vault: name, snapshots: rows.map((r) => ({ key: r.key, taken_at: r.takenAt, bytes: r.bytes, ranks: r.ranks })) },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * `POST /account/vaults/<name>/restore {key?}` — restore one snapshot (the newest when `key` is absent) into a NEW
 * vault, `<name>-restored-<date>[-n]`; the old vault is never touched. The console's restore (console.ts
 * restoreSnapshotCore) behind the account token instead of a session, so a key-only owner (NIP-98 sign-in, no
 * cookie) has the same one-step restore. Account admin, first-party account token only (like /account/keys: an
 * OAuth app granted account scope can't replay a vault), the plan's restore entitlement, ownership, a known key, and the
 * account's vault limit (plans.ts vaultLimitFor) for the new vault.
 */
export async function handleAccountVaultRestore(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "admin");
  if (!auth.ok) return auth.response;
  if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) {
    return restError(403, "first_party_only", "restore needs the account's own token (POST /account/token)");
  }
  const mode = billingModeOf(deps);
  if (!PLAN_SPECS[livePlan(auth.user.plan, mode)].restore) {
    return restError(403, "restore_not_included", "this plan has no restore");
  }
  const name = vaultNameFromPath(req, "/restore");
  if (!name || !(await userOwnsVault(db, auth.accountId, name))) {
    return restError(403, "not_owner", `You do not own a vault named "${name ?? ""}".`);
  }
  const body = await readJsonBody(req);
  let key = typeof body.key === "string" ? body.key : "";
  if (!key) key = ((await listSnapshotsForVaults(db, [name])).get(name) ?? [])[0]?.key ?? "";
  if (!key) return restError(404, "no_snapshot", `"${name}" has no snapshot yet (the first is taken at 04:00 UTC after it is made).`);
  if (!(await isKnownSnapshot(db, name, key))) return restError(404, "unknown_snapshot", "that restore point isn't one of this vault's");
  const vaultLimit = vaultLimitFor(auth.user, mode, doorOf(deps));
  const r = await restoreSnapshotCore(db, deps, auth.user, name, key, vaultLimit);
  if (!r.ok) return restError(r.status, r.error, r.message);
  return Response.json(
    {
      vault: r.target,
      restored_from: { vault: name, key },
      ...(r.files ? { files: r.files } : {}),
      // The snapshot's export format (T-700); a format 1 one brought lists inside lists back as text, and says so.
      ...(r.format !== null ? { export_format_version: r.format } : {}),
      ...(r.format === 1 ? { notice: FORMAT_1_RESTORE_NOTE } : {}),
    },
    { status: 201, headers: { "cache-control": "no-store" } },
  );
}
