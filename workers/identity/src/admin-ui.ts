/**
 * Operator admin console views (Wave 4c) — server-rendered HTML in the exact
 * ui.ts style (same page shell + brand styles; a small extra style block widens
 * the layout for tables). Views only: every query + gate lives in admin.ts.
 *
 * The surface is READ + MODERATE by design: usage numbers, never user content;
 * the two levers are set-plan (the comp lever) and suspend/un-suspend. No
 * impersonation, no vault access, no delete, no role-granting.
 */
import { esc, page } from "./ui.ts";
import { CHECKLIST_ITEMS } from "./checklist.ts";
import {
  type BillingMode,
  PLAN_SPECS,
  type PlanId,
  coercePlanId,
  formatPlanBytes,
  formatUsageBytes,
  isCompPlan,
  livePlan,
  planLabel,
} from "./plans.ts";
import type { DigestStats } from "./ops.ts";

/**
 * Widen the ui.ts shell (30rem is right for forms, not fleet tables). Exported
 * so every admin view — including the Growth panel's own file — dresses in the
 * same chrome instead of growing a parallel stylesheet.
 */
export const ADMIN_STYLE = `<style>
  body{max-width:64rem}
  table.fleet{width:100%;border-collapse:collapse;font-size:.88rem;margin-top:.4rem}
  table.fleet th{text-align:left;font-size:.72rem;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);padding:.45rem .5rem;border-bottom:1px solid var(--line)}
  table.fleet td{padding:.5rem;border-bottom:1px solid var(--line);vertical-align:top}
  table.fleet tr:last-child td{border-bottom:0}
  .tablewrap{overflow-x:auto}
  .statgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(10rem,1fr));gap:.9rem}
  .stat{border:1px solid var(--line);border-radius:var(--radius-panel);padding:.8rem 1rem;background:var(--field);box-shadow:var(--shadow-soft)}
  .stat .k{font-size:.72rem;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
  .stat .v{font-size:1.5rem;font-family:var(--font-serif)}
  .stat .sub{font-size:.8rem;color:var(--muted)}
  .adminnav{display:flex;gap:1rem;align-items:baseline;margin:.15rem 0 1.2rem;font-size:.92rem}
  .badge{display:inline-block;font-family:var(--font-round);font-size:.72rem;font-weight:600;padding:.1rem .5rem;border-radius:var(--pill);background:var(--fill);color:var(--muted)}
  .badge-warn{background:var(--warn-bg);color:var(--warn-ink)}
  .badge-on{background:var(--accent-soft);color:var(--accent-soft-ink)}
  .rowbtn{min-height:0;font-size:.8rem;padding:.3rem .6rem;background:var(--fill);color:var(--ink);border-radius:var(--radius-code)}
  .rowbtn:hover{background:var(--fill-hover)}
  .bars td{padding:.28rem .5rem}
  .bar{display:inline-block;height:.65rem;background:var(--accent);border-radius:3px;vertical-align:middle}
</style>`;

/** Shared header: title, section nav, way back to the console. */
export function adminHeader(title: string, active: "overview" | "growth" | "users" | "vaults"): string {
  const link = (href: string, label: string, key: string) =>
    active === key ? `<strong>${esc(label)}</strong>` : `<a href="${esc(href)}">${esc(label)}</a>`;
  return `<div class="h2row"><h1 style="margin:0">${esc(title)}</h1><a href="/console">&larr; Console</a></div>
    <div class="adminnav">
      ${link("/admin", "Overview", "overview")}
      ${link("/admin/growth", "Growth", "growth")}
      ${link("/admin/users", "Users", "users")}
      ${link("/admin/vaults", "Vaults", "vaults")}
    </div>`;
}

/**
 * The plan name an operator reads, under the money switch. Same as
 * {@link planLabel} (a stored `trial` reads "Open beta" in open beta, paid
 * tiers keep their names), except that an `expired` row in any mode but paid
 * also says what is stored: it LIVES as the beta (or "Personal" with billing
 * off), but the lift has not reached it yet,
 * and the operator should be able to see that.
 */
