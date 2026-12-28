/**
 * The daily ops line (T-318 ops): ONE readable line per UTC day, so the
 * operator (or an operator agent) can see at a glance whether the cloud is
 * used and healthy without opening a dashboard:
 *
 *   parachute-cloud 2026-10-27 · users 42 (+3) · active vaults 17 · notes changed 210 ·
 *   storage 1.2 GB · voice 34 min this month · sign-ins 25 · deletions pending 1 ·
 *   stale backups 0 · alerts 0 · 5xx 0 · health ok 144/144
 *
 * Runs once a day, chained after the 03:30 UTC usage rollup (ops.ts, the
 * USAGE_CRON branch — no new cron pattern), for the UTC day that just ended.
 * The line is stored in D1 (`ops_daily`), logged as `event=ops_daily`, sent to
 * every operator recipient + the optional webhook, shown on /admin, and served
 * as JSON on /admin/daily.json (operator session) and /ops/daily (bearer).
 *
 * WHERE EACH NUMBER COMES FROM (only data that is really recorded):
 *   - users (+new)          — `users`: live accounts created before the day's
 *                             end; +N = those created during the day. Both
 *                             exclude accounts pending deletion (they show
 *                             under "deletions pending").
 *   - active vaults, notes  — the usage rollup row written at 03:30 on the
 *     changed                 FOLLOWING day: each vault DO reports
 *                             `notes_changed_24h` (notes whose last write fell
 *                             in the 24 h before the read). "active" = vaults
 *                             with at least one. `n/a` when no vault reported it.
 *   - storage               — the same rollup rows: Σ db_bytes + r2_bytes.
 *                             "(as of D)" when that rollup is older than the
 *                             one that should close the day; "(N/M vaults)"
 *                             when it read fewer vaults than exist.
 *   - voice                 — Σ transcribe_minutes, which the DO meters per
 *                             UTC MONTH (hence "this month"), from the newest
 *                             rollup inside the day's own month — on the last
 *                             day of a month that is the rollup at 03:30 that
 *                             morning, because the next one has already reset.
 *   - sign-ins              — `ops_counters.sign_in` (sessions started).
 *   - sign-in mail          — `magic_link_events` for the day: sign-in mails
 *                             sent, and those that failed after the retry
 *                             (T-476: a failed send shows here, the next
 *                             morning, not only in Monday's digest; the
 *                             health counters' `mail:sign-in` has it live).
 *   - deletions pending     — accounts inside their 24 h undo window right now.
 *   - stale backups         — vaults of live accounts whose newest snapshot
 *                             (`vault_snapshots`, or the vault's creation if
 *                             none) is older than its plan's cadence allows,
 *                             as of the run (snapshots.ts countStaleSnapshots).
 *                             Should be 0; T-318 found one vault failing
 *                             nightly for two months with nothing showing it.
 *   - alerts                — `ops_counters.alert` (alerts actually delivered).
 *   - 5xx                   — `ops_counters.http_5xx` (identity responses ≥ 500).
 *   - health ok N/144       — `ops_counters.health_ok`: 10-minute health runs
 *                             with no failure, out of the 144 a day should have.
 *                             A missing run (the worker or its cron was down)
 *                             shows as a shortfall too.
 *
 * NO PERSONAL DATA: counts only — no email, no vault name, no IP.
 */
import type { BillingMode } from "./billing-config.ts";
import type { EmailSender } from "./email.ts";
import type { Env } from "./env.ts";
import { type NotifyResult, notifyOperators, raiseOpsAlert } from "./ops-alerts.ts";
import { loadHealthData, pruneHealthCounters } from "./health-counters.ts";
import { buildHealthReport, type HealthReport } from "./health-report.ts";
import { pruneOpsCounters, sumOpsCounter } from "./ops-counters.ts";
import { sha256Hex, timingSafeEqualString } from "./crypto.ts";
import { billingModeOf, depsForEnv, type OAuthDeps } from "./oauth-shared.ts";
import { countStaleSnapshots, runSnapshotSweep, type SnapshotSweepSummary, staleSnapshotVaults } from "./snapshots.ts";

/** 24 h / 10 min — the health runs a full day should contain. */
export const HEALTH_RUNS_PER_DAY = 144;

