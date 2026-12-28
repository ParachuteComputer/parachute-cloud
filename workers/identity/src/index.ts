/**
 * The Identity Worker — the authorization server for cloud vaults. Routes the
 * OAuth + discovery surface onto the pure `(db, req, deps)` handlers so the
 * conformance corpus can drive the same functions with an injected clock.
 *
 * Deps come from config (env.ISSUER / env.VAULT_BASE_DOMAIN), not the request
 * origin — the cloud issuer is a fixed configured origin.
 */
import { markSigningKeyCompromised } from "./signing-keys.ts";
import { handleAccountKeyMint, handleAccountKeyRevoke, handleAccountKeysList, withAnyOrigin } from "./account-keys.ts";
import { handleAccountPubkeyLink, handleAccountPubkeyUnlink, handleAccountPubkeysList } from "./account-pubkeys.ts";
import { Hono } from "hono";
import type { Env } from "./env.ts";
import {
  handleAddPackPost,
  handleChecklistPost,
  handleChecklistRestorePost,
  handleChoosePlanPost,
  handleConsoleGet,
  handleCreateVaultPost,
  handleExportPost,
  handleImportPost,
  handleLoginGet,
  handleLoginPost,
  handleLogoutPost,
  handleRestorePost,
  handleSignupGet,
  handleSignupPost,
} from "./console.ts";
import { handleConsoleDeletePost, handleConsoleDisconnectPost, handleConsoleVaultUndoPost } from "./console-leave.ts";
import {
  handleConsoleDisplayNamePost,
  handleConsoleKeyMintPost,
  handleConsoleKeyRevokePost,
  handleConsoleSignOutEverywherePost,
  handleConsoleVaultDeletePost,
} from "./console-portal.ts";
import {
  handleCodeVerifyPost,
  handleHandleClaimPost,
  handleLogin2faGet,
  handleLogin2faPost,
  handleMagicRequestPost,
  handleMagicVerifyGet,
  handleSecurityGet,
  handleSecurityPost,
} from "./auth-handlers.ts";
import {
  handleAdminOverviewGet,
  handleAdminSetPlanPost,
  handleAdminDailyJsonGet,
  handleAdminSetVaultLimitPost,
  handleAdminSuspendPost,
  handleAdminUsersGet,
  handleAdminVaultsGet,
} from "./admin.ts";
import { handleAdminGrowthGet } from "./admin-growth.ts";
import { handleOpsDailyGet, handleOpsHealthGet, handleOpsSnapshotRunPost, healthReportResponse, opsBearerRefusal, runDailyLine } from "./ops-daily.ts";
import { bumpOpsCounter } from "./ops-counters.ts";
import { vaultHash } from "./health-report.ts";
import { bufferHealth, bumpHealth, collectVaultHealth, flushHealthBuffer, httpOutcome, identityRouteGroup, takeHealthNotes } from "./health-counters.ts";
import { callVaultApi } from "./vault-call.ts";
import { handleAdminDeleteGet, handleAdminDeletePost } from "./admin-delete.ts";
import { handleOpsAccountDeletePost } from "./ops-account-delete.ts";
import {
  handleOpsVaultImportAbort,
  handleOpsVaultImportFile,
  handleOpsVaultImportFinish,
  handleOpsVaultImportPost,
  handleOpsVaultImportReadToken,
  handleOpsVaultImportStatus,
} from "./ops-vault-import.ts";
import {
  handleOpsHistoryImportDigest,
  handleOpsHistoryImportFinish,
  handleOpsHistoryImportPost,
  handleOpsHistoryImportStatus,
} from "./ops-history-import.ts";
import { handleAccountVaultImport, handleAccountVaultImportCheck, handleAccountVaultImportFile } from "./account-import.ts";
import { handleOpsCanaryToken } from "./ops-canary.ts";
import { handleTestAccountDeleteReport, handleTestAccountDeleteSweep } from "./account-delete-hooks.ts";
import { type EmailSender, bindingSender, devLogSender } from "./email.ts";
import { accountDescriptor } from "./account-descriptor.ts";
import { authorizeHomeRedirect, handleAuthorizeGet, handleAuthorizePost } from "./oauth-authorize.ts";
import {
  authorizationServerMetadata,
  corsPreflight,
  handleJwks,
  handleRevocationList,
  protectedResourceMetadata,
} from "./oauth-metadata.ts";
import { handleRegister } from "./oauth-register.ts";
import { handleRevoke } from "./oauth-revoke.ts";
import {
  type OAuthDeps,
  depsForEnv,
  frontDoorOrigin,
  vaultAdvertisedUrl,
  oauthPreflight,
  parseOwnerPubkey,
  withReflectedCors,
  withWildcardCors,
} from "./oauth-shared.ts";
import { handleToken } from "./oauth-token.ts";
import { handleScheduled } from "./ops.ts";
import { handleUnsubscribe, runDrip } from "./drip.ts";
import { runSnapshotSweep } from "./snapshots.ts";
import { runUsageRollup } from "./usage.ts";
import { handleAccountSession } from "./account-session.ts";
import { handleAccountSessionLink } from "./account-session-link.ts";
import { handleHandoverAccept, handleHandoverOffer, handleHandoversList, handleHandoverWithdraw } from "./vault-handover.ts";
import { handleAccountToken } from "./account-token.ts";
import {
  handleAccountHandleCheck,
  handleAccountHandleClaim,
  handleAccountHandleGet,
  handleAccountSummary,
  handleAccountDisplayNamePut,
  handleAccountVaultCreate,
  handleAccountVaultDelete,
  handleAccountVaultUndoDelete,
  handleAccountVaultRestore,
  handleAccountVaultSnapshots,
  handleAccountVaultTokenMint,
  handleAccountVaultsList,
} from "./account-api.ts";
import { handleAccountDelete, handleAccountDeleteUndo } from "./account-delete.ts";
import { handleVaultUndoLink, runVaultDeleteSweep } from "./vault-delete.ts";
import {
  handleAccountBillingCheckoutPost,
  handleAccountBillingPortalPost,
  handleCheckoutPost,
  handleMockCheckoutPost,
  handlePortalPost,
} from "./billing.ts";
import { handleStripeWebhookPost } from "./billing-webhook.ts";
import { handlePromoRedeemPost } from "./promo.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "./account-auth.ts";
import { handleAccountMcp, accountMcpProtectedResource, accountMcpPreflight, type AccountMcpPath } from "./account-mcp-http.ts";
import { handleVaultConnectionDelete, handleVaultConnectionsList } from "./oauth-connections.ts";
import { anyOriginPreflight, routeVaultGrants } from "./vault-grants.ts";
import { routeVaultMembers } from "./vault-members.ts";
import { handleMemberToken } from "./door-guests.ts";
import { doorInvitePage } from "./door-invite-page.ts";
import { handleDoorJoinGet, handleDoorJoinPost, handleDoorShareGet, handleDoorSharePost } from "./door-join-page.ts";
import { handleDoorInviteNotice, handleDoorShare } from "./door-shares.ts";
import { handleSharedHereAi, handleSharedVaultGet, handleSharedVaultPost, handleVaultWords } from "./vault-words.ts";
import { handleVaultListing } from "./vault-listing.ts";
import { hostedCspAsked, spaCspFor } from "./spa-csp.ts";
import { serveFont } from "./fonts.ts";
import { handleLlmsTxt, llmsTxtPreflight } from "./llms-txt.ts";

// The rate-limiter DO class (#30) — the runtime resolves it from this module
// (wrangler.toml [[durable_objects.bindings]] class_name = "RateLimiterDO").
export { RateLimiterDO } from "./rate-limiter-do.ts";
// T-668 3.1: the vault worker's outbox drain calls this over its PUSH service binding (entrypoint = "Push").
export { Push } from "./push-entrypoint.ts";
import { routeAccountPush } from "./push-routes.ts";

// Construction lives in oauth-shared.ts (depsForEnv) so the scheduled handler
// can build the same deps; this alias keeps the route wiring below readable.
const depsFor = (env: Env): OAuthDeps => depsForEnv(env);

/**
 * The email sender: the Cloudflare binding when bound + configured, else dev-log.
 * Sender selection is INDEPENDENT of the dev echo header: on the
 * `isDevExposureEnv` allowlist, POST /auth/magic both sends (via whichever
 * sender this picks) AND echoes the link in `x-parachute-dev-magic-link`
 * (deps.exposeDevLinks) — so the headless test path survives the real binding.
 * Production, unset, and misspelled ENVIRONMENT never echo.
 * Exported for the tests that pin that contract (auth.test.ts).
 */
export function senderFor(env: Env): EmailSender {
  if (env.EMAIL) return bindingSender(env.EMAIL, env.EMAIL_FROM ?? "noreply@parachute.computer");
  return devLogSender();
}

/**
 * The sender for a sign-in send. Staging/dev/test only (the dev-echo allowlist, deps.exposeDevLinks): a request
 * carrying `x-parachute-test-send-fails: 1` gets a sender whose sign-in sends all fail, so the staging walk can show
 * what a person sees when mail can't go out (T-476). Production ignores the header.
 */
export function signInSenderFor(env: Env, req: Request): EmailSender {
  const sender = senderFor(env);
  if (req.headers.get("x-parachute-test-send-fails") !== "1" || !depsFor(env).exposeDevLinks) return sender;
  return {
    ...sender,
    kind: sender.kind,
    async sendMagicLink() {
      return { ok: false, error: "forced by x-parachute-test-send-fails (staging)" };
    },
  };
}