export function adminPlanLabel(plan: PlanId, mode: BillingMode): string {
  if (mode !== "paid" && plan === "expired") return `${planLabel(plan, mode)} (stored as expired)`;
  return planLabel(plan, mode);
}

function banner(notice?: string, error?: string): string {
  return `${notice ? `<div class="notice">${esc(notice)}</div>` : ""}${error ? `<div class="err" style="margin-bottom:1rem">${esc(error)}</div>` : ""}`;
}

// --- overview ---------------------------------------------------------------

export interface AdminOverviewProps {
  /** users/vaults totals + 7d deltas + magic sent/failed 7d (ops.ts collectDigestStats). */
  stats: DigestStats;
  /** Drip counter rows over 7d, summed per event ("<kind>:sent" | "<kind>:failed" | "unsubscribed"). */
  dripEvents7d: Array<{ event: string; count: number }>;
  /** Signups per UTC day, newest first, zero-filled to exactly 7 rows. */
  signupsByDay: Array<{ day: string; count: number }>;
  /** Latest ops alert rows (ops_alerts), newest first. */
  latestAlerts: Array<{ key: string; lastAlertAt: string }>;
  /** Promo codes with redemption counts (promo.ts listPromoCodes) — read-only. */
  promoCodes: import("./promo.ts").PromoCodeRow[];
  /** The daily ops lines (ops-daily.ts), newest first — rendered at the top. */
  dailyLines?: Array<{ day: string; line: string }>;
}

