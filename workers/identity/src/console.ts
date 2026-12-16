/**
 * The self-serve console — accounts + vaults, on the Identity Worker itself
 * (it already owns users, sessions, cookies, and the rendered-HTML surface).
 *
 * Routes (all pure `(db, req, deps)` like the OAuth handlers):
 *   GET  /signup             302 to the `my.`/`app.` front door (auth
 *                            redesign §1 — no longer a destination); still
 *                            mints the CSRF cookie for POST /signup
 *   POST /signup             password sign-up: email the magic link + code;
 *                            the account is created when it is used (T-318
 *                            night — never before the address is proven)
 *   GET  /login              console sign-in form
 *   POST /login              verify + session → /console
 *   POST /logout             clear session → /login, or an optional
 *                            `next` (safeNext-guarded — the "Not you?"
 *                            ceremony switch, auth redesign §3)
 *   GET  /console            zero vaults → the first-run hero ("Name your
 *                            vault"); otherwise the account portal (T-751):
 *                            overview, vaults, connected apps & API keys,
 *                            sign out everywhere, danger zone
 *   POST /console/vaults     claim a vault name → 303 straight to the new
 *                            vault's Notes UI (the everyday-user door; the
 *                            console stays reachable for plan/billing). A
 *                            progressive-enhancement variant: an
 *                            `X-Requested-With: fetch` (or Accept: json) request
 *                            gets `{ redirect }` (200 JSON) instead of the
 *                            cross-origin 303 a fetch can't follow — the
 *                            create-form JS plays a "building -> ready" beat then
 *                            navigates itself (ui.ts consoleScript).
 *   POST /console/packs      apply a seed pack to an owned vault (server-side
 *                            call to the vault worker with an internally minted
 *                            scoped token) → /console?pack_added=<name>
 *   POST /console/vaults/export  stream an owned vault's portable-md export
 *                            tarball back as a download (the same mint seam,
 *                            read verb — see handleExportPost)
 *   POST /console/vaults/disconnect  end one app's access to a vault (console-leave.ts)
 *   POST /console/delete     delete the account, 24 hours to undo (console-leave.ts)
 *   POST /console/display-name, /console/vaults/delete, /console/keys,
 *        /console/keys/revoke, /console/sign-out-everywhere
 *                            the account portal's doors (T-751, console-portal.ts)
 *   POST /console/checklist  mark a getting-started item done (or `hidden` to
 *                            dismiss the card) → 302 to the item's destination
 *                            (door items) or /console
 *
 * A cloud login session (parachute_id_session) is the same cookie the OAuth
 * authorize flow uses, so signing in here also carries you through a subsequent
 * connect-your-AI consent without a second login.
 */
import { ensureCsrfToken, verifyCsrfToken } from "./csrf.ts";
import { logForwardFailed } from "./import-forward.ts";
import { importAsOwner } from "./import-door.ts";
import { MAX_IMPORT_BYTES, MAX_IMPORT_MIB } from "./import-limit.ts";
export { MAX_IMPORT_BYTES, MAX_IMPORT_MIB };
import {
  attemptLogin,
  checkAndBumpMagic,
  checkAndBumpSignup,
  clearLoginFailures,
  clientIp,
  loginKey,
} from "./rate-limit.ts";
import {
  SESSION_COOKIE,
  clearSessionCookie,
  deleteSession,
  parseSessionCookie,
} from "./sessions.ts";
import { sessionUser } from "./session-user.ts";
import { SEND_FAILED_MESSAGE, finishPrimaryAuth, safeNext, sendSignInLink } from "./auth-handlers.ts";
import type { EmailSender } from "./email.ts";
import { buildSignupBindingCookie, signupBindingFor } from "./signup-binding.ts";
import { EMAIL_RE, PASSWORD_MIN, normalizeEmail } from "./validation.ts";
import {
  getUserByEmail,
  hashPassword,
  needsRehash,
  rehashPasswordIfUnchanged,
  verifyPassword,
  type User,
} from "./users.ts";
import {
  VaultNameInvalidError,
  VaultNameTakenError,
  clearImportPending,
  countVaultsForOwner,
  createVault,
  getVault,
  isImportPending,
  isRestorePending,
  listActiveVaultsForOwner,
  listVaultsForOwner,
  userOwnsVault,
} from "./vaults.ts";
import { deletedVaultsOf } from "./vault-delete.ts";
import {
  PLAN_SPECS,
  canStartCheckout,
  entitlementPlanFor,
  livePlan,
  activeVaultLimitOverride,
  vaultLimitFor,
  isPaidTier,
  isPlanId,
  planEntitlement,
  restoreAtCapMessage,
  trialTierChosenMessage,
  vaultCapMessage,
  OPEN_BETA_LONG,
  isExistingSubscriber,
} from "./plans.ts";
import {
  applyPlanToVaults,
  callVaultApi,
  FIRST_PARTY_CLIENT_ID,
  PACK_APPLY_CLIENT_ID,
  pushVaultCap,
  callVaultImportStatus,
} from "./vault-call.ts";
import {
  callVaultRestore,
  FORMAT_1_RESTORE_NOTE,
  isKnownSnapshot,
  listSnapshotsForVaults,
  restoredVaultName,
  type RestoreFiles,
} from "./snapshots.ts";
import {
  getChecklistState,
  isChecklistItem,
  markChecklistItem,
  unhideChecklist,
} from "./checklist.ts";
import { latestUsageForVaults } from "./usage.ts";
import { listConnectionsForVaults } from "./oauth-connections.ts";
import { appKeyRowsFresh } from "./account-keys.ts";
import { isTotpEnrolled } from "./two-factor.ts";
import { sharedVaultsFor } from "./vault-members.ts";
import { aiLevelHere, sharedHereFor, sharedVaultPage } from "./vault-words.ts";
import { aiLevel, doorMembershipsFor, doorSharePage, doorVaultRef } from "./door-shares.ts";
import {
  type ConsoleSharedVault,
  type ConsoleVaultCard,
  type FirstRunValues,
  renderConsole,
  renderConsoleLogin,
  renderMagicSent,
  renderRedirectBridge,
  renderSignup,
} from "./ui.ts";
import {
  type OAuthDeps,
  frontDoorOrigin,
  htmlResponse,
  isCrossOrigin,
  isSameOriginRequest,
  jsonResponse,
  redirectResponse,
  resolveBoundOrigins,
  vaultAdvertisedUrl,
  billingModeOf, doorOf,
} from "./oauth-shared.ts";

function csrfExtra(setCookie?: string): Record<string, string> {
  return setCookie ? { "set-cookie": setCookie } : {};
}

/** What one API key reaches, vault by vault: its one vault, or a several-vault key's own level per vault (migration 0032). */
function keyReach(r: { vault_name: string; vaults: string | null; can: "read" | "write" }): { vault: string; can: "read" | "write" }[] {
  if (!r.vaults) return [{ vault: r.vault_name, can: r.can }];
  try {
    return Object.entries(JSON.parse(r.vaults) as Record<string, string>).map(([vault, can]) => ({ vault, can: can === "write" ? "write" : "read" }));
  } catch {
    return [];
  }
}

/**
 * A form-POST redirect that may land on a CROSS-ORIGIN app deep link (the
 * create-vault no-JS path, a checklist door) — the same `form-action 'self'`
 * trap the OAuth consent leg and Stripe checkout hit (see oauth-shared.ts's
 * `contentSecurityPolicy` note): Chrome silently `net::ERR_ABORTED`s a
 * same-origin form's response when it 30x's cross-origin. Bridges only when
 * the target actually is cross-origin (`isCrossOrigin`) — the app can be
 * self-referential in some deploys (staging's `APP_ORIGIN`), in which case a
 * direct redirect is unaffected and stays one hop.
 */
function appDeepLinkRedirect(url: string, deps: OAuthDeps, status = 302): Response {
  return isCrossOrigin(url, deps.issuer)
    ? htmlResponse(renderRedirectBridge(url), 200, { "cache-control": "no-store" })
    : redirectResponse(url, {}, status);
}

// --- signup ----------------------------------------------------------------

/**
 * Auth redesign §1 ("one advertised door"): `/signup` is no longer a
 * destination — visiting it 302s to the `my.`/`app.` front door, where
 * arrival is the SPA's one email-field Landing screen. The CSRF cookie is
 * STILL minted here: the password-first sign-up form (`/login`'s "Use a
 * password instead" disclosure, ui.ts `renderConsoleLogin`) and headless
 * callers (smoke-staging) post to `POST /signup` with it.
 */
