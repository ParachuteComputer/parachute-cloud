/**
 * Undoable vault delete (T-700 F3). Deleting a vault no longer erases it at once: it opens a 24-hour window, on every
 * plan, in which the owner can take it back exactly as it was. The account delete's pattern (account-delete.ts),
 * for one vault:
 *
 *   - REQUEST (`DELETE /account/vaults/<name>`): one compare-and-set marks `vaults.deleted_at` + `delete_undo_hash`
 *     (migration 0040), then the vault DO is told `deleted: true` (its own flag, never `closed`: account delete, its
 *     undo, plan pushes and the nightly reconciler all set and clear `closed`, and any of them would reopen a deleted
 *     vault). The DO refuses every tenant request with 410 `vault_deleted` and closes its live sockets. Nothing is
 *     destroyed: DO storage, R2 files, snapshots and tokens stay as they are, and no safety snapshot is taken (a
 *     `{daily: 1}` snapshot would prune older backups, and nothing is lost during the window anyway). The owner is
 *     mailed an undo link. The answer is `202 { undo_until, ... }`.
 *   - UNDO (`POST /account/vaults/<name>/undo-delete`, the mailed link `/account/undo-vault-delete`, and the
 *     console's button): one compare-and-set clears the four columns while `delete_purge_claimed_at IS NULL`, the
 *     window is open and the owner's account is live; then the DO is told `deleted: false`. Allowed over the vault
 *     limit: the vault was the owner's before.
 *   - PURGE (the hourly tick, ops.ts): claim each expired row (`delete_purge_claimed_at`, the atomic point undo also
 *     checks), destroy the DO + R2 prefix, believe the reply only through `readDestroyOutcome`, then run the same
 *     D1 cascade every vault delete always ran (`deleteVaultD1Rows`: tokens revoked, grants rewritten, members
 *     ended, rows dropped).
 *
 * THE ACCOUNT DELETE, CROSSED WITH THIS (the two cases the design names):
 *   - A soft-deleted vault whose owner then deletes the account is the ACCOUNT purge's to destroy: it walks
 *     `listVaultsForOwner`, which returns every row, deleted or not. This purge leaves any vault whose owner is
 *     tombstoned alone, in its SELECT and again in its claim, so exactly one sweep owns the vault and neither skips
 *     it. A claim taken just before the owner's account delete can still race the account purge; both run the same
 *     idempotent destroy and the same re-runnable D1 batch, so the vault is destroyed and the rows go either way.
 *   - Undoing the ACCOUNT delete reopens `closed`, never `deleted`: a vault deleted on its own stays deleted.
 *
 * WHO READS `vaults` AND WHAT A DELETED ROW MEANS TO THEM (the audit the design asks for). Unfiltered on purpose:
 * `getVault`, `listVaultsForOwner` (account purge, account-delete diagnostics, plan and close pushes, the operator
 * views), name reservation (`createVault`'s PK), `tokens.ts` member claim. Filtered to live vaults: `userOwnsVault`
 * (every operate gate), `countVaultsForOwner` (the limit), `memberLevel` (member mint), the console list, `GET
 * /account/vaults`, `/account/summary`, the OAuth vault pickers, the account door's coverage and `list-vaults`, the
 * nightly snapshot sweep and its staleness count, hand-over, invites, the drip's vault reads. The PR description
 * carries the full table.
 */
import { readJsonBody, requireAccount } from "./account-api.ts";
import { humanUtc } from "./account-delete-ui.ts";
import { randomBase64url, sha256Hex } from "./crypto.ts";
import { ensureCsrfToken, verifyCsrfToken } from "./csrf.ts";
import type { EmailSender } from "./email.ts";
import type { Env } from "./env.ts";
import { raiseOpsAlert } from "./ops-alerts.ts";
import {
  type OAuthDeps,
  frontDoorOrigin,
  htmlResponse,
  isSameOriginRequest,
  jsonResponse,
  resolveBoundOrigins,
} from "./oauth-shared.ts";
import { esc, page } from "./ui.ts";
import { getUserById } from "./users.ts";
import { callVaultApi, callVaultDestroy, readDestroyOutcome } from "./vault-call.ts";
import { type Vault, deleteVaultD1Rows, getVault } from "./vaults.ts";