// Exported (named) so `route-manifest.test.ts` can introspect `app.routes` and
// prove no server route escapes the ceremony manifest (the P0.4 drift-catcher).
// The DEFAULT export stays the `{ fetch, scheduled }` handler wrangler runs.
export const app = new Hono<{ Bindings: Env }>();

/**
 * A request body the runtime cannot parse as a form makes `req.formData()`
 * throw a TypeError: multipart with no or a broken boundary, a part with no
 * header terminator, no Content-Type or one FormData doesn't accept, an
 * urlencoded body that isn't UTF-8. That is the CLIENT's error. Left to Hono's
 * default handler it was a 500, and every 5xx feeds the ops counter that pages
 * the operator at 25 per 10 minutes — so 25 anonymous junk POSTs could page on
 * demand. workerd words these several ways (and the test pool differs from
 * production), so match the subject, not one exact message. Only a TypeError
 * naming forms or multipart bodies is taken; anything else still answers 500
 * and counts.
 */
const FORM_PARSE_ERROR = /FormData|multipart|boundary|form-urlencoded/i;

app.onError((err, c) => {
  if (err instanceof TypeError && FORM_PARSE_ERROR.test(err.message)) {
    return c.text("Bad Request: the request body could not be read as a form.", 400);
  }
  // Hono's default handler, unchanged.
  if ("getResponse" in err && typeof err.getResponse === "function") return err.getResponse() as Response;
  console.error(err);
  return c.text("Internal Server Error", 500);
});

// --- liveness (public, unauthenticated, no D1) ---
// Cheap JSON for external monitors + the smoke scripts. The scheduled health
// check does NOT fetch this (a worker can't fetch its own route, and "the cron
// fired" already proves the worker runs) — its identity leg checks D1 directly.
// `version` (cloud#174 fix) is the ACTUAL deployed version currently serving
// this request (env.CF_VERSION_METADATA.id) — null when the binding is absent
// (bare/test configs). deploy-staging.sh polls this to confirm the just-
// deployed version has actually propagated before running the smoke suite.
app.get("/health", (c) => c.json({ status: "ok", service: "identity", version: c.env.CF_VERSION_METADATA?.id ?? null }));

// The app's three faces for these pages (fonts.ts): public, same-origin, cached for good.
app.get("/console/fonts/:file", (c) => serveFont(c.req.param("file")));