export function handleSignupGet(req: Request, deps: OAuthDeps): Response {
  const csrf = ensureCsrfToken(req);
  return redirectResponse(`${frontDoorOrigin(deps)}/`, csrfExtra(csrf.setCookie));
}

/**
 * Password sign-up. It does NOT create an account (T-318 night, audit §5:
 * this used to create the row + a session for any address, unproven). It
 * sends the ordinary magic link + code for the address, through the same
 * send path as `/auth/magic`, and answers with the same neutral "check your
 * email" page whatever the address's state:
 *   - new address: the link row carries the chosen password's verifier and
 *     the hash of a nonce in this browser's `parachute_id_signup` cookie. The
 *     account is created on verify, verified, with that password only if the
 *     link or code is used in this same browser (signup-binding.ts) — so a
 *     stranger's sign-up can't hand the real owner a password the stranger
 *     knows.
 *   - existing account: a plain sign-in link; its password is never touched.
 *     The old "An account with that email already exists." is gone: it told
 *     anyone whether an address had an account, which /auth/magic never does.
 *   - suspended / deleted: nothing minted or sent (as /auth/magic).
 * The response shape (status, headers, cookies, timing-relevant work: the
 * password is hashed in every case) is the same for all three.
 */
export async function handleSignupPost(db: D1Database, req: Request, deps: OAuthDeps, sender: EmailSender): Promise<Response> {
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return signupError(req, "Your session expired. Please try again.", "", deps);
  }
  const email = normalizeEmail(String(form.get("email") ?? ""));
  const password = String(form.get("password") ?? "");
  if (!EMAIL_RE.test(email)) return signupError(req, "Enter a valid email address.", email, deps);
  if (password.length < PASSWORD_MIN) return signupError(req, `Password must be at least ${PASSWORD_MIN} characters.`, email, deps);

  const now = deps.now?.() ?? new Date();
  // DO-backed abuse fence, fail-open (see rate-limit.ts for the documented limits).
  const throttle = await checkAndBumpSignup(deps.rateLimiter, clientIp(req), now);
  if (!throttle.allowed) {
    return signupError(req, "Too many signups from this network. Try again later.", email, deps);
  }

  const passwordHash = await hashPassword(password);
  const binding = await signupBindingFor(req);
  const headers: Record<string, string> = { "set-cookie": buildSignupBindingCookie(binding.nonce) };
  // The same per-(ip,email) send fence as /auth/magic: over it, the same page
  // and nothing sent, so /signup can't bomb an inbox either.
  if ((await checkAndBumpMagic(deps.rateLimiter, clientIp(req), email, now)).allowed) {
    const existing = await getUserByEmail(db, email);
    if (!existing?.suspendedAt && !existing?.deletedAt) {
      const send = await sendSignInLink(db, req, deps, sender, {
        email,
        existing,
        next: null,
        now,
        pending: { passwordHash, bindingHash: binding.hash },
      });
      Object.assign(headers, send.headers);
      // Both tries failed (T-476): say so, never "check your email". No oracle: a send fails the same way for a new
      // address and an existing one.
      if (!send.sent) return signupError(req, SEND_FAILED_MESSAGE, email, deps, 503);
    }
  }
  const csrfToken = ensureCsrfToken(req).token;
  return htmlResponse(renderMagicSent({ email, csrfToken, signup: true }), 200, headers);
}

function signupError(req: Request, message: string, email: string, deps: OAuthDeps, status = 200): Response {
  const csrf = ensureCsrfToken(req);
  return htmlResponse(renderSignup({ csrfToken: csrf.token, error: message, email, billingMode: billingModeOf(deps) }), status, csrfExtra(csrf.setCookie));
}

// --- login / logout --------------------------------------------------------

export function handleLoginGet(req: Request, deps?: OAuthDeps): Response {
  const csrf = ensureCsrfToken(req);
  const rawNext = new URL(req.url).searchParams.get("next")?.trim() ?? "";
  const next = rawNext && deps ? safeNext(rawNext, deps) : undefined;
  return htmlResponse(renderConsoleLogin({ csrfToken: csrf.token, ...(next ? { next } : {}) }), 200, csrfExtra(csrf.setCookie));
}

export async function handleLoginPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const form = await req.formData();
  const requestedNext = String(form.get("next") ?? "").trim();
  const next = requestedNext ? safeNext(requestedNext, deps) : "/console";
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return loginError(req, "Your session expired. Please try again.", "", requestedNext ? next : undefined);
  }
  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  const now = deps.now?.() ?? new Date();
  // Brute-force fence BEFORE the (expensive) password verify: one atomic call
  // reserves this guess or refuses (locked, or the limiter is down) without
  // even running PBKDF2. A reserved guess counts as a failure until success
  // clears the key, so a parallel burst can't all be checked (T-419).
  const key = loginKey(clientIp(req), email);
  if ((await attemptLogin(deps.rateLimiter, key, now)).locked) {
    return loginError(req, "Too many attempts. Please wait a few minutes and try again.", email, requestedNext ? next : undefined);
  }
  const user = email ? await getUserByEmail(db, email) : null;
  // A SUSPENDED or DELETED account fails with the exact wrong-password
  // message — even on the correct password (neither is ever revealed;
  // migrations 0011 + 0023). Its reserved guess stays counted like any other
  // failure, so the fence stays indistinguishable.
  if (!user || !(await verifyPassword(user, password)) || user.suspendedAt || user.deletedAt) {
    return loginError(req, "Incorrect email or password.", email, requestedNext ? next : undefined);
  }
  await clearLoginFailures(deps.rateLimiter, key);
  // Transparent KDF upgrade: a verified-correct password stored under the
  // legacy sha256 verifier is re-hashed to the current format (users.ts, #28).
  // Conditional on the verifier just matched, so it never puts back a password
  // that changed meanwhile (a legacy-account claim clears the planted one).
  const passwordHash = needsRehash(user)
    ? await rehashPasswordIfUnchanged(db, user.id, user.passwordHash, password)
    : user.passwordHash;
  // 2FA on → this diverts to the code prompt; otherwise it mints the session,
  // only if the row still holds that verifier.
  return finishPrimaryAuth(db, deps, user.id, next, { passwordHash });
}

function loginError(req: Request, message: string, email: string, next?: string): Response {
  const csrf = ensureCsrfToken(req);
  return htmlResponse(renderConsoleLogin({ csrfToken: csrf.token, error: message, email, ...(next ? { next } : {}) }), 200, csrfExtra(csrf.setCookie));
}

/**
 * Auth redesign §3 move 1 ("Not you?"): logout gains an OPTIONAL `next`,
 * server-validated by the same `safeNext` authorize-resume already uses. A
 * bare logout (no `next` field — the console header's normal Sign-out path)
 * is byte-identical to before: still a hard 302 to `/login`. A `next` (the
 * consent page / 2FA prompt's "Not you?" — always THIS pending flow's own
 * URL) makes the post-logout landing that pending destination instead, so
 * signing in again as the right person resumes the connector request without
 * any new resume machinery — a lost/invalid `next` degrades to `safeNext`'s
 * existing fallback (`/console`, which itself bounces an unauthenticated GET
 * to `/login`), never worse than today's behavior.
 */
export async function handleLogoutPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return redirectResponse("/console");
  }
  const sessionId = parseSessionCookie(req.headers.get("cookie"));
  if (sessionId) await deleteSession(db, sessionId);
  const requestedNext = String(form.get("next") ?? "").trim();
  const location = requestedNext ? safeNext(requestedNext, deps) : "/login";
  return redirectResponse(location, { "set-cookie": clearSessionCookie() });
}

// --- console ---------------------------------------------------------------

/**
 * Build a vault's connect card. The `/?add=<vault URL>` deep-links jump straight
 * into the connect flow for that vault, targeting the APP origin (`deps.appOrigin`
 * — the same-origin app at `app.parachute.computer`, or the legacy Notes PWA when
 * APP_ORIGIN is unset). The CLI/MCP coordinates stay as the "Connect your AI"
 * secondary. `base` is the PUBLIC/advertised vault origin (`vaultAdvertisedUrl`
 * — `my.parachute.computer` in prod, A3 URL coherence).
 */