export function renderAdminOverview(props: AdminOverviewProps): string {
  const { stats, dripEvents7d, signupsByDay, latestAlerts, promoCodes, dailyLines = [] } = props;
  const stat = (k: string, v: number | string, sub = "") =>
    `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${esc(String(v))}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</div>`;

  // Sparkline-ish signups table: a proportional bar per day, newest first.
  const maxSignups = Math.max(1, ...signupsByDay.map((r) => r.count));
  const signupRows = signupsByDay
    .map(
      (r) =>
        `<tr data-testid="admin-signup-day"><td>${esc(r.day)}</td><td style="width:4rem;text-align:right">${r.count}</td>
         <td style="width:60%"><span class="bar" style="width:${Math.round((r.count / maxSignups) * 100)}%"></span></td></tr>`,
    )
    .join("\n");

  const dripRows =
    dripEvents7d.length === 0
      ? `<tr><td colspan="2" class="muted">No drip events in the last 7 days.</td></tr>`
      : dripEvents7d
          .map((r) => `<tr><td><code>${esc(r.event)}</code></td><td style="text-align:right">${r.count}</td></tr>`)
          .join("\n");

  const alertRows =
    latestAlerts.length === 0
      ? `<tr><td colspan="2" class="muted">No ops alerts recorded — quiet skies.</td></tr>`
      : latestAlerts
          .map((r) => `<tr><td><code>${esc(r.key)}</code></td><td>${esc(r.lastAlertAt)}</td></tr>`)
          .join("\n");

  // Promo codes — read-only redemption tallies (the levers are D1 UPDATEs;
  // migration 0016's header has the statements).
  const promoRows =
    promoCodes.length === 0
      ? `<tr><td colspan="4" class="muted">No promo codes seeded.</td></tr>`
      : promoCodes
          .map(
            (p) => `<tr data-testid="admin-promo-row">
        <td><code>${esc(p.code)}</code></td>
        <td style="text-align:right">${p.compDays}</td>
        <td style="text-align:right">${p.redeemedCount} / ${p.maxRedemptions}</td>
        <td>${p.active ? `<span class="badge badge-on">active</span>` : `<span class="badge badge-warn">inactive</span>`}</td>
      </tr>`,
          )
          .join("\n");

  return page(
    "Admin — Parachute",
    `${ADMIN_STYLE}
     ${adminHeader("Fleet overview", "overview")}
     <div class="card" data-testid="admin-daily">
       <h2>Daily line — last 14 days</h2>
       <p class="muted" style="margin:.1rem 0 .3rem">One line per UTC day, written after the 03:30 UTC usage rollup. Counts only. JSON: <a href="/admin/daily.json">/admin/daily.json</a>.</p>
       ${
         dailyLines.length === 0
           ? `<p class="muted">No daily lines yet — the first one is written after the next 03:30 UTC run.</p>`
           : `<div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.78rem;line-height:1.5">${dailyLines
               .map(
                 (d) =>
                   `<div data-testid="admin-daily-line" style="padding-left:2ch;text-indent:-2ch;margin:0 0 .45rem">${esc(d.line)}</div>`,
               )
               .join("")}</div>`
       }
     </div>
     <div class="statgrid">
       ${stat("Users", stats.usersTotal, `+${stats.usersNew7d} in 7d`)}
       ${stat("Vaults", stats.vaultsTotal, `+${stats.vaultsNew7d} in 7d`)}
       ${stat("Magic links 7d", stats.magicSent7d, `${stats.magicFailed7d} failed`)}
     </div>
     <div class="card" style="margin-top:1.1rem">
       <h2>Signups — last 7 days</h2>
       <div class="tablewrap"><table class="fleet bars"><tbody>${signupRows}</tbody></table></div>
     </div>
     <div class="card">
       <h2>Drip sends — last 7 days</h2>
       <div class="tablewrap"><table class="fleet"><thead><tr><th>Event</th><th style="text-align:right">Count</th></tr></thead><tbody>${dripRows}</tbody></table></div>
     </div>
     <div class="card">
       <h2>Promo codes</h2>
       <p class="muted" style="margin:.1rem 0 .3rem">Redemptions per code (one code per account, comp expires via the hourly sweep). Tune rows with D1 UPDATEs — see migration 0016.</p>
       <div class="tablewrap"><table class="fleet"><thead><tr><th>Code</th><th style="text-align:right">Comp days</th><th style="text-align:right">Redeemed</th><th>Status</th></tr></thead><tbody>${promoRows}</tbody></table></div>
     </div>
     <div class="card">
       <h2>Latest ops alerts</h2>
       <p class="muted" style="margin:.1rem 0 .3rem">Health-check alert dedupe keys + when each last emailed (ops_alerts).</p>
       <div class="tablewrap"><table class="fleet"><thead><tr><th>Alert key</th><th>Last alerted</th></tr></thead><tbody>${alertRows}</tbody></table></div>
     </div>`,
  );
}

// --- users ------------------------------------------------------------------

export interface AdminUserRow {
  id: string;
  email: string;
  plan: PlanId;
  role: string;
  createdAt: string;
  suspendedAt: string | null;
  dripUnsubscribed: boolean;
  /** Soft dunning (Wave 4d): last invoice.payment_failed, or null when clear. */
  paymentFailedAt: string | null;
  paymentFailedCount: number;
  /** A scheduled downgrade (pending_plan), or null. */
  pendingPlan: string | null;
  vaultCount: number;
  /** The operator's vault limit for this account (migration 0033), or null when the plan's count applies. */
  vaultLimitOverride?: number | null;
  checklistDone: number;
  /** Account deletion requested (T-318) — the 24h undo window is running. */
  deletedAt?: string | null;
}

export interface AdminUsersProps {
  users: AdminUserRow[];
  page: number;
  totalPages: number;
  totalUsers: number;
  csrfToken: string;
  /** The money switch: plan names read "Open beta" for clockless trial rows. */
  billingMode: BillingMode;
  notice?: string;
  error?: string;
}