/** The undo window: 24 hours from the delete request, the same as an account's. */
export const VAULT_DELETE_UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Vaults purged per hourly pass (each costs one DO wake). */
export const VAULT_DELETE_SWEEP_CAP = 25;
/** Failed purge passes before the operator is paged (two days at one pass an hour). */
export const VAULT_PURGE_ALERT_AFTER_ATTEMPTS = 48;

const NO_STORE = { "cache-control": "no-store" };

function restError(status: number, error: string, message: string): Response {
  return jsonResponse({ error, message }, status, NO_STORE);
}

/** When a vault deleted at `deletedAt` can no longer be undone. */
export function undoUntil(deletedAt: string): string {
  const ms = Date.parse(deletedAt);
  return Number.isFinite(ms) ? new Date(ms + VAULT_DELETE_UNDO_WINDOW_MS).toISOString() : deletedAt;
}

/**
 * Tell the vault DO it is (or is no longer) deleted. Two attempts; true only on a 2xx. First-party admin mint, the
 * same seam the close lock and the plan push use: `/api/internal/*` stays reachable on a deleted vault.
 */
export async function pushVaultDeleted(
  db: D1Database,
  deps: OAuthDeps,
  ownerUserId: string,
  name: string,
  deleted: boolean,
  until?: string,
): Promise<boolean> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await callVaultApi(db, deps, {
        userId: ownerUserId,
        vaultName: name,
        method: "PUT",
        apiPath: "/api/internal/config",
        verb: "admin",
        jsonBody: deleted ? { deleted: true, ...(until ? { deleted_until: until } : {}) } : { deleted: false },
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return true;
      if (res.status < 500 && res.status !== 429) break;
    } catch {
      // transport: try once more
    }
  }
  console.warn(`event=vault_deleted_push_failed vault=${name} deleted=${deleted}`);
  return false;
}

// --- REQUEST -----------------------------------------------------------------------------------------------------

export type VaultDeleteRequestOutcome =
  | { ok: true; deletedAt: string; undoUntil: string; undoToken: string; undoUrl: string; noticeSent: boolean }
  | { ok: false; status: number; error: string; message: string };

/**
 * Open a vault's 24-hour window. The caller has authenticated the owner and checked the retype confirm.
 *
 * Order: the D1 compare-and-set first (it is what makes the name stay reserved, frees the vault-limit slot, and is
 * the purge's input), then the DO lock. If the DO can't be told, the D1 mark is taken back and the request fails
 * with nothing changed: a vault marked deleted in D1 but still serving would keep answering every token for a day
 * and then vanish, which is worse than a retry.
 */