function cardFor(name: string, deps: OAuthDeps): ConsoleVaultCard {
  const base = vaultAdvertisedUrl(name, deps);
  const accountMcp = `${frontDoorOrigin(deps)}/mcp`;
  const app = deps.appOrigin;
  // The app chooses no bundle at a sign-in any more (T-476, 11-30: no choice means
  // its own starting layout), so a door no longer says whether the account has
  // other vaults (`more=1` went with the newcomer write it guarded).
  const add = `${app}/?add=${encodeURIComponent(base)}`;
  return {
    name,
    notesUrl: add,
    // The app reads a `redirect` companion (the Parachute app's docs/HOSTING.md):
    // sign in for the vault (or skip if this browser holds it), then land there.
    // write-note lands on a new note, ready to type in (/new); import-notes lands
    // on the vault's types and tables (/import).
    writeUrl: `${add}&redirect=${encodeURIComponent("/new")}`,
    importUrl: `${add}&redirect=${encodeURIComponent("/import")}`,
    mcpUrl: accountMcp,
    apiUrl: `${base}/api`,
    connectCmd: `claude mcp add --transport http parachute ${accountMcp}`,
  };
}

/**
 * Render the console for `user` in its current state — the single render path
 * for GET /console and every error re-render, so the first-run hero vs
 * checklist-plus-cards decision lives in exactly one place.
 */
export async function renderConsoleFor(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
  user: User,
  opts: {
    error?: string;
    notice?: string;
    firstRun?: FirstRunValues;
    deleteError?: string;
    /** A refused portal action (console-portal.ts), shown at the top of the page. */
    alert?: string;
    /** A key just minted on this page (console-portal.ts): shown once, and the page is then never cached. */
    mintedKey?: { name: string; vault: string; token: string };
    /** A refused key mint (console-portal.ts), shown in the API keys card where the form returns. */
    keyAlert?: string;
    /** Optional HTTP status override (e.g. 409 when an operator account attempts immediate self-erase). */
    status?: number;
  } = {},
): Promise<Response> {
  // Live vaults get cards; soft-deleted ones (T-700 F3) render apart, each with its undo time and button.
  const allVaults = await listVaultsForOwner(db, user.id);
  const vaults = allVaults.filter((v) => v.deletedAt === null);
  const deletedVaults = deletedVaultsOf(allVaults, deps.now?.() ?? new Date());
  const cards = vaults.map((v) => cardFor(v.name, deps));
  // Latest recorded usage per vault (the daily rollup's `vault_usage` rows,
  // usage.ts). A vault without a row yet — created since the last rollup, or
  // its read failed — renders the "appears within a day" line instead; the
  // plan line totals only what's recorded.
  const usage = await latestUsageForVaults(db, vaults.map((v) => v.name));
  for (const card of cards) {
    const row = usage.get(card.name);
    // Kept SPLIT by meter (#107): dbBytes → the notes graph, r2Bytes → the
    // attachment blobs. They are separate per-vault budgets, so the card renders
    // them as two meters; summing here is what hid the split.
    card.usage = row ? { notesBytes: row.dbBytes, attachmentBytes: row.r2Bytes, day: row.day } : null;
  }
  // Connected apps (T-476): who reaches each vault, each with a Disconnect button (console-leave.ts).
  const connections = await listConnectionsForVaults(db, user.id, cards.map((c) => c.name));
  for (const card of cards) {
    card.connections = (connections.get(card.name) ?? []).map((c) => ({
      clientId: c.client_id,
      name: c.client_name,
      access: c.access,
      everywhere: c.covers === "account",
      connectedAt: c.connected_at,
    }));
  }
  // History (Wave 4e): restore points from the D1 snapshot mirror — paid
  // plans see the list + restore doors; free plans see the teaser (their
  // rolling weekly is OUR disaster-recovery artifact, never surfaced).
  if (PLAN_SPECS[livePlan(user.plan, billingModeOf(deps))].restore) {
    const snapshots = await listSnapshotsForVaults(db, vaults.map((v) => v.name));
    for (const card of cards) {
      const rows = snapshots.get(card.name) ?? [];
      card.history = {
        kind: "restore-points",
        entries: rows.map((r) => ({ key: r.key, takenAt: r.takenAt, bytes: r.bytes, ranks: r.ranks })),
      };
    }
  } else {
    for (const card of cards) card.history = { kind: "teaser" };
  }
  const recorded = [...usage.values()];
  const totalUsedBytes =
    recorded.length > 0 ? recorded.reduce((sum, r) => sum + r.dbBytes + r.r2Bytes, 0) : null;
  // The account's API keys (account-keys.ts), newest last, each with its live state (revoked/expired read live) and its
  // last use asked of its vault, as GET /account/keys does (bounded by that call's timeout; a sleeping vault keeps D1's).
  // Read before building the checklist so active API keys across any vault tick "Connect your AI" (P2, T-592).
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const appKeys = (await appKeyRowsFresh(db, deps, user.id, now)).map((r) => ({
    name: r.name,
    reach: keyReach(r),
    status: r.revoked_at ? ("revoked" as const) : r.expires_at <= nowIso ? ("expired" as const) : ("active" as const),
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  }));
  // Vaults shared with this user (F2, T-592), from sharedVaultsFor (what /account/shared lists) and the other doors.
  // A row opens only where the account door counts the person (sharedHereFor: a verified member); an unverified one
  // still sees the vault, with what to do, so an invited person never lands on "Name your vault" alone.
  const hereShared = new Map((await sharedHereFor(db, user.id)).map((m) => [m.vault, m]));
  const sharedVaults: ConsoleSharedVault[] = [
    ...(await sharedVaultsFor(db, deps, user.id)).flatMap((v) => {
      const m = hereShared.get(v.name);
      // Verified but not counted (the owner's own row, say): nothing to open, nothing to do, so no row.
      if (!m && user.emailVerified) return [];
      return [{
        name: v.name,
        role: v.level,
        aiAccess: m ? aiLevelHere(m) : ("read" as const),
        from: v.from,
        needsEmailVerified: !user.emailVerified,
        openUrl: `${deps.appOrigin}/?add=${encodeURIComponent(v.url)}`,
        manageUrl: sharedVaultPage(deps, v.name),
      }];
    }),
    ...(await doorMembershipsFor(db, deps, user.id)).map((m) => ({
      name: doorVaultRef(m),
      role: m.can,
      aiAccess: aiLevel(m),
      from: m.from_name,
      needsEmailVerified: !user.emailVerified,
      openUrl: `${deps.appOrigin}/?add=${encodeURIComponent(`${m.door}/vault/${m.vault}`)}`,
      manageUrl: doorSharePage(deps, m),
    })),
  ];
  // The checklist card renders once a vault exists, until dismissed. Its doors
  // open the FIRST (oldest) vault — the one the first-run flow created.
  // P2 (T-592): `connect-ai` also ticks whenever the user has any active OAuth app or active API key across ANY vault.
  let checklist = null;
  let checklistHidden = false;
  if (cards.length > 0) {
    const state = await getChecklistState(db, user.id);
    checklistHidden = state.hidden;
    if (!state.hidden) {
      const hasActiveAi =
        cards.some((c) => (c.connections?.length ?? 0) > 0) ||
        appKeys.some((k) => k.status === "active");
      const done = new Set(state.done);
      if (hasActiveAi) done.add("connect-ai");
      checklist = {
        done,
        vault: cards[0]!,
        // Quiet one-liner in the card footer; dismissed with the card. 2FA
        // stays a surfaced OPTION, never a wall.
        showTwoFactorNudge: !(await isTotpEnrolled(db, user.id)),
      };
    }
  }
  // Trial-tier banner + card-badge state (trial users only). The tier the trial
  // currently mirrors is entitlementPlanFor(plan, pending) — a paid pending tier
  // → that tier; the signup default (pending='expired'/null) → Plus (the trial
  // spec mirrors Plus), flagged `isDefault` so the banner reads honestly. Days
  // left come from the plan_downgrade_at clock.
  let trial: {
    tierLabel: string;
    isDefault: boolean;
    daysLeft: number | null;
    currentTier: "entry" | "standard" | "plus" | "power";
  } | null = null;
  if (user.plan === "trial") {
    const effective = entitlementPlanFor(user.plan, user.pendingPlan, billingModeOf(deps));
    const isDefault = !isPaidTier(effective);
    const currentTier = isPaidTier(effective) ? effective : "plus";
    const nowMs = now.getTime();
    const daysLeft = user.planDowngradeAt
      ? Math.max(0, Math.ceil((Date.parse(user.planDowngradeAt) - nowMs) / 86_400_000))
      : null;
    trial = { tierLabel: PLAN_SPECS[currentTier].label, isDefault, daysLeft, currentTier };
  }
  const csrf = ensureCsrfToken(req);
  const vaultLimit = vaultLimitFor(user, billingModeOf(deps), doorOf(deps));
  const headers: Record<string, string> = csrfExtra(csrf.setCookie);
  // A key is shown once: the page that holds it is never stored by a browser or a cache.
  if (opts.mintedKey) headers["cache-control"] = "no-store";
  return htmlResponse(
    renderConsole({
      email: user.email,
      displayName: user.displayName,
      vaults: cards,
      sharedVaults,
      vaultLimit,
      appKeys,
      mintedKey: opts.mintedKey ?? null,
      keyAlert: opts.keyAlert,
      deletedVaults,
      csrfToken: csrf.token,
      error: opts.error,
      notice: opts.notice,
      checklist,
      trial,
      // Dismissed → the quiet "Show setup guide" footer link brings it back.
      showChecklistRestore: checklistHidden,
      firstRun: opts.firstRun,
      // Open beta: an `expired` row renders as the beta (livePlan) — the floor
      // copy, the zero-vault wall and the reactivate line are unreachable.
      plan: livePlan(user.plan, billingModeOf(deps)),
      billingMode: billingModeOf(deps),
      // Open beta: only an existing PAYING subscriber keeps a billing door.
      subscriberPortal: isExistingSubscriber(user.plan, user.stripeSubscriptionId),
      // Honest paid-until surface: a scheduled downgrade to the expired floor
      // (the trial clock, a promo comp's expiry, or a real subscription's
      // scheduled cancel) shows its date on the plan line — never a silent cliff.
      planUntil: user.pendingPlan === "expired" && user.planDowngradeAt ? user.planDowngradeAt : null,
      totalUsedBytes,
      // Billing doors (Wave 4d): Upgrade for free users / Manage billing for
      // paid users WITH a Stripe customer (comped accounts have none) — both
      // only while billing is configured (billing-config.ts; unconfigured =
      // today's deploy = the teaser stays and no billing UI exists).
      billingConfigured: deps.billingConfigured === true,
      // Interim MOCK path (mock-payments): non-prod + no real Stripe (or the
      // explicit MOCK_BILLING flag). Upgrade buttons then POST the mock
      // endpoint + a "test mode" label; ALWAYS false in production.
      mockBillingEnabled: deps.mockBillingEnabled === true,
      hasBillingAccount: user.stripeCustomerId !== null,
      // Trial/expired with no live subscription → the tier chooser + promo box
      // render; a paid tier gets Manage-billing; a live sub gets neither.
      canCheckout: canStartCheckout(user.plan),
      // At (or over — grandfathered) the account's vault limit (vaultLimitFor): the create form
      // gives way to the friendly at-cap note. The POST handler is the real
      // gate; this just keeps the UI honest.
      atVaultCap: cards.length >= vaultLimit,
      pendingPlan: user.pendingPlan,
      vaultLimitOverride: activeVaultLimitOverride(user, billingModeOf(deps)),
      door: doorOf(deps),
      // Operators get the quiet Admin header link (the surface itself 404s
      // for everyone else — admin.ts).
      isOperator: user.role === "operator",
      // the page says what it is, with the way back to the app (ui.ts `appOrigin`)
      appOrigin: deps.appOrigin,
      deleteError: opts.deleteError,
      alert: opts.alert,
      hasSubscription: user.stripeSubscriptionId !== null,
    }),
    opts.status ?? 200,
    headers,
  );
}

