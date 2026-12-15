/**
 * Leaving, from the console (T-476): disconnect an app from a vault, and delete the account. Four simulated people
 * on staging could do neither: the consent page promised "disconnect it anytime" from a place that didn't exist, and
 * deleting an account needed an account token a person can't get. Both were already built behind the /account API;
 * these are the console's doors to the same functions, so they do exactly what the API does.
 *
 *   POST /console/vaults/disconnect  {vault, client_id}  → disconnectVaultClient (oauth-connections.ts), then
 *                                    302 /console?disconnected=<vault>[&everywhere=1]
 *   POST /console/delete             {confirm: <the account email>} → requestAccountDeletion (account-delete.ts),
 *                                    then a page saying what was done and how to undo it, the session cookie cleared
 *
 * Same trust boundary as every console write (console.ts handleExportPost): session, CSRF, same-origin, and
 * ownership of the vault. A session is always the owner's: an admin key can't open one (account-session-link.ts), so
 * the API's "an admin key can't delete the account" refusal has no session twin to mirror.
 */
import { confirmMatchesEmail, requestAccountDeletion, runAccountDeleteSweep } from "./account-delete.ts";
import {
  renderDeleteDone,
  renderImmediateEraseCleanup,
  renderImmediateEraseConfirm,
  renderImmediateEraseFinishing,
  renderImmediateEraseReauth,
  renderImmediateEraseReceipt,
} from "./account-delete-ui.ts";
import { appKeyRows } from "./account-keys.ts";
import type { BillingOverrides } from "./billing.ts";
import { renderConsoleFor } from "./console.ts";
import { ensureCsrfToken, verifyCsrfToken } from "./csrf.ts";
import type { EmailSender } from "./email.ts";
import type { Env } from "./env.ts";
import { FIRST_PARTY_CLIENTS, disconnectVaultClient, listConnectionsForVaults } from "./oauth-connections.ts";
import {
  type OAuthDeps,
  frontDoorOrigin,
  htmlResponse,
  isSameOriginRequest,
  redirectResponse,
  resolveBoundOrigins,
} from "./oauth-shared.ts";
import { clearSessionCookie, signedInRecently } from "./sessions.ts";
import { sessionAndUser, sessionUser } from "./session-user.ts";
import { latestUsageForVaults } from "./usage.ts";
import { getVault, listVaultsForOwner, userOwnsVault } from "./vaults.ts";
import { restoreVault } from "./vault-delete.ts";

const SESSION_EXPIRED = "Your session expired. Please try again.";
const NO_STORE = { "cache-control": "no-store" };

/**
 * POST /console/vaults/disconnect. Someone else's vault, a vault that doesn't exist and an app that isn't connected
 * get one answer, so the door says nothing about anyone else's vaults.
 */
export async function handleConsoleDisconnectPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return renderConsoleFor(db, req, deps, user, { error: SESSION_EXPIRED });
  }
  const vault = String(form.get("vault") ?? "").trim().toLowerCase();
  const clientId = String(form.get("client_id") ?? "");
  const notConnected = () => renderConsoleFor(db, req, deps, user, { error: "That app isn't connected to this vault." });
  if (!vault || !clientId || !(await userOwnsVault(db, user.id, vault))) return notConnected();
  const result = await disconnectVaultClient(db, user.id, vault, clientId, deps.now?.() ?? new Date());
  if (!result) return notConnected();
  return redirectResponse(
    `/console?disconnected=${encodeURIComponent(vault)}${result.covers === "account" ? "&everywhere=1" : ""}`,
  );
}

/**
 * POST /console/vaults/undo-delete (T-700 F3): the Undo button beside a deleted vault. Session + CSRF + same origin,
 * then the same undo the API runs (vault-delete.ts restoreVault). Re-renders the console with what happened.
 */
export async function handleConsoleVaultUndoPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const user = await sessionUser(db, req, deps);
  if (!user) return redirectResponse("/login");
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return renderConsoleFor(db, req, deps, user, { error: SESSION_EXPIRED });
  }
  const name = String(form.get("vault") ?? "").trim().toLowerCase();
  const vault = name ? await getVault(db, name) : null;
  if (!vault || vault.ownerUserId !== user.id) return renderConsoleFor(db, req, deps, user, { error: "That vault isn't one of yours." });
  const out = await restoreVault(db, deps, vault);
  if (!out.ok) return renderConsoleFor(db, req, deps, user, { error: out.message });
  return renderConsoleFor(db, req, deps, user, { notice: `"${vault.name}" is back, just as you left it.` });
}

/** Count distinct connected third-party apps for the immediate-erase confirmation summary. */
async function countConnectedApps(db: D1Database, userId: string, vaultNames: string[]): Promise<number> {
  const clientIds = new Set<string>();
  const byVault = await listConnectionsForVaults(db, userId, vaultNames);
  for (const list of byVault.values()) {
    for (const c of list) clientIds.add(c.client_id);
  }
  const grantRows = await db
    .prepare("SELECT DISTINCT client_id FROM grants WHERE user_id = ?")
    .bind(userId)
    .all<{ client_id: string }>();
  for (const r of grantRows.results ?? []) {
    if (!FIRST_PARTY_CLIENTS.has(r.client_id)) clientIds.add(r.client_id);
  }
  return clientIds.size;
}

/**
 * POST /console/delete. Two modes (T-476 + T-751 Step 3):
 *
 *   - default (`mode` absent or `"delayed"`): 24-hour undo window via
 *     `requestAccountDeletion`, then the "Your account is closed" page with
 *     the undo link and the session cookie cleared.
 *   - `mode=immediate`: no undo; refuses operator accounts (409), requires
 *     typed email AND a recent sign-in within `RECENT_SIGN_IN_SECONDS` (10 min;
 *     older sessions are prompted to sign in again and return here). Step 1
 *     renders a plain confirmation page listing what will be erased right now;
 *     step 2 (`step=confirm`) requests immediate deletion (`delete_waived_at`),
 *     runs the convergence sweep right away, and renders either the zero-leftover
 *     receipt (also emailed, no undo link) or the honest "Locked now; erasing is
 *     still finishing" page if a vault teardown deferred mid-way.
 */