export async function requestVaultDeletion(
  db: D1Database,
  deps: OAuthDeps,
  owner: { id: string; email: string },
  name: string,
  sender?: EmailSender,
): Promise<VaultDeleteRequestOutcome> {
  const now = deps.now?.() ?? new Date();
  const deletedAt = now.toISOString();
  const until = undoUntil(deletedAt);
  const undoToken = randomBase64url(32);
  const undoHash = await sha256Hex(undoToken);

  const res = await db
    .prepare(
      `UPDATE vaults SET deleted_at = ?, delete_undo_hash = ?, delete_purge_claimed_at = NULL, delete_purge_attempts = 0
        WHERE name = ? AND owner_user_id = ? AND deleted_at IS NULL`,
    )
    .bind(deletedAt, undoHash, name, owner.id)
    .run();
  if ((res.meta.changes ?? 0) === 0) {
    // Already deleted, or no longer this owner's (a hand-over accepted a moment ago): say which.
    const now2 = await getVault(db, name);
    if (!now2 || now2.ownerUserId !== owner.id) {
      return { ok: false, status: 403, error: "not_owner", message: `You do not own a vault named "${name}".` };
    }
    return { ok: false, status: 409, error: "already_deleted", message: `"${name}" is already deleted. Undo it, or let it go.` };
  }

  if (!(await pushVaultDeleted(db, deps, owner.id, name, true, until))) {
    // The push may have landed with its reply lost: tell the DO the opposite too (best effort), so it can't stay
    // locked behind a D1 row that says the vault is live.
    await pushVaultDeleted(db, deps, owner.id, name, false);
    try {
      await db
        .prepare(
          `UPDATE vaults SET deleted_at = NULL, delete_undo_hash = NULL, delete_purge_claimed_at = NULL, delete_purge_attempts = NULL
            WHERE name = ? AND owner_user_id = ? AND deleted_at = ? AND delete_undo_hash = ?`,
        )
        .bind(name, owner.id, deletedAt, undoHash)
        .run();
    } catch (err) {
      // The row stays marked deleted: the account page lists it under Deleted with its Undo, and on Cloud the
      // nightly usage rollup pushes the flag to the DO (a personal door has no rollup, so its DO keeps serving until
      // the purge). Say so, under its own code, rather than claim nothing was deleted.
      console.error(`event=vault_delete_rollback_failed vault=${name} error=${err instanceof Error ? err.message : String(err)}`);
      return {
        ok: false,
        status: 502,
        error: "vault_delete_unconfirmed",
        message: `The vault couldn't be reached to close it. It may be listed as deleted: undo it from your account page within 24 hours to keep it.`,
      };
    }
    return {
      ok: false,
      status: 502,
      error: "vault_unavailable",
      message: "The vault couldn't be reached to close it, so nothing was deleted. Try again.",
    };
  }

  const undoUrl = `${deps.issuer}/account/undo-vault-delete?token=${encodeURIComponent(undoToken)}`;
  let noticeSent = false;
  if (sender) {
    const sent = await sender.sendOps({
      to: owner.email,
      subject: `Your vault "${name}" is deleted. You can undo it for 24 hours`,
      text: [
        `You deleted the vault "${name}".`,
        ``,
        `Nothing has been erased yet. Until ${humanUtc(until)} you can bring it back exactly as it was,`,
        `with its notes, files, restore points and connected apps.`,
        ``,
        `To undo, open this link before then:`,
        undoUrl,
        ``,
        `After that, the vault and everything in it are erased for good.`,
        `If you didn't do this, undo it now and check who else can use your account.`,
      ].join("\n"),
    });
    noticeSent = sent.ok;
    if (!sent.ok) console.error(`event=vault_delete_notice_failed vault=${name} error=${sent.error}`);
  }
  console.log(`event=vault_delete_requested vault=${name} owner=${owner.id} undo_until=${until} notice_sent=${noticeSent}`);
  return { ok: true, deletedAt, undoUntil: until, undoToken, undoUrl, noticeSent };
}