/**
 * Billing feedback rides the redirect as allowlisted CODES (the admin.ts
 * pattern) — the query string is user-editable, so it can only ever pick
 * from this fixed copy, never inject its own text.
 */
const BILLING_ERRORS: Record<string, string> = {
  session: "Your session expired. Please try again.",
  invalid: "Invalid request. Please try again.",
  already: "You're already on a paid plan — use Manage billing to make changes.",
  "no-billing": "This account has no billing profile to manage. Write hello@parachute.computer if something looks off.",
  stripe: "Couldn't reach the payment provider just now. Please try again in a moment.",
  // Open beta (BILLING_MODE unset/open_beta): every billing door answers this.
  paused: OPEN_BETA_LONG,
};

/**
 * Promo-code feedback (promo.ts handlePromoRedeemPost) — same allowlisted-code
 * pattern; the four distinct refusals each get their own honest copy.
 */
const PROMO_ERRORS: Record<string, string> = {
  session: "Your session expired. Please try again.",
  invalid: "That code isn't one we recognize — check the spelling and try again.",
  exhausted: "That code has been fully redeemed — every spot is taken. Write hello@parachute.computer if you think that's wrong.",
  "already-used": "This account has already redeemed a code — codes are one per account.",
  "already-paid": "You're already on a paid plan, so there's nothing for a code to add.",
  paused: OPEN_BETA_LONG,
};

/**
 * Pick-a-plan (POST /console/plan) feedback — the same allowlisted-code pattern.
 * `reactivate` is the load-bearing refusal: an EXPIRED user can't get a free
 * paid tier here (only a live trial re-mirrors for free), so they're pointed at
 * checkout instead of being silently un-frozen.
 */
const PLAN_ERRORS: Record<string, string> = {
  session: "Your session expired. Please try again.",
  invalid: "That plan isn't one we recognize. Please try again.",
  reactivate: "Your trial has ended — add a payment method to pick a plan again. Your notes stay readable and exportable anytime.",
  already: "You're already on a paid plan — use Manage billing to change tiers.",
  paused: OPEN_BETA_LONG,
};

export async function handleConsoleGet(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  const vaults = await listActiveVaultsForOwner(db, user.id);
  const params = new URL(req.url).searchParams;
  const created = params.get("created");
  // Render the pack notice only for a vault this user actually owns — the
  // param is user-editable (it's escaped either way; this just keeps a crafted
  // ?pack_added=whatever from painting a false success banner).
  const packAdded = params.get("pack_added");
  const packVault = packAdded && vaults.some((v) => v.name === packAdded) ? packAdded : null;
  // Restore success notice — only for a vault this user actually owns (the
  // param is user-editable; same rule as pack_added). The attachments caveat
  // rides the success message: honesty at the exact moment it matters.
  const restoredParam = params.get("restored");
  const restoredVault = restoredParam && vaults.some((v) => v.name === restoredParam) ? restoredParam : null;
  // The file counts ride the redirect as numbers (clamped, like the import's); absent from an older vault worker.
  const restoredFiles = params.has("files") ? Math.max(0, Math.trunc(Number(params.get("files"))) || 0) : null;
  const restoredMissing = Math.max(0, Math.trunc(Number(params.get("files_missing") ?? "")) || 0);
  const restoreNotice = restoredVault
    ? `Snapshot restored into "${restoredVault}" — a new vault; the original is untouched.` +
      (restoredFiles !== null && restoredFiles > 0
        ? ` ${restoredFiles} attachment ${restoredFiles === 1 ? "file" : "files"} came back.`
        : "") +
      (restoredFiles !== null && restoredMissing > 0
        ? ` ${restoredMissing} ${restoredMissing === 1 ? "file wasn't" : "files weren't"} there any more; ${restoredMissing === 1 ? "its note keeps its reference" : "their notes keep their references"}.`
        : "") +
      (params.get("format") === "1" ? ` ${FORMAT_1_RESTORE_NOTE}` : "")
    : null;
  // Import success notice — only for a vault this user actually owns (the param
  // is user-editable; same rule as restored/pack_added). The note count + any
  // attachment caveat ride the redirect as numbers (clamped defensively).
  const importedParam = params.get("imported");
  const importedVault = importedParam && vaults.some((v) => v.name === importedParam) ? importedParam : null;
  const importedNotes = Math.max(0, Math.trunc(Number(params.get("notes") ?? "")) || 0);
  const importedSkipped = Math.max(0, Math.trunc(Number(params.get("skipped") ?? "")) || 0);
  const importNotice = importedVault
    ? `Imported into "${importedVault}" — ${importedNotes} ${importedNotes === 1 ? "note is" : "notes are"} ready.` +
      (importedSkipped > 0
        ? ` Heads up: ${importedSkipped} attachment ${importedSkipped === 1 ? "file" : "files"} couldn't be carried over — the notes and their references are in, but ${importedSkipped === 1 ? "the file itself is" : "the files themselves are"} not.`
        : "")
    : null;
  // Promo success copy renders from the ROW (plan + plan_downgrade_at), never
  // from the query string — the param only picks the message; the date is the
  // stored truth (honest even on a stale/replayed URL).
  const promoRedeemed =
    params.get("promo_redeemed") && isPaidTier(user.plan) && user.planDowngradeAt
      ? `Code redeemed — you're on the ${PLAN_SPECS[user.plan].label} plan until ${user.planDowngradeAt.slice(0, 10)}. Welcome aboard.`
      : null;
  // Pick-a-plan confirmation (POST /console/plan) — rendered from the STORED
  // truth, never the query string: only when the user is a trial whose
  // pending_plan actually names the tier the param claims (an honest banner even
  // on a stale/replayed URL, the promo pattern).
  const planChosenParam = params.get("plan_chosen") ?? "";
  const planChosen =
    isPlanId(planChosenParam) &&
    isPaidTier(planChosenParam) &&
    user.plan === "trial" &&
    user.pendingPlan === planChosenParam
      ? trialTierChosenMessage(planChosenParam)
      : null;
  // Disconnect confirmation (console-leave.ts) — only for a vault this user owns (same rule as pack_added).
  const disconnectedParam = params.get("disconnected");
  const disconnectedVault =
    disconnectedParam && vaults.some((v) => v.name === disconnectedParam) ? disconnectedParam : null;
  const disconnectedNotice = disconnectedVault
    ? params.get("everywhere")
      ? "Disconnected. It can no longer reach any of your vaults."
      : `Disconnected. It can no longer reach ${disconnectedVault}.`
    : null;
  const notice = disconnectedNotice
    ? disconnectedNotice
    : created
    ? `Your vault "${created}" is ready — open your notes, or connect your AI below.`
    : importNotice
    ? importNotice
    : restoreNotice
      ? restoreNotice
      : packVault
      ? `Surface Starter added to ${packVault} — ask your connected AI to read it.`
      : promoRedeemed
        ? promoRedeemed
        : planChosen
        ? planChosen
        : params.get("mock_upgraded")
        ? `Test purchase complete — no real charge. You're on the ${PLAN_SPECS[user.plan].label} plan now (mock billing; the caps and any voice entitlement lifted exactly as a real payment would).`
        : params.get("upgraded")
          ? "Thanks — payment received. Your plan activates the moment Stripe's confirmation lands (usually seconds)."
          : params.get("checkout_canceled")
            ? "Checkout canceled — nothing changed."
            : undefined;
  const error =
    BILLING_ERRORS[params.get("billing_err") ?? ""] ??
    PROMO_ERRORS[params.get("promo_err") ?? ""] ??
    PLAN_ERRORS[params.get("plan_err") ?? ""];
  return renderConsoleFor(db, req, deps, user, { notice, error });
}

