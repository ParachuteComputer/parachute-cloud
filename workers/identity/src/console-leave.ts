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
import { confirmMatchesEmail, requestAccountDeletion } from "./account-delete.ts";
import { renderDeleteDone } from "./account-delete-ui.ts";
import type { BillingOverrides } from "./billing.ts";
import { renderConsoleFor } from "./console.ts";
import { verifyCsrfToken } from "./csrf.ts";
import type { EmailSender } from "./email.ts";
import type { Env } from "./env.ts";
import { disconnectVaultClient } from "./oauth-connections.ts";
import {
  type OAuthDeps,
  frontDoorOrigin,
  htmlResponse,
  isSameOriginRequest,
  redirectResponse,
  resolveBoundOrigins,
} from "./oauth-shared.ts";
import { clearSessionCookie } from "./sessions.ts";
import { sessionUser } from "./session-user.ts";
import { getVault, userOwnsVault } from "./vaults.ts";
import { restoreVault } from "./vault-delete.ts";

const SESSION_EXPIRED = "Your session expired. Please try again.";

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

/**
 * POST /console/delete. The retype guard and the request are the API's own (account-delete.ts handleAccountDelete):
 * `confirmMatchesEmail`, then `requestAccountDeletion` with actor "self". That request already drops every session
 * of the account; this also clears the cookie in this browser.
 */
export async function handleConsoleDeletePost(
  env: Env,
  req: Request,
  deps: OAuthDeps,
  sender?: EmailSender,
  overrides?: BillingOverrides,
): Promise<Response> {
  const user = await sessionUser(env.DB, req, deps);
  if (!user) return redirectResponse("/login");
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return renderConsoleFor(env.DB, req, deps, user, { deleteError: SESSION_EXPIRED });
  }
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
    { "cache-control": "no-store", "set-cookie": clearSessionCookie() },
  );
}