/** `DELETE /account/vaults/<name>`: the retype confirm, the owner check, then {@link requestVaultDeletion}. */
export async function handleVaultDeleteRequest(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
  name: string,
  sender?: EmailSender,
): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "admin");
  if (!auth.ok) return auth.response;
  const body = await readJsonBody(req);
  if (body.confirm !== name) {
    return restError(400, "confirm_mismatch", `deleting a vault requires the body {"confirm": "${name}"}`);
  }
  // One 403 for "someone else's" and "no such vault", so this is no existence oracle. A vault already deleted is the
  // caller's own, so it says so.
  const vault = await getVault(db, name);
  if (!vault || vault.ownerUserId !== auth.accountId) {
    return restError(403, "not_owner", `You do not own a vault named "${name}".`);
  }
  const outcome = await requestVaultDeletion(db, deps, { id: auth.user.id, email: auth.user.email }, vault.name, sender);
  if (!outcome.ok) {
    if (outcome.error === "already_deleted" && vault.deletedAt) {
      return jsonResponse({ ...{ error: outcome.error, message: outcome.message }, undo_until: undoUntil(vault.deletedAt) }, 409, NO_STORE);
    }
    return restError(outcome.status, outcome.error, outcome.message);
  }
  return jsonResponse(
    {
      deleted: true,
      name: vault.name,
      deleted_at: outcome.deletedAt,
      undo_until: outcome.undoUntil,
      undo_token: outcome.undoToken,
      undo_url: outcome.undoUrl,
      notice_sent: outcome.noticeSent,
    },
    202,
    NO_STORE,
  );
}

// --- UNDO --------------------------------------------------------------------------------------------------------

type UndoRefusal = { ok: false; status: number; error: string; message: string };

const UNDO_INVALID: UndoRefusal = { ok: false, status: 400, error: "invalid_undo_token", message: "That undo link is not valid." };
const UNDO_GONE: UndoRefusal = {
  ok: false,
  status: 410,
  error: "undo_window_expired",
  message: "The 24 hours to undo this delete have passed, and the vault is being erased.",
};
const NOT_DELETED: UndoRefusal = { ok: false, status: 409, error: "not_deleted", message: "That vault isn't deleted." };
const OWNER_CLOSED: UndoRefusal = {
  ok: false,
  status: 409,
  error: "account_closed",
  message: "This account is being deleted. Restore the account first, then undo the vault.",
};

/**
 * Bring a soft-deleted vault back. The compare-and-set is the atomic point the purge's claim also uses: it binds the
 * exact `deleted_at` read, refuses a claimed row, refuses a closed window, and refuses while the owner's account is
 * tombstoned (the account purge owns that vault then). Then the DO is told `deleted: false`; if it can't be, the
 * mark is put back exactly as it was, so the vault stays honestly deleted and the same undo can be retried.
 */
export async function restoreVault(
  db: D1Database,
  deps: OAuthDeps,
  vault: Vault,
): Promise<{ ok: true } | UndoRefusal> {
  if (vault.deletedAt === null) return NOT_DELETED;
  const now = deps.now?.() ?? new Date();
  const requestedMs = Date.parse(vault.deletedAt);
  if (vault.deletePurgeClaimedAt !== null || !Number.isFinite(requestedMs) || now.getTime() - requestedMs >= VAULT_DELETE_UNDO_WINDOW_MS) {
    return UNDO_GONE;
  }
  const owner = await getUserById(db, vault.ownerUserId);
  if (!owner || owner.deletedAt !== null) return OWNER_CLOSED;

  const prev = await db
    .prepare("SELECT delete_undo_hash AS h, delete_purge_attempts AS a FROM vaults WHERE name = ? AND owner_user_id = ? AND deleted_at = ?")
    .bind(vault.name, vault.ownerUserId, vault.deletedAt)
    .first<{ h: string | null; a: number | null }>();
  const res = await db
    .prepare(
      `UPDATE vaults SET deleted_at = NULL, delete_undo_hash = NULL, delete_purge_claimed_at = NULL, delete_purge_attempts = NULL
        WHERE name = ? AND owner_user_id = ? AND deleted_at = ? AND delete_purge_claimed_at IS NULL
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = vaults.owner_user_id AND u.deleted_at IS NULL)`,
    )
    .bind(vault.name, vault.ownerUserId, vault.deletedAt)
    .run();
  if ((res.meta.changes ?? 0) === 0) {
    // Lost to the purge's claim, a concurrent undo, or the owner's account delete. Read again to say which.
    const now2 = await getVault(db, vault.name);
    if (!now2 || now2.ownerUserId !== vault.ownerUserId || now2.deletePurgeClaimedAt !== null) return UNDO_GONE;
    if (now2.deletedAt === null) return NOT_DELETED;
    return OWNER_CLOSED;
  }

  if (!(await pushVaultDeleted(db, deps, vault.ownerUserId, vault.name, false))) {
    const back = await db
      .prepare(
        `UPDATE vaults SET deleted_at = ?, delete_undo_hash = ?, delete_purge_attempts = ?
          WHERE name = ? AND owner_user_id = ? AND deleted_at IS NULL`,
      )
      .bind(vault.deletedAt, prev?.h ?? null, prev?.a ?? 0, vault.name, vault.ownerUserId)
      .run();
    // As on the request: the reopen may have landed with its reply lost, so lock it again (best effort) to match D1.
    await pushVaultDeleted(db, deps, vault.ownerUserId, vault.name, true, undoUntil(vault.deletedAt));
    console.error(`event=vault_undo_push_failed vault=${vault.name} rolled_back=${(back.meta.changes ?? 0) > 0}`);
    return {
      ok: false,
      status: 502,
      error: "vault_unavailable",
      message: "The vault couldn't be reached to reopen it, so it is still deleted. Try again in a moment.",
    };
  }
  console.log(`event=vault_delete_undone vault=${vault.name} owner=${vault.ownerUserId}`);
  return { ok: true };
}