/**
 * POST /console/plan — pick or change the tier your TRIAL mirrors, with NO
 * Stripe. Picking a tier only sets the internal `pending_plan` that drives which
 * caps the trial mirrors (entitlementPlanFor); it needs no card. Card entry
 * (checkout) is the separate `/billing/*` path.
 *
 * Trust boundary: session + CSRF + same-origin (the console write boundary).
 * Gating (canStartCheckout-shaped): only trial/expired accounts with no live
 * subscription reach the effect; a paid tier / live-sub uses the Stripe portal.
 *
 * THE LOAD-BEARING GUARD: only a live TRIAL user re-mirrors for FREE. An EXPIRED
 * user must NOT get a free paid tier here — that would silently un-freeze a
 * churned/lapsed account without payment. They're pointed at checkout
 * (`plan_err=reactivate`) instead; pending_plan/plan stay untouched (still
 * frozen). Effect for a trial: set `pending_plan=<tier>` (KEEP plan_downgrade_at
 * — changing tier mid-trial doesn't reset or extend the trial clock), then
 * re-apply the entitlement so the two-meter caps + voice update immediately
 * across every owned vault. The expiry sweep still floors this trial to expired
 * (billing-lifecycle.ts #84 guard) — picking a paid tier is a preview, not a
 * free upgrade.
 */
export async function handleChoosePlanPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  // Open beta: there is no tier to pick — everyone gets the beta limits.
  if (billingModeOf(deps) !== "paid") return redirectResponse("/console?plan_err=paused");
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return redirectResponse("/console?plan_err=session");
  }
  const raw = String(form.get("plan") ?? "");
  if (!isPlanId(raw) || !isPaidTier(raw)) {
    return redirectResponse("/console?plan_err=invalid");
  }
  // A paid tier / live subscriber changes plans through the Stripe portal, not
  // here (canStartCheckout: trial | expired only).
  if (!canStartCheckout(user.plan)) {
    return redirectResponse("/console?plan_err=already");
  }
  // THE GUARD: only a live trial re-mirrors for free. Expired → pay to reactivate.
  if (user.plan !== "trial") {
    return redirectResponse("/console?plan_err=reactivate");
  }
  // Set the chosen tier as the pending plan — KEEP the plan_downgrade_at clock.
  // CONDITIONAL WRITE AS GUARD (the runBillingSweep #84 pattern): the `plan !=
  // 'trial'` check above was read from the session snapshot, so the expiry sweep
  // could FLOOR this user to `expired` in the read→write window. Pin the write to
  // `plan = 'trial'` so a raced-to-expired row can't be re-mirrored to a paid
  // tier — changes=0 means the sweep won reading, we must NOT push the chosen
  // tier's caps (that would un-freeze the now-expired vault at paid caps: the
  // exact bug). Point them at checkout instead, row untouched.
  const write = await db
    .prepare("UPDATE users SET pending_plan = ? WHERE id = ? AND plan = 'trial'")
    .bind(raw, user.id)
    .run();
  if ((write.meta.changes ?? 0) === 0) {
    return redirectResponse("/console?plan_err=reactivate");
  }
  // Re-push the (now chosen-tier) entitlement into every owned vault so caps +
  // voice update immediately (applyPlanToVaults reads the fresh row →
  // entitlementPlanFor(trial, <tier>) = <tier>'s spec). Best-effort per vault.
  await applyPlanToVaults(db, deps, user.id);
  return redirectResponse(`/console?plan_chosen=${encodeURIComponent(raw)}`);
}

/**
 * The create-vault POST is progressively enhanced: the create-form JS submits
 * with `X-Requested-With: fetch` so it can play the "building → ready" moment
 * and navigate itself. Detected here so the JSON variant kicks in ONLY for
 * those requests — a classic (no-JS) form POST names neither signal and stays
 * byte-identical to before. `Accept: application/json` is honored too (explicit
 * + testable); a browser navigation's Accept lists a wildcard media range but
 * never the literal `application/json`, so it isn't misread as a fetch.
 */
function prefersJson(req: Request): boolean {
  if ((req.headers.get("x-requested-with") ?? "").toLowerCase() === "fetch") return true;
  return (req.headers.get("accept") ?? "").includes("application/json");
}

export async function handleCreateVaultPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  const wantsJson = prefersJson(req);
  const form = await req.formData();
  const rawName = String(form.get("name") ?? "");
  // Preserve the entered name across a validation-error re-render. (Legacy
  // clients may still POST `notes_app`/`first_note` from the old first-run
  // form — we simply never read them: extra fields are ignored, never a 400.)
  const firstRun: FirstRunValues = { name: rawName };
  // A create failure: JSON `{ error }` for the fetch path (the JS drops back to
  // the form and shows it), else the full re-rendered console with the error.
  const fail = (msg: string): Response | Promise<Response> =>
    wantsJson ? jsonResponse({ error: msg }) : consoleError(db, req, deps, user, msg, firstRun);
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return fail("Your session expired. Please try again.");
  }
  // Plan vault-count gate (plans.ts). `>=` grandfathers users already OVER a
  // cap (e.g. accounts predating plans): they keep and use every vault they
  // own — reads, tokens, everything — but can't create more until under the
  // cap. Benign TOCTOU: two concurrent creates can both pass the count — a
  // one-vault overshoot, reconciled by the same rule on the next attempt.
  // TODO(console-launch): the expired+zero-vault create trap — an expired user
  // with no vaults has vault_count=0, so 0 >= 0 always refuses here with the
  // at-cap message even though they've never made a vault. Give them a distinct
  // "pick a plan to create your first vault" path instead of the cap wall.
  const had = await countVaultsForOwner(db, user.id);
  if (had >= vaultLimitFor(user, billingModeOf(deps), doorOf(deps))) {
    return fail(vaultCapMessage(user.plan, billingModeOf(deps), user.pendingPlan, user.vaultLimitOverride, doorOf(deps)));
  }
  try {
    const vault = await createVault(db, rawName, user.id, deps.now?.() ?? new Date());
    // Push the plan's storage cap + voice entitlement into the new vault's DO
    // config (the internal seam — vault-call.ts). A TRIAL pushes the CHOSEN
    // tier's spec when pending_plan names one (plans.ts entitlementPlanFor).
    // Best-effort by the same contract as the first note: a hiccup leaves the
    // DO on the (more generous) env default, never fails creation;
    // applyPlanToVaults / the backfill reconcile.
    await pushVaultCap(db, deps, user.id, vault.name, planEntitlement(entitlementPlanFor(user.plan, user.pendingPlan, billingModeOf(deps))));
    // Land the user straight in their notes, not back on the console (the
    // 2026-07-08 onboarding decision). No-JS: 303 so the form POST resolves to a
    // GET on the cross-origin Notes deep-link. Fetch path: hand the URL back as
    // JSON (a fetch can't follow that cross-origin redirect past CORS) — the JS
    // plays its brief "ready" beat then navigates via window.location. The
    // console stays reachable for plan/billing management either way.
    const notesUrl = cardFor(vault.name, deps).notesUrl;
    return wantsJson ? jsonResponse({ redirect: notesUrl }) : appDeepLinkRedirect(notesUrl, deps, 303);
  } catch (err) {
    if (err instanceof VaultNameInvalidError) {
      const msg =
        err.reason === "reserved"
          ? "That name is reserved. Please choose another."
          : "Use 2–63 characters: lowercase letters, numbers, and hyphens (starting with a letter or number).";
      return fail(msg);
    }
    if (err instanceof VaultNameTakenError) {
      return fail("That vault name is already taken.");
    }
    throw err;
  }
}

