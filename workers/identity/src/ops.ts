/**
 * Ops observability: the scheduled handler (health-check alerts + the weekly
 * ops digest) and the PII-free magic-link send counters.
 *
 * The cloud must not fail silently. Three legs:
 *   - Workers Logs ([observability] in both wrangler.tomls) make console.*
 *     persistently queryable — this module assumes that and logs structured
 *     `event=` lines for every decision it takes.
 *   - every 10 minutes (HEALTH_CRON): identity liveness = a cheap D1 self-check
 *     (a self-HTTP-fetch would be near-tautological — this worker is obviously
 *     running if the cron fired — and Workers can't fetch their own routes);
 *     vault liveness = GET <VAULT_ORIGIN>/health, the router-level endpoint that
 *     never wakes a DO; and, when CANARY_VAULT_NAME is set, the canary vault
 *     read the way a client reads it (ops-canary.ts: REST note + MCP
 *     tools/list, which DOES wake that vault's DO). Failures alert every
 *     OPERATOR_ALERT_EMAIL recipient
 *     (+ the optional OPS_ALERT_WEBHOOK_URL) with a 1-hour per-check dedupe
 *     persisted in D1 (`ops_alerts`). Each run's outcome is counted
 *     (`ops_counters` health_ok/health_fail) for the daily line, and the same
 *     tick checks the 5xx rate of the 10 minutes just closed.
 *   - Mondays 14:00 UTC (DIGEST_CRON): a counts-only digest from D1 — users,
 *     vaults, magic links sent/failed over 7 days. No PII, ever: counts only.
 *   - hourly at :15 (DRIP_CRON): on hosted Cloud, the onboarding email drip
 *     (drip.ts) and the billing sweep (billing-lifecycle.ts); skipped on a
 *     single-owner personal door (`OWNER_PUBKEY` set). On both doors, the
 *     account-delete convergence sweep (account-delete.ts), the vault-delete
 *     purge (vault-delete.ts), the auth-artifact retention purge
 *     (magic-links.ts), and expired push-device cleanup (push-store.ts), each
 *     in its own independent try block — they must not share a failure.
 *   - daily 03:30 UTC (USAGE_CRON): the per-vault storage-usage rollup plus
 *     plan-entitlement reconciler — routed here, implemented in usage.ts
 *     (one internal-config GET and one D1 `vault_usage` row per vault per UTC
 *     day; stale entitlements reuse the cap-push seam) — THEN the daily ops
 *     line for the UTC day that just ended (ops-daily.ts), chained on the same
 *     tick so it reads the fresh rollup; separately guarded.
 *   - nightly 04:00 UTC (SNAPSHOT_CRON): the GFS snapshot sweep — routed
 *     here, implemented in snapshots.ts (per-plan retention, D1 manifest
 *     mirror, failure isolation per vault).
 *
 * Everything is a pure `(env, sender, deps)` function with an injectable clock
 * + fetch, mirroring the OAuth handlers, so the tests drive the same code the
 * cron does.
 */
import { purgeExpiredDevices } from "./push-store.ts";
import type { Env } from "./env.ts";
import type { EmailSender } from "./email.ts";
import { runAccountDeleteSweep } from "./account-delete.ts";
import { runVaultDeleteSweep } from "./vault-delete.ts";
import { markAlerted, notifyOperators, operatorRecipients, opsWebhookUrl, raiseOpsAlert, shouldAlert } from "./ops-alerts.ts";
import { OPS_BUCKET_MS, bumpOpsCounter, opsBucket, sumOpsCounter } from "./ops-counters.ts";
import { runDailyLine } from "./ops-daily.ts";
import { purgeStaleAuthArtifacts } from "./magic-links.ts";
import { runBillingSweep } from "./billing-lifecycle.ts";
import { type CanaryConfig, canaryConfig, runCanaryCheck } from "./ops-canary.ts";
import { runDrip } from "./drip.ts";
import { depsForEnv, parseOwnerPubkey } from "./oauth-shared.ts";
import { runSnapshotSweep } from "./snapshots.ts";
import { runUsageRollup } from "./usage.ts";

