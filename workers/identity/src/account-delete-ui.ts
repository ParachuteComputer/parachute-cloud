/**
 * The pages behind the "restore your account" link in the deletion notice
 * (T-318). Same page shell + brand styles as every other server-rendered
 * ceremony page (ui.ts `page`), plain words, no urgency. The GET page never
 * changes anything — the button POSTs — because mail link scanners prefetch.
 */
import type { PurgeReceipt } from "./account-purge-receipt.ts";
import { formatUsageBytes } from "./plans.ts";
import { esc, page } from "./ui.ts";

/** "28 Oct 2026, 14:05 UTC" — the server can't know the reader's zone, so say UTC. */
export function humanUtc(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}

export interface UndoConfirmProps {
  email: string;
  vaultNames: string[];
  deletedAt: string;
  expiresAt: string;
  /** The raw undo token, round-tripped as a hidden field to the POST. */
  token: string;
  csrfToken: string;
  hasSubscription: boolean;
}

export function renderUndoConfirm(p: UndoConfirmProps): string {
  const n = p.vaultNames.length;
  const vaultLine =
    n === 0
      ? `<p>This account has no vaults.</p>`
      : `<p>${n === 1 ? "Your vault comes" : `Your ${n} vaults come`} back exactly as ${n === 1 ? "it was" : "they were"}, with every note, file and snapshot in ${n === 1 ? "it" : "them"}:</p>
         <ul class="scopes">${p.vaultNames.map((v) => `<li>${esc(v)}</li>`).join("")}</ul>`;
  return page(
    "Restore your account — Parachute",
    `<h1>Restore your account</h1>
     <div class="card" data-testid="undo-confirm">
       <p>The account for <strong>${esc(p.email)}</strong> was closed on ${esc(humanUtc(p.deletedAt))}. Nothing has been erased yet.</p>
       ${vaultLine}
       ${p.hasSubscription ? `<p class="muted">Your subscription picks up where it left off.</p>` : ""}
       <p class="muted">You can restore it until ${esc(humanUtc(p.expiresAt))}. After you restore it, sign in again on each device.</p>
       <form method="post" action="/account/undo-delete">
         <input type="hidden" name="__csrf" value="${esc(p.csrfToken)}">
         <input type="hidden" name="token" value="${esc(p.token)}">
         <button class="primary" type="submit">Restore my account</button>
       </form>
     </div>
     <p class="muted foot">If you meant to delete it, you don't need to do anything. It will be erased after the time above.</p>`,
  );
}

export function renderUndoDone(p: { signInUrl: string; billingResumed: boolean }): string {
  return page(
    "Your account is back — Parachute",
    `<h1>Your account is back</h1>
     <div class="card" data-testid="undo-done">
       <p>Sign in again to continue. Your vaults and everything in them are just as you left them.</p>
       <p class="muted">Connected AI apps (Claude, ChatGPT and others) lost access when the account closed. Connect them again from Connect your AI.</p>
       ${p.billingResumed ? "" : `<p class="muted">Your subscription had already ended during the 24 hours, so it was not restarted.</p>`}
       <a class="primary" style="display:block;text-align:center;text-decoration:none;padding:.62rem 1rem" href="${esc(p.signInUrl)}">Sign in</a>
     </div>`,
  );
}

/** After Delete my account on the console (T-476): what was done, and the way back. */
export function renderDeleteDone(p: { email: string; undoExpiresAt: string; undoUrl: string; noticeSent: boolean; signInUrl: string }): string {
  return page(
    "Your account is closed — Parachute",
    `<h1>Your account is closed</h1>
     <div class="card" data-testid="delete-done">
       <p>You are signed out everywhere, and connected apps can no longer reach your vaults. Nothing is erased yet.</p>
       <p>${p.noticeSent ? `We sent a restore link to <strong>${esc(p.email)}</strong>. ` : ""}You can undo this until ${esc(humanUtc(p.undoExpiresAt))}. After that, your vaults and everything in them are erased for good.</p>
       <a class="secondary" style="display:block;text-align:center;text-decoration:none;padding:.62rem 1rem" href="${esc(p.undoUrl)}">Changed your mind? Restore it</a>
     </div>
     <div class="foot"><a href="${esc(p.signInUrl)}">Go to Parachute</a></div>`,
  );
}

export function renderUndoProblem(p: { title: string; message: string; signInUrl: string }): string {
  return page(
    `${p.title} — Parachute`,
    `<h1>${esc(p.title)}</h1>
     <div class="card" data-testid="undo-problem">
       <p>${esc(p.message)}</p>
     </div>
     <div class="foot"><a href="${esc(p.signInUrl)}">Go to Parachute</a></div>`,
  );
}

/** Stale session (> 10 min) asked for immediate erasure (T-751 Step 3): prompt to sign in again and return. */
export function renderImmediateEraseReauth(p: { loginUrl: string; consoleUrl: string }): string {
  return page(
    "Sign in again — Parachute",
    `<h1>Sign in again to erase immediately</h1>
     <div class="card" data-testid="immediate-erase-reauth">
       <p>Erasing your account immediately requires a sign-in from the last 10 minutes. Sign in again and you will return right back to your account page. Nothing was deleted.</p>
       <a class="primary" style="display:block;text-align:center;text-decoration:none;padding:.62rem 1rem" href="${esc(p.loginUrl)}" data-testid="reauth-sign-in">Sign in again</a>
     </div>
     <div class="foot"><a href="${esc(p.consoleUrl)}">Back to your account</a></div>`,
  );
}