// --- discovery (public, wildcard CORS) ---
app.options("/llms.txt", () => llmsTxtPreflight());
app.on(["GET", "HEAD"], "/llms.txt", (c) => {
  const deps = depsFor(c.env);
  return handleLlmsTxt(c.req.raw, frontDoorOrigin(deps), vaultAdvertisedUrl("<vault>", deps));
});
app.options("/.well-known/*", () => corsPreflight());
app.get("/.well-known/oauth-authorization-server", (c) => authorizationServerMetadata(depsFor(c.env)));
app.get("/.well-known/oauth-protected-resource", (c) => protectedResourceMetadata(depsFor(c.env)));
app.get("/.well-known/jwks.json", (c) => handleJwks(c.env.DB));
app.get("/.well-known/parachute-revocation.json", (c) => handleRevocationList(c.env.DB, depsFor(c.env)));
app.get("/.well-known/parachute-account", (c) => accountDescriptor(depsFor(c.env)));
// The account-MCP resource's RFC 9728 PRM (Wave A PR3) — the discovery carrier
// for the `account:vaults` connection scope. Sits under the `/.well-known`
// ceremony prefix, so it is already run-worker-first (no manifest change).
// On a personal door (`OWNER_PUBKEY` set), passes `c.req.raw` so `/account/mcp`
// matches `/mcp` origin validation (account-mcp-http.ts resourceOrigin); hosted
// Cloud keeps `/account/mcp` pinned to frontDoorOrigin.
app.get("/.well-known/oauth-protected-resource/account/mcp", (c) => accountMcpProtectedResource(depsFor(c.env), "/account/mcp", c.req.raw));
// The root `/mcp` is the account door too (T-573, as a box's hub has it): its document names `<origin>/mcp`, the origin
// asked on when it is this worker's own (issuer or bound), else the front door (account-mcp-http.ts resourceOrigin).
app.get("/.well-known/oauth-protected-resource/mcp", (c) => accountMcpProtectedResource(depsFor(c.env), "/mcp", c.req.raw));
// OpenAI's app directory proves a domain by fetching this path for a token set in its dashboard (T-573). The token is
// the deploy's OPENAI_APPS_CHALLENGE var, served as plain text; unset, there is nothing to prove and the path is a 404.
app.get("/.well-known/openai-apps-challenge", (c) => {
  const token = (c.env.OPENAI_APPS_CHALLENGE ?? "").trim();
  if (!token) return c.notFound();
  return new Response(token, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
});
// A single-owner door's vaults answer on this origin (vaultOrBackstop, below), and so do their RFC 9728 documents.
app.get("/.well-known/oauth-protected-resource/vault/*", (c) => (forwardsVaults(c.env) ? vaultOrBackstop(c) : c.notFound()));
app.get("/.well-known/oauth-authorization-server/vault/*", (c) => (forwardsVaults(c.env) ? vaultOrBackstop(c) : c.notFound()));

// --- OAuth ---
// CORS is applied at the route so success AND error paths carry it: wildcard on
// the uncredentialed token-family endpoints, reflected-origin (credentialed DCR)
// on register. Cross-origin browser PKCE (the Notes PWA) needs both.
app.options("/oauth/*", (c) => oauthPreflight(c.req.raw));
// One-pass connect (T-318): on the issuer host in production, the browser is
// sent to the home origin (my.) where the session lives — see
// oauth-authorize.ts `authorizeHomeRedirect`.
app.get(
  "/oauth/authorize",
  (c) =>
    authorizeHomeRedirect(c.req.raw, depsFor(c.env), c.env.ENVIRONMENT === "production") ??
    handleAuthorizeGet(c.env.DB, c.req.raw, depsFor(c.env)),
);
app.post("/oauth/authorize", (c) => handleAuthorizePost(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/oauth/token", async (c) => withWildcardCors(await handleToken(c.env.DB, c.req.raw, depsFor(c.env))));
app.post("/oauth/register", async (c) =>
  withReflectedCors(await handleRegister(c.env.DB, c.req.raw, depsFor(c.env)), c.req.raw),
);
app.post("/oauth/revoke", async (c) => withWildcardCors(await handleRevoke(c.env.DB, c.req.raw, depsFor(c.env))));

/**
 * my.-canonical Phase 1 — the LEGACY cloud. front-door redirect for the HUMAN
 * HTML-GET ceremony pages that still RENDER on cloud. today (`/login`,
 * `/console`, `/console/security`). When a GET arrives on `env.CONSOLE_REDIRECT_HOST`
 * (the legacy console front door, `cloud.parachute.computer`), 301 it — path + query
 * preserved — to the SAME path on the canonical human origin (`frontDoorOrigin`
 * = my.parachute.computer in prod). Returns `null` when it does not apply, so
 * the caller falls through to the real handler.
 *
 * SCOPE is the load-bearing correctness property. This is wired into ONLY the
 * GET `/login`, GET `/console` and GET `/console/security` routes below, so it is
 * PHYSICALLY unreachable
 * from any MACHINE path — `/oauth/*` (cloud. is the OAuth issuer; the one
 * deliberate exception is the browser GET of `/oauth/authorize`, which T-318's
 * `authorizeHomeRedirect` sends to my. — a separate, issuer-aware redirect, not
 * this one), `/auth/verify`
 * + `/auth/code` (magic-link + code consumption; old emails point at cloud.),
 * `/unsubscribe` (RFC 8058 one-click POST won't follow a 3xx), `/billing/webhook`
 * (Stripe's dashboard pins cloud.), and `/.well-known/*` (discovery) all keep
 * serving on cloud., untouched. (`/signup` is deliberately NOT wired here:
 * handleSignupGet ALREADY 302s to the my. front door on every host AND sets the
 * headless CSRF cookie — a path-preserving 301 would double-redirect and swallow
 * that cookie. The cloud→my property already holds for it.)
 *
 * `/login/2fa` is deliberately NOT wired either, and this is NOT an oversight
 * (cloud#203 asked for it). It reads like a human ceremony page, but it is a
 * MID-FLOW step whose only credential is the pending-login cookie — HOST-ONLY
 * (`buildPendingLoginCookie` in pending-login.ts sets no `Domain=`) and
 * `Path=/login`. It is reachable on cloud. from a path that MUST NEVER redirect:
 * POST cloud./oauth/authorize 302s to a relative `/login/2fa` carrying that
 * cookie (oauth-authorize.ts, the `isTotpEnrolled` branch), because cloud. is
 * still the OAuth issuer this phase. A 301 to my. would drop the cookie,
 * `getPendingLogin` would miss, and the in-flight OAuth login would be silently
 * discarded. It canonicalizes on its own when there is nothing in flight: the
 * handler 302s to the relative `/login`, which then 301s here to my./login.
 * Pinned as a never-redirect member in canonical-redirect.test.ts.
 *
 * 301 IS CACHED BY BROWSERS — PERMANENT, AND NOT UNDONE BY A ROLLBACK. A
 * returning visitor who has hit cloud./login or cloud./console once will keep
 * being sent to my. by their OWN browser cache even if this worker is rolled
 * back, with no request reaching the edge to correct it. Rolling Phase 1 back
 * therefore restores the server but NOT those clients; my. must keep serving the
 * human paths for as long as any cached 301 can survive. If reversibility during
 * a soak matters more than the SEO/canonical signal, the status must be 302
 * BEFORE the cutover deploy, not after. See workers/app-redirect/README.md
 * ("Deploy ordering / rollback").
 *
 * PRODUCTION-GATED (`env.ENVIRONMENT === "production"`): the `cloud.` Custom
 * Domain exists in NO other environment — staging is workers.dev only, and the
 * handler-integration suite drives this worker on the ISSUER host in a
 * NON-production env. Gating on production is therefore behavior-identical in
 * every real deploy (only prod ever sees a `cloud.` host) while keeping that
 * suite rendering these pages in place. The production behavior is pinned by
 * canonical-redirect.test.ts via an explicit ENVIRONMENT="production" env — the
 * same override pattern auth.test.ts uses for the production magic-link echo.
 */
function cloudFrontDoorRedirect(env: Env, req: Request): Response | null {
  if (env.ENVIRONMENT !== "production") return null;
  const host = env.CONSOLE_REDIRECT_HOST;
  if (!host) return null;
  const url = new URL(req.url);
  if (url.host !== host) return null;
  return new Response(null, {
    status: 301,
    headers: { location: `${frontDoorOrigin(depsFor(env))}${url.pathname}${url.search}` },
  });
}

// --- console (accounts + vaults) ---
app.get("/signup", (c) => handleSignupGet(c.req.raw, depsFor(c.env)));
app.post("/signup", (c) => handleSignupPost(c.env.DB, c.req.raw, depsFor(c.env), signInSenderFor(c.env, c.req.raw)));
app.get("/login", (c) => cloudFrontDoorRedirect(c.env, c.req.raw) ?? handleLoginGet(c.req.raw, depsFor(c.env)));
app.post("/login", (c) => handleLoginPost(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/logout", (c) => handleLogoutPost(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/console", (c) => cloudFrontDoorRedirect(c.env, c.req.raw) ?? handleConsoleGet(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/console/vaults", (c) => handleCreateVaultPost(c.env.DB, c.req.raw, depsFor(c.env)));
// Pick/change the tier a TRIAL mirrors — NO Stripe (it only sets the internal
// pending_plan that drives the mirrored caps). Session + CSRF + same-origin.
// Load-bearing: an EXPIRED user gets plan_err=reactivate, never a free tier
// (console.ts handleChoosePlanPost); a paid tier / live sub uses the portal.
app.post("/console/plan", (c) => handleChoosePlanPost(c.env.DB, c.req.raw, depsFor(c.env)));
// Snapshot restore (Wave 4e — PAID plans only): session + plan entitlement
// (free → the router-shaped 404; the surface doesn't exist for them) + CSRF +
// ownership + vault-count cap, then the target DO replays the tarball through
// the mint seam. Restore always creates a NEW vault — never overwrites.
app.post("/console/vaults/restore", (c) => handleRestorePost(c.env.DB, c.req.raw, depsFor(c.env)));
// The export door ("Download everything (.tar)"): session + CSRF + ownership,
// then the identity worker mints a 60s vault:<name>:read token (the same mint
// seam as the packs button) and streams the vault worker's export tarball back
// with Content-Disposition: attachment — no token ever lands in a URL.
app.post("/console/vaults/export", (c) => handleExportPost(c.env.DB, c.req.raw, depsFor(c.env)));
// Leaving (T-476, console-leave.ts): disconnect one app from a vault, and delete the account. Session + CSRF +
// same-origin (+ ownership for the vault), then the same functions the /account API calls.
app.post("/console/vaults/disconnect", (c) => handleConsoleDisconnectPost(c.env.DB, c.req.raw, depsFor(c.env)));
// Undo beside a deleted vault (T-700 F3, console-leave.ts).
app.post("/console/vaults/undo-delete", (c) => handleConsoleVaultUndoPost(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/console/delete", (c) => handleConsoleDeletePost(c.env, c.req.raw, depsFor(c.env), senderFor(c.env)));
// The import door (the other half of the export door): session + CSRF + vault-
// name validation + the account's vault limit (an import CREATES a vault), then the
// uploaded tar is forwarded to the new vault's DO via the internal-import mint
// seam. A failed forward rolls the vault row back. Multipart form upload.
app.post("/console/vaults/import", (c) => handleImportPost(c.env.DB, c.req.raw, depsFor(c.env)));
// Seed-pack apply (its button left the account page, T-476 picks; the route still answers): session + CSRF
// + ownership, then a server-side call to the vault worker with an internally
// minted 60s vault:<name>:write token (the mint seam — see handleAddPackPost).
app.post("/console/packs", (c) => handleAddPackPost(c.env.DB, c.req.raw, depsFor(c.env)));
// Getting-started checklist doors: mark an item done (or dismiss the card),
// then 302 to the item's destination. Session + CSRF + same-origin.
app.post("/console/checklist", (c) => handleChecklistPost(c.env.DB, c.req.raw, depsFor(c.env)));
// Un-dismiss the checklist (the "Show setup guide" footer link): delete the
// hidden row, done rows survive. Session + CSRF + same-origin.
app.post("/console/checklist/restore", (c) => handleChecklistRestorePost(c.env.DB, c.req.raw, depsFor(c.env)));
// Human HTML-GET ceremony page → front-door-redirected on cloud. like /console
// (cloud#203). Same class as /console: the session cookie is host-only, so a
// cloud. session does not travel to my. — but that is the already-accepted
// Phase 1 tradeoff for /console and it is RECOVERABLE (you land on my. and log
// in). Nothing single-use or in-flight is destroyed. The POST is NOT wired: a
// 3xx would turn the form submit into a GET and strip its body.
app.get("/console/security", (c) => cloudFrontDoorRedirect(c.env, c.req.raw) ?? handleSecurityGet(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/console/security", (c) => handleSecurityPost(c.env.DB, c.req.raw, depsFor(c.env)));
// Claim the account handle from the console (session + CSRF + same-origin, the
// console write boundary) — the SAME claimHandle core as the Bearer door
// (POST /account/handle), re-rendering /console/security with the result.
app.post("/console/handle", (c) => handleHandleClaimPost(c.env.DB, c.req.raw, depsFor(c.env)));
// Promo-code redemption (July 4th launch): session + CSRF + same-origin (the
// console write boundary), then the race-safe claim + comp grant (promo.ts).
// Pure comp machinery — no Stripe, no env gate; LIVE in production by design.
app.post("/console/promo", (c) => handlePromoRedeemPost(c.env.DB, c.req.raw, depsFor(c.env)));
// The account portal's own doors (T-751 Step 1, console-portal.ts): the name the person goes by, deleting one vault
// (24 hours to undo), API keys (make one, shown once; revoke one), and sign out everywhere. Session + CSRF +
// same-origin, then the function the /account API already calls.
app.post("/console/display-name", (c) => handleConsoleDisplayNamePost(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/console/vaults/delete", (c) => handleConsoleVaultDeletePost(c.env.DB, c.req.raw, depsFor(c.env), senderFor(c.env)));
app.post("/console/keys", (c) => handleConsoleKeyMintPost(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/console/keys/revoke", (c) => handleConsoleKeyRevokePost(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/console/sign-out-everywhere", (c) => handleConsoleSignOutEverywherePost(c.env.DB, c.req.raw, depsFor(c.env)));

// --- account credential (Parachute App campaign #116, Phase 2 C2) ---
// POST /account/token exchanges the session cookie for a short-lived
// account:<owner-id>:admin bearer (aud="account"), the credential the net-new
// /account/* REST surface (C3) is gated by. Console write boundary in order:
// session (findActiveSession — refuses suspended) → CSRF (__csrf in the JSON
// body) → same-origin. Stateless (no registry row); revocation is logout +
// the read-time suspend chokepoint (account-token.ts, SCOPE-a/d).
app.post("/account/token", (c) => handleAccountToken(c.env.DB, c.req.raw, depsFor(c.env)));
// The /account/* vault-lifecycle REST surface (C3): Bearer-gated by the account
// token above (validateAccountToken + hasAccountScope — read for GET, admin for
// mutations), account id from the TOKEN not the body. GET list, POST create
// (returns a ready vault_token — lands the app IN the vault), per-vault mint,
// and DELETE (cloud#226 — the real teardown: confirm-retype + ownership gate,
// then the vault worker's destroy, then the identity D1 sweep). account-api.ts.
app.get("/account/session", (c) => handleAccountSession(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/account/summary", (c) => handleAccountSummary(c.env.DB, c.req.raw, depsFor(c.env)));
// T-641: the name the person goes by (read back on /account/summary), shown beside their writes in a vault they share.
// T-751: the app sets it from its own origin (app.parachute.computer after Step 4), bearer only: any origin may send
// the PUT and read the answer, with no credentials (the /account/keys pattern), and the preflight answers here.
app.on(["PUT", "OPTIONS"], "/account/display-name", async (c) =>
  c.req.method === "OPTIONS" ? anyOriginPreflight() : withAnyOrigin(await handleAccountDisplayNamePut(c.env.DB, c.req.raw, depsFor(c.env))),
);
// T-414 (0.9.1): named app keys and linked Nostr keys (account-keys.ts, account-pubkeys.ts).
app.get("/account/keys", (c) => handleAccountKeysList(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/keys", (c) => handleAccountKeyMint(c.env.DB, c.req.raw, depsFor(c.env)));
app.delete("/account/keys/:name", (c) => handleAccountKeyRevoke(c.env.DB, c.req.raw, depsFor(c.env)));
// T-476 typed keys: the app makes keys and reads who reaches a vault from its own origin, bearer only (any origin, no
// credentials); and the one list of who reaches a vault, with End (vault-grants.ts).
app.options("/account/keys", () => anyOriginPreflight());
// T-668 3.1: the account's push devices and mutes (push-routes.ts): Parachute's own app only, bearer from any origin.
app.on(["GET", "POST", "PUT", "DELETE", "OPTIONS"], "/account/push/*", async (c) =>
  (await routeAccountPush(c.env.DB, c.req.raw, { oauth: depsFor(c.env), env: c.env })) ?? c.notFound(),
);
app.on(["GET", "POST", "DELETE", "PUT", "PATCH", "OPTIONS"], ["/account/vaults/:name/statements", "/account/vaults/:name/statements/:id"], async (c) =>
  (await routeVaultGrants(c.env.DB, c.req.raw, depsFor(c.env))) ?? c.notFound(),
);
// T-476 sharing by email: invites, people, names, leave, and the invitee's look/join/accept (vault-members.ts).
app.on(
  ["GET", "POST", "DELETE", "PUT", "PATCH", "OPTIONS"],
  [
    "/account/vaults/:name/people",
    "/account/vaults/:name/people/:id",
    "/account/vaults/:name/invites",
    "/account/vaults/:name/invites/:id",
    "/account/vaults/:name/names",
    "/account/vaults/:name/membership",
    "/account/invites",
    "/account/invites/:step",
    "/account/shared",
  ],
  async (c) => (await routeVaultMembers(c.env.DB, c.req.raw, depsFor(c.env), senderFor(c.env))) ?? c.notFound(),
);
// T-476: the page an invite link opens on a single-owner door (it serves no web app). On Cloud the invite page is the
// app's own (/invite), and this is the router's 404.
app.get("/account/invite", (c) => (depsFor(c.env).ownerPubkey ? doorInvitePage(depsFor(c.env)) : c.notFound()));
// T-476, one person, two doors. A single-owner door: a member's own 60-second token (door-guests.ts; the router's 404
// on Cloud). Cloud (CROSS_DOOR): another door's invite notice, and leaving a vault on another door (door-shares.ts).
app.on(["POST", "OPTIONS"], "/account/member-token", (c) =>
  c.req.method === "OPTIONS" ? anyOriginPreflight() : depsFor(c.env).ownerPubkey ? handleMemberToken(c.env.DB, c.req.raw, depsFor(c.env)) : c.notFound(),
);
// The page another door's invite link hands a person to: "Join with Parachute Cloud" (door-join-page.ts).
app.get("/account/door-join", (c) =>
  depsFor(c.env).crossDoor ? (cloudFrontDoorRedirect(c.env, c.req.raw) ?? handleDoorJoinGet(c.env.DB, c.req.raw, depsFor(c.env))) : c.notFound(),
);
app.post("/account/door-join", (c) => (depsFor(c.env).crossDoor ? handleDoorJoinPost(c.env.DB, c.req.raw, depsFor(c.env)) : c.notFound()));
// A vault on another door the person is in: what their AI may do there (read, until they allow writing), and Leave.
app.get("/account/door-share", (c) =>
  depsFor(c.env).crossDoor ? (cloudFrontDoorRedirect(c.env, c.req.raw) ?? handleDoorShareGet(c.env.DB, c.req.raw, depsFor(c.env))) : c.notFound(),
);
app.post("/account/door-share", (c) => (depsFor(c.env).crossDoor ? handleDoorSharePost(c.env.DB, c.req.raw, depsFor(c.env)) : c.notFound()));
app.post("/account/door-invites", (c) => (depsFor(c.env).crossDoor ? handleDoorInviteNotice(c.env.DB, c.req.raw, depsFor(c.env)) : c.notFound()));
// What a person says of one vault for their AI: its line and whether it is their main vault (T-476 several vaults).
app.on(["GET", "PUT", "OPTIONS"], "/account/vaults/:name/brief", (c) =>
  c.req.method === "OPTIONS" ? anyOriginPreflight() : handleVaultWords(c.env.DB, c.req.raw, depsFor(c.env), c.req.param("name")),
);
// Which vaults the person has now, asked by their own Parachute app with a token it holds for one of them (T-476).
app.on(["GET", "OPTIONS"], "/account/vaults/:name/listing", (c) =>
  c.req.method === "OPTIONS" ? anyOriginPreflight() : handleVaultListing(c.env.DB, c.req.raw, depsFor(c.env), c.req.param("name")),
);
// A vault on this door that is shared with the person: what their AI may do there (read, until they allow writing).
app.get("/account/shared-vault", (c) => cloudFrontDoorRedirect(c.env, c.req.raw) ?? handleSharedVaultGet(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/shared-vault", (c) => handleSharedVaultPost(c.env.DB, c.req.raw, depsFor(c.env)));
app.on(["DELETE", "PUT", "OPTIONS"], "/account/shared/:ref", (c) =>
  c.req.method === "OPTIONS"
    ? anyOriginPreflight()
    : c.req.method === "PUT" && !c.req.param("ref").includes("@")
      ? handleSharedHereAi(c.env.DB, c.req.raw, depsFor(c.env), c.req.param("ref"))
      : !depsFor(c.env).crossDoor
        ? c.notFound()
        : handleDoorShare(c.env.DB, c.req.raw, depsFor(c.env), c.req.param("ref")),
);
// T-442: a one-time browser sign-in link for a single-owner door's key-only owner (account-session-link.ts). Only
// there: without OWNER_PUBKEY (Parachute Cloud) this is the router's own 404, the same as an unknown route.
app.post("/account/session-link", (c) => {
  const deps = depsFor(c.env);
  if (!deps.ownerPubkey) return c.notFound();
  return handleAccountSessionLink(c.env.DB, c.req.raw, deps);
});
// T-446: hand a vault to another account in place (vault-handover.ts). Bearer (the owner's account token).
app.post("/account/vaults/:name/handover", (c) => handleHandoverOffer(c.env.DB, c.req.raw, depsFor(c.env)));
app.delete("/account/vaults/:name/handover", (c) => handleHandoverWithdraw(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/account/handovers", (c) => handleHandoversList(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/handovers/:id/accept", (c) => handleHandoverAccept(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/account/pubkeys", (c) => handleAccountPubkeysList(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/pubkeys", (c) => handleAccountPubkeyLink(c.env.DB, c.req.raw, depsFor(c.env)));
app.delete("/account/pubkeys/:pubkey", (c) => handleAccountPubkeyUnlink(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/account/vaults", (c) => handleAccountVaultsList(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/vaults", (c) => handleAccountVaultCreate(c.env.DB, c.req.raw, depsFor(c.env)));
// The account door's import (T-431, account-import.ts): an owner brings a vault in with one credential. No other
// POST route is `/account/vaults/<one segment>`, so a vault that happens to be named "import" is not shadowed.
app.post("/account/vaults/import", (c) => handleAccountVaultImport(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/vaults/:name/import-file", (c) => handleAccountVaultImportFile(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/account/vaults/:name/import-check", (c) => handleAccountVaultImportCheck(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/vaults/:name/token", (c) => handleAccountVaultTokenMint(c.env.DB, c.req.raw, depsFor(c.env)));
// Vault delete opens a 24-hour undo window (T-700 F3, vault-delete.ts): the owner's undo, and the mailed link's
// (authenticated by its token alone, like /account/undo-delete). The hourly tick purges what's past its window.
app.delete("/account/vaults/:name", (c) => handleAccountVaultDelete(c.env.DB, c.req.raw, depsFor(c.env), senderFor(c.env)));
app.post("/account/vaults/:name/undo-delete", (c) => handleAccountVaultUndoDelete(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/account/undo-vault-delete", (c) => handleVaultUndoLink(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/undo-vault-delete", (c) => handleVaultUndoLink(c.env.DB, c.req.raw, depsFor(c.env)));
// Restore points and a one-step restore into a new vault (T-430): the console's, behind the account token.
app.get("/account/vaults/:name/snapshots", (c) => handleAccountVaultSnapshots(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/vaults/:name/restore", (c) => handleAccountVaultRestore(c.env.DB, c.req.raw, depsFor(c.env)));
// Connected apps (T-318): list + disconnect the OAuth clients reaching a vault.
app.get("/account/vaults/:name/connections", (c) => handleVaultConnectionsList(c.env.DB, c.req.raw, depsFor(c.env)));
app.delete("/account/vaults/:name/connections/:clientId", (c) =>
  handleVaultConnectionDelete(c.env.DB, c.req.raw, depsFor(c.env)),
);
// ACCOUNT deletion (cloud#226 A-3) — the whole-account sibling of the vault
// delete above, and a different shape on purpose: it severs auth immediately
// (tombstone + session/token wipe) and pauses billing, but erases NOTHING for
// 24 hours. /account/undo-delete is the way back, authenticated by the mailed
// token alone — no bearer, no cookie, both of which the tombstone now refuses
// (migration 0023's chokepoints). Past the window the hourly sweep
// (account-delete.ts, ops.ts) tears down billing, destroys every owned vault,
// and purges the account row.
//
// WHY `/account/delete` AND NOT A BARE `DELETE /account`: the bare `/account`
// path is the Parachute App's own Account-manager SCREEN and is deliberately
// SPA-owned (route-manifest.ts SUBTREE_ONLY_PREFIXES — only `/account/…` is
// worker-first). `run_worker_first` matches on PATH, not method, so registering
// any verb on the bare path would drag the screen into the worker and 404 a
// cold hard-load of it. Both verbs answer here so a client can spell it either
// way; GET and POST both answer undo — GET is the link in the notice email,
// POST is for API clients.
app.delete("/account/delete", (c) => handleAccountDelete(c.env, c.req.raw, depsFor(c.env), senderFor(c.env)));
app.post("/account/delete", (c) => handleAccountDelete(c.env, c.req.raw, depsFor(c.env), senderFor(c.env)));
app.get("/account/undo-delete", (c) => handleAccountDeleteUndo(c.env, c.req.raw, depsFor(c.env)));
app.post("/account/undo-delete", (c) => handleAccountDeleteUndo(c.env, c.req.raw, depsFor(c.env)));
// Handles (migration 0022, the GitHub owner-model): claim ONE global handle for
// the account. GET reads the claimed handle + an email-derived suggestion
// (read); GET /check tests a candidate's availability (read — public info, but
// gated per the plan); POST claims it (admin, claim-once — rename is Wave E).
// Additive + inert on the wire: nothing serves a `/u/<handle>` URL until later
// waves, so an account without a handle is byte-for-byte unaffected.
app.get("/account/handle", (c) => handleAccountHandleGet(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/account/handle/check", (c) => handleAccountHandleCheck(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/account/handle", (c) => handleAccountHandleClaim(c.env.DB, c.req.raw, depsFor(c.env)));
// The no-relogin billing seam (Bearer-gated account-API siblings of
// /billing/checkout + /billing/portal below — billing.ts): the app sends the
// account bearer it already holds and gets back `{ url }` to redirect to,
// with no cloud-console cookie hop. Deliberately grouped here with the OTHER
// `/account/*` routes (NOT the `/billing/*` cookie routes further down) so
// they never accidentally inherit CSRF/same-origin expectations that don't
// apply to a Bearer — see billing.ts's module note on why dropping those is
// correct for this auth boundary, not a lapsed gate.
app.post("/account/billing/portal", (c) => handleAccountBillingPortalPost(c.env, c.req.raw, depsFor(c.env)));
app.post("/account/billing/checkout", (c) => handleAccountBillingCheckoutPost(c.env, c.req.raw, depsFor(c.env)));

// --- account-level MCP endpoint (Wave A PR3, my.parachute.computer/account/mcp) ---
// The account-vaults connection door: list-vaults / create-vault / the record tools / a vault's other tools and docs
// (T-573), all coverage-resolved by OWNERSHIP at request time (account-mcp.ts). Bearer-
// gated by an account token carrying an account-vaults scope (aud="account"),
// distinct from the /account/* REST surface's admin/read tier. `app.all` so
// EVERY method is worker-owned (the /mcp-style defensive backstop — the path
// already sits under the /account/* run_worker_first rule, and this handler is
// what answers, so it can never fall through to the SPA shell); the handler
// itself does the POST-only JSON-RPC framing (GET→405, DELETE→200, OPTIONS
// preflight). Wildcard CORS + WWW-Authenticate exposed live inside the handler.
// Since T-573 the same door answers at the root `/mcp` (rootMcp, below); `/account/mcp` stays as a quiet alias, so
// the clients and keys already pointed here keep working, each address with its own challenge.
function accountDoor(c: { env: Env; req: { raw: Request }; executionCtx: { waitUntil(p: Promise<unknown>): void } }, path: AccountMcpPath, req: Request = c.req.raw): Promise<Response> {
  return handleAccountMcp(c.env.DB, req, depsFor(c.env), {
    env: c.env,
    // No ExecutionContext (a direct app.request in tests): the count still runs, unheld.
    waitUntil: (p) => {
      try {
        c.executionCtx.waitUntil(p);
      } catch {
        void p;
      }
    },
  }, path);
}
app.all("/account/mcp", (c) => accountDoor(c, "/account/mcp"));

// --- operator admin console (Wave 4c) ---
// EVERY route (GET and POST) resolves the session and requires role='operator'
// inside the handler; anything else answers the router's own 404 shape — the
// surface never reveals itself (admin.ts). POSTs add CSRF + same-origin.
app.get("/admin", (c) => handleAdminOverviewGet(c.env.DB, c.req.raw, depsFor(c.env)));
// /admin/growth — the Growth panel (arrival, activation funnel, plan mix,
// campaign). Same operator gate, same 404 posture; counts only, never a person
// (admin-growth.ts's privacy rule). `/admin` in CEREMONY_PREFIXES already
// covers it, so no route-manifest change is needed.
app.get("/admin/growth", (c) => handleAdminGrowthGet(c.env.DB, c.req.raw, depsFor(c.env)));
// The daily ops lines as JSON for the signed-in operator (ops-daily.ts).
app.get("/admin/daily.json", (c) => handleAdminDailyJsonGet(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/admin/users", (c) => handleAdminUsersGet(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/admin/vaults", (c) => handleAdminVaultsGet(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/admin/users/plan", (c) => handleAdminSetPlanPost(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/admin/users/suspend", (c) => handleAdminSuspendPost(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/admin/users/vault-limit", (c) => handleAdminSetVaultLimitPost(c.env.DB, c.req.raw, depsFor(c.env)));
// The operator path for an emailed deletion request (T-318, admin-delete.ts):
// a retype-the-email confirm step, then the SAME request path as self-service
// (24h undo window + the holder's notice email), audit-logged with the operator.
app.get("/admin/users/delete", (c) => handleAdminDeleteGet(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/admin/users/delete", (c) => handleAdminDeletePost(c.env, c.req.raw, depsFor(c.env), senderFor(c.env)));

// --- billing (Wave 4d — Stripe) ---
// All three routes config-gate FIRST (billing-config.ts): without the Stripe
// secrets + price ids they answer a clean 503 and the console renders no
// billing UI — the whole feature degrades invisibly until the keys land.
// checkout/portal: session + CSRF + same-origin (the console write boundary);
// webhook: Stripe-Signature over the raw body + two-layer idempotency.
app.post("/billing/checkout", (c) => handleCheckoutPost(c.env, c.req.raw, depsFor(c.env)));
app.post("/billing/portal", (c) => handlePortalPost(c.env, c.req.raw, depsFor(c.env)));
app.post("/billing/webhook", (c) => handleStripeWebhookPost(c.env, c.req.raw, depsFor(c.env)));
// Interim MOCK checkout (mock-payments PR) — the demo path before real Stripe
// keys land. HARD-gated via mockBillingEnabled (`isDevExposureEnv` belt): this
// route 404s (like the __test/* hooks) whenever mock is off, so a free
// self-upgrade can NEVER be reached in production (pinned by a test +
// smoke-prod). When mock is active, the same session + CSRF + same-origin
// boundary as the real checkout, reusing the real post-payment lifecycle
// (billing.ts).
app.post("/billing/mock-checkout", (c) => {
  const deps = depsFor(c.env);
  if (deps.mockBillingEnabled !== true) return c.notFound();
  return handleMockCheckoutPost(c.env.DB, c.req.raw, deps);
});

// --- magic-link sign-in + second factor ---
app.post("/auth/magic", (c) => handleMagicRequestPost(c.env.DB, c.req.raw, depsFor(c.env), signInSenderFor(c.env, c.req.raw)));
app.get("/auth/verify", (c) => handleMagicVerifyGet(c.env.DB, c.req.raw, depsFor(c.env)));
// The magic link's 6-digit short-form spelling (auth redesign Wave 1, #34) —
// verifies+consumes the SAME single-use token as GET /auth/verify above.
app.post("/auth/code", (c) => handleCodeVerifyPost(c.env.DB, c.req.raw, depsFor(c.env)));
app.get("/login/2fa", (c) => handleLogin2faGet(c.env.DB, c.req.raw, depsFor(c.env)));
app.post("/login/2fa", (c) => handleLogin2faPost(c.env.DB, c.req.raw, depsFor(c.env)));

// --- onboarding-drip unsubscribe (no login; the token is the authorization) ---
// GET is the footer link in every drip email; POST is the RFC 8058 one-click
// path (mail providers POST `List-Unsubscribe=One-Click` to the same URL).
// Both are idempotent — see drip.ts handleUnsubscribe.
app.get("/unsubscribe", (c) => handleUnsubscribe(c.env.DB, c.req.raw));
app.post("/unsubscribe", (c) => handleUnsubscribe(c.env.DB, c.req.raw));

// Staging/dev-only drip trigger: live cron firings can't be forced, so the
// staging smoke drives one drip tick here and asserts on the returned counts
// (PII-free summary — same shape runDrip logs). ALLOWLIST-GATED: off
// staging|development|test this returns 404 like any unknown route (the same
// gate as the x-parachute-dev-magic-link echo). Unauthenticated on staging by
// design — the ledger + per-run cap bound what a stray caller can do, and
// staging's sender is the devlog (no real email exists to abuse).
app.post("/__test/drip-run", async (c) => {
  if (!depsFor(c.env).exposeDevLinks) return c.notFound();
  return c.json(await runDrip(c.env, senderFor(c.env)));
});

// Staging/dev-only usage-rollup trigger — same gate + rationale as
// /__test/drip-run above (live cron firings can't be forced; 404 off the
// allowlist; a stray staging caller can only refresh today's usage rows).
app.post("/__test/usage-run", async (c) => {
  const deps = depsFor(c.env);
  if (!deps.exposeDevLinks) return c.notFound();
  // Optional single-vault scope: smoke-staging §14 passes ?vault=<its own fresh
  // vault> so its rollup assertion stays O(1) instead of enumerating the whole
  // staging fleet (which outgrew the smoke's client timeout — cloud#224, the
  // same cliff as the snapshot sweep in cloud#166/#218). No param → the full
  // fleet rollup, unchanged (the nightly USAGE_CRON path).
  const onlyVault = c.req.query("vault") || undefined;
  return c.json(await runUsageRollup(c.env, deps, { sender: senderFor(c.env), ...(onlyVault ? { onlyVault } : {}) }));
});

// Staging/dev-only health hooks (T-411) — same gate (404 off the allowlist,
// pinned by smoke-prod): collect the named vaults' counters now, and read the
// report without a bearer. scripts/smoke-health-staging.ts drives both.
app.post("/__test/health-collect", async (c) => {
  const deps = depsFor(c.env);
  if (!deps.exposeDevLinks) return c.notFound();
  const only = c.req.queries("vault")?.slice(0, 99) ?? [];
  if (only.length === 0) return c.json({ error: "name at least one ?vault=" }, 400);
  return c.json(await collectVaultHealth(c.env, deps, { onlyVaults: only }));
});
// Staging/dev-only (T-456): one vault's name use per client (vault health.ts NameCounts), read the way the health
// collection reads the vault (first-party, admin). Same gate as the hooks around it: 404 off the allowlist. Unlike
// them it names a vault by name and answers with its client labels (an app key's name among them) without a bearer:
// staging debris only, which is why it never answers off the allowlist. An unknown vault is 422, so production's
// 404 (pinned in smoke-prod) can only be the gate.
app.get("/__test/names", async (c) => {
  const deps = depsFor(c.env);
  if (!deps.exposeDevLinks) return c.notFound();
  const name = c.req.query("vault") ?? "";
  const row = await c.env.DB.prepare("SELECT owner_user_id FROM vaults WHERE name = ?").bind(name).first<{ owner_user_id: string }>();
  if (!row) return c.json({ error: "no such vault" }, 422);
  const since = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const res = await callVaultApi(c.env.DB, deps, { userId: row.owner_user_id, vaultName: name, method: "GET", apiPath: `/api/internal/health?since=${since}`, verb: "admin" });
  if (!res.ok) return c.json({ error: `vault answered ${res.status}` }, 502);
  const body = (await res.json()) as { names?: unknown };
  return c.json({ vault: name, names: body.names ?? {} });
});
app.get("/__test/health-report", async (c) => {
  if (!depsFor(c.env).exposeDevLinks) return c.notFound();
  const res = await healthReportResponse(c.env, c.req.raw);
  // Staging only: ?vault=<name> (repeatable) adds each named vault's report
  // hash, so the staging proof can find its own test vaults in the findings.
  const names = c.req.queries("vault")?.slice(0, 20) ?? [];
  if (!res.ok || names.length === 0) return res;
  const hashes: Record<string, string> = {};
  for (const name of names) {
    const row = await c.env.DB.prepare("SELECT vault_id FROM vaults WHERE name = ?").bind(name).first<{ vault_id: string }>();
    if (row) hashes[name] = await vaultHash(row.vault_id);
  }
  return c.json({ ...((await res.json()) as object), hashes });
});

// Staging/dev-only snapshot-sweep trigger — same gate + rationale (404 off
// the allowlist, pinned by smoke-prod). A stray staging caller can only take
// policy-conformant snapshots; the GFS skip/prune bounds the work.
app.post("/__test/snapshot-run", async (c) => {
  const deps = depsFor(c.env);
  if (!deps.exposeDevLinks) return c.notFound();
  // Optional single-vault scope: smoke-staging §17 passes ?vault=<its own fresh
  // vault> so its restore round-trip stays O(1) instead of sweeping the whole
  // staging fleet (which outgrew the smoke's client timeout — cloud#166). No
  // param → the full fleet sweep, unchanged.
  const onlyVault = c.req.query("vault") || undefined;
  return c.json(await runSnapshotSweep(c.env, deps, onlyVault ? { onlyVault } : {}));
});

// Staging/dev-only: compute + store + send the daily ops line NOW (ops-daily.ts)
// instead of waiting for the 03:30 UTC tick — same gate + rationale (404 off
// the allowlist, pinned by smoke-prod). Optional ?day=YYYY-MM-DD; default the
// UTC day before now. Staging has no email binding: the "send" is the devlog
// line, and the result is visible on /admin and /admin/daily.json.
app.post("/__test/ops-daily-run", async (c) => {
  if (!depsFor(c.env).exposeDevLinks) return c.notFound();
  const day = c.req.query("day");
  if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return c.json({ error: "day must be YYYY-MM-DD" }, 400);
  const r = await runDailyLine(c.env, senderFor(c.env), day ? { day } : {});
  return c.json({ day: r.day, line: r.line, stats: r.stats, notified: r.notified });
});

// The daily ops lines for an operator AGENT (Uni) without a browser: bearer
// OPS_READ_TOKEN (a secret). Unset secret → the router's plain 404.
app.get("/ops/daily", async (c) => (await handleOpsDailyGet(c.env, c.req.raw)) ?? c.notFound());

// The health report (T-411, health-report.ts): did anything get worse for any
// real user since yesterday or since the last deploy? Bearer OPS_READ_TOKEN
// (the /ops/daily read secret). Unset → 404.
app.get("/ops/health", async (c) => (await handleOpsHealthGet(c.env, c.req.raw)) ?? c.notFound());

// Collect every vault's health counters NOW (normally the 03:30 rollup does
// it), e.g. right after a deploy: bearer OPS_RUN_TOKEN. Optional repeated
// ?vault=<name> narrows it (at most 99: with the LIMIT, D1's 100-parameter
// cap). Counts only in the answer.
app.post("/ops/health/collect", async (c) => {
  const refused = await opsBearerRefusal(c.env.OPS_RUN_TOKEN, c.req.raw);
  if (refused === null) return c.notFound();
  if (refused) return refused;
  const only = c.req.queries("vault")?.slice(0, 99);
  return c.json(await collectVaultHealth(c.env, depsFor(c.env), only?.length ? { onlyVaults: only } : {}));
});

// Mark a signing key compromised (T-414, signing-keys.ts markSigningKeyCompromised): body {kid}. It leaves JWKS at
// once, even while app keys it signed are live (an ordinary rotation keeps it for them); if it was the active key a
// fresh one replaces it. Bearer OPS_RUN_TOKEN. Unset → 404.
app.post("/ops/signing-key-compromised", async (c) => {
  const refused = await opsBearerRefusal(c.env.OPS_RUN_TOKEN, c.req.raw);
  if (refused === null) return c.notFound();
  if (refused) return refused;
  const body = (await c.req.json().catch(() => ({}))) as { kid?: unknown };
  if (typeof body.kid !== "string" || !body.kid) return c.json({ error: "invalid_request", message: "send {kid}" }, 400);
  const found = await markSigningKeyCompromised(c.env.DB, body.kid);
  return found ? c.json({ kid: body.kid, compromised: true }) : c.json({ error: "not_found" }, 404);
});

// Re-run the backups of the vaults whose backups are stale (T-318): bearer
// OPS_RUN_TOKEN (a secret, separate from the read token). Unset → 404.
app.post("/ops/snapshot-run", async (c) =>
  (await handleOpsSnapshotRunPost(c.env, c.req.raw, depsFor(c.env), senderFor(c.env))) ?? c.notFound(),
);

// Erase ONE account on its holder's written request (T-328,
// ops-account-delete.ts): bearer OPS_DELETE_TOKEN (its own secret). Unset → 404.
app.post("/ops/account-delete", async (c) =>
  (await handleOpsAccountDeletePost(c.env, c.req.raw, depsFor(c.env), senderFor(c.env))) ?? c.notFound(),
);

// Move a person's vault into their existing account (T-379, ops-vault-import.ts):
// bearer OPS_RUN_TOKEN. Unset → 404.
app.post("/ops/vault-import", async (c) => (await handleOpsVaultImportPost(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());
app.post("/ops/vault-import/file", async (c) => (await handleOpsVaultImportFile(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());
app.post("/ops/vault-import/status", async (c) => (await handleOpsVaultImportStatus(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());
app.post("/ops/vault-import/read-token", async (c) => (await handleOpsVaultImportReadToken(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());
app.post("/ops/vault-import/finish", async (c) => (await handleOpsVaultImportFinish(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());
app.post("/ops/vault-import/abort", async (c) => (await handleOpsVaultImportAbort(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());
// Add a box's note history behind the notes of a vault the account owns (T-450, ops-history-import.ts):
// the same bearer, OPS_RUN_TOKEN; unset → 404.
app.post("/ops/history-import", async (c) => (await handleOpsHistoryImportPost(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());
app.post("/ops/history-import/status", async (c) => (await handleOpsHistoryImportStatus(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());
app.post("/ops/history-import/digest", async (c) => (await handleOpsHistoryImportDigest(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());
app.post("/ops/history-import/finish", async (c) => (await handleOpsHistoryImportFinish(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());

// A 5-minute read-only token for the canary vault, for an external uptime
// checker (L6-03, ops-canary.ts; scripts/uptime-check.sh): bearer
// OPS_CANARY_TOKEN (its own secret). Unset → 404.
app.post("/ops/canary-token", async (c) => (await handleOpsCanaryToken(c.env, c.req.raw, depsFor(c.env))) ?? c.notFound());

// Staging/dev-only deletion-proof hooks (T-318, account-delete-hooks.ts) —
// same allowlist gate as the triggers above (404 off staging|development|test,
// pinned by smoke-prod), and additionally limited to @example.com accounts.
// `sweep` fast-forwards ONE already-requested deletion past its window and runs
// the real sweep for it; `report` counts every D1 row that can still name it.
app.post("/__test/account-delete/sweep", (c) => {
  const deps = depsFor(c.env);
  if (!deps.exposeDevLinks) return c.notFound();
  return handleTestAccountDeleteSweep(c.env, c.req.raw, deps, senderFor(c.env));
});
// Staging/dev-only: purge one named soft-deleted vault now, waiving its window (T-700 F3) — the smoke's cleanup, so
// its test vaults don't sit deleted for a day. Same gate as the hooks around it; 404 in production (smoke-prod). Like
// /__test/account-delete/sweep, only for an owner at the test domain (@example.com): never a tester's own vault.
app.post("/__test/vault-delete/sweep", async (c) => {
  const deps = depsFor(c.env);
  if (!deps.exposeDevLinks) return c.notFound();
  const vault = (c.req.query("vault") ?? "").toLowerCase();
  if (!vault) return c.json({ error: "vault required" }, 400);
  const owner = await c.env.DB.prepare("SELECT u.email AS email FROM vaults v JOIN users u ON u.id = v.owner_user_id WHERE v.name = ?")
    .bind(vault)
    .first<string>("email");
  if (!owner || !owner.toLowerCase().endsWith("@example.com")) return c.json({ error: "only a vault owned by an @example.com account" }, 403);
  return c.json(await runVaultDeleteSweep(c.env, deps, deps.now?.() ?? new Date(), { sender: senderFor(c.env), onlyVault: vault, waiveWindow: true }));
});
app.post("/__test/account-delete/report", (c) => {
  if (!depsFor(c.env).exposeDevLinks) return c.notFound();
  return handleTestAccountDeleteReport(c.env, c.req.raw);
});

/**
 * The /vault defensive backstop (route-manifest.ts DEFENSIVE_PREFIXES),
 * primarily for the my.parachute.computer one-origin door (Phase A1): a
 * Cloudflare zone route on my.parachute.computer/vault/* is meant to
 * dispatch straight to the VAULT worker at the platform layer, ahead of
 * this worker's my. Custom Domain, so in normal operation THIS worker never
 * answers a my./vault/* request. If that zone route is ever deleted or
 * misconfigured, this is the fallback — and it must never silently serve
 * the SPA shell as a 200 (which would look like a working, empty vault to
 * an API/MCP client). A loud 503 is the honest answer: "the vault is
 * unreachable here," not "here is a vault."
 *
 * This handler goes live on EVERY host this worker serves (cloud., app.,
 * staging) the moment this PR deploys — not just my., and not only once the
 * my. cutover happens. That's deliberate, not incidental: before this PR,
 * `/vault/*` on cloud./app. had no route at all, so it fell through to
 * Static Assets and silently served the SPA shell as a 200 — the exact
 * failure mode this backstop exists to prevent, present on every serving
 * host from day one. This PR closes that gap everywhere at once; the
 * my.-specific zone-route rationale above just explains why the pattern
 * needed a name.
 */
function vaultRouteMissing(): Response {
  return Response.json(
    {
      error: "route_missing",
      error_type: "vault_route_missing",
      message:
        "This identity worker never serves /vault/* directly here (only a single-owner door hands it to its vault worker) — vault requests are meant to be intercepted by a platform-layer route (a Cloudflare zone route) pointed at the vault worker before they reach here. If you expected vault data at this URL, that route is missing or misconfigured on this origin.",
    },
    { status: 503 },
  );
}
/**
 * A single-owner door's one address (T-476). The own-Cloudflare door runs on workers.dev, where no zone route can put
 * `/vault/*` in front of this worker the way Cloud's my. origin does, and the Parachute app holds one address per
 * Parachute: it sends tokens only to the hub it signed in to (app `vault/parachute.ts` describe). So on a door with
 * OWNER_PUBKEY and the VAULT_SERVICE binding, this worker hands `/vault/*` (and the two RFC 9728 path-inserted
 * discovery documents under it) to the vault worker over the binding, unchanged but for the Cookie header: the vault
 * authenticates by bearer only, and this origin's session cookie is never the vault's to read. The vault worker routes
 * by path and names the origin it was asked on (discovery.ts), so the whole door answers on this one origin, as my.
 * does on Cloud, and the vault worker's same-origin hardening (attachment types, nosniff) is the one it has there.
 * The personal deploy advertises it (VAULT_PUBLIC_ORIGIN = ISSUER). Parachute Cloud (no OWNER_PUBKEY) keeps the 503.
 */
function forwardsVaults(env: Partial<Env>): Fetcher | null {
  return env.VAULT_SERVICE && parseOwnerPubkey(env.OWNER_PUBKEY) ? env.VAULT_SERVICE : null;
}
async function vaultOrBackstop(c: { env: Env; req: { raw: Request } }): Promise<Response> {
  const vault = forwardsVaults(c.env);
  if (!vault) return vaultRouteMissing();
  return forwardToVault(vault, c.req.raw);
}
/** Hand a request to the vault worker over its binding, without this origin's session cookie. */
async function forwardToVault(vault: Fetcher, raw: Request): Promise<Response> {
  const req = new Request(raw);
  req.headers.delete("cookie");
  try {
    // Returned as is: a WebSocket upgrade's 101 keeps its socket (the live-query binding).
    return await vault.fetch(req);
  } catch {
    // The vault worker threw (a malformed path it couldn't decode, say): the vault's failure, said as one, never this
    // worker's own 500.
    return Response.json({ error: "vault_unavailable", error_type: "vault_unavailable", message: "The vault didn't answer." }, { status: 502 });
  }
}
app.all("/vault", (c) => vaultOrBackstop(c));
app.all("/vault/*", (c) => vaultOrBackstop(c));

/**
 * What `/mcp` answers when a vault's own token arrives and this worker has no vault worker to hand it to (no
 * VAULT_SERVICE binding). Production and staging both bind it, so this is a misconfigured deploy: a loud 503, never
 * the SPA shell as a 200 (route-manifest.ts DEFENSIVE_PREFIXES keeps `/mcp` worker-first).
 */
function mcpRouteMissing(): Response {
  return Response.json(
    {
      error: "route_missing",
      error_type: "mcp_route_missing",
      message:
        "This door answers /mcp for an account connection, but a single vault's token goes on to the vault worker, and this deploy has no binding to it. If you expected a vault's MCP at this URL, the VAULT_SERVICE binding is missing.",
    },
    { status: 503 },
  );
}

/**
 * Whom a bearer token was minted for, read WITHOUT verifying it: routing only. The door it is routed to verifies it
 * (the account door: validateAccountToken; the vault worker: its own check), so a forged audience reaches a door that
 * refuses it. Not a JWT (an opaque key) → null.
 */
function peekAudience(token: string): string[] | null {
  const part = token.split(".")[1];
  if (!part || token.split(".").length !== 3) return null;
  try {
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
    const aud = (JSON.parse(json) as { aud?: unknown }).aud;
    if (typeof aud === "string") return [aud];
    if (Array.isArray(aud)) return aud.filter((a): a is string => typeof a === "string");
    return null;
  } catch {
    return null;
  }
}

/**
 * The root `/mcp` (T-573): one address for every vault a connection reaches, the default on Parachute Cloud as on a
 * box (parachute-hub 0.9.0 dispatches the same way):
 *   - a key in the address (`?key=`) → the account door, which refuses it 401 with its challenge (T-576), whatever
 *     else the request carries;
 *   - no bearer → the account door's 401, whose challenge names `/.well-known/oauth-protected-resource/mcp`
 *     (`account:vaults`), so a new connection is a multi-vault one;
 *   - a token minted for the account (`aud=account`: an `account:vaults` connection or a multi-vault key) → the
 *     account door, answering as `/mcp`;
 *   - anything else (a single vault's token, `aud=vault.<name>`, from a connection made before this, or an opaque key)
 *     → the vault worker over VAULT_SERVICE, unchanged but for the Cookie header, so every connection already made
 *     keeps working. The vault worker derives the vault from the token, as it always has at the root `/mcp`.
 * Before T-573 a Cloudflare zone route sent my.parachute.computer/mcp* to the vault worker and this worker kept a 503
 * backstop; the deploy order that retires that route is in the PR (identity first, then the vault worker).
 */
async function rootMcp(c: { env: Env; req: { raw: Request }; executionCtx: { waitUntil(p: Promise<unknown>): void } }): Promise<Response> {
  const req = c.req.raw;
  const vault = c.env.VAULT_SERVICE;
  // A preflight carries no token, so it can't say which door follows. The vault worker's preflight allows every
  // method and header either door takes (the account door's are a subset), so it answers when bound, as it did here
  // before T-573; unbound, only the account door is here.
  if (req.method === "OPTIONS") {
    if (!vault) return accountMcpPreflight();
    const res = await forwardToVault(vault, req);
    return res.ok ? res : accountMcpPreflight(); // a vault that can't answer must not leave the account door uncallable
  }
  // A key in the address goes to the account door, which refuses it with its challenge (T-576; account-mcp-http.ts):
  // never forwarded to a vault as a key.
  if (new URL(req.url).searchParams.get("key")) return accountDoor(c, "/mcp");
  const m = /^Bearer\s+(.+)$/i.exec((req.headers.get("authorization") ?? "").trim());
  const bearer = m ? m[1]!.trim() : "";
  // The vault worker also takes its key as X-API-Key (vault auth.ts extractApiKey); the account door reads only a
  // bearer. A key sent that way is a vault connection made before, and goes on unchanged. A key in the address
  // (`?key=`) is refused by both doors since T-576 (it lands in logs and history), so it is no vault connection here.
  const otherKey = !bearer && !!req.headers.get("x-api-key");
  if (!otherKey && (!bearer || (peekAudience(bearer) ?? []).includes(ACCOUNT_TOKEN_AUDIENCE))) return accountDoor(c, "/mcp");
  if (!vault) return mcpRouteMissing();
  return forwardToVault(vault, req);
}
app.all("/mcp", (c) => rootMcp(c));
app.all("/mcp/*", (c) => rootMcp(c));

/**
 * Serve the SPA shell (index.html) through the Static Assets binding (P1.1),
 * carrying the SPA Content-Security-Policy (P1.1.5).
 *
 * Only `/` reaches the worker (run_worker_first includes it for the Host-branch
 * below); every other SPA path is served by the asset runtime directly via
 * `not_found_handling = "single-page-application"`, so this is the one place the
 * worker hands back the shell itself. Because it is WORKER-served, the
 * `dist-assets/_headers` CSP (which Cloudflare applies to asset-served responses)
 * cannot be relied on to reach it — so the worker stamps the SAME policy here,
 * ({@link spaCspFor}): for the older app derived from the shell's own bytes, so the
 * inline-script hash always matches what's served; for an app that says what it asks
 * of a host, Cloud's policy for it. `set` overrides any CSP `_headers` may have
 * added through the binding, so the two never conflict.
 *
 * If the ASSETS binding is absent (a bare or unit-test config with no [assets]),
 * fall back to the legacy console redirect so `/` is never a hard error.
 */
/**
 * The bundle's `hosted.json`, when the pinned app has one (the Parachute app's
 * web build says there what it asks of a host; the older app has none). Read
 * from Static Assets once per isolate (kept by the binding): a bundle never
 * changes under a deployed worker. A missing file comes back as the app's page (`not_found_handling`),
 * so only an answer that reads as a declaration counts.
 */
const hostedJsonKept = new WeakMap<object, string | null>();
async function hostedDeclaration(env: Env, req: Request): Promise<string | null> {
  if (!env.ASSETS) return null;
  const kept = hostedJsonKept.get(env.ASSETS);
  if (kept !== undefined) return kept;
  try {
    const r = await env.ASSETS.fetch(new URL("/hosted.json", req.url));
    // an answer that isn't OK says nothing about the bundle: not kept, so one bad moment can't hold `/` to the wrong
    // policy for the isolate's life
    if (!r.ok) return null;
    // a missing file comes back as the app's page: only a declaration counts
    const text = await r.text();
    const found = hostedCspAsked(text) !== null ? text : null;
    hostedJsonKept.set(env.ASSETS, found);
    return found;
  } catch {
    return null; // not kept: the next request asks again
  }
}

async function serveSpaShell(env: Env, req: Request): Promise<Response> {
  if (!env.ASSETS) return new Response(null, { status: 302, headers: { location: "/console" } });
  const asset = await env.ASSETS.fetch(new URL("/index.html", req.url));
  const html = await asset.text();
  const res = new Response(html, asset); // preserves status + content-type from the asset
  res.headers.set("content-security-policy", await spaCspFor(html, await hostedDeclaration(env, req)));
  // We re-emit the shell as a fresh (uncompressed) body, so drop any length/
  // encoding the asset response carried — a stale content-length would truncate
  // and a copied content-encoding would mislabel the now-plain body.
  res.headers.delete("content-length");
  res.headers.delete("content-encoding");
  return res;
}

// Host-branched root (P1.1). The legacy console front door
// (env.CONSOLE_REDIRECT_HOST — cloud.parachute.computer in production) 302s to
// the console; every OTHER host that reaches `/` (the app.parachute.computer +
// my.parachute.computer Custom Domains, and the staging workers.dev origin)
// serves the SPA shell. `/` is run-worker-first so the worker sees it before
// Static Assets — the one path where "worker-first" and "server ceremony"
// diverge (route-manifest.ts ROOT_PATH).
//
// my.-canonical Phase 1: in PRODUCTION the cloud. console front door 302s to the
// canonical my. console (absolute `${frontDoorOrigin}/console`), so a human who
// lands on cloud./ is carried to my. — one origin. Non-production keeps the
// byte-identical RELATIVE `/console` (cloud. exists only in production; the
// handler suite + staging drive `/` on the ISSUER host and exercise it in
// place). Same production-gate + rationale as `cloudFrontDoorRedirect`.
app.get("/", (c) => {
  const host = new URL(c.req.url).host;
  if (c.env.CONSOLE_REDIRECT_HOST && host === c.env.CONSOLE_REDIRECT_HOST) {
    const target = c.env.ENVIRONMENT === "production" ? `${frontDoorOrigin(depsFor(c.env))}/console` : "/console";
    return c.redirect(target, 302);
  }
  return serveSpaShell(c.env, c.req.raw);
});

/**
 * Whether a 5xx counts toward the error-rate signal. Everything ≥ 500 does,
 * EXCEPT the by-design `route_missing` 503 backstop for /vault on a host where
 * no vault zone route is meant to exist (cloud., app., workers.dev): vault
 * scanners hit it all day and would page the operator for nothing. On the
 * canonical vault host (VAULT_PUBLIC_ORIGIN, my. in production) the same 503
 * means the zone route broke — that one counts. On a single-owner door, which
 * hands /vault/* to the vault worker itself (vaultOrBackstop, T-476), every 5xx
 * there is the vault's and counts. /mcp is this worker's own door (T-573): with
 * the VAULT_SERVICE binding (production, staging, a personal door) every 5xx on
 * it counts, a forwarded vault's 502 included; only an unbound deploy's
 * `mcp_route_missing` 503 is still read by the old host rule.
 */
export function countsAs5xx(req: Request, status: number, env: Partial<Env>): boolean {
  if (status < 500) return false;
  const url = new URL(req.url);
  const backstop = /^\/(vault|mcp)(\/|$)/.test(url.pathname);
  if (!backstop) return true;
  // A single-owner door hands /vault/* and /mcp to its vault worker (vaultOrBackstop): a 5xx there is the vault's.
  if (forwardsVaults(env)) return true;
  // The root /mcp is this worker's own door (T-573) wherever the vault worker is bound: a 5xx there is a real one.
  if (env.VAULT_SERVICE && /^\/mcp(\/|$)/.test(url.pathname)) return true;
  try {
    return env.VAULT_PUBLIC_ORIGIN ? new URL(env.VAULT_PUBLIC_ORIGIN).host === url.host : false;
  } catch {
    return false;
  }
}

/**
 * The fetch entrypoint: Hono, plus the 5xx counter for the daily line and the
 * health cron's error-rate alert. Costs nothing on the happy path (a status
 * compare); on a 5xx it bumps one D1 counter AFTER the response, via
 * waitUntil, so it never delays or breaks the response itself
 * (bumpOpsCounter never throws). Without an ExecutionContext (direct calls in
 * tests) the bump is awaited inline instead of left floating.
 *
 * `env` stays as loosely typed as Hono's own `app.fetch` (tests hand it partial envs).
 */
async function fetchWithOpsCounters(req: Request, env?: Env | {}, ctx?: ExecutionContext): Promise<Response> {
  const res = await app.fetch(req, env, ctx);
  const e = (env ?? {}) as Partial<Env>;
  const db = e.DB;
  if (db && countsAs5xx(req, res.status, e)) {
    const bump = bumpOpsCounter(db, "http_5xx", new Date());
    if (ctx?.waitUntil) ctx.waitUntil(bump);
    else await bump;
  }
  // Health counters (T-411, health-counters.ts), after the response, never in
  // its way: the route group and status class go to the per-isolate buffer
  // (a few D1 writes a minute at most, whatever the traffic); what a handler
  // noted (the token endpoint: grant and connector) is written now. The
  // /vault + /mcp backstops' by-design 503 (countsAs5xx above) is named
  // `backstop:<status>`, not counted as a server error.
  const group = identityRouteGroup(new URL(req.url).pathname);
  const healthNotes = takeHealthNotes(req);
  if (db && (group || healthNotes.length)) {
    const outcome = res.status >= 500 && !countsAs5xx(req, res.status, e) ? `backstop:${res.status}` : httpOutcome(res.status);
    // A server error is rare and must not wait in a buffer an evicted isolate
    // could lose: it is written now, with the handler's notes.
    const serverError = outcome.startsWith("5xx");
    const flush = group && !serverError ? bufferHealth(e, [{ subject: `http:${group}`, outcome }]) : null;
    const write = (async () => {
      const items: Array<{ vault?: string; subject: string; outcome: string }> =
        group && serverError ? [{ subject: `http:${group}`, outcome }] : [];
      for (const note of healthNotes) {
        try {
          items.push(...(await note(e as Env)));
        } catch {
          /* a note that fails is dropped, never the response */
        }
      }
      await Promise.all([bumpHealth(e, items), flush]);
    })();
    if (ctx?.waitUntil) ctx.waitUntil(write);
    else await write;
  }
  return res;
}

/**
 * Default export: the fetch handler above + the ops cron ([triggers] in
 * wrangler.toml). `controller.cron` is the matched pattern — ops.routeCron maps
 * it to the health check (every 10 min), the weekly digest (Mon 14:00 UTC),
 * the hourly drip tick, or the daily usage rollup + daily ops line (03:30 UTC).
 * Same sender selection as the magic-link flow: real binding in production,
 * dev-log on staging (deterministic, lands in Workers Logs).
 */
export default {
  fetch: fetchWithOpsCounters,
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    // Whatever route-group counts this isolate still holds (health-counters.ts).
    await flushHealthBuffer(env);
    await handleScheduled(controller.cron, env, senderFor(env));
  },
};
