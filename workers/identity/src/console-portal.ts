/**
 * The account portal's own doors (T-751 Step 1, the Cloud Account Portal at /console). Every one sits behind the
 * console write boundary (console.ts handleExportPost): session, CSRF, same origin, and ownership where a vault is
 * named. Each calls the function the /account API already calls, so the page does what the API does:
 *
 *   POST /console/display-name         {display_name}          → setDisplayName (PUT /account/display-name's rules)
 *   POST /console/vaults/delete        {vault, confirm}        → requestVaultDeletion (24 hours to undo, T-700 F3)
 *   POST /console/keys                 {name, vault, can}      → mintAppKeyForOwner (POST /account/keys's mint);
 *                                                                the key is shown once, on a no-store page
 *   POST /console/keys/revoke          {name}                  → revokeAppKey (DELETE /account/keys/<name>)
 *   POST /console/sign-out-everywhere  {}                      → every session deleted, every token Parachute's own
 *                                                                clients hold revoked and every push device removed;
 *                                                                this browser's cookie cleared
 *
 * Undo beside a deleted vault, Disconnect, and Delete my account are console-leave.ts's.
 */
import { appKeyRow, mintAppKeyForOwner, revokeAppKey } from "./account-keys.ts";
import { humanUtc } from "./account-delete-ui.ts";
import { renderConsoleFor } from "./console.ts";
import { verifyCsrfToken } from "./csrf.ts";
import type { EmailSender } from "./email.ts";
import {
  type OAuthDeps,
  frontDoorOrigin,
  htmlResponse,
  isSameOriginRequest,
  redirectResponse,
  resolveBoundOrigins,
} from "./oauth-shared.ts";
import { prepareDeleteDevicesForUser } from "./push-store.ts";
import { clearSessionCookie, prepareDeleteSessionsForUser } from "./sessions.ts";
import { sessionUser } from "./session-user.ts";
import { renderSignedOutEverywhere } from "./ui.ts";
import { setDisplayName } from "./users.ts";
import { cleanName } from "./validation.ts";
import { requestVaultDeletion } from "./vault-delete.ts";
import { getVault } from "./vaults.ts";
import { FIRST_PARTY_CLIENTS } from "./oauth-connections.ts";
import { prepareRevokeClientTokens } from "./tokens.ts";

const SESSION_EXPIRED = "Your session expired. Please try again.";

/** The console write boundary: the signed-in user and the posted form, or the response to send instead. */
async function consoleWrite(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
): Promise<{ ok: true; user: NonNullable<Awaited<ReturnType<typeof sessionUser>>>; form: FormData } | { ok: false; response: Response }> {
  const user = await sessionUser(db, req, deps);
  if (!user) return { ok: false, response: redirectResponse("/login") };
  const form = await req.formData();
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return { ok: false, response: await renderConsoleFor(db, req, deps, user, { alert: SESSION_EXPIRED }) };
  }
  return { ok: true, user, form };
}

/** POST /console/display-name: the name the person goes by. Empty clears it; the rules are cleanName's. */
export async function handleConsoleDisplayNamePost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const w = await consoleWrite(db, req, deps);
  if (!w.ok) return w.response;
  const raw = String(w.form.get("display_name") ?? "");
  const clear = raw.trim() === "";
  const name = clear ? null : cleanName(raw);
  if (!clear && name === null) {
    return renderConsoleFor(db, req, deps, w.user, { alert: "Your name: 1 to 40 characters you can see, and not “You”." });
  }
  await setDisplayName(db, w.user.id, name);
  return renderConsoleFor(db, req, deps, { ...w.user, displayName: name }, {
    notice: name === null ? "Your name is cleared." : `Your name is saved: ${name}.`,
  });
}

/**
 * POST /console/vaults/delete: the vault's 24-hour window opens, as `DELETE /account/vaults/<name>` opens it. The
 * retype is the vault's name. Someone else's vault and a vault that doesn't exist get one answer.
 */