/** `POST /account/vaults/<name>/undo-delete`: the owner's account token (admin), no confirm needed. */
export async function handleVaultUndoDelete(db: D1Database, req: Request, deps: OAuthDeps, name: string): Promise<Response> {
  const auth = await requireAccount(db, req, deps, "admin");
  if (!auth.ok) return auth.response;
  await req.body?.cancel().catch(() => {});
  const vault = await getVault(db, name);
  if (!vault || vault.ownerUserId !== auth.accountId) return restError(403, "not_owner", `You do not own a vault named "${name}".`);
  const out = await restoreVault(db, deps, vault);
  if (!out.ok) return restError(out.status, out.error, out.message);
  return jsonResponse({ restored: true, name: vault.name }, 200, NO_STORE);
}

/** The vault a mailed undo token names, read-only (shared by the link's page and its POST). */
async function vaultForToken(db: D1Database, raw: string | null): Promise<Vault | UndoRefusal> {
  if (!raw) return UNDO_INVALID;
  const row = await db
    .prepare("SELECT name FROM vaults WHERE delete_undo_hash = ?")
    .bind(await sha256Hex(raw))
    .first<{ name: string }>();
  if (!row) return UNDO_INVALID;
  return (await getVault(db, row.name)) ?? UNDO_INVALID;
}

function wantsJson(req: Request): boolean {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  if (req.method === "POST") return ct.includes("application/json");
  const accept = (req.headers.get("accept") ?? "").toLowerCase();
  return accept.includes("application/json") && !accept.includes("text/html");
}

/**
 * `/account/undo-vault-delete` — the link in the notice email, authenticated by the token alone (it works without a
 * session, as the account undo does). GET never changes anything (mail scanners prefetch links): a browser gets a page
 * with an Undo button that POSTs the token with the console's CSRF + same-origin checks; an API client gets
 * `{ restorable, name, undo_until }`. POST with a JSON `{ token }` is the API undo.
 */
