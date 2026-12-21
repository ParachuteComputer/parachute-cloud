/**
 * Push devices and mutes in D1 (T-668 3.1, migration 0041). The same rows and rules as a box's hub (parachute-core
 * packages/hub/src/push-store.ts), written for D1: no interactive transactions, so each multi-step write is one
 * `db.batch` (D1's atomic unit) of statements that check their own conditions.
 *
 *   push_devices  one push subscription of one person's device; an endpoint never moves between people
 *   push_mutes    a person's "don't push from this vault" (source '') or "from this source in this vault"
 *
 * The VAPID signing keys are not here: they are a secret of this worker (`PUSH_VAPID_KEYS`, push-send.ts pushConfig), so a D1
 * export never carries them.
 */
import { b64u } from "@openparachute/push";

export const PUSH_DEVICE_TTL_MS = 60 * 24 * 60 * 60 * 1000;
export const MAX_PUSH_DEVICES_PER_USER = 16;

export const PUSH_PLATFORMS = ["web", "android", "ios", "macos", "linux", "windows"] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];
export const PUSH_DETAILS = ["none", "sender", "preview"] as const;
export type PushDetail = (typeof PUSH_DETAILS)[number];

export interface PushDevice {
  id: string;
  user_id: string;
  platform: PushPlatform;
  label: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  key_id: string;
  visible_only: number;
  detail: PushDetail;
  client_id: string;
  created_at: number;
  renewed_at: number;
  expires_at: number;
  last_ok_at: number | null;
  fail_count: number;
  quiet_until: number | null;
}

/** What a device list shows its owner: never the endpoint or the subscription's keys. */
export function publicDevice(d: PushDevice) {
  return {
    id: d.id,
    platform: d.platform,
    label: d.label,
    detail: d.detail,
    visible_only: d.visible_only === 1,
    key_id: d.key_id,
    created_at: d.created_at,
    renewed_at: d.renewed_at,
    expires_at: d.expires_at,
    last_ok_at: d.last_ok_at,
    fail_count: d.fail_count,
    quiet_until: d.quiet_until,
  };
}

export async function getDevice(db: D1Database, id: string): Promise<PushDevice | null> {
  return (await db.prepare("SELECT * FROM push_devices WHERE id = ?").bind(id).first<PushDevice>()) ?? null;
}

/** A person's devices that haven't expired. */
export async function listDevices(db: D1Database, userId: string, now = Date.now()): Promise<PushDevice[]> {
  const r = await db
    .prepare("SELECT * FROM push_devices WHERE user_id = ? AND expires_at > ? ORDER BY created_at, id")
    .bind(userId, now)
    .all<PushDevice>();
  return r.results ?? [];
}

export interface DeviceInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  key_id: string;
  platform: PushPlatform;
  label: string;
  visible_only: boolean;
  detail: PushDetail;
  client_id: string;
}

export type RegisterResult =
  | { ok: true; created: boolean; id: string; expires_at: number }
  | { ok: false; code: "endpoint_in_use" | "push_device_limit" | "credential_ended" };

/**
 * What the caller's credential was checked against (push-routes.ts pushCaller), checked again inside the write
 * (T-668 D-2): its `iat`, and whether the account was verified then. A sign out everywhere or an account claim that
 * commits between the check and the write would otherwise be followed by the old credential's device.
 */
export interface CredentialGuard {
  issuedAt: number;
  emailVerified: number;
}
/** SQL true while `guard`'s credential still stands; bind `guardArgs`. */
const LIVE = "EXISTS (SELECT 1 FROM users WHERE id = ? AND COALESCE(signed_out_at, -1) < ? AND email_verified = ?)";
const guardArgs = (userId: string, g: CredentialGuard) => [userId, g.issuedAt, g.emailVerified];

/**
 * Register or renew a device, in one atomic batch. An endpoint already this person's is renewed in place (keys,
 * label, detail and key id updated; the failure count and quiet time cleared). An endpoint another person holds is
 * refused: the upsert's own WHERE leaves their row untouched. A 17th live device is refused: the insert's SELECT
 * counts inside the same statement, so two registrations at once can't both pass the count. An expired row holds
 * nothing: whoever had it, the endpoint is free.
 */