export async function handleConsoleVaultDeletePost(db: D1Database, req: Request, deps: OAuthDeps, sender?: EmailSender): Promise<Response> {
  const w = await consoleWrite(db, req, deps);
  if (!w.ok) return w.response;
  const name = String(w.form.get("vault") ?? "").trim().toLowerCase();
  const confirm = String(w.form.get("confirm") ?? "").trim().toLowerCase();
  const vault = name ? await getVault(db, name) : null;
  if (!vault || vault.ownerUserId !== w.user.id) {
    return renderConsoleFor(db, req, deps, w.user, { alert: "That vault isn't one of yours." });
  }
  if (confirm !== vault.name) {
    return renderConsoleFor(db, req, deps, w.user, { alert: `Type the vault's name, ${vault.name}, to delete it. Nothing was deleted.` });
  }
  const outcome = await requestVaultDeletion(db, deps, { id: w.user.id, email: w.user.email }, vault.name, sender);
  if (!outcome.ok) return renderConsoleFor(db, req, deps, w.user, { alert: outcome.message });
  return renderConsoleFor(db, req, deps, w.user, {
    notice: `"${vault.name}" is deleted. You can undo it until ${humanUtc(outcome.undoUntil)}, below under Deleted.`,
  });
}

/** POST /console/keys: a one-vault app key, read or write. The key is shown once, on a page no cache keeps. */
export async function handleConsoleKeyMintPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const w = await consoleWrite(db, req, deps);
  if (!w.ok) return w.response;
  const body = {
    name: String(w.form.get("name") ?? "").trim(),
    vault: String(w.form.get("vault") ?? "").trim().toLowerCase(),
    can: String(w.form.get("can") ?? ""),
  };
  const res = await mintAppKeyForOwner(db, deps, w.user, body);
  const answer = (await res.json().catch(() => ({}))) as { token?: string; name?: string; message?: string };
  if (res.status !== 201 || typeof answer.token !== "string") {
    return renderConsoleFor(db, req, deps, w.user, { keyAlert: answer.message ? `The key wasn't made: ${answer.message}.` : "The key wasn't made. Please try again." });
  }
  return renderConsoleFor(db, req, deps, w.user, { mintedKey: { name: body.name, vault: body.vault, token: answer.token } });
}

/** POST /console/keys/revoke: the key ends now (idempotent; the page's button says End key). A name this account doesn't have gets one answer. */
export async function handleConsoleKeyRevokePost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const w = await consoleWrite(db, req, deps);
  if (!w.ok) return w.response;
  const name = String(w.form.get("name") ?? "");
  const row = name ? await appKeyRow(db, w.user.id, name) : null;
  if (!row) return renderConsoleFor(db, req, deps, w.user, { alert: "You have no key by that name." });
  await revokeAppKey(db, deps, w.user.id, row);
  return renderConsoleFor(db, req, deps, w.user, { notice: `The key "${row.name}" is ended. It no longer opens anything.` });
}

/**
 * POST /console/sign-out-everywhere: every sign-in of this account ends: every browser session (this one too) and
 * every token row Parachute's own clients hold (the app on the web and on a phone), so a lost phone's app stops at its
 * next refresh and its access token joins the revocation document. Every push device of the account goes too (T-668
 * S2-F2), so a lost phone stops getting notifications at once; a device signed back into registers again, as the app
 * does after any sign-in. The second is kept (`users.signed_out_at`, T-668 D-2): the push routes refuse any token
 * issued at or before it, so a credential from before can't register a device again. An account token has no row: it runs out in ten
 * minutes, and a vault token it minted in fifteen more, so the page says "within half an hour". A linked Nostr key
 * mints without a session and stays until it is removed under Security; the page says so. One batch, so it
 * never half-happens. Connected apps and API keys hold their own access and are ended from their own lists; the page
 * says so.
 */
export async function handleConsoleSignOutEverywherePost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const w = await consoleWrite(db, req, deps);
  if (!w.ok) return w.response;
  const now = deps.now?.() ?? new Date();
  await db.batch([
    prepareDeleteSessionsForUser(db, w.user.id),
    prepareDeleteDevicesForUser(db, w.user.id),
    // T-668 D-2: the time, so a credential without a row (the account token) can't reach the push routes either.
    db.prepare("UPDATE users SET signed_out_at = MAX(COALESCE(signed_out_at, 0), ?) WHERE id = ?").bind(Math.floor(now.getTime() / 1000), w.user.id),
    ...[...FIRST_PARTY_CLIENTS].map((clientId) => prepareRevokeClientTokens(db, w.user.id, clientId, now)),
  ]);
  console.log(`event=signed_out_everywhere user=${w.user.id}`);
  return htmlResponse(renderSignedOutEverywhere({ signInUrl: `${frontDoorOrigin(deps)}/` }), 200, {
    "cache-control": "no-store",
    "set-cookie": clearSessionCookie(),
  });
}