/** Prev/Next pager, preserving the section path. */
function pager(path: string, current: number, totalPages: number): string {
  const prev = current > 1 ? `<a href="${esc(path)}?page=${current - 1}">&larr; Newer</a>` : `<span class="muted">&larr; Newer</span>`;
  const next = current < totalPages ? `<a href="${esc(path)}?page=${current + 1}">Older &rarr;</a>` : `<span class="muted">Older &rarr;</span>`;
  return `<div style="display:flex;justify-content:space-between;margin-top:.8rem;font-size:.9rem">${prev}<span class="muted" data-testid="admin-page">Page ${current} of ${totalPages}</span>${next}</div>`;
}

/**
 * The scheduled-downgrade badge. Paid mode: as stored. Open beta: a `trial`
 * row's pending_plan is the old trial clock, which the sweep lands on the beta
 * (not a downgrade), so it is not shown; a paid row's booked downgrade names
 * the plan it will live on.
 */
function pendingBadge(u: AdminUserRow, mode: BillingMode): string {
  if (!u.pendingPlan) return "";
  if (mode === "paid") return `<span class="badge">downgrade scheduled &rarr; ${esc(u.pendingPlan)}</span>`;
  if (u.plan === "trial") return "";
  return `<span class="badge">downgrade scheduled &rarr; ${esc(planLabel(coercePlanId(u.pendingPlan), mode))}</span>`;
}