export async function registerDevice(
  db: D1Database,
  userId: string,
  d: DeviceInput,
  guard: CredentialGuard,
  now = Date.now(),
): Promise<RegisterResult> {
  const expires = now + PUSH_DEVICE_TTL_MS;
  const id = b64u.encode(crypto.getRandomValues(new Uint8Array(16))); // 22 characters
  const vis = d.visible_only ? 1 : 0;
  const [, , , after, still] = await db.batch([
    db.prepare("DELETE FROM push_devices WHERE endpoint = ? AND expires_at <= ?").bind(d.endpoint, now),
    db.prepare("DELETE FROM push_devices WHERE user_id = ? AND expires_at <= ?").bind(userId, now),
    db
      .prepare(
        `INSERT INTO push_devices (id, user_id, platform, label, endpoint, p256dh, auth, key_id, visible_only, detail, client_id,
           created_at, renewed_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE ((SELECT COUNT(*) FROM push_devices WHERE user_id = ?) < ?
             OR EXISTS (SELECT 1 FROM push_devices WHERE endpoint = ? AND user_id = ?))
            AND ${LIVE}
         ON CONFLICT(endpoint) DO UPDATE SET
           p256dh = excluded.p256dh, auth = excluded.auth, key_id = excluded.key_id, platform = excluded.platform,
           label = excluded.label, visible_only = excluded.visible_only, detail = excluded.detail,
           client_id = excluded.client_id, renewed_at = excluded.renewed_at, expires_at = excluded.expires_at,
           fail_count = 0, quiet_until = NULL
         WHERE push_devices.user_id = excluded.user_id`,
      )
      .bind(
        id, userId, d.platform, d.label, d.endpoint, d.p256dh, d.auth, d.key_id, vis, d.detail, d.client_id, now, now, expires,
        userId, MAX_PUSH_DEVICES_PER_USER, d.endpoint, userId, ...guardArgs(userId, guard),
      ),
    db.prepare("SELECT id, user_id, expires_at FROM push_devices WHERE endpoint = ?").bind(d.endpoint),
    db.prepare(`SELECT ${LIVE} AS ok`).bind(...guardArgs(userId, guard)),
  ]);
  if (!(still?.results?.[0] as { ok: number } | undefined)?.ok) return { ok: false, code: "credential_ended" };
  const row = (after?.results?.[0] ?? null) as { id: string; user_id: string; expires_at: number } | null;
  if (!row) return { ok: false, code: "push_device_limit" };
  if (row.user_id !== userId) return { ok: false, code: "endpoint_in_use" };
  return { ok: true, created: row.id === id, id: row.id, expires_at: row.expires_at };
}

/** Devices past their expiry go (a 2xx keeps a working one alive; one that stopped working simply runs out). */
export async function purgeExpiredDevices(db: D1Database, now = Date.now()): Promise<number> {
  return (await db.prepare("DELETE FROM push_devices WHERE expires_at <= ?").bind(now).run()).meta.changes ?? 0;
}

export async function deleteDevice(db: D1Database, userId: string, id: string): Promise<boolean> {
  return ((await db.prepare("DELETE FROM push_devices WHERE id = ? AND user_id = ?").bind(id, userId).run()).meta.changes ?? 0) > 0;
}

/** Every device of a person (sign-out of all devices, an account's delete request). */
export async function deleteDevicesForUser(db: D1Database, userId: string): Promise<number> {
  return (await db.prepare("DELETE FROM push_devices WHERE user_id = ?").bind(userId).run()).meta.changes ?? 0;
}

/** The same delete, unexecuted, for a caller that puts it in one D1 batch (console-portal.ts sign out everywhere). */
export function prepareDeleteDevicesForUser(db: D1Database, userId: string): D1PreparedStatement {
  return db.prepare("DELETE FROM push_devices WHERE user_id = ?").bind(userId);
}

/** After a 2xx: the device works. Its life runs at least 60 days on from now. */
export async function markDeviceOk(db: D1Database, id: string, now = Date.now()): Promise<void> {
  await db
    .prepare("UPDATE push_devices SET last_ok_at = ?, expires_at = MAX(expires_at, ?), fail_count = 0, quiet_until = NULL WHERE id = ?")
    .bind(now, now + PUSH_DEVICE_TTL_MS, id)
    .run();
}

