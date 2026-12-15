/**
 * Shared purge verification and receipt shaping (T-751 Step 3), called by BOTH
 * the operator written-request door (`ops-account-delete.ts`) and self-service
 * immediate erasure (`account-delete.ts` / `console-leave.ts`).
 *
 * `buildPurgeReport` (account-delete-hooks.ts) is a deliberately wide substring
 * net across every D1 table enumerated at runtime. `confirmLeftovers` re-reads
 * every flagged table with real word/address/vault-slug boundaries so a
 * look-alike address (`ike@x.co` inside `mike@x.com`) or vault name (`notes`
 * inside `notes2`) never looks like a leftover, while real residue always
 * counts. Counts only; no row contents ever leave the worker.
 */
import { type PurgeReport, buildPurgeReport } from "./account-delete-hooks.ts";
import { humanUtc } from "./account-delete-ui.ts";
import type { EmailSender } from "./email.ts";

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Double-quote an SQL identifier. */
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
/** Inline an SQL string literal (D1 caps bound parameters at 100 per statement). */
const lit = (t: string) => `'${t.replace(/'/g, "''")}'`;
/** Rows re-read per flagged table; past this every flagged row counts. */
const CONFIRM_ROW_CAP = 500;

export interface ConfirmedLeftovers {
  rows_total: number;
  tables: Record<string, number>;
}

/**
 * Re-read the rows the purge report flagged and keep only the ones that
 * really name this account: an id (UUID) anywhere; the email with nothing
 * address-like on either side (a full stop counts as the end unless the domain
 * goes on, so `…@x.co.` is a hit and `…@x.co.uk` is not); a vault name exactly in
 * a vault column, or as `vault:<n>:` / `vault-<n>/` / `vault.<n>` /
 * `:vaults:<n>` with no slug character after it. Counts only; nothing read
 * here leaves the worker.
 */
export async function confirmLeftovers(
  db: D1Database,
  tables: Record<string, { rows: number; columns: Record<string, number> }>,
  terms: { email: string; ids: string[]; vaults: string[] },
): Promise<ConfirmedLeftovers> {
  const emailRe = new RegExp(`(?<![a-z0-9._%+\\-])${escapeRe(terms.email)}(?![a-z0-9\\-]|\\.[a-z0-9])`);
  const vaultRes = terms.vaults.map(
    (n) => new RegExp(`vault:${escapeRe(n)}:|vault-${escapeRe(n)}/|(?:vault\\.|:vaults:)${escapeRe(n)}(?![a-z0-9\\-])`),
  );
  const prefilter = [terms.email, ...terms.ids, ...terms.vaults];
  const out: Record<string, number> = {};
  let total = 0;
  for (const [table, t] of Object.entries(tables)) {
    if (t.rows === 0) continue;
    const cols = Object.entries(t.columns).filter(([, n]) => n > 0).map(([c]) => c);
    if (cols.length === 0) continue;
    const where = cols
      .flatMap((c) => prefilter.map((term) => `instr(lower(CAST(${ident(c)} AS TEXT)), ${lit(term)}) > 0`))
      .join(" OR ");
    const res = await db
      .prepare(`SELECT ${cols.map(ident).join(", ")} FROM ${ident(table)} WHERE ${where} LIMIT ${CONFIRM_ROW_CAP + 1}`)
      .all<Record<string, unknown>>();
    const rows = res.results ?? [];
    let n = 0;
    if (rows.length > CONFIRM_ROW_CAP) {
      n = t.rows;
    } else {
      for (const row of rows) {
        const hit = cols.some((c) => {
          const raw = row[c];
          if (raw === null || raw === undefined) return false;
          const v = String(raw).toLowerCase();
          const vaultColumn = /vault/i.test(c) || (table === "vaults" && c === "name");
          return (
            terms.ids.some((id) => v.includes(id.toLowerCase())) ||
            emailRe.test(v) ||
            (vaultColumn && terms.vaults.includes(v)) ||
            vaultRes.some((r) => r.test(v))
          );
        });
        if (hit) n++;
      }
    }
    if (n > 0) out[table] = n;
    total += n;
  }
  return { rows_total: total, tables: out };
}

export interface PurgeReportSummary {
  remaining_rows_total: number;
  email_rows_total: number;
  tables_with_rows: Record<string, { rows: number; columns: Record<string, number> }>;
  checked_tables: number;
  audit: PurgeReport["audit"];
}

/** Compact JSON report shape returned by `/ops/account-delete` and attached to purge verification. */
export function shapePurgeReportSummary(report: PurgeReport): PurgeReportSummary {
  return {
    remaining_rows_total: report.remaining_rows_total,
    email_rows_total: report.email_rows_total,
    tables_with_rows: Object.fromEntries(Object.entries(report.tables).filter(([, t]) => t.rows > 0)),
    checked_tables: report.checked_tables.length,
    audit: report.audit,
  };
}

export interface VerifiedPurge {
  report: PurgeReport;
  summary: PurgeReportSummary;
  leftovers: ConfirmedLeftovers;
  allZero: boolean;
}