/** Cron patterns — MUST match `[triggers] crons` in wrangler.toml (both envs). */
export const HEALTH_CRON = "*/10 * * * *";
export const DIGEST_CRON = "0 14 * * 1";
/** Hourly onboarding-drip tick (drip.ts) — :15 to stay clear of the :00 health tick. */
export const DRIP_CRON = "15 * * * *";
/** Daily usage rollup (usage.ts) — 03:30 UTC, a quiet hour; :30 stays clear of :15/:00. */
export const USAGE_CRON = "30 3 * * *";
/** Nightly GFS snapshot sweep (snapshots.ts) — 04:00 UTC, after the usage rollup. */
export const SNAPSHOT_CRON = "0 4 * * *";

/** Re-alert at most once per hour per failing check. Re-exported from the
 *  shared alert seam (ops-alerts.ts) — existing importers keep working. */
export { ALERT_DEDUPE_MS } from "./ops-alerts.ts";

/** Budget for the vault /health round-trip before we call it down. */
const HEALTH_FETCH_TIMEOUT_MS = 10_000;

export interface OpsDeps {
  now?: () => Date;
  /** The vault worker fetch: the /health probe, and the canary's when no VAULT_SERVICE binding is bound. */
  fetchFn?: typeof fetch;
  /** The operator webhook's fetch (ops-alerts.ts postOpsWebhook); default global fetch. */
  webhookFetchFn?: typeof fetch;
}

/** 5xx responses per 10-minute window that raise an `errors:5xx` alert (OPS_5XX_ALERT_THRESHOLD overrides). */
export const DEFAULT_5XX_ALERT_THRESHOLD = 25;

/**
 * Which job a firing cron maps to. Cloudflare passes the matched pattern as
 * `controller.cron`. Anything unrecognized runs the health check — a safe
 * default: a drifted pattern degrades to "extra liveness checks", never to
 * "a cron that silently does nothing" (and never to accidental user email —
 * only an exact DRIP_CRON match sends the drip).
 */
export function routeCron(cron: string): "digest" | "drip" | "usage" | "snapshot" | "health" {
  if (cron === DIGEST_CRON) return "digest";
  if (cron === DRIP_CRON) return "drip";
  if (cron === USAGE_CRON) return "usage";
  if (cron === SNAPSHOT_CRON) return "snapshot";
  return "health";
}