// --- the export door (launch-flow fix 1) -------------------------------------

/**
 * POST /console/vaults/export — the "export anytime" promise, delivered as a
 * console door: stream the vault worker's `GET /api/export` tarball back to
 * the browser as a download.
 *
 * Same trust boundary as every console write (session + CSRF + same-origin +
 * ownership), then THE SAME MINT SEAM as the packs button ({@link callVaultApi}
 * — a 60s aud-pinned first-party token, here `vault:<name>:read`, spent on one
 * server-side GET). Chosen over a 302-with-token: no bearer token ever lands
 * in a URL / browser history / access log, and the browser needs no CORS or
 * redirect handling — the POST's response IS the file
 * (`Content-Disposition: attachment`, streamed through, not buffered).
 *
 * An unowned/unknown vault gets the router-shaped 404 (one response for both —
 * no ownership oracle; only a crafted request can reach it, the UI only offers
 * owned vaults).
 */
export async function handleExportPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return consoleError(db, req, deps, user, "Your session expired. Please try again.");
  }
  const vaultName = String(form.get("vault") ?? "").trim().toLowerCase();
  if (!vaultName || !(await userOwnsVault(db, user.id, vaultName))) {
    return routerNotFound();
  }

  let res: Response;
  try {
    res = await callVaultApi(db, deps, {
      userId: user.id,
      vaultName,
      method: "GET",
      apiPath: "/api/export",
      verb: "read",
    });
  } catch (err) {
    console.warn(
      `event=export_unreachable vault=${vaultName} error=${err instanceof Error ? err.message : String(err)}`,
    );
    return consoleError(db, req, deps, user, "Couldn't reach your vault just now. Please try again.");
  }
  if (!res.ok || !res.body) {
    console.warn(`event=export_failed vault=${vaultName} status=${res.status}`);
    return consoleError(db, req, deps, user, "Couldn't export just now. Please try again.");
  }

  // <vault>-export-<date>.tar — vault names are validated slugs ([a-z0-9-],
  // vaults.ts), so the filename needs no further escaping.
  const day = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const headers = new Headers({
    "content-type": "application/x-tar",
    "content-disposition": `attachment; filename="${vaultName}-export-${day}.tar"`,
  });
  const len = res.headers.get("content-length");
  if (len) headers.set("content-length", len);
  return new Response(res.body, { status: 200, headers });
}

// --- the import door (the other half of the portability promise) -------------

function importTooLargeMessage(): string {
  return `That export is over the ${MAX_IMPORT_MIB} MiB import limit. For a larger vault, write hello@parachute.computer — or use the CLI import on self-host.`;
}

/**
 * The friendly copy for a failed import forward/replay. We NEVER free the vault
 * name on failure, so the message reassures the caller: the name is theirs,
 * and a retry reuses it. Part of the upload may have landed (the DO commits a
 * big import in chunks, T-318); the retry's blow-away replaces it. Vault names are validated slugs (`[a-z0-9-]`), so the name
 * needs no HTML escaping here.
 */
function importFailedMessage(vaultName: string): string {
  return (
    `Import failed. The vault name "${vaultName}" is reserved for you; ` +
    `retrying the import will reuse it and replace anything that landed.`
  );
}

/**
 * Render a friendly import-failure page, falling back to a dependency-free plain
 * response if the console re-render itself throws (its DB reads could hiccup, and
 * there is no Hono onError to catch an escaped exception). Either way the caller
 * sees the message, never a bare 500.
 */
async function importFailureResponse(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
  user: User,
  message: string,
): Promise<Response> {
  try {
    return await consoleError(db, req, deps, user, message);
  } catch (err) {
    logForwardFailed(user.id, "-", `render_failed:${err instanceof Error ? err.message : String(err)}`);
    return new Response(message, {
      status: 200,
      headers: { "content-type": "text/plain; charset=UTF-8" },
    });
  }
}

/**
 * POST /console/vaults/import — upload a Parachute export (.tar), get a NEW
 * vault with those notes. The other half of the export door: the portability
 * promise runs in both directions.
 *
 * The user-facing trust boundary mirrors the create door (an import CREATES a
 * vault): session + CSRF + same-origin + vault-name validation identical to
 * create + the account's vault limit (vaultLimitFor; expired, 0, is refused here
 * exactly as create refuses it). Then: create (or, for a retry, REUSE) the
 * target vault → push the plan cap → forward the tar to the target DO's
 * `POST /api/internal/import` through the mint seam (first-party admin,
 * aud-pinned, 60s — same seam as restore/packs, carrying raw bytes). On success:
 * redirect with the note count for the success notice.
 *
 * Failure posture — restore-door parity, NEVER free the name: on ANY
 * forward/replay failure the ownership row PERSISTS. Freeing a name whose DO may
 * still hold the just-uploaded data would let ANOTHER account claim it via the
 * create door and — the vault already set up — read the previous
 * uploader's notes (cross-account exposure, the exact class this door prevents).
 * The name stays the caller's; a retry re-imports into the SAME vault and
 * converges via the DO's blow-away purge.
 *
 * Reuse is GATED by `vaults.import_pending_at` (migration 0019): the create
 * branch stamps it, import success clears it, and ONLY a still-flagged row —
 * one that exists solely because a previous import attempt failed — may be
 * reused. A same-owner name WITHOUT the flag is a real, populated vault the
 * user typed by accident; blow-away importing into it would be same-account
 * data loss, so it gets the same "already taken" refusal as a cross-account
 * name. A flagged row whose earlier attempt PARTIALLY imported is exactly the
 * retry case — blow-away converges.
 *
 * Body-size: an oversize upload is refused early on Content-Length (before the
 * multipart parse), again on the extracted file size, and finally by the vault
 * worker's own 413 — three fences, one friendly message.
 */