/** Run `buildPurgeReport` + `confirmLeftovers` + summary shaping as one shared check. */
export async function verifyPurge(
  db: D1Database,
  input: { email: string; userId?: string | null; ownerId?: string | null; vaults?: string[] },
): Promise<VerifiedPurge> {
  const email = input.email.trim().toLowerCase();
  const vaults = (input.vaults ?? []).map((v) => v.toLowerCase());
  const report = await buildPurgeReport(db, {
    email,
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.ownerId ? { ownerId: input.ownerId } : {}),
    vaults,
  });
  const leftovers = await confirmLeftovers(db, report.tables, {
    email,
    ids: [input.userId, input.ownerId].filter((t): t is string => typeof t === "string" && t.length >= 3),
    vaults,
  });
  return {
    report,
    summary: shapePurgeReportSummary(report),
    leftovers,
    allZero: leftovers.rows_total === 0,
  };
}

export interface PurgeReceiptCategory {
  label: string;
  remaining: number;
}

export interface PurgeReceipt {
  /** ISO-8601 timestamp when erasure completed. */
  erasedAt: string;
  /** Durable reference id (`account_audit.id` of the `purged` row; no PII). */
  referenceId: string;
  /** True iff every confirmed leftover count across all D1 tables is 0. */
  allZero: boolean;
  /** Human-readable categories shown on the receipt page and receipt email. */
  categories: PurgeReceiptCategory[];
  /** Whether a Stripe subscription or billing profile was torn down during this purge. */
  billingStopped: boolean;
  /** Whether the receipt email was sent to the holder. */
  emailSent: boolean;
  leftovers: ConfirmedLeftovers;
  report: PurgeReportSummary;
}

const RECEIPT_CATEGORY_TABLES: ReadonlyArray<{ label: string; tables: ReadonlySet<string> }> = [
  {
    label: "Account & sign-in sessions",
    tables: new Set([
      "users",
      "owners",
      "sessions",
      "pending_logins",
      "magic_links",
      "user_checklist",
      "drip_sends",
      "promo_redemptions",
      "push_devices",
      "push_mutes",
      "user_pubkeys",
    ]),
  },
  {
    label: "Vaults, files & backups",
    tables: new Set([
      "vaults",
      "vault_usage",
      "vault_snapshots",
      "vault_handovers",
      "vault_invites",
      "vault_members",
      "vault_words",
      "door_shares",
      "door_guests",
    ]),
  },
  {
    label: "Connected apps",
    tables: new Set(["grants", "auth_codes", "tokens"]),
  },
  {
    label: "API keys",
    tables: new Set(["app_keys"]),
  },
];

/** Shape a `VerifiedPurge` into the human-readable receipt shown on-screen and mailed to the person. */
export function buildPurgeReceipt(
  verified: VerifiedPurge,
  opts: { erasedAt: string; referenceId: string; billingStopped: boolean },
): PurgeReceipt {
  const claimedTables = new Set<string>();
  const categories: PurgeReceiptCategory[] = RECEIPT_CATEGORY_TABLES.map(({ label, tables }) => {
    let remaining = 0;
    for (const table of tables) {
      claimedTables.add(table);
      remaining += verified.leftovers.tables[table] ?? 0;
    }
    return { label, remaining };
  });
  let otherRemaining = 0;
  for (const [table, n] of Object.entries(verified.leftovers.tables)) {
    if (!claimedTables.has(table)) otherRemaining += n;
  }
  if (otherRemaining > 0) {
    categories.push({ label: "Other records", remaining: otherRemaining });
  }
  if (opts.billingStopped) {
    categories.push({ label: "Billing & subscription", remaining: 0 });
  }
  return {
    erasedAt: opts.erasedAt,
    referenceId: opts.referenceId,
    allZero: verified.allZero,
    categories,
    billingStopped: opts.billingStopped,
    emailSent: false,
    leftovers: verified.leftovers,
    report: verified.summary,
  };
}

/**
 * Plain-text receipt email sent once an immediate erasure reaches zero leftovers.
 * Transactional (sent via `sendOps`, no List-Unsubscribe), and intentionally carries
 * NO undo link — the account and all of its data are already gone.
 */
export function formatPurgeReceiptEmail(receipt: PurgeReceipt): { subject: string; text: string } {
  const lines = [
    `Your Parachute Cloud account has been permanently erased.`,
    ``,
    `What remains:`,
    ...receipt.categories.map((c) => `  ${c.label}: ${c.remaining} left`),
    ``,
    `Erased at:    ${humanUtc(receipt.erasedAt)} (${receipt.erasedAt})`,
    `Reference ID: ${receipt.referenceId}`,
    ...(receipt.billingStopped ? [``, `Your subscription has been cancelled and your billing profile has been removed.`] : []),
    ``,
    `This erasure is permanent and cannot be reversed.`,
  ];
  return {
    subject: "Your Parachute account has been erased",
    text: lines.join("\n"),
  };
}

/** Send the zero-leftover purge receipt email. Never throws; returns whether the send succeeded. */
export async function sendPurgeReceiptEmail(
  sender: EmailSender,
  email: string,
  receipt: PurgeReceipt,
): Promise<boolean> {
  if (!receipt.allZero) return false;
  const { subject, text } = formatPurgeReceiptEmail(receipt);
  try {
    const res = await sender.sendOps({ to: email, subject, text });
    if (!res.ok) {
      console.error(`event=account_purge_receipt_email_failed ref=${receipt.referenceId} error=${res.error}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(
      `event=account_purge_receipt_email_failed ref=${receipt.referenceId} error=${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}