export interface ImmediateEraseConfirmProps {
  email: string;
  vaultNames: string[];
  totalBytes: number;
  connectedAppsCount: number;
  apiKeysCount: number;
  hasSubscription: boolean;
  csrfToken: string;
  cancelUrl: string;
}

/** Plain second confirmation page for immediate account erasure (T-751 Step 3). */
export function renderImmediateEraseConfirm(p: ImmediateEraseConfirmProps): string {
  const n = p.vaultNames.length;
  const vaultWord = `${n} vault${n === 1 ? "" : "s"}`;
  const sizeWord = formatUsageBytes(p.totalBytes);
  const appsWord = `${p.connectedAppsCount} connected app${p.connectedAppsCount === 1 ? "" : "s"}`;
  const keysWord = `${p.apiKeysCount} key${p.apiKeysCount === 1 ? "" : "s"}`;
  const vaultList =
    n > 0
      ? `<ul class="scopes" data-testid="immediate-erase-vaults">${p.vaultNames.map((v) => `<li>${esc(v)}</li>`).join("")}</ul>`
      : "";
  return page(
    "Erase your account immediately — Parachute",
    `<h1>Erase your account immediately</h1>
     <div class="card" data-testid="immediate-erase-confirm">
       <p><strong>This cannot be undone.</strong> ${esc(vaultWord)}, ${esc(sizeWord)}, ${esc(appsWord)} and ${esc(keysWord)} will be erased now.</p>
       ${vaultList}
       <p class="muted">Account: <strong>${esc(p.email)}</strong>. There is no 24-hour undo window.${p.hasSubscription ? " Your subscription will be cancelled immediately." : ""}</p>
       <form method="post" action="/console/delete" data-testid="immediate-erase-confirm-form">
         <input type="hidden" name="__csrf" value="${esc(p.csrfToken)}">
         <input type="hidden" name="mode" value="immediate">
         <input type="hidden" name="step" value="confirm">
         <input type="hidden" name="confirm" value="${esc(p.email)}">
         <button class="primary" type="submit" style="background:var(--danger);border-color:var(--danger)" data-testid="confirm-immediate-erase">Erase my account now</button>
       </form>
     </div>
     <div class="foot"><a href="${esc(p.cancelUrl)}">Cancel and go back</a></div>`,
  );
}

/** Plain receipt page shown once immediate erasure confirms zero leftovers across every category (T-751 Step 3). */
export function renderImmediateEraseReceipt(p: { receipt: PurgeReceipt; email: string; signInUrl: string }): string {
  const rows = p.receipt.categories
    .map((c) => `<li><strong>${esc(c.label)}</strong> &mdash; ${c.remaining} left</li>`)
    .join("");
  return page(
    "Your account has been erased — Parachute",
    `<h1>Your account has been erased</h1>
     <div class="card" data-testid="erase-receipt">
       <p>Your account and everything in it have been permanently erased.</p>
       <ul class="scopes" data-testid="erase-receipt-categories">${rows}</ul>
       <p class="muted" style="margin:.6rem 0 0">Erased at <span data-testid="erase-timestamp">${esc(humanUtc(p.receipt.erasedAt))}</span> &middot; Reference <code data-testid="erase-reference">${esc(p.receipt.referenceId)}</code></p>
       <p class="muted" style="margin:.4rem 0 0">${p.receipt.emailSent ? `We emailed a copy of this receipt to <strong>${esc(p.email)}</strong>.` : "We couldn't email you a copy, so keep this page."}</p>
     </div>
     <div class="foot"><a href="${esc(p.signInUrl)}">Go to Parachute</a></div>`,
  );
}

/** Purged, but the leftover check found records or could not run: a person finishes by hand (T-751 Step 3). */
export function renderImmediateEraseCleanup(p: { email: string; signInUrl: string }): string {
  return page(
    "Your account is erased; a few records remain — Parachute",
    `<h1>Your account is erased</h1>
     <div class="card" data-testid="erase-cleanup">
       <p>Your vaults and your account are gone, and you are signed out everywhere.</p>
       <p class="muted">Our last check still found a few records to clear. We have told the people who run Parachute; they will clear them and email a receipt to <strong>${esc(p.email)}</strong>.</p>
     </div>
     <div class="foot"><a href="${esc(p.signInUrl)}">Go to Parachute</a></div>`,
  );
}

/** Honest in-progress page shown when a vault teardown fails mid-way during immediate erase (T-751 Step 3). */
export function renderImmediateEraseFinishing(p: { email: string; signInUrl: string }): string {
  return page(
    "Locked now; erasing is still finishing — Parachute",
    `<h1>Locked now; erasing is still finishing</h1>
     <div class="card" data-testid="erase-finishing">
       <p>Your account is locked now, you are signed out everywhere, and connected apps can no longer reach your vaults.</p>
       <p class="muted">Erasing is still finishing in the background and will retry automatically until everything is gone. We will email a receipt to <strong>${esc(p.email)}</strong> once erasure finishes.</p>
     </div>
     <div class="foot"><a href="${esc(p.signInUrl)}">Go to Parachute</a></div>`,
  );
}