/**
 * Backoff on failures in a row (T-668 D-3): after its Nth failure in a row, when that failure may pass (a 5xx, a
 * timeout, a 429), a device is passed over for
 * `FAIL_BACKOFF_BASE_MS × 2^(N-1)`, at most {@link FAIL_BACKOFF_MAX_MS}, so a push service that keeps failing isn't
 * hit on every event (a 2xx clears it, markDeviceOk). An event it misses meanwhile goes back to the vault's outbox
 * (`retry`) when no other device took it. A refusal waiting won't fix only counts (markDeviceFailed): a quiet device
 * makes the vault retry, and retrying for a device that can never take the push only repeats it.
 */
export const FAIL_BACKOFF_BASE_MS = 30_000;
export const FAIL_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
/** The backoff from the count BEFORE this failure (SQLite reads the old row in SET); the shift is held at 2^20. */
const BACKOFF_SQL = `MIN(${FAIL_BACKOFF_MAX_MS}, ${FAIL_BACKOFF_BASE_MS} * (1 << MIN(fail_count, 20)))`;

/** After a refusal that waiting won't fix (a retired key, a refused endpoint, a 4xx): one more failure in a row. */
export async function markDeviceFailed(db: D1Database, id: string): Promise<void> {
  await db.prepare("UPDATE push_devices SET fail_count = fail_count + 1 WHERE id = ?").bind(id).run();
}

/** After a failure that may pass (a 5xx, no answer): one more in a row, and the device waits its backoff. */
export async function backOffDevice(db: D1Database, id: string, now = Date.now()): Promise<void> {
  await db.prepare(`UPDATE push_devices SET quiet_until = ? + ${BACKOFF_SQL}, fail_count = fail_count + 1 WHERE id = ?`).bind(now, id).run();
}

/** After a 429: skip the device until then, or for its backoff if that is longer. */
export async function quietDevice(db: D1Database, id: string, until: number, now = Date.now()): Promise<void> {
  await db.prepare(`UPDATE push_devices SET quiet_until = MAX(?, ? + ${BACKOFF_SQL}), fail_count = fail_count + 1 WHERE id = ?`).bind(until, now, id).run();
}

/** After a 404 or 410: the push service forgot it, so do we. */
export async function removeDevice(db: D1Database, id: string): Promise<void> {
  await db.prepare("DELETE FROM push_devices WHERE id = ?").bind(id).run();
}

// --- mutes --------------------------------------------------------------------------------------------------------

/** Mute, unless the credential ended since it was checked (false: nothing written). */
export async function setMute(db: D1Database, userId: string, vaultId: string, source: string, guard: CredentialGuard, now = Date.now()): Promise<boolean> {
  const [, still] = await db.batch([
    db
      .prepare(`INSERT OR IGNORE INTO push_mutes (user_id, vault_id, source, created_at) SELECT ?, ?, ?, ? WHERE ${LIVE}`)
      .bind(userId, vaultId, source, now, ...guardArgs(userId, guard)),
    db.prepare(`SELECT ${LIVE} AS ok`).bind(...guardArgs(userId, guard)),
  ]);
  return Boolean((still?.results?.[0] as { ok: number } | undefined)?.ok);
}

export async function clearMute(db: D1Database, userId: string, vaultId: string, source: string): Promise<boolean> {
  return ((await db.prepare("DELETE FROM push_mutes WHERE user_id = ? AND vault_id = ? AND source = ?").bind(userId, vaultId, source).run()).meta.changes ?? 0) > 0;
}

/** A person's mutes, with each vault's name as they know it (a vault since deleted drops out of the list). */
export async function listMutes(db: D1Database, userId: string): Promise<{ vault: string; source: string; created_at: number }[]> {
  const r = await db
    .prepare(
      `SELECT v.name AS vault, m.source AS source, m.created_at AS created_at
         FROM push_mutes m JOIN vaults v ON v.vault_id = m.vault_id
        WHERE m.user_id = ? AND v.deleted_at IS NULL ORDER BY v.name, m.source`,
    )
    .bind(userId)
    .all<{ vault: string; source: string; created_at: number }>();
  return r.results ?? [];
}

/** Whether `userId` muted the whole vault, or this source in it (any of the names a mute may hold for it). */
export async function isMuted(db: D1Database, userId: string, vaultId: string, sources: string[]): Promise<boolean> {
  const names = sources.filter((s) => s.length > 0);
  const any = names.length ? ` OR source IN (${names.map(() => "?").join(", ")})` : "";
  return !!(await db
    .prepare(`SELECT 1 FROM push_mutes WHERE user_id = ? AND vault_id = ? AND (source = ''${any})`)
    .bind(userId, vaultId, ...names)
    .first());
}