/** Default and maximum number of days the JSON reads return. */
export const DAILY_DEFAULT_DAYS = 14;
export const DAILY_MAX_DAYS = 90;

export interface DailyStats {
  /** The UTC day described, "YYYY-MM-DD". */
  day: string;
  environment: string;
  users: number;
  usersNew: number;
  /** null = no vault reported notes_changed_24h in the rollup. */
  activeVaults: number | null;
  notesChanged: number | null;
  /** null = no usage rollup rows at all yet. */
  storageBytes: number | null;
  voiceMinutesThisMonth: number | null;
  /** The rollup day the vault figures come from (normally day + 1). */
  usageDay: string | null;
  /** Vaults with a row in that rollup, and vaults of live accounts now. */
  usageVaults: number;
  vaultsTotal: number;
  signIns: number;
  /** Sign-in mails sent and failed (after the retry) that day. Absent on lines stored before T-476. */
  signInMailSent?: number;
  signInMailFailed?: number;
  deletionsPending: number;
  /** Vaults whose newest backup is overdue at the time of the run. */
  staleSnapshots: number;
  alerts: number;
  errors5xx: number;
  healthOk: number;
  healthRuns: number;
  /**
   * Things that got worse for users (T-411, health-report.ts): findings for
   * the day against the day before, and since the last deploy. Absent on
   * lines stored before the health report existed.
   */
  healthWorse?: number;
}