export async function handleVaultUndoLink(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const home = `${frontDoorOrigin(deps)}/`;
  const json = wantsJson(req);
  if (req.method === "GET") {
    const raw = new URL(req.url).searchParams.get("token");
    const found = await vaultForToken(db, raw);
    const check = "ok" in found ? found : await previewUndo(db, deps, found);
    if (json) {
      if (!check.ok) return restError(check.status, check.error, check.message);
      const v = found as Vault;
      return jsonResponse({ restorable: true, name: v.name, undo_until: undoUntil(v.deletedAt!) }, 200, NO_STORE);
    }
    if (!check.ok) return undoProblemPage(check, home);
    const v = found as Vault;
    const csrf = ensureCsrfToken(req);
    return htmlResponse(
      page(
        "Undo vault delete — Parachute",
        `<h1>Bring back “${esc(v.name)}”</h1>
         <div class="card" data-testid="vault-undo-confirm">
           <p>This vault was deleted on ${esc(humanUtc(v.deletedAt!))}. Nothing has been erased yet.</p>
           <p>It comes back exactly as it was: every note, file and restore point, and the apps connected to it.</p>
           <p class="muted">You can undo until ${esc(humanUtc(undoUntil(v.deletedAt!)))}.</p>
           <form method="post" action="/account/undo-vault-delete">
             <input type="hidden" name="__csrf" value="${esc(csrf.token)}">
             <input type="hidden" name="token" value="${esc(raw!)}">
             <button class="primary" type="submit">Undo delete</button>
           </form>
         </div>
         <p class="muted foot">If you meant to delete it, you don't need to do anything.</p>`,
      ),
      200,
      { ...NO_STORE, ...(csrf.setCookie ? { "set-cookie": csrf.setCookie } : {}) },
    );
  }

  if (json) {
    const body = await readJsonBody(req);
    const found = await vaultForToken(db, typeof body.token === "string" ? body.token : null);
    const out = "ok" in found ? found : await restoreVault(db, deps, found);
    if (!out.ok) return restError(out.status, out.error, out.message);
    return jsonResponse({ restored: true, name: (found as Vault).name }, 200, NO_STORE);
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return undoProblemPage(UNDO_INVALID, home);
  }
  if (!verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return htmlResponse(
      problemPage("Please open the link again", "This page expired before the button was pressed, so nothing changed. Open the link from the email again.", home),
      403,
      NO_STORE,
    );
  }
  const token = form.get("token");
  const found = await vaultForToken(db, typeof token === "string" ? token : null);
  const out = "ok" in found ? found : await restoreVault(db, deps, found);
  if (!out.ok) return undoProblemPage(out, home);
  const v = found as Vault;
  return htmlResponse(
    page(
      "Your vault is back — Parachute",
      `<h1>“${esc(v.name)}” is back</h1>
       <div class="card" data-testid="vault-undo-done">
         <p>Everything in it is just as you left it, and the apps connected to it can reach it again.</p>
         <a class="primary" style="display:block;text-align:center;text-decoration:none;padding:.62rem 1rem" href="${esc(home)}">Open Parachute</a>
       </div>`,
    ),
    200,
    NO_STORE,
  );
}

/** The read-only half of {@link restoreVault}: would an undo be accepted now? */
async function previewUndo(db: D1Database, deps: OAuthDeps, v: Vault): Promise<{ ok: true } | UndoRefusal> {
  if (v.deletedAt === null) return UNDO_INVALID;
  const now = deps.now?.() ?? new Date();
  const ms = Date.parse(v.deletedAt);
  if (v.deletePurgeClaimedAt !== null || !Number.isFinite(ms) || now.getTime() - ms >= VAULT_DELETE_UNDO_WINDOW_MS) return UNDO_GONE;
  const owner = await getUserById(db, v.ownerUserId);
  if (!owner || owner.deletedAt !== null) return OWNER_CLOSED;
  return { ok: true };
}

function problemPage(title: string, message: string, home: string): string {
  return page(
    `${title} — Parachute`,
    `<h1>${esc(title)}</h1>
     <div class="card" data-testid="vault-undo-problem"><p>${esc(message)}</p></div>
     <div class="foot"><a href="${esc(home)}">Go to Parachute</a></div>`,
  );
}