export async function handleImportPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const startedMs = Date.now();
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");

  // Refuse an oversize upload before parsing the multipart body (item 8). A
  // browser always sends Content-Length for a file POST; an absent/spoofed one
  // is caught again below and by the vault worker.
  const declaredLen = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > MAX_IMPORT_BYTES) {
    return consoleError(db, req, deps, user, importTooLargeMessage());
  }

  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return consoleError(db, req, deps, user, "Your session expired. Please try again.");
  }
  const rawName = String(form.get("vault_name") ?? "");
  const file = form.get("tarball");

  // workers-types under-types FormData.get as `string | null` (no File), but a
  // multipart file field is a Blob-like at runtime. Guard the string/null cases;
  // treat the remainder as a Blob (arrayBuffer() reads the bytes).
  if (file === null || typeof file === "string") {
    return consoleError(db, req, deps, user, "Choose a Parachute export file (.tar) to import.");
  }
  const buf = await (file as unknown as Blob).arrayBuffer();
  if (buf.byteLength === 0) {
    return consoleError(db, req, deps, user, "That file was empty — choose a Parachute export (.tar).");
  }
  if (buf.byteLength > MAX_IMPORT_BYTES) {
    return consoleError(db, req, deps, user, importTooLargeMessage());
  }

  // Reuse-or-create, the account's vault limit, the forward and the retry gate are the account door's too
  // (import-door.ts). A failed import never frees the name: the row stays this caller's and a retry converges.
  const result = await importAsOwner(db, deps, user, rawName, buf, startedMs);
  if (result.kind === "name_taken") return consoleError(db, req, deps, user, "That vault name is already taken.");
  if (result.kind === "invalid_name") {
    return consoleError(
      db,
      req,
      deps,
      user,
      result.reason === "reserved"
        ? "That name is reserved. Please choose another."
        : "Use 2–63 characters: lowercase letters, numbers, and hyphens (starting with a letter or number).",
    );
  }
  if (result.kind === "vault_limit") return consoleError(db, req, deps, user, result.message);
  if (result.kind === "too_large") return importFailureResponse(db, req, deps, user, importTooLargeMessage());
  if (result.kind === "refused" && result.said) {
    // The vault said why it can't read this file and what to do (T-700 F7): a newer export format, or not an export.
    return importFailureResponse(db, req, deps, user, `${result.said.message} ${result.said.hint} The vault name "${result.vaultName}" stays yours.`);
  }
  if (result.kind !== "landed") return importFailureResponse(db, req, deps, user, importFailedMessage(result.vaultName));
  const { vaultName, notes, skipped } = result;
  return redirectResponse(
    `/console?imported=${encodeURIComponent(vaultName)}&notes=${notes}&skipped=${skipped}`,
  );
}

// --- snapshot restore (Wave 4e — paid plans only) -----------------------------

/** The router's own 404 shape (the admin pattern) — for surfaces that don't
 *  exist for this caller: restore without the plan entitlement, export of a
 *  vault the session doesn't own. */
function routerNotFound(): Response {
  return new Response("404 Not Found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=UTF-8" },
  });
}

/**
 * POST /console/vaults/restore — restore a snapshot into a NEW vault.
 *
 * The user-facing trust boundary, in order:
 *   1. session; 2. PLAN entitlement (plans.ts `restore`) — free plans get the
 *   router-shaped 404, the surface doesn't exist for them (the admin
 *   pattern); 3. CSRF + same-origin; 4. ownership of the SOURCE vault;
 *   5. the snapshot key must be a mirrored restore point of that vault;
 *   6. the plan's vault-count cap (restore CREATES a vault — friendly
 *   refusal at the cap).
 *
 * Then: claim `<vault>-restored-<date>`, push the plan cap, and have the
 * target DO replay the tarball (snapshots.ts callVaultRestore → POST
 * /api/internal/restore, blow-away import). The SOURCE vault is never touched
 * — the DO enforces that too (restore_into_self → 400). A failed replay keeps
 * the target row (its content is the owner's own snapshot data; retrying
 * converges) and reports honestly.
 *
 * Reuse is gated like the import door's: the target is created flagged
 * `import_pending_at` (with the restore door's own marker, so neither door
 * replays into the other's unfinished vault), success clears the flag, and
 * only a still-flagged restore target of this owner (an attempt that didn't
 * finish) is replayed into again — a
 * retry never burns a second slot. A finished restore is the owner's vault
 * now, maybe written to since, so a second same-day restore takes
 * `…-restored-<date>-2` (then -3, …) instead of wiping it. An unflagged row
 * made before restores carried the flag counts as finished.
 */
/** Same-day restores of one vault before the console asks to wait a day. */
const MAX_SAME_DAY_RESTORES = 20;

/**
 * What the vault says about its last restore. "unfinished": it did NOT land
 * (failed, interrupted by a reset, never started), so replaying into it again
 * is the retry. One still running counts too: the vault's import lock refuses
 * the second replay (a double submit gets "try again", not a second vault).
 * "finished": the vault answered and the restore landed. "unknown": no
 * answer; never replay into it (it may hold the owner's writes), but don't
 * call it finished either. Never throws.
 */
async function restoreOutcome(
  db: D1Database,
  deps: OAuthDeps,
  userId: string,
  vaultName: string,
): Promise<"unfinished" | "finished" | "unknown"> {
  try {
    const res = await callVaultImportStatus(db, deps, userId, vaultName);
    if (!res.ok) return "unknown";
    const rec = (await res.json()) as { state?: unknown; kind?: unknown };
    if (rec.state === "none") return "unfinished";
    if (rec.kind === "restore" && (rec.state === "failed" || rec.state === "interrupted" || rec.state === "running")) {
      return "unfinished";
    }
    return rec.state === "done" ? "finished" : "unknown";
  } catch {
    return "unknown";
  }
}

export async function handleRestorePost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  const spec = PLAN_SPECS[livePlan(user.plan, billingModeOf(deps))];
  if (!spec.restore) return routerNotFound();
  // The new vault a restore makes counts against the same limit as any other
  // creation (a former Power subscriber keeps ten in open beta).
  const vaultLimit = vaultLimitFor(user, billingModeOf(deps), doorOf(deps));

  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return consoleError(db, req, deps, user, "Your session expired. Please try again.");
  }
  const vaultName = String(form.get("vault") ?? "").trim().toLowerCase();
  const key = String(form.get("key") ?? "");
  if (!vaultName || !(await userOwnsVault(db, user.id, vaultName))) {
    return consoleError(db, req, deps, user, "You can only restore a vault you own.");
  }
  if (!(await isKnownSnapshot(db, vaultName, key))) {
    return consoleError(db, req, deps, user, "That restore point wasn't recognized — reload and try again.");
  }

  const r = await restoreSnapshotCore(db, deps, user, vaultName, key, vaultLimit);
  if (!r.ok) return consoleError(db, req, deps, user, r.message);
  const files = r.files ? `&files=${r.files.copied}&files_missing=${r.files.missing}` : "";
  const format = r.format === 1 ? "&format=1" : "";
  return redirectResponse(`/console?restored=${encodeURIComponent(r.target)}${files}${format}`);
}

/**
 * Restore one snapshot of `vaultName` into a NEW vault the owner holds (never over the old one): the core both the
 * console form (handleRestorePost) and the account API (POST /account/vaults/<name>/restore) run, once the caller
 * has checked the session or token, the plan's restore entitlement, ownership and the snapshot key.
 */
export async function restoreSnapshotCore(
  db: D1Database,
  deps: OAuthDeps,
  user: User,
  vaultName: string,
  key: string,
  vaultLimit: number,
): Promise<{ ok: true; target: string; format: number | null; files?: RestoreFiles } | { ok: false; status: number; error: string; message: string }> {
  const now = deps.now?.() ?? new Date();
  let targetName = "";
  let reuse = false;
  for (let n = 1; n <= MAX_SAME_DAY_RESTORES; n++) {
    const name = restoredVaultName(vaultName, now, n);
    const existing = await getVault(db, name);
    if (!existing) {
      targetName = name;
      break;
    }
    // Never a soft-deleted one (T-700 F3): a restore must not land in a vault being deleted.
    if (existing.ownerUserId === user.id && isRestorePending(existing) && existing.deletedAt === null) {
      const outcome = await restoreOutcome(db, deps, user.id, name);
      if (outcome === "unfinished") {
        targetName = name;
        reuse = true;
        break;
      }
      // The flag outlived a finished restore (its clear failed, or the answer
      // was lost after the vault committed): the owner's vault now. Drop the
      // stale flag (best-effort) and take the next name. With no answer, keep
      // the flag (a later restore may still converge into it) and move on.
      if (outcome === "finished") await clearImportPending(db, name, user.id).catch(() => undefined);
    }
    // A finished restore (the owner's vault now), an unfinished import, or a
    // name someone else holds: never replay into it.
  }
  if (!targetName) {
    return { ok: false, status: 409, error: "no_name", message: "Couldn't claim a name for the restored vault. Please try again tomorrow." };
  }
  if (!reuse) {
    // Restore creates a NEW vault — it counts against the account's vault limit (vaultLimitFor)
    // exactly like any other creation (same `>=` grandfathering rule).
    if ((await countVaultsForOwner(db, user.id)) >= vaultLimit) {
      return { ok: false, status: 409, error: "vault_limit", message: restoreAtCapMessage(user.plan, billingModeOf(deps), user.pendingPlan, user.vaultLimitOverride, doorOf(deps)) };
    }
    try {
      // Flagged so a retry after a failed replay may reuse it (cleared below).
      await createVault(db, targetName, user.id, now, { pending: "restore" });
    } catch (err) {
      if (err instanceof VaultNameTakenError || err instanceof VaultNameInvalidError) {
        return { ok: false, status: 409, error: "no_name", message: "Couldn't claim a name for the restored vault. Please try again." };
      }
      throw err;
    }
    // Same best-effort entitlement push as any vault creation (a miss leaves the
    // vault on its prior caps; applyPlanToVaults reconciles). Trial mirrors the
    // chosen tier (entitlementPlanFor), same as the create path.
    await pushVaultCap(db, deps, user.id, targetName, planEntitlement(entitlementPlanFor(user.plan, user.pendingPlan, billingModeOf(deps))));
  }

  let format: number | null = null;
  let files: RestoreFiles | undefined;
  try {
    ({ format, files } = await callVaultRestore(db, deps, user.id, targetName, vaultName, key));
  } catch (err) {
    console.warn(
      `event=restore_failed vault=${vaultName} target=${targetName} error=${err instanceof Error ? err.message : String(err)}`,
    );
    return { ok: false, status: 503, error: "restore_failed", message: `Restore didn't complete — please try again in a moment. (Retrying reuses "${targetName}"; it never touches "${vaultName}".)` };
  }
  // Finished: the target is the owner's vault now, never a retry target. A
  // D1 hiccup here must not turn the restore into an error; the residual (a
  // still-flagged restored vault a same-day retry could replay into) is logged.
  try {
    await clearImportPending(db, targetName, user.id);
  } catch (err) {
    console.error(
      `event=restore_flag_clear_failed vault=${vaultName} target=${targetName} error=${err instanceof Error ? err.message : String(err)}`,
    );
  }
  console.log(
    `event=restore_completed vault=${vaultName} target=${targetName}` +
      (files ? ` files_copied=${files.copied} files_released=${files.released} files_missing=${files.missing}` : ""),
  );
  return { ok: true, target: targetName, format, ...(files ? { files } : {}) };
}