/** The UTC day before `now`, "YYYY-MM-DD". */
export function previousUtcDay(now: Date): string {
  return new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

export async function collectDailyStats(
  db: D1Database,
  day: string,
  environment: string,
  opts: { now?: Date; billingMode?: BillingMode } = {},
): Promise<DailyStats> {
  const end = nextDay(day);
  const count = async (sql: string, ...binds: string[]): Promise<number> => {
    const row = await db.prepare(sql).bind(...binds).first<{ n: number }>();
    return row?.n ?? 0;
  };

  const [users, usersNew, deletionsPending, signIns, alerts, errors5xx, healthOk, healthFail, mailSent, mailFailed] = await Promise.all([
    count("SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND created_at < ?", end),
    count("SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL AND created_at >= ? AND created_at < ?", day, end),
    count("SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NOT NULL"),
    sumOpsCounter(db, "sign_in", day, end),
    sumOpsCounter(db, "alert", day, end),
    sumOpsCounter(db, "http_5xx", day, end),
    sumOpsCounter(db, "health_ok", day, end),
    sumOpsCounter(db, "health_fail", day, end),
    count("SELECT COALESCE(SUM(count), 0) AS n FROM magic_link_events WHERE day = ? AND event = 'sent'", day),
    count("SELECT COALESCE(SUM(count), 0) AS n FROM magic_link_events WHERE day = ? AND event = 'failed'", day),
  ]);

  // The vault figures: the newest rollup at or before the 03:30 run that
  // closes `day` (normally exactly `end`; older only if that rollup failed).
  const usageDayRow = await db
    .prepare("SELECT MAX(day) AS d FROM vault_usage WHERE day <= ?")
    .bind(end)
    .first<{ d: string | null }>();
  const usageDay = usageDayRow?.d ?? null;
  let storageBytes: number | null = null;
  let voiceMinutesThisMonth: number | null = null;
  let notesChanged: number | null = null;
  let activeVaults: number | null = null;
  let usageVaults = 0;
  const vaultsTotal = await count(
    "SELECT COUNT(*) AS n FROM vaults v JOIN users u ON u.id = v.owner_user_id WHERE u.deleted_at IS NULL",
  );
  if (usageDay) {
    const agg = await db
      .prepare(
        `SELECT COUNT(*) AS rows_n,
                COALESCE(SUM(db_bytes + r2_bytes), 0) AS bytes,
                COUNT(notes_changed_24h) AS reported,
                COALESCE(SUM(notes_changed_24h), 0) AS notes,
                COALESCE(SUM(CASE WHEN notes_changed_24h > 0 THEN 1 ELSE 0 END), 0) AS active
         FROM vault_usage WHERE day = ?`,
      )
      .bind(usageDay)
      .first<{ rows_n: number; bytes: number; reported: number; notes: number; active: number }>();
    usageVaults = agg?.rows_n ?? 0;
    storageBytes = agg?.bytes ?? 0;
    if ((agg?.reported ?? 0) > 0) {
      notesChanged = agg!.notes;
      activeVaults = agg!.active;
    }
  }
  // Voice is a per-MONTH meter that resets lazily at the month boundary, so
  // read it from the newest rollup still inside the day's own month.
  const voiceDayRow = await db
    .prepare("SELECT MAX(day) AS d FROM vault_usage WHERE day <= ? AND substr(day, 1, 7) = ?")
    .bind(end, day.slice(0, 7))
    .first<{ d: string | null }>();
  if (voiceDayRow?.d) {
    const v = await db
      .prepare("SELECT COALESCE(SUM(transcribe_minutes), 0) AS m FROM vault_usage WHERE day = ?")
      .bind(voiceDayRow.d)
      .first<{ m: number }>();
    voiceMinutesThisMonth = Math.round(v?.m ?? 0);
  }

  const { stale: staleSnapshots } = await countStaleSnapshots(db, opts.now ?? new Date(), opts.billingMode ?? "open_beta");

  return {
    day,
    environment,
    users,
    usersNew,
    activeVaults,
    notesChanged,
    storageBytes,
    voiceMinutesThisMonth,
    usageDay,
    usageVaults,
    vaultsTotal,
    signIns,
    signInMailSent: mailSent,
    signInMailFailed: mailFailed,
    deletionsPending,
    staleSnapshots,
    alerts,
    errors5xx,
    healthOk,
    healthRuns: healthOk + healthFail,
  };
}

/** Decimal units, one decimal place above bytes: 1234567 → "1.2 MB". */
export function formatBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let v = n;
  let i = -1;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

export function renderDailyLine(s: DailyStats): string {
  const na = (v: number | null) => (v === null ? "n/a" : String(v));
  const head = s.environment === "production" ? `parachute-cloud ${s.day}` : `parachute-cloud ${s.environment} ${s.day}`;
  const notes: string[] = [];
  if (s.usageDay && s.usageDay !== nextDay(s.day)) notes.push(`as of ${s.usageDay}`);
  if (s.storageBytes !== null && s.usageVaults < s.vaultsTotal) notes.push(`${s.usageVaults}/${s.vaultsTotal} vaults`);
  const storage =
    s.storageBytes === null ? "n/a" : `${formatBytes(s.storageBytes)}${notes.length ? ` (${notes.join(", ")})` : ""}`;
  return [
    head,
    `users ${s.users} (+${s.usersNew})`,
    `active vaults ${na(s.activeVaults)}`,
    `notes changed ${na(s.notesChanged)}`,
    `storage ${storage}`,
    `voice ${s.voiceMinutesThisMonth === null ? "n/a" : `${s.voiceMinutesThisMonth} min`} this month`,
    `sign-ins ${s.signIns}`,
    ...(s.signInMailSent === undefined ? [] : [`sign-in mail ${s.signInMailSent} sent, ${s.signInMailFailed ?? 0} failed`]),
    `deletions pending ${s.deletionsPending}`,
    `stale backups ${s.staleSnapshots}`,
    `alerts ${s.alerts}`,
    `5xx ${s.errors5xx}`,
    `health ok ${s.healthOk}/${HEALTH_RUNS_PER_DAY}`,
    ...(s.healthWorse === undefined ? [] : [`worse ${s.healthWorse}`]),
  ].join(" · ");
}

export interface DailyRunResult {
  day: string;
  line: string;
  stats: DailyStats;
  notified: NotifyResult;
}

/**
 * Compute, store, log and send the line for `day` (default: the UTC day
 * before `now`). Re-running a day replaces its row (and sends again).
 */
export async function runDailyLine(
  env: Env,
  sender: EmailSender | undefined,
  opts: { now?: Date; day?: string; fetchFn?: typeof fetch } = {},
): Promise<DailyRunResult> {
  const now = opts.now ?? new Date();
  const day = opts.day ?? previousUtcDay(now);
  const environment = env.ENVIRONMENT ?? "unknown";
  const stats = await collectDailyStats(env.DB, day, environment, { now, billingMode: billingModeOf(depsForEnv(env)) });
  // The health report (T-411) for the same day. Its own failure domain: a
  // broken report leaves the rest of the line intact (and says so).
  let health: HealthReport | null = null;
  try {
    health = await reportForDay(env.DB, day, environment);
    stats.healthWorse = health.worse.length;
  } catch (err) {
    console.error(`event=health_report_failed error=${err instanceof Error ? err.name : "error"}`);
  }
  const line = renderDailyLine(stats);

  await env.DB.prepare(
    `INSERT INTO ops_daily (day, line, json, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(day) DO UPDATE SET line = excluded.line, json = excluded.json, created_at = excluded.created_at`,
  )
    .bind(day, line, JSON.stringify(stats), now.toISOString())
    .run();
  console.log(`event=ops_daily day=${day} line=${JSON.stringify(line)}`);

  const notified = await notifyOperators(env, sender, {
    subject: `[parachute-cloud ${environment}] daily — ${day}`,
    text: [
      line,
      "",
      ...(health ? [health.text, ""] : ["health report: unavailable (see event=health_report_failed)", ""]),
      "Counts only — no personal data. The last 14 days are at the top of /admin;",
      "machine-readable at /admin/daily.json (operator session) and /ops/daily (bearer);",
      "the health report at /ops/health (bearer).",
    ].join("\n"),
    key: `daily:${day}`,
    severity: "info",
    now,
    webhook: true,
    webhookText: line,
    fetchFn: opts.fetchFn,
  });

  if (health && health.worse.length > 0) {
    // Something got worse for a real user: an alert of its own, not only a
    // number in the info line. raiseOpsAlert dedupes per key and never throws.
    await raiseOpsAlert(env, sender, {
      key: `health:worse:${day}`,
      subject: `${health.worse.length} thing${health.worse.length === 1 ? "" : "s"} got worse for users (${day})`,
      text: health.text,
      now,
      fetchFn: opts.fetchFn,
    });
  }

  await pruneOpsCounters(env.DB, now);
  await pruneHealthCounters(env.DB, now);
  return { day, line, stats, notified };
}

export interface DailyEntry {
  day: string;
  line: string;
  data: DailyStats | null;
  createdAt: string;
}

/** The newest `limit` stored lines, newest first. */
export async function listDailyLines(db: D1Database, limit = DAILY_DEFAULT_DAYS): Promise<DailyEntry[]> {
  const res = await db
    .prepare("SELECT day, line, json, created_at FROM ops_daily ORDER BY day DESC LIMIT ?")
    .bind(limit)
    .all<{ day: string; line: string; json: string; created_at: string }>();
  return (res.results ?? []).map((r) => {
    let data: DailyStats | null = null;
    try {
      data = JSON.parse(r.json) as DailyStats;
    } catch {
      data = null;
    }
    return { day: r.day, line: r.line, data, createdAt: r.created_at };
  });
}

/** `?days=` → [1, DAILY_MAX_DAYS], default DAILY_DEFAULT_DAYS. */
export function daysParam(req: Request): number {
  const raw = Number.parseInt(new URL(req.url).searchParams.get("days") ?? "", 10);
  if (!Number.isFinite(raw) || raw < 1) return DAILY_DEFAULT_DAYS;
  return Math.min(raw, DAILY_MAX_DAYS);
}

/** The JSON body both read endpoints answer with. */
export async function dailyJsonResponse(db: D1Database, req: Request): Promise<Response> {
  const days = await listDailyLines(db, daysParam(req));
  return Response.json({ days }, { headers: { "cache-control": "no-store" } });
}

/**
 * GET /ops/daily — the daily lines for an operator AGENT (no browser session),
 * authed by `Authorization: Bearer <OPS_READ_TOKEN>`. Returns null when the
 * secret is unset (the router answers its plain 404 — the endpoint does not
 * exist on that deploy). Wrong/missing bearer → 401. The compare is over
 * SHA-256 digests, constant-time, so neither length nor prefix leaks.
 */
export async function handleOpsDailyGet(env: Env, req: Request): Promise<Response | null> {
  const refused = await opsBearerRefusal(env.OPS_READ_TOKEN, req);
  if (refused !== undefined) return refused;
  return dailyJsonResponse(env.DB, req);
}

/** The shared bearer gate of the /ops endpoints: null = the secret is unset
 *  (the router 404s), a 401 Response = wrong/missing bearer, undefined = ok.
 *  SHA-256 digests compared in constant time, so neither length nor prefix
 *  leaks. */
export async function opsBearerRefusal(secretRaw: string | undefined, req: Request): Promise<Response | null | undefined> {
  const secret = secretRaw?.trim();
  if (!secret) return null;
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  const presented = m?.[1]?.trim() ?? "";
  const ok = presented !== "" && timingSafeEqualString(await sha256Hex(presented), await sha256Hex(secret));
  if (ok) return undefined;
  return Response.json(
    { error: "unauthorized" },
    { status: 401, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" } },
  );
}

/**
 * POST /ops/snapshot-run — take a backup NOW of every vault whose backup is
 * stale (the daily line's "stale backups" set), for an operator agent after a
 * fix, instead of waiting for the 04:00 sweep. Bearer `OPS_RUN_TOKEN` (its own
 * secret: this one writes, /ops/daily only reads); unset → null (404).
 *
 * Takes an optional `{vault}` (snapshot that one now) and returns no name — counts only: stale before, the run's
 * summary, stale after. It can only do what the nightly sweep does, to the
 * vaults the sweep already failed; the GFS ranks + retention bound the work.
 */
export async function handleOpsSnapshotRunPost(
  env: Env,
  req: Request,
  deps: OAuthDeps,
  sender: EmailSender | undefined,
): Promise<Response | null> {
  const refused = await opsBearerRefusal(env.OPS_RUN_TOKEN, req);
  if (refused !== undefined) return refused;
  if (req.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
  const mode = billingModeOf(deps);
  const before = await staleSnapshotVaults(env.DB, deps.now?.() ?? new Date(), mode);
  // `{vault: "<name>"}` (T-430): snapshot that one vault now, stale or not (before a risky change; the personal
  // door's smoke). Its owner's plan policy still decides what is kept. Without it: only the stale vaults, as before.
  let only: string | null = null;
  try {
    const body = (await req.clone().json()) as { vault?: unknown } | null;
    if (body && typeof body.vault === "string" && body.vault.trim()) only = body.vault.trim().toLowerCase();
  } catch {
    // no body, or not JSON: the stale run
  }
  let run: SnapshotSweepSummary | null = null;
  if (only) {
    run = await runSnapshotSweep(env, deps, { onlyVaults: [only], sender });
    // The sweep's own reading of "a live vault of a live owner": none matched, so nothing was backed up. Say so.
    if (run.vaults === 0) return Response.json({ error: "no such vault", error_type: "not_found" }, { status: 404, headers: { "cache-control": "no-store" } });
  }
  else if (before.names.length > 0) run = await runSnapshotSweep(env, deps, { onlyVaults: before.names, sender });
  const after = await countStaleSnapshots(env.DB, deps.now?.() ?? new Date(), mode);
  console.log(`event=ops_snapshot_run stale_before=${before.names.length} stale_after=${after.stale}`);
  return Response.json(
    { stale_before: before.names.length, run, stale_after: after.stale, vaults: after.vaults },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * The health report for `day` (T-411): that day against the day before, and
 * the live version against the one before it over the last week (aggregated
 * in SQL, health-counters.ts loadHealthData).
 */
export async function reportForDay(db: D1Database, day: string, environment: string): Promise<HealthReport> {
  return buildHealthReport(await loadHealthData(db, day), { day, environment });
}

/**
 * GET /ops/health[?day=YYYY-MM-DD] — the health report for an operator agent:
 * bearer OPS_READ_TOKEN (the same read secret as /ops/daily). Default day:
 * yesterday (UTC). JSON with the findings and the plain text. Counts and
 * hashes only. Unset secret → null (404).
 */
export async function handleOpsHealthGet(env: Env, req: Request): Promise<Response | null> {
  const refused = await opsBearerRefusal(env.OPS_READ_TOKEN, req);
  if (refused !== undefined) return refused;
  return healthReportResponse(env, req);
}

/** The shared body of GET /ops/health and the staging hook. */
export async function healthReportResponse(env: Env, req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams.get("day");
  if (q !== null && !/^\d{4}-\d{2}-\d{2}$/.test(q)) return Response.json({ error: "day must be YYYY-MM-DD" }, { status: 400 });
  const day = q ?? previousUtcDay(new Date());
  const report = await reportForDay(env.DB, day, env.ENVIRONMENT ?? "unknown");
  return Response.json(report, { headers: { "cache-control": "no-store" } });
}