export function renderAdminUsers(props: AdminUsersProps): string {
  const { users, page: current, totalPages, totalUsers, csrfToken, billingMode, notice, error } = props;
  const rows = users
    .map((u) => {
      // Comp lever — a button per OTHER comp-able plan (paid tiers + expired),
      // so an operator can grant any tier directly while Stripe keys are pending.
      // `trial` is excluded (isCompPlan): the handler clears the trial clock, so
      // a comped trial would never convert or expire. setUserPlan +
      // applyPlanToVaults pushes the two-meter caps + voice + frozen into the
      // owner's vault DOs immediately. In open beta the `expired` button is
      // labelled "Open beta": that row lives as the beta (plans.ts livePlan).
      const planForm = (Object.keys(PLAN_SPECS) as PlanId[])
        .filter((p) => p !== u.plan && isCompPlan(p))
        .map(
          (p) => `<form class="inline" method="post" action="/admin/users/plan">
          <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
          <input type="hidden" name="user_id" value="${esc(u.id)}">
          <input type="hidden" name="plan" value="${esc(p)}">
          <input type="hidden" name="page" value="${current}">
          <button class="rowbtn" type="submit">&rarr; ${esc(planLabel(p, billingMode))}</button>
        </form>`,
        )
        .join(" ");
      const suspendForm = `<form class="inline" method="post" action="/admin/users/suspend">
          <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
          <input type="hidden" name="user_id" value="${esc(u.id)}">
          <input type="hidden" name="act" value="${u.suspendedAt ? "unsuspend" : "suspend"}">
          <input type="hidden" name="page" value="${current}">
          <button class="rowbtn" type="submit">${u.suspendedAt ? "Un-suspend" : "Suspend"}</button>
        </form>`;
      // The vault-limit lever: a whole number replaces the plan's count at every door that makes a vault; Clear brings
      // the plan's count back (admin.ts handleAdminSetVaultLimitPost).
      const hasLimit = u.vaultLimitOverride !== null && u.vaultLimitOverride !== undefined;
      const limitField = (label: string, input: boolean) => `<form class="inline" method="post" action="/admin/users/vault-limit">
          <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
          <input type="hidden" name="user_id" value="${esc(u.id)}">
          <input type="hidden" name="page" value="${current}">
          ${input ? `<input type="number" name="vault_limit" min="0" max="1000" step="1" required placeholder="limit" aria-label="Vault limit for ${esc(u.email)}" style="width:4.5em">` : `<input type="hidden" name="vault_limit" value="">`}
          <button class="rowbtn" type="submit">${label}</button>
        </form>`;
      const limitForm = u.deletedAt ? "" : `${limitField("Set vault limit", true)}${hasLimit ? ` ${limitField("Clear limit", false)}` : ""}`;
      // The limit is shown as stored; when the ended plan holds the account at zero (paid mode), the badge says so.
      const limitIdle = hasLimit && livePlan(u.plan, billingMode) === "expired";
      const flags = [
        u.role === "operator" ? `<span class="badge badge-on">operator</span>` : "",
        u.suspendedAt ? `<span class="badge badge-warn">suspended ${esc(u.suspendedAt.slice(0, 10))}</span>` : "",
        u.dripUnsubscribed ? `<span class="badge">drip-unsub</span>` : "",
        // The soft-dunning flag (billing-lifecycle.ts): informational — Stripe
        // retries on its own schedule; suspend stays a human call.
        u.paymentFailedAt
          ? `<span class="badge badge-warn" data-testid="payment-failed-badge">payment failed &times;${u.paymentFailedCount} since ${esc(u.paymentFailedAt.slice(0, 10))}</span>`
          : "",
        pendingBadge(u, billingMode),
        u.deletedAt ? `<span class="badge badge-warn" data-testid="deletion-badge">deletion requested ${esc(u.deletedAt.slice(0, 10))}</span>` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `<tr data-testid="admin-user-row">
        <td>${esc(u.email)}${flags ? `<br>${flags}` : ""}</td>
        <td>${esc(adminPlanLabel(u.plan, billingMode))}</td>
        <td>${esc(u.createdAt.slice(0, 10))}</td>
        <td style="text-align:right">${u.vaultCount}${hasLimit ? `<br><span class="badge" data-testid="vault-limit-override" title="Set by an operator; replaces the plan's vault count">limit ${u.vaultLimitOverride}${limitIdle ? " (idle: plan ended)" : ""}</span>` : ""}</td>
        <td style="text-align:right">${u.checklistDone}/${CHECKLIST_ITEMS.length}</td>
        <td>${planForm} ${suspendForm} ${limitForm}${u.deletedAt ? "" : ` <a class="rowbtn" style="text-decoration:none" href="/admin/users/delete?user_id=${encodeURIComponent(u.id)}">Delete&hellip;</a>`}</td>
      </tr>`;
    })
    .join("\n");
  return page(
    "Admin · Users — Parachute",
    `${ADMIN_STYLE}
     ${adminHeader("Users", "users")}
     ${banner(notice, error)}
     <div class="card">
       <p class="muted" style="margin:.1rem 0 .3rem">${totalUsers} account${totalUsers === 1 ? "" : "s"}, newest first. Plan is the comp lever (caps push to the vaults immediately); a vault limit replaces the plan's vault count for that account; suspend blocks sign-in without touching vault data.</p>
       <div class="tablewrap"><table class="fleet">
         <thead><tr><th>Email</th><th>Plan</th><th>Created</th><th style="text-align:right">Vaults</th><th style="text-align:right">Checklist</th><th>Actions</th></tr></thead>
         <tbody>${rows || `<tr><td colspan="6" class="muted">No users on this page.</td></tr>`}</tbody>
       </table></div>
       ${pager("/admin/users", current, totalPages)}
     </div>`,
  );
}

// --- vaults -----------------------------------------------------------------

export interface AdminVaultRow {
  name: string;
  ownerEmail: string | null;
  createdAt: string;
  /** Latest vault_usage split, or null when no rollup row exists yet. */
  usage: { dbBytes: number; r2Bytes: number; day: string; transcribeMinutes: number } | null;
  /** The owner's plan cap (v1: per-vault cap = plan total). */
  capBytes: number;
}

export interface AdminVaultsProps {
  vaults: AdminVaultRow[];
  page: number;
  totalPages: number;
  totalVaults: number;
}

export function renderAdminVaults(props: AdminVaultsProps): string {
  const { vaults, page: current, totalPages, totalVaults } = props;
  const rows = vaults
    .map((v) => {
      const voice =
        v.usage && v.usage.transcribeMinutes > 0
          ? ` <span class="muted">&middot; ${Math.round(v.usage.transcribeMinutes)} voice min</span>`
          : "";
      const usage = v.usage
        ? `${formatUsageBytes(v.usage.dbBytes + v.usage.r2Bytes)} <span class="muted">(db ${formatUsageBytes(v.usage.dbBytes)} + r2 ${formatUsageBytes(v.usage.r2Bytes)}, ${esc(v.usage.day)})</span>${voice}`
        : `<span class="muted">no rollup row yet</span>`;
      return `<tr data-testid="admin-vault-row">
        <td><code>${esc(v.name)}</code></td>
        <td>${v.ownerEmail ? esc(v.ownerEmail) : `<span class="badge badge-warn">orphan</span>`}</td>
        <td>${esc(v.createdAt.slice(0, 10))}</td>
        <td>${usage}</td>
        <td>${esc(formatPlanBytes(v.capBytes))}</td>
      </tr>`;
    })
    .join("\n");
  return page(
    "Admin · Vaults — Parachute",
    `${ADMIN_STYLE}
     ${adminHeader("Vaults", "vaults")}
     <div class="card">
       <p class="muted" style="margin:.1rem 0 .3rem">${totalVaults} vault${totalVaults === 1 ? "" : "s"}, newest first. Usage is the latest daily rollup row (vault_usage); cap is the owner's plan (v1: per-vault cap = plan total).</p>
       <div class="tablewrap"><table class="fleet">
         <thead><tr><th>Name</th><th>Owner</th><th>Created</th><th>Latest usage</th><th>Cap</th></tr></thead>
         <tbody>${rows || `<tr><td colspan="5" class="muted">No vaults on this page.</td></tr>`}</tbody>
       </table></div>
       ${pager("/admin/vaults", current, totalPages)}
     </div>`,
  );
}

// --- delete an account on an emailed request (T-318) -------------------------

export interface AdminDeleteConfirmProps {
  user: { id: string; email: string; vaultCount: number; deletedAt: string | null; role: string };
  csrfToken: string;
  error?: string;
}

/**
 * The confirm step of the operator delete: the operator retypes the account's
 * email (the same guard the account holder gets). The action runs the SAME
 * request path as self-service — 24-hour undo window, notice email to the
 * account holder — and writes an audit row naming the operator.
 */
export function renderAdminDeleteConfirm(props: AdminDeleteConfirmProps): string {
  const { user, csrfToken, error } = props;
  const body = user.deletedAt
    ? `<p>This account already asked to be deleted on ${esc(user.deletedAt.slice(0, 16).replace("T", " "))} UTC. Nothing more to do: it is erased 24 hours after that.</p>`
    : `<p>Delete the account <strong>${esc(user.email)}</strong> and its ${user.vaultCount} vault${user.vaultCount === 1 ? "" : "s"}.</p>
       <ul class="muted">
         <li>The account closes now: signed out everywhere, its vault tokens stop working.</li>
         <li>The account holder gets the deletion email with a 24-hour undo link.</li>
         <li>After 24 hours, its vaults, notes, files, snapshots and exports are erased.</li>
         <li>This action is logged with your operator id.</li>
       </ul>
       ${user.role === "operator" ? `<div class="warn">This is an operator account.</div>` : ""}
       <form method="post" action="/admin/users/delete">
         <input type="hidden" name="__csrf" value="${esc(csrfToken)}">
         <input type="hidden" name="user_id" value="${esc(user.id)}">
         <label for="confirm_email">Type the account email to confirm</label>
         <input type="text" id="confirm_email" name="confirm_email" autocomplete="off" required>
         <button class="primary" type="submit">Delete this account</button>
       </form>`;
  return page(
    "Admin · Delete account — Parachute",
    `${ADMIN_STYLE}
     ${adminHeader("Delete account", "users")}
     ${banner(undefined, error)}
     <div class="card" data-testid="admin-delete-confirm">${body}</div>
     <div class="foot"><a href="/admin/users">&larr; Back to users</a></div>`,
  );
}