// --- the getting-started checklist ------------------------------------------

/**
 * Where each checklist door goes after the mark-done write. Doors ① ② (and the
 * retired import-notes, from an old page) navigate out to the Notes PWA; the expandables (③ ④) and the dismissal
 * land back on the console. Computed against the user's FIRST vault (the one
 * the checklist card renders for).
 */
function checklistDestination(item: string, card: ConsoleVaultCard): string {
  if (item === "open-notes") return card.notesUrl;
  // Write-a-note lands on the new-note editor, not the notes home — the door
  // should open onto a blank page with the pen already in hand.
  if (item === "write-note") return card.writeUrl;
  if (item === "import-notes") return card.importUrl;
  return "/console";
}

/**
 * POST /console/checklist — mark a getting-started item done (or `hidden` to
 * dismiss the whole card), then 302 to the item's destination. The door IS the
 * mark: clicking "Open your notes" records open-notes and takes you there in
 * one gesture (form target opens the PWA in a new tab; the expandables post
 * via a tiny fetch on first open). Same trust boundary as every console
 * write: session + CSRF + same-origin.
 */
export async function handleChecklistPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return consoleError(db, req, deps, user, "Your session expired. Please try again.");
  }
  const item = String(form.get("item") ?? "");
  if (!isChecklistItem(item)) return redirectResponse("/console");
  const vaults = await listActiveVaultsForOwner(db, user.id);
  // No vault yet → nothing for a door to open; don't record phantom progress.
  if (vaults.length === 0) return redirectResponse("/console");
  await markChecklistItem(db, user.id, item, deps.now?.() ?? new Date());
  return appDeepLinkRedirect(checklistDestination(item, cardFor(vaults[0]!.name, deps)), deps);
}

/**
 * POST /console/checklist/restore — bring back a dismissed checklist card
 * (the quiet "Show setup guide" footer link). Deletes the reserved `hidden`
 * row; done rows survive, so progress renders exactly where it was left.
 * Same trust boundary as every console write: session + CSRF + same-origin.
 */
export async function handleChecklistRestorePost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return consoleError(db, req, deps, user, "Your session expired. Please try again.");
  }
  await unhideChecklist(db, user.id);
  return redirectResponse("/console");
}

// --- seed packs (POST /console/packs; the account page no longer shows its button, T-476 picks) ---

/**
 * Packs the console offers. Only `surface-starter` today (ratified 2026-07-02;
 * since T-476 no pack is seeded by default, each is added on demand). The vault worker's
 * POST /api/packs/:name is the general seam; this allowlist is what POST /console/packs
 * accepts (the account page no longer shows its button, T-476 picks).
 */
const CONSOLE_PACKS = new Set(["surface-starter"]);

/**
 * THE MINT SEAM lives in vault-call.ts (shared with the plan-cap push): mint a
 * 60s aud-pinned `vault:<name>:admin` token, spend it on one POST. Admin, not
 * write: this wrapper's only caller is pack-apply ({@link handleAddPackPost}),
 * and POST /api/packs/:name now requires `vault:admin` (cloud#134 A.1 review
 * follow-up — applySeedPack upserts tag schemas, the same operation
 * PUT /tags/:name is admin-gated for). Was `verb: "write"` before that fix;
 * left at write here, POST /console/packs would start 403ing itself.
 *
 * NOT first-party ({@link FIRST_PARTY_CLIENT_ID}) — stamped with
 * {@link PACK_APPLY_CLIENT_ID} instead (cloud#134 A.1 review, hardening
 * follow-up): admin verb + first-party client_id is ALSO exactly what
 * `internalForbidden` (vault-do.ts) treats as platform authority over
 * /api/internal/*. This mint has no business reaching that door, so it
 * deliberately doesn't carry the credential that would let it — the vault's
 * REST scope gate for packs checks scope only, never client_id, so this still
 * works. See PACK_APPLY_CLIENT_ID's doc comment in vault-call.ts for the full
 * story. NAMED `postVaultPackApply`, not the generic `postVaultApi`, on
 * purpose: it hardcodes admin verb + this specific client_id for its one
 * caller — a future console write call-site needs its OWN wrapper (or to call
 * {@link callVaultApi} directly), not a silent reuse of this one's platform-
 * adjacent shape.
 */
async function postVaultPackApply(
  db: D1Database,
  deps: OAuthDeps,
  userId: string,
  vaultName: string,
  apiPath: string,
  jsonBody?: unknown,
): Promise<Response> {
  return callVaultApi(db, deps, {
    userId,
    vaultName,
    method: "POST",
    apiPath,
    verb: "admin",
    clientId: PACK_APPLY_CLIENT_ID,
    jsonBody,
  });
}

/**
 * POST /console/packs — apply a seed pack to one of the user's vaults, via the
 * vault worker's POST /api/packs/:name through the shared mint seam
 * ({@link postVaultPackApply}). The user-facing trust boundary: session cookie
 * + CSRF + same-origin + ownership (`userOwnsVault` — the exact predicate
 * behind `unreachableNamedVaults` on the OAuth mint paths) — identical to creating
 * the vault itself.
 */
export async function handleAddPackPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return consoleError(db, req, deps, user, "Your session expired. Please try again.");
  }
  const vaultName = String(form.get("vault") ?? "").trim().toLowerCase();
  const pack = String(form.get("pack") ?? "");
  if (!CONSOLE_PACKS.has(pack)) {
    return consoleError(db, req, deps, user, "Unknown guide.");
  }
  // Ownership chokepoint — same predicate the OAuth mint paths enforce.
  if (!vaultName || !(await userOwnsVault(db, user.id, vaultName))) {
    return consoleError(db, req, deps, user, "You can only add guides to a vault you own.");
  }

  let res: Response;
  try {
    res = await postVaultPackApply(db, deps, user.id, vaultName, `/api/packs/${encodeURIComponent(pack)}`);
  } catch (err) {
    console.warn(
      `event=pack_apply_unreachable vault=${vaultName} pack=${pack} error=${err instanceof Error ? err.message : String(err)}`,
    );
    return consoleError(db, req, deps, user, "Couldn't reach your vault just now. Please try again.");
  }
  if (!res.ok) {
    console.warn(`event=pack_apply_failed vault=${vaultName} pack=${pack} status=${res.status}`);
    return consoleError(db, req, deps, user, "Couldn't add the guide just now. Please try again.");
  }
  // Idempotent on the vault side — "already there" is also a 200, so re-clicks
  // land on the same success notice instead of an error.
  return redirectResponse(`/console?pack_added=${encodeURIComponent(vaultName)}`);
}

async function consoleError(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
  user: User,
  message: string,
  firstRun?: FirstRunValues,
): Promise<Response> {
  return renderConsoleFor(db, req, deps, user, { error: message, firstRun });
}

// Re-exported for index.ts route wiring symmetry.
export { SESSION_COOKIE };