/** The worker's scheduled entrypoint (wired in index.ts with the real sender). */
export async function handleScheduled(cron: string, env: Env, sender: EmailSender, deps: OpsDeps = {}): Promise<void> {
  const job = routeCron(cron);
  if (job === "digest") {
    await sendWeeklyDigest(env, sender, deps);
  } else if (job === "drip") {
    // GUARDED like its two tick-mates, and for a reason the comment below only
    // half-stated until cloud#226: an unguarded `await` here does not merely
    // lose the drip, it starves BOTH sweeps forever. A permanently-throwing
    // drip (a template bug, a sender outage that escapes runDrip's own
    // handling) would mean no plan downgrade is ever applied and no deleted
    // account is ever purged — the second of which silently breaks a promise
    // made in writing to a user ("permanently deleted after 24 hours").
    // Nothing downstream depends on the drip having run.
    const personal = parseOwnerPubkey(env.OWNER_PUBKEY) !== null;
    if (personal) {
      console.log("event=drip_skipped reason=personal_door");
    } else {
      try {
        await runDrip(env, sender, deps);
      } catch (err) {
        console.error(`event=drip_failed error=${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // The billing sweep rides the same hourly tick (no new cron pattern):
    // apply due pending downgrades (billing-lifecycle.ts — pending_plan +
    // plan_downgrade_at, stamped by customer.subscription.deleted). Guarded
    // so a sweep failure never masks that the drip already ran. Skipped on a
    // single-owner personal door where billing is off.
    if (personal) {
      console.log("event=billing_sweep_skipped reason=personal_door");
    } else {
      try {
        const sweepDeps = depsForEnv(env);
        if (deps.now) sweepDeps.now = deps.now;
        await runBillingSweep(env.DB, sweepDeps, deps.now?.() ?? new Date());
      } catch (err) {
        console.error(`event=billing_sweep_failed error=${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // The account-delete convergence sweep (cloud#226 A-4, account-delete.ts)
    // rides the same hourly tick — the undo window is 24 hours, so hourly
    // resolution is ample and a dedicated cron pattern would have to be added
    // to two wrangler.toml [triggers] blocks for nothing. Independently
    // guarded, in its own try, for the same reason the billing sweep is: these
    // three jobs share a tick but must not share a failure. It goes LAST
    // because it is the only one that destroys anything.
    try {
      const purgeDeps = depsForEnv(env);
      if (deps.now) purgeDeps.now = deps.now;
      // The sender goes in so a permanently-stuck purge can page the operator
      // (ops-alerts.ts) — see runAccountDeleteSweep's PERMANENT DEFERRAL note.
      await runAccountDeleteSweep(env, purgeDeps, deps.now?.() ?? new Date(), { sender });
    } catch (err) {
      console.error(`event=account_delete_sweep_failed error=${err instanceof Error ? err.message : String(err)}`);
    }
    // The vault-delete purge (T-700 F3, vault-delete.ts): soft-deleted vaults past their 24-hour window. After the
    // account sweep, in its own try; it leaves a tombstoned owner's vaults to the account sweep.
    try {
      const purgeDeps = depsForEnv(env);
      if (deps.now) purgeDeps.now = deps.now;
      await runVaultDeleteSweep(env, purgeDeps, deps.now?.() ?? new Date(), { sender });
    } catch (err) {
      console.error(`event=vault_delete_sweep_failed error=${err instanceof Error ? err.message : String(err)}`);
    }
    // Retention purge of spent sign-in artifacts (T-318, magic-links.ts):
    // links + pending 2FA logins + auth codes past their life by a week.
    // Own try — it must never starve, or be starved by, the jobs above.
    try {
      const r = await purgeStaleAuthArtifacts(env.DB, deps.now?.() ?? new Date());
      console.log(`event=auth_retention_purge magic_links=${r.magicLinks} pending_logins=${r.pendingLogins} auth_codes=${r.authCodes}`);
    } catch (err) {
      console.error(`event=auth_retention_purge_failed error=${err instanceof Error ? err.message : String(err)}`);
    }
    // Push devices past their 60 days without a renewal or an accepted push (T-668 3.1): endpoint and keys go.
    try {
      const n = await purgeExpiredDevices(env.DB, (deps.now?.() ?? new Date()).getTime());
      console.log(`event=push_device_purge removed=${n}`);
    } catch (err) {
      console.error(`event=push_device_purge_failed error=${err instanceof Error ? err.name : "unknown"}`);
    }
  } else if (job === "usage") {
    // The rollup's vault reads go through the mint seam, so it takes the full
    // OAuthDeps (issuer/signing + per-environment transport), not OpsDeps.
    const rollupDeps = depsForEnv(env);
    if (deps.now) rollupDeps.now = deps.now;
    // The daily ops line rides this tick, AFTER the rollup so its vault
    // figures are fresh. Its own try: a rollup failure must not cost the line
    // (the line is how the operator notices the rollup failing), and a line
    // failure must not mask the rollup's. The rollup error is rethrown last so
    // the cron invocation still reports failed.
    let rollupError: unknown = null;
    try {
      await runUsageRollup(env, rollupDeps, { sender });
    } catch (err) {
      rollupError = err;
      console.error(`event=usage_rollup_failed error=${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await runDailyLine(env, sender, { now: deps.now?.() ?? new Date(), fetchFn: deps.webhookFetchFn });
    } catch (err) {
      console.error(`event=ops_daily_failed error=${err instanceof Error ? err.message : String(err)}`);
    }
    if (rollupError) throw rollupError;
  } else if (job === "snapshot") {
    // The nightly GFS snapshot sweep (snapshots.ts) — same mint-seam deps
    // shape as the usage rollup.
    const sweepDeps = depsForEnv(env);
    if (deps.now) sweepDeps.now = deps.now;
    // The sender goes in so a failed vault backup pages the operator.
    let snapshotError: unknown = null;
    try {
      await runSnapshotSweep(env, sweepDeps, { sender, fetchFn: deps.webhookFetchFn });
    } catch (err) {
      snapshotError = err;
      console.error(`event=snapshot_sweep_failed error=${err instanceof Error ? err.message : String(err)}`);
    }
    // The vault-delete purge again, nightly (T-700 F3): runs alongside the hourly maintenance tick on both Cloud and
    // personal doors, so any row deferred earlier gets one more attempt after the snapshots (which skip deleted vaults).
    try {
      const purgeDeps = depsForEnv(env);
      if (deps.now) purgeDeps.now = deps.now;
      await runVaultDeleteSweep(env, purgeDeps, deps.now?.() ?? new Date(), { sender });
    } catch (err) {
      console.error(`event=vault_delete_sweep_failed error=${err instanceof Error ? err.message : String(err)}`);
    }
    if (snapshotError) throw snapshotError;
  } else {
    await runHealthCheck(env, sender, deps);
  }
}

// --- health check + alerting -------------------------------------------------

export interface HealthFailure {
  /** Stable check identifier — also the dedupe key suffix. */
  check: "identity-d1" | "vault-health" | "vault-canary";
  detail: string;
}

/** Identity liveness: can this worker reach its own D1? */
export async function checkIdentityHealth(db: D1Database): Promise<HealthFailure | null> {
  try {
    await db.prepare("SELECT 1").first();
    return null;
  } catch (err) {
    return { check: "identity-d1", detail: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
  }
}

/** Vault worker liveness via its public router-level /health (no DO wakeups). */
export async function checkVaultHealth(vaultOrigin: string, fetchFn: typeof fetch): Promise<HealthFailure | null> {
  try {
    const res = await fetchFn(`${vaultOrigin.replace(/\/$/, "")}/health`, {
      signal: AbortSignal.timeout(HEALTH_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return { check: "vault-health", detail: `HTTP ${res.status}` };
    const body = (await res.json().catch(() => null)) as { status?: string } | null;
    if (body?.status !== "ok") return { check: "vault-health", detail: `unexpected body: ${JSON.stringify(body)}` };
    return null;
  } catch (err) {
    return { check: "vault-health", detail: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
  }
}

/**
 * The canary vault, through the vault worker the way a client reaches it
 * (ops-canary.ts). Transport: the VAULT_SERVICE binding when bound (staging, and
 * production since T-573, so the canary checks the vault worker but no longer its
 * public Custom Domain; the /health probe above still fetches VAULT_ORIGIN), else
 * `fetchFn`, else global fetch to VAULT_ORIGIN. Never
 * throws: a broken canary is a failure to report, not a lost health tick.
 */
export async function checkVaultCanary(env: Env, cfg: CanaryConfig, deps: OpsDeps = {}): Promise<HealthFailure | null> {
  try {
    const oauth = depsForEnv(env);
    if (deps.now) oauth.now = deps.now;
    if (!oauth.vaultFetch && deps.fetchFn) oauth.vaultFetch = deps.fetchFn;
    const detail = await runCanaryCheck(env.DB, oauth, cfg);
    return detail === null ? null : { check: "vault-canary", detail };
  } catch (err) {
    return { check: "vault-canary", detail: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
  }
}

/**
 * Has this alert key been quiet for the dedupe window? FAIL-OPEN: if D1 itself
 * is down we can't read the dedupe row — better to alert every 10 minutes for
 * the duration of a D1 outage than to suppress the one email that matters.
 */


/**
 * Run both checks; email the operator about any failure that hasn't alerted in
 * the past hour. Returns what happened so tests (and tail-readers) can assert.
 */
export async function runHealthCheck(
  env: Env,
  sender: EmailSender,
  deps: OpsDeps = {},
): Promise<{ failures: HealthFailure[]; alerted: HealthFailure[]; errors5xx: number }> {
  const now = deps.now?.() ?? new Date();
  const fetchFn = deps.fetchFn ?? fetch;
  // Not configured is a choice, not a failure: one line per tick, no alert.
  const canary = canaryConfig(env);
  if (!canary) console.log("event=health_canary_skipped reason=not_configured");

  const results = await Promise.all([
    checkIdentityHealth(env.DB),
    env.VAULT_ORIGIN
      ? checkVaultHealth(env.VAULT_ORIGIN, fetchFn)
      : Promise.resolve<HealthFailure>({ check: "vault-health", detail: "VAULT_ORIGIN unset — cannot check" }),
    canary ? checkVaultCanary(env, canary, deps) : Promise.resolve(null),
  ]);
  const failures = results.filter((r): r is HealthFailure => r !== null);
  // Record every run's outcome — the daily line's "health ok N/144". A run
  // that never happened (worker/cron down) records nothing, which also shows.
  await bumpOpsCounter(env.DB, failures.length === 0 ? "health_ok" : "health_fail", now);
  // The error-rate signal rides the same tick, independent of the checks.
  const errors5xx = await checkErrorRate(env, sender, now, deps);
  if (failures.length === 0) return { failures: [], alerted: [], errors5xx };

  // Structured log for EVERY failure, independent of email (Workers Logs is the
  // always-on trail; email is the wake-someone-up channel).
  for (const f of failures) {
    console.error(`event=health_check_failed check=${f.check} detail=${JSON.stringify(f.detail)}`);
  }

  const alertable: HealthFailure[] = [];
  for (const f of failures) {
    if (await shouldAlert(env.DB, `health:${f.check}`, now)) alertable.push(f);
  }
  if (alertable.length === 0) return { failures, alerted: [], errors5xx };

  if (operatorRecipients(env).length === 0 && !opsWebhookUrl(env)) {
    console.error("event=ops_alert_skipped reason=no_operator_channel");
    return { failures, alerted: [], errors5xx };
  }

  const envName = env.ENVIRONMENT ?? "unknown";
  const subject = `[parachute-cloud ${envName}] health check failed: ${alertable.map((f) => f.check).join(", ")}`;
  const text = [
    `Parachute Cloud health check failed (${envName}) at ${now.toISOString()}.`,
    "",
    ...alertable.map((f) => `  ${f.check}: ${f.detail}`),
    "",
    `Checks run every 10 minutes; this alert dedupes per check for 1 hour.`,
    `Logs: Cloudflare dashboard → Workers Logs (parachute-identity), or \`wrangler tail parachute-identity\`.`,
  ].join("\n");

  // Every recipient + the webhook; dedupe is per check across all channels.
  const sent = await notifyOperators(env, sender, {
    subject,
    text,
    key: alertable.map((f) => `health:${f.check}`).join(","),
    severity: "critical",
    now,
    webhook: true,
    fetchFn: deps.webhookFetchFn,
  });
  if (sent.delivered) {
    for (const f of alertable) await markAlerted(env.DB, `health:${f.check}`, now);
    await bumpOpsCounter(env.DB, "alert", now);
    console.error(
      `event=ops_alert_sent checks=${alertable.map((f) => f.check).join(",")} emailed=${sent.emailed} webhook=${sent.webhook}`,
    );
    return { failures, alerted: alertable, errors5xx };
  }
  console.error(`event=ops_alert_send_failed sender=${sender.kind} email_failed=${sent.emailFailed} webhook=${sent.webhook}`);
  return { failures, alerted: [], errors5xx };
}

/**
 * The error-rate signal: identity 5xx responses in the 10-minute bucket that
 * just closed (counted by the fetch wrapper in index.ts). At or over the
 * threshold → one deduped `errors:5xx` alert. Returns the count. Never throws.
 */
export async function checkErrorRate(env: Env, sender: EmailSender, now: Date, deps: OpsDeps = {}): Promise<number> {
  try {
    const parsed = Number.parseInt(env.OPS_5XX_ALERT_THRESHOLD ?? "", 10);
    const threshold = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_5XX_ALERT_THRESHOLD;
    const from = opsBucket(new Date(now.getTime() - OPS_BUCKET_MS));
    const to = opsBucket(now);
    const n = await sumOpsCounter(env.DB, "http_5xx", from, to);
    if (n >= threshold) {
      console.error(`event=error_rate_high count=${n} threshold=${threshold} window=${from}`);
      await raiseOpsAlert(env, sender, {
        key: "errors:5xx",
        subject: `${n} server errors (5xx) in 10 minutes`,
        text: [
          `The identity worker answered ${n} requests with a 5xx status in the 10 minutes from ${from} UTC`,
          `(alert threshold ${threshold}; set OPS_5XX_ALERT_THRESHOLD to change it).`,
          "",
          "Look in Workers Logs (parachute-identity) for responses with status >= 500 in that window.",
        ].join("\n"),
        now,
        severity: "warning",
        fetchFn: deps.webhookFetchFn,
      });
    }
    return n;
  } catch (err) {
    console.error(`event=error_rate_check_failed error=${JSON.stringify(String(err))}`);
    return 0;
  }
}

// --- magic-link send counters (PII-free) --------------------------------------

/**
 * Count a magic-link send outcome for the digest. Day-granular, counts only —
 * no email, no domain, no IP (the PII-free rule). Never throws: a broken
 * counter must not break sign-in.
 */
export async function bumpMagicLinkEvent(db: D1Database, event: "sent" | "failed", now: Date): Promise<void> {
  try {
    await db
      .prepare(
        "INSERT INTO magic_link_events (day, event, count) VALUES (?, ?, 1) ON CONFLICT(day, event) DO UPDATE SET count = count + 1",
      )
      .bind(now.toISOString().slice(0, 10), event)
      .run();
  } catch (err) {
    console.error(`event=magic_link_counter_failed error=${JSON.stringify(String(err))}`);
  }
}

// --- weekly ops digest ---------------------------------------------------------

export interface DigestStats {
  usersTotal: number;
  usersNew7d: number;
  vaultsTotal: number;
  vaultsNew7d: number;
  magicSent7d: number;
  magicFailed7d: number;
}

export async function collectDigestStats(db: D1Database, now: Date): Promise<DigestStats> {
  // ISO-8601 strings sort lexicographically (schema convention), so string >=
  // is the correct time comparison for created_at; day-granular for counters.
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const sinceDay = since.slice(0, 10);

  const count = async (sql: string, ...binds: string[]): Promise<number> => {
    const row = await db.prepare(sql).bind(...binds).first<{ n: number }>();
    return row?.n ?? 0;
  };

  const [usersTotal, usersNew7d, vaultsTotal, vaultsNew7d, magicSent7d, magicFailed7d] = await Promise.all([
    count("SELECT COUNT(*) AS n FROM users"),
    count("SELECT COUNT(*) AS n FROM users WHERE created_at >= ?", since),
    count("SELECT COUNT(*) AS n FROM vaults"),
    count("SELECT COUNT(*) AS n FROM vaults WHERE created_at >= ?", since),
    count("SELECT COALESCE(SUM(count), 0) AS n FROM magic_link_events WHERE event = 'sent' AND day >= ?", sinceDay),
    count("SELECT COALESCE(SUM(count), 0) AS n FROM magic_link_events WHERE event = 'failed' AND day >= ?", sinceDay),
  ]);
  return { usersTotal, usersNew7d, vaultsTotal, vaultsNew7d, magicSent7d, magicFailed7d };
}

export function renderDigest(stats: DigestStats, envName: string, now: Date): { subject: string; text: string } {
  const day = now.toISOString().slice(0, 10);
  return {
    subject: `[parachute-cloud ${envName}] weekly ops digest — ${day}`,
    text: [
      `Parachute Cloud weekly ops digest (${envName}) — ${day}`,
      "",
      `  Users:        ${stats.usersTotal} total (+${stats.usersNew7d} in 7d)`,
      `  Vaults:       ${stats.vaultsTotal} total (+${stats.vaultsNew7d} in 7d)`,
      `  Magic links:  ${stats.magicSent7d} sent, ${stats.magicFailed7d} failed (7d)`,
      "",
      "Counts only — no PII. Source: identity D1 (users, vaults, magic_link_events).",
    ].join("\n"),
  };
}

export async function sendWeeklyDigest(env: Env, sender: EmailSender, deps: OpsDeps = {}): Promise<DigestStats> {
  const now = deps.now?.() ?? new Date();
  const stats = await collectDigestStats(env.DB, now);
  if (operatorRecipients(env).length === 0) {
    console.error("event=ops_digest_skipped reason=no_operator_alert_email");
    return stats;
  }
  const { subject, text } = renderDigest(stats, env.ENVIRONMENT ?? "unknown", now);
  // Email only (every recipient) — the webhook carries alerts + the daily line.
  const sent = await notifyOperators(env, sender, {
    subject,
    text,
    key: "digest",
    severity: "info",
    now,
    webhook: false,
  });
  if (sent.delivered) {
    console.log(`event=ops_digest_sent users=${stats.usersTotal} vaults=${stats.vaultsTotal} emailed=${sent.emailed}`);
  } else console.error(`event=ops_digest_send_failed sender=${sender.kind} email_failed=${sent.emailFailed}`);
  return stats;
}