export async function handleConsoleDeletePost(
  env: Env,
  req: Request,
  deps: OAuthDeps,
  sender?: EmailSender,
  overrides?: BillingOverrides,
): Promise<Response> {
  const auth = await sessionAndUser(env.DB, req, deps);
  if (!auth) return redirectResponse("/login");
  const { session, user } = auth;
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return renderConsoleFor(env.DB, req, deps, user, { deleteError: SESSION_EXPIRED });
  }
  const mode = String(form.get("mode") ?? "delayed").trim().toLowerCase();
  if (mode !== "immediate") {
    if (!confirmMatchesEmail(form.get("confirm"), user.email)) {
      return renderConsoleFor(env.DB, req, deps, user, {
        deleteError: "That isn't your account's email. Nothing was deleted.",
      });
    }
    const outcome = await requestAccountDeletion(env, deps, user, { sender, overrides, actor: "self" });
    if (!outcome.ok) return renderConsoleFor(env.DB, req, deps, user, { deleteError: outcome.message });
    return htmlResponse(
      renderDeleteDone({
        email: user.email,
        undoExpiresAt: outcome.undoExpiresAt,
        undoUrl: outcome.undoUrl,
        noticeSent: outcome.noticeSent,
        signInUrl: `${frontDoorOrigin(deps)}/`,
      }),
      200,
      { ...NO_STORE, "set-cookie": clearSessionCookie() },
    );
  }

  // --- mode=immediate (T-751 Step 3) ---
  if (user.role === "operator") {
    return renderConsoleFor(env.DB, req, deps, user, {
      deleteError: "An operator account cannot be erased immediately this way. Nothing was deleted.",
      status: 409,
    });
  }
  if (!confirmMatchesEmail(form.get("confirm"), user.email)) {
    return renderConsoleFor(env.DB, req, deps, user, {
      deleteError: "That isn't your account's email. Nothing was deleted.",
    });
  }
  const now = deps.now?.() ?? new Date();
  const signedInAt = Math.floor(new Date(session.createdAt).getTime() / 1000);
  if (!signedInRecently(signedInAt, now)) {
    return htmlResponse(
      renderImmediateEraseReauth({
        loginUrl: "/login?next=%2Fconsole%23delete",
        consoleUrl: "/console#delete",
      }),
      403,
      NO_STORE,
    );
  }

  const step = String(form.get("step") ?? "").trim().toLowerCase();
  if (step !== "confirm") {
    const vaults = await listVaultsForOwner(env.DB, user.id);
    const vaultNames = vaults.map((v) => v.name);
    const usage = await latestUsageForVaults(env.DB, vaultNames);
    let totalBytes = 0;
    for (const row of usage.values()) totalBytes += row.dbBytes + row.r2Bytes;
    const connectedAppsCount = await countConnectedApps(env.DB, user.id, vaultNames);
    const nowIso = now.toISOString();
    const apiKeysCount = (await appKeyRows(env.DB, user.id)).filter((k) => k.revoked_at === null && k.expires_at > nowIso).length;
    const csrf = ensureCsrfToken(req);
    return htmlResponse(
      renderImmediateEraseConfirm({
        email: user.email,
        vaultNames,
        totalBytes,
        connectedAppsCount,
        apiKeysCount,
        hasSubscription: user.stripeSubscriptionId !== null,
        csrfToken: csrf.token,
        cancelUrl: "/console#delete",
      }),
      200,
      { ...NO_STORE, ...(csrf.setCookie ? { "set-cookie": csrf.setCookie } : {}) },
    );
  }

  // Confirmed immediate erase: tombstone with delete_waived_at (no undo token/email),
  // then run the convergence sweep right away.
  const outcome = await requestAccountDeletion(env, deps, user, {
    sender,
    overrides,
    actor: "self",
    immediate: true,
  });
  if (!outcome.ok) {
    return renderConsoleFor(env.DB, req, deps, user, {
      deleteError: outcome.message,
      status: outcome.status === 409 ? 409 : 200,
    });
  }
  const sweepNow = deps.now?.() ?? new Date();
  const signInUrl = `${frontDoorOrigin(deps)}/`;
  let sweep: Awaited<ReturnType<typeof runAccountDeleteSweep>> | null = null;
  try {
    sweep = await runAccountDeleteSweep(env, deps, sweepNow, {
      onlyUserId: user.id,
      waiveWindow: true,
      ...(sender ? { sender } : {}),
      ...(overrides?.stripe ? { stripe: overrides.stripe } : {}),
    });
  } catch (err) {
    // The account is already locked with delete_waived_at set: the hourly sweep retries it.
    console.error(`event=account_immediate_erase_sweep_failed user=${user.id} error=${err instanceof Error ? err.message : String(err)}`);
  }
  if (sweep?.purged === 1 && !sweep.receipt?.allZero) {
    // Purged, but the last check still found records (or couldn't run). The account row is gone, so no sweep will
    // retry: the operator was paged (account-delete.ts) and finishes by hand. Never claim "0 left" here.
    return htmlResponse(renderImmediateEraseCleanup({ email: user.email, signInUrl }), 200, {
      ...NO_STORE,
      "set-cookie": clearSessionCookie(),
    });
  }
  if (sweep?.purged === 1 && sweep.receipt?.allZero) {
    return htmlResponse(
      renderImmediateEraseReceipt({
        receipt: sweep.receipt,
        email: user.email,
        signInUrl,
      }),
      200,
      { ...NO_STORE, "set-cookie": clearSessionCookie() },
    );
  }
  return htmlResponse(
    renderImmediateEraseFinishing({
      email: user.email,
      signInUrl,
    }),
    200,
    { ...NO_STORE, "set-cookie": clearSessionCookie() },
  );
}