function undoProblemPage(r: UndoRefusal, home: string): Response {
  if (r.error === "invalid_undo_token" || r.error === "not_deleted") {
    return htmlResponse(
      problemPage("This undo link doesn't work", "It may have been used already. If you already brought the vault back, just open Parachute.", home),
      400,
      NO_STORE,
    );
  }
  if (r.error === "undo_window_expired") {
    return htmlResponse(problemPage("The undo window has closed", "The 24 hours to undo this delete have passed, and the vault is being erased.", home), 410, NO_STORE);
  }
  return htmlResponse(problemPage("The vault wasn't brought back yet", r.message, home), r.status, NO_STORE);
}

// --- PURGE -------------------------------------------------------------------------------------------------------

export interface VaultDeleteSweepSummary {
  due: number;
  purged: number;
  /** Failed to converge; counted on the row, paged past the threshold. */
  deferred: number;
  /** Lost the claim (an undo landed, or the owner's account delete took it over): the guard working. */
  skipped: number;
}

/**
 * Purge every soft-deleted vault whose window has closed, on the hourly tick. Per vault: claim, destroy (believed only
 * through `readDestroyOutcome`), then the D1 cascade. A failed destroy leaves every row in place and counts an
 * attempt; past {@link VAULT_PURGE_ALERT_AFTER_ATTEMPTS} the operator is paged (the email promised erasure).
 *
 * A vault whose owner's account is tombstoned is not selected and cannot be claimed: the account purge destroys it
 * (module doc). `onlyVault` + `waiveWindow` are the staging hook's (`/__test/vault-delete/sweep`): one named vault,
 * now; the cron sets neither.
 */
export async function runVaultDeleteSweep(
  env: Env,
  deps: OAuthDeps,
  now: Date = new Date(),
  opts: { sender?: EmailSender; onlyVault?: string; waiveWindow?: boolean } = {},
): Promise<VaultDeleteSweepSummary> {
  const db = env.DB;
  const only = opts.onlyVault?.toLowerCase();
  const waived = only !== undefined && opts.waiveWindow === true;
  const cutoff = (waived ? now : new Date(now.getTime() - VAULT_DELETE_UNDO_WINDOW_MS)).toISOString();
  const ownerLive = "EXISTS (SELECT 1 FROM users u WHERE u.id = vaults.owner_user_id AND u.deleted_at IS NULL)";
  const due =
    (
      await db
        .prepare(
          `SELECT name, owner_user_id, deleted_at, COALESCE(delete_purge_attempts, 0) AS attempts FROM vaults
            WHERE deleted_at IS NOT NULL AND deleted_at <= ? AND ${ownerLive}${only !== undefined ? " AND name = ?" : ""}
            ORDER BY COALESCE(delete_purge_attempts, 0) ASC, deleted_at ASC LIMIT ?`,
        )
        .bind(...(only !== undefined ? [cutoff, only] : [cutoff]), VAULT_DELETE_SWEEP_CAP)
        .all<{ name: string; owner_user_id: string; deleted_at: string; attempts: number }>()
    ).results ?? [];
  const summary: VaultDeleteSweepSummary = { due: due.length, purged: 0, deferred: 0, skipped: 0 };

  for (const row of due) {
    const claim = await db
      .prepare(
        `UPDATE vaults SET delete_purge_claimed_at = COALESCE(delete_purge_claimed_at, ?)
          WHERE name = ? AND owner_user_id = ? AND deleted_at = ? AND ${ownerLive}`,
      )
      .bind(now.toISOString(), row.name, row.owner_user_id, row.deleted_at)
      .run();
    if ((claim.meta.changes ?? 0) === 0) {
      summary.skipped++;
      console.log(`event=vault_purge_skipped_unclaimed vault=${row.name}`);
      continue;
    }
    let reason: string | null = null;
    try {
      const outcome = await readDestroyOutcome(await callVaultDestroy(db, deps, row.owner_user_id, row.name));
      if (!outcome.ok) {
        reason = `${outcome.reason}:${outcome.detail}`;
      } else {
        const d1 = await deleteVaultD1Rows(db, row.owner_user_id, row.name, now);
        summary.purged++;
        console.log(
          `event=vault_purged vault=${row.name} owner=${row.owner_user_id} r2_objects_deleted=${outcome.r2ObjectsDeleted} ` +
            `tokens_revoked=${d1.tokensRevoked} grants_rewritten=${d1.grantsRewritten} grants_dropped=${d1.grantsDropped} snapshot_rows=${d1.snapshotRowsDeleted}`,
        );
        continue;
      }
    } catch (err) {
      reason = `error:${err instanceof Error ? err.message : String(err)}`;
    }
    summary.deferred++;
    const attempts = row.attempts + 1;
    console.error(`event=vault_purge_deferred vault=${row.name} reason=${JSON.stringify(reason)} attempts=${attempts}`);
    try {
      await db.prepare("UPDATE vaults SET delete_purge_attempts = ? WHERE name = ? AND owner_user_id = ?").bind(attempts, row.name, row.owner_user_id).run();
    } catch (err) {
      console.error(`event=vault_purge_attempt_write_failed vault=${row.name} error=${err instanceof Error ? err.message : String(err)}`);
    }
    if (attempts >= VAULT_PURGE_ALERT_AFTER_ATTEMPTS) {
      await raiseOpsAlert(env, opts.sender, {
        key: `vault-purge:${row.name}`,
        subject: `vault deletion stuck after ${attempts} passes`,
        text: [
          `A vault past its 24-hour undo window has failed to purge for ${attempts} passes.`,
          ``,
          `  vault:        ${row.name}`,
          `  requested at: ${row.deleted_at}`,
          `  last reason:  ${reason}`,
          ``,
          `The owner was told it would be erased after 24 hours; its data is still present.`,
          `Most likely the vault Durable Object will not answer POST /api/internal/destroy.`,
        ].join("\n"),
        now,
      }).catch(() => {});
    }
  }
  console.log(`event=vault_delete_sweep due=${summary.due} purged=${summary.purged} deferred=${summary.deferred} skipped=${summary.skipped}`);
  return summary;
}

/**
 * The nightly repair of the DO's `deleted` flag against D1 (the usage rollup reads the flag with the usage). D1 is the
 * truth: `deleted_at` set means the DO must refuse. Re-reads the row fresh before pushing. Returns null when they
 * already agree (or the row is gone or changed hands), else whether the repair push landed.
 */
export async function reconcileVaultDeleted(
  db: D1Database,
  deps: OAuthDeps,
  name: string,
  ownerUserId: string,
  doDeleted: boolean,
): Promise<boolean | null> {
  const row = await getVault(db, name);
  if (!row || row.ownerUserId !== ownerUserId) return null;
  const want = row.deletedAt !== null;
  if (want === doDeleted) return null;
  const ok = await pushVaultDeleted(db, deps, ownerUserId, name, want, want ? undoUntil(row.deletedAt!) : undefined);
  console.log(`event=vault_deleted_reconciled vault=${name} deleted=${want} ok=${ok}`);
  return ok;
}

// --- CONSOLE -----------------------------------------------------------------------------------------------------

/**
 * The owner's soft-deleted vaults, for the console's "Deleted" section and `GET /account/vaults`. `erasing`: the
 * window has passed or the purge has claimed it (a purge can defer for a while), so there is no undo to offer.
 */
export function deletedVaultsOf(
  vaults: readonly Vault[],
  now: Date = new Date(),
): { name: string; deletedAt: string; undoUntil: string; erasing: boolean }[] {
  return vaults
    .filter((v) => v.deletedAt !== null)
    .map((v) => {
      const until = undoUntil(v.deletedAt!);
      return { name: v.name, deletedAt: v.deletedAt!, undoUntil: until, erasing: v.deletePurgeClaimedAt !== null || !(now.toISOString() < until) };
    });
}
