/**
 * Cloud as a push sender (T-668 3.1): what a vault's outbox hands over, sealed and sent to a person's devices.
 *
 * A vault DO's alarm drains its outbox (`push:due:<next>:<written>:<n>` in the DO's key-value storage, vault push-outbox.ts) and
 * calls the `Push` entrypoint (push-entrypoint.ts) over a service binding with the events whose time has come, the
 * record's words read at send time. For each event this module:
 *
 *   1. checks, now, that the person still reaches the vault (its owner, or a member in force), that the vault and
 *      the person's account are live, and, for a notice, that they didn't mute the vault or this source (a read
 *      carries no words and only clears a notice already shown, so a mute made since never holds it back); a `low`
 *      notice is inbox only and makes no push;
 *   2. for each of their devices, skips a quiet one (a push service said 429) and, for a `read`, a visible-only one
 *      (a browser must show every push it gets);
 *   3. shapes the payload with `@openparachute/push` (the app's own package, vendored in packages/push): the v2
 *      envelope with only what the device's `detail` allows, or the browser's declarative Web Push JSON for a
 *      visible-only device; seals it to exactly 1,638 bytes; signs it with VAPID; checks the endpoint again; POSTs it,
 *      never following a redirect;
 *   4. records the answer: 2xx keeps the device 60 more days, 404/410 deletes it, 429 makes it quiet until the
 *      Retry-After (15 minutes without one, at least a minute, a day at most), anything else counts a failure, and
 *      each failure in a row passes the device over twice as long (30 s, 1 min, 2 min … 6 hours; push-store.ts).
 *
 * Bounds (T-668 D-3): each push service gets {@link PUSH_TIMEOUT_MS} to answer, a person's devices are sent to
 * {@link PUSH_SEND_CONCURRENCY} at a time, and a batch's events go one after another, in the order the vault's
 * outbox handed them over (its due order), so a `read` never overtakes the notice it clears.
 *
 * Nothing here logs a notification's words, an endpoint or a key: only counts and outcome names.
 */
import {
  b64u,
  keysOk,
  onP256,
  postPush,
  seal,
  shape,
  shapeWebPush,
  validateEndpoint,
  vapid,
  type Detail,
  type Envelope,
  type VapidKeys,
} from "@openparachute/push";
import type { Env } from "./env.ts";
import { validateSafeDownloadUrl } from "./safe-fetch.ts";
import {
  isMuted,
  listDevices,
  markDeviceFailed,
  markDeviceOk,
  quietDevice,
  removeDevice,
  type PushDevice,
  type PushPlatform,
} from "./push-store.ts";

/**
 * A 429 without a usable Retry-After quiets the device this long; a Retry-After is honoured between a minute (a
 * service asking for a second back would otherwise be hit again on the next event) and a day.
 */
export const DEFAULT_QUIET_MS = 15 * 60 * 1000;
export const MIN_QUIET_MS = 60 * 1000;
export const MAX_QUIET_MS = 24 * 60 * 60 * 1000;
/** How long one push service gets to answer (T-668 D-3): a hung one holds up the vault's alarm, not just itself. */
export const PUSH_TIMEOUT_MS = 5_000;
/** How many of one person's devices are sent to at once (T-668 D-3). Events themselves go one after another, in order. */
export const PUSH_SEND_CONCURRENCY = 4;
/** The push services browsers subscribe with (a `web` device's endpoint must be on one of them). */
export const BROWSER_PUSH_HOSTS: readonly (string | RegExp)[] = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  /^[a-z0-9-]+\.push\.services\.mozilla\.com$/,
  "web.push.apple.com",
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];
/** Where the Apple relay runs when PUSH_RELAY_ORIGIN doesn't say (plan §4.3). */
export const DEFAULT_RELAY_ORIGIN = "https://push.parachute.computer";

const KEY_ID = /^[A-Za-z0-9_-]{1,16}$/;

export interface PushKey extends VapidKeys {
  keyId: string;
}

export interface PushConfig {
  /** The live VAPID keys, newest first; the first signs new registrations' key answer. At most two. */
  keys: PushKey[];
  /** VAPID `sub`: a mailto: or https: contact. */
  contact: string;
  /** The Apple relay's origin (an `ios`/`macos` device's endpoint must be there). */
  relayOrigin: string;
  /** Hosts that are Parachute's own: never a push endpoint (the relay excepted). */
  ownHosts: string[];
  /** Where a tap on a browser notification opens. */
  navigate: string;
}

/**
 * This worker's push configuration, or null when it doesn't push (no `PUSH_VAPID_KEYS` secret, or one that doesn't
 * read): then `GET /account/push/key` answers 404, which the app reads as "this home doesn't push".
 * `PUSH_VAPID_KEYS` is JSON: `[{"key_id": "k1", "public_key": "<87 base64url>", "private_key": "<43 base64url>"}]`,
 * newest first, at most two.
 */
export function pushConfig(env: Pick<Env, "PUSH_VAPID_KEYS" | "PUSH_CONTACT" | "PUSH_RELAY_ORIGIN" | "ISSUER" | "APP_ORIGIN" | "VAULT_PUBLIC_ORIGIN" | "VAULT_ORIGIN" | "VAULT_BASE_DOMAIN">): PushConfig | null {
  const raw = env.PUSH_VAPID_KEYS?.trim();
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("event=push_config_unreadable reason=json");
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const keys: PushKey[] = [];
  for (const k of list.slice(0, 2)) {
    const o = (k ?? {}) as Record<string, unknown>;
    if (typeof o.key_id !== "string" || !KEY_ID.test(o.key_id)) continue;
    if (typeof o.public_key !== "string" || typeof o.private_key !== "string") continue;
    try {
      if (!onP256(b64u.decode(o.public_key)) || b64u.decode(o.private_key).length !== 32) continue;
    } catch {
      continue;
    }
    keys.push({ keyId: o.key_id, publicKey: o.public_key, privateKey: o.private_key });
  }
  if (keys.length === 0) {
    console.error("event=push_config_unreadable reason=keys");
    return null;
  }
  const contact = env.PUSH_CONTACT?.trim() || "https://parachute.computer";
  const relayOrigin = (env.PUSH_RELAY_ORIGIN?.trim() || DEFAULT_RELAY_ORIGIN).replace(/\/$/, "");
  const hostOf = (u: string | undefined) => {
    try {
      return u ? new URL(u).hostname.toLowerCase() : null;
    } catch {
      return null;
    }
  };
  const ownHosts = [env.ISSUER, env.APP_ORIGIN, env.VAULT_PUBLIC_ORIGIN, env.VAULT_ORIGIN]
    .map(hostOf)
    .filter((h): h is string => !!h);
  if (env.VAULT_BASE_DOMAIN) ownHosts.push(env.VAULT_BASE_DOMAIN.toLowerCase());
  const navigate = (env.VAULT_PUBLIC_ORIGIN ?? env.APP_ORIGIN ?? env.ISSUER).replace(/\/$/, "") + "/";
  return { keys, contact, relayOrigin, ownHosts, navigate };
}

export function liveKey(cfg: PushConfig, keyId: string): PushKey | null {
  return cfg.keys.find((k) => k.keyId === keyId) ?? null;
}

const hostMatches = (host: string, rules: readonly (string | RegExp)[]) => rules.some((r) => (typeof r === "string" ? r === host : r.test(host)));

/**
 * Where a device's pushes may go, checked when it registers and again before every send. Every endpoint: https on
 * port 443, at most 1,024 characters, no name, password or fragment, no private or internal address or name
 * (package validateEndpoint, then safe-fetch.ts), never one of Parachute's own hosts. A browser's (`web`): one of
 * the browsers' push services. An iPhone's or Mac's: the Apple relay. Any other: a public https host (a person's
 * ntfy, Play's push service). Workers can't resolve a name and pin its address; the platform refuses private
 * addresses itself, and no redirect is ever followed (post.ts).
 */
export function checkEndpoint(endpoint: unknown, platform: PushPlatform, cfg: PushConfig): { ok: true; url: string } | { ok: false; code: string; message: string } {
  const no = (message: string) => ({ ok: false as const, code: "invalid_endpoint", message });
  const v = validateEndpoint(endpoint);
  if (!v.ok) return no(`endpoint: ${v.error}`);
  let u: URL;
  try {
    u = validateSafeDownloadUrl(v.value);
  } catch {
    return no("endpoint: a public https address on the standard port");
  }
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  const relayHost = new URL(cfg.relayOrigin).hostname.toLowerCase();
  const own = cfg.ownHosts.some((h) => host === h || host.endsWith(`.${h}`)) || host === "parachute.computer" || host.endsWith(".parachute.computer");
  if (platform === "ios" || platform === "macos") {
    if (host !== relayHost) return no("endpoint: an iPhone or Mac registers the endpoint the Parachute relay gave it");
    return { ok: true, url: v.value };
  }
  if (own) return no("endpoint: not an address of Parachute's own");
  if (platform === "web" && !hostMatches(host, BROWSER_PUSH_HOSTS)) {
    return no("endpoint: a browser's push subscription endpoint (Google, Mozilla, Apple or Microsoft)");
  }
  return { ok: true, url: v.value };
}

// --- what a push says -----------------------------------------------------------------------------------------------

/** A vault event as the vault's outbox hands it over: ids and the record's words, read at send time. */
export interface VaultPushEvent {
  kind: "notice" | "read";
  /** The notification record's id. */
  id: string;
  /** The account it is for (the engine's `for`). */
  for: string;
  /** When it happened, ms. */
  ts: number;
  /** The write stamp's via (`key:<name>`, `api`, `mcp`, …). */
  source?: string | null;
  title?: string | null;
  body?: string | null;
  /** What the notification points at: a note's id, but also a path or a title (words), so only a ULID reaches `at`. */
  target?: string | null;
  group?: string | null;
  priority?: "low" | "normal" | "high";
}

export interface VaultRef {
  name: string;
  vaultId: string;
}

const TOKEN = /^[A-Za-z0-9_-]{1,64}$/;
/** A note's id (a ULID): the only target a push names in `at`, which rides at every detail, `none` too (as a box's,
 *  parachute-core push-deliver.ts NOTE_ID). */
const NOTE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

async function hashToken(...parts: string[]): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts.join("\u0000")));
  return b64u.encode(new Uint8Array(d)).slice(0, 22);
}

/** The opaque `subject` every push from one vault names: a hash of this door and the vault's immutable id. */
export const vaultSubject = (vaultId: string) => hashToken("parachute-cloud", "vault", vaultId);

/** The v2 envelope for one event, before a device's detail cuts it (shape() does that). */
export async function vaultEnvelope(ev: VaultPushEvent, vault: VaultRef, label: string): Promise<Envelope> {
  const subject = await vaultSubject(vault.vaultId);
  const id = TOKEN.test(ev.id) ? ev.id : await hashToken("id", ev.id);
  const thread = ev.group ? await hashToken("group", vault.vaultId, ev.source ?? "", ev.group) : id;
  const env: Envelope = { v: 2, kind: ev.kind, subject, to: ev.for, thread, id, ts: Math.floor(ev.ts / 1000) };
  if (ev.kind === "notice") {
    if (ev.target && NOTE_ID.test(ev.target)) env.at = ev.target;
    env.from = { name: label, vault: vault.name };
    if (ev.title) env.title = ev.title;
    if (ev.body) env.body = ev.body;
  }
  return env;
}

/**
 * The name a push shows for who sent it, from the write stamp, never from the notification's own words: "You" for
 * the person's own Parachute app; an OAuth app's name as the person saw it at consent; an app key's own name; "An
 * app" when the stamp names no key. A key that isn't Parachute's own calling itself Parachute (or "You", or "An app")
 * is shown as `an app calling itself "…"`.
 */
export async function sourceLabel(db: D1Database, source: string | null | undefined, person: string): Promise<string> {
  const via = typeof source === "string" ? source.trim() : "";
  if (!via.startsWith("key:") || via.length <= 4) return "An app";
  const name = via.slice(4);
  if (name === "parachute-web" || name === "parachute-app" || name === person) return "You";
  let shown = name;
  try {
    const row = await db.prepare("SELECT client_name FROM clients WHERE client_id = ?").bind(name).first<{ client_name: string | null }>();
    if (row?.client_name) shown = row.client_name;
  } catch {
    // no clients row: the key's own name
  }
  const cut = (s: string, n: number) => Array.from(s.replace(/[\u0000-\u001f\u007f]/g, " ").trim()).slice(0, n).join("");
  const squashed = shown.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (squashed.startsWith("parachute") || squashed === "you" || squashed === "anapp") return `an app calling itself "${cut(shown, 40)}"`;
  return cut(shown, 64) || "An app";
}

/** The UTF-8 bytes of `s` up to `max`, cut between characters (parachute-core push-crypto.ts `cutUtf8`). */
function cutUtf8(s: string, max: number): string {
  const enc = new TextEncoder();
  if (enc.encode(s).length <= max) return s;
  let out = "";
  let used = 0;
  for (const ch of s) {
    const n = enc.encode(ch).length;
    if (used + n > max) break;
    out += ch;
    used += n;
  }
  return out;
}

/**
 * The names a mute of one source may hold for a write stamp's via: the label the app's inbox gives it and writes on
 * "Mute this source" (the box's rule, parachute-core push-deliver.ts `sourceLabel` without its key table: a key's own
 * name, cut to 80 bytes), and the via itself (`key:<name>`, what this route first documented). Never the label a push
 * shows here, which may be an OAuth app's self-chosen name: registration is open, so an app could take a key's name.
 */
export function muteNames(source: string | null | undefined): string[] {
  const via = typeof source === "string" ? source.trim() : "";
  let inbox = "An app";
  if (via.startsWith("key:") && via.length > 4) {
    const name = via.slice(4);
    const label = cutUtf8(name, 80);
    const squashed = label.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "");
    inbox = squashed.startsWith("parachute") || squashed === "you" || squashed === "anapp" ? `an app calling itself "${cutUtf8(name, 70)}"` : label;
  }
  return via && via !== inbox ? [inbox, via] : [inbox];
}

/** The browser notification's title: the frame, `<source> · <vault>` (only the app's name at detail `none`). */
export function frameFor(detail: Detail, label: string, vault: string | null): string {
  if (detail === "none") return "Parachute";
  const s = vault ? `${label} · ${vault}` : label;
  const pts = Array.from(s);
  return pts.length <= 64 ? s : `${pts.slice(0, 63).join("")}…`;
}

// --- sending --------------------------------------------------------------------------------------------------------

export type DeviceOutcome = "sent" | "refused" | "unreachable" | "skipped";

export interface SendDeps {
  db: D1Database;
  cfg: PushConfig;
  /** The network (tests stub it). */
  fetch?: typeof fetch;
  now?: () => number;
}

function retryAfterMs(h: string | null, now: number): number {
  if (!h) return DEFAULT_QUIET_MS;
  const secs = Number(h);
  let ms = /^\d+$/.test(h.trim()) && Number.isFinite(secs) ? secs * 1000 : Date.parse(h) - now;
  if (!Number.isFinite(ms) || ms <= 0) ms = DEFAULT_QUIET_MS;
  return Math.min(Math.max(ms, MIN_QUIET_MS), MAX_QUIET_MS);
}

/** Seal and send one envelope to one device, and record what its push service said. */
export async function sendToDevice(deps: SendDeps, device: PushDevice, env: Envelope, frame: { label: string; vault: string | null }, opts: { urgency: "low" | "normal" | "high"; ttl: number }): Promise<DeviceOutcome> {
  const now = deps.now?.() ?? Date.now();
  const key = liveKey(deps.cfg, device.key_id);
  const checked = checkEndpoint(device.endpoint, device.platform, deps.cfg);
  if (!key || !checked.ok || !keysOk({ p256dh: device.p256dh, auth: device.auth })) {
    // A key since retired, or an endpoint the rules no longer allow: the device must register again.
    await markDeviceFailed(deps.db, device.id, now);
    return "refused";
  }
  const detail = device.detail;
  let json: Uint8Array;
  if (device.visible_only === 1) {
    const w = shapeWebPush(env, { detail, frame: frameFor(detail, frame.label, frame.vault), navigate: deps.cfg.navigate, visibleOnly: true });
    if (!w.ok) return "refused";
    if (w.value === null) return "skipped"; // a silent kind to a browser: nothing is sent
    json = w.value.json;
  } else {
    const s = shape(env, { detail });
    if (!s.ok) return "refused";
    json = s.value.json;
  }
  const body = await seal(json, { p256dh: device.p256dh, auth: device.auth });
  const auth = await vapid({ endpoint: checked.url, subject: deps.cfg.contact, keys: key, now: Math.floor(now / 1000) });
  let retryAfter: string | null = null;
  const net = deps.fetch ?? fetch;
  const r = await postPush({
    endpoint: checked.url,
    body,
    ttl: opts.ttl,
    urgency: opts.urgency,
    topic: env.thread.length <= 32 ? env.thread : env.thread.slice(0, 32),
    vapid: auth.header,
    timeoutMs: PUSH_TIMEOUT_MS,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await net(input, init);
      retryAfter = res.headers.get("retry-after");
      return res;
    }) as typeof fetch,
  });
  // The push service's answer decides the outcome; a D1 fault in the bookkeeping after it never turns a delivered
  // push into a retry (which would deliver it again).
  const book = (p: Promise<unknown>) => p.catch((e) => console.error(`event=push_bookkeeping_failed error=${e instanceof Error ? e.name : "unknown"}`));
  if (r.outcome === "delivered") {
    await book(markDeviceOk(deps.db, device.id, now));
    return "sent";
  }
  if (r.outcome === "gone") {
    await book(removeDevice(deps.db, device.id));
    return "refused";
  }
  if (r.status === 429) {
    await book(quietDevice(deps.db, device.id, now + retryAfterMs(retryAfter, now), now));
    return "unreachable";
  }
  await book(markDeviceFailed(deps.db, device.id, now));
  return r.outcome === "retryable" ? "unreachable" : "refused";
}

export interface EventSummary {
  id: string;
  kind: "notice" | "read";
  /** Why nothing was sent, when nothing could be. */
  skipped?: "no_vault" | "no_person" | "not_member" | "muted" | "low" | "no_devices";
  sent: number;
  refused: number;
  unreachable: number;
  /** Devices passed over (quiet, or visible-only for a `read`). */
  passed: number;
  /** Ask the vault to try again later: nothing went out and a push service was unreachable. */
  retry: boolean;
}

/** Whether `userId` reaches the vault now: its owner, or a member in force, on a live vault of a live owner. */
export async function reachesVault(db: D1Database, userId: string, vaultName: string): Promise<{ ok: true; vault: VaultRef } | { ok: false; why: "no_vault" | "not_member" }> {
  const row = await db
    .prepare(
      `SELECT v.vault_id AS vault_id, v.name AS name, v.owner_user_id AS owner, o.deleted_at AS owner_deleted
         FROM vaults v LEFT JOIN users o ON o.id = v.owner_user_id
        WHERE v.name = ? AND v.deleted_at IS NULL`,
    )
    .bind(vaultName.toLowerCase())
    .first<{ vault_id: string | null; name: string; owner: string | null; owner_deleted: string | null }>();
  if (!row || !row.vault_id || row.owner_deleted) return { ok: false, why: "no_vault" };
  const vault = { name: row.name, vaultId: row.vault_id };
  if (row.owner === userId) return { ok: true, vault };
  const member = await db
    .prepare("SELECT 1 FROM vault_members WHERE vault_id = ? AND user_id = ? AND ended_at IS NULL")
    .bind(row.vault_id, userId)
    .first();
  return member ? { ok: true, vault } : { ok: false, why: "not_member" };
}

/** `fn` over `items` with at most `limit` running at once; answers in the items' order. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}

/** Deliver one vault event to every device of the person it is for. */
export async function deliverVaultEvent(deps: SendDeps, vaultName: string, ev: VaultPushEvent): Promise<EventSummary> {
  const out: EventSummary = { id: ev.id, kind: ev.kind, sent: 0, refused: 0, unreachable: 0, passed: 0, retry: false };
  const now = deps.now?.() ?? Date.now();
  const person = await deps.db.prepare("SELECT deleted_at, suspended_at FROM users WHERE id = ?").bind(ev.for).first<{ deleted_at: string | null; suspended_at: string | null }>();
  if (!person || person.deleted_at || person.suspended_at) return { ...out, skipped: "no_person" };
  const reach = await reachesVault(deps.db, ev.for, vaultName);
  if (!reach.ok) return { ...out, skipped: reach.why };
  if (ev.kind === "notice" && ev.priority === "low") return { ...out, skipped: "low" };
  const label = await sourceLabel(deps.db, ev.source, ev.for);
  // A read shows nothing and only clears a notification already shown, so a mute made since never holds it back.
  if (ev.kind !== "read" && (await isMuted(deps.db, ev.for, reach.vault.vaultId, muteNames(ev.source)))) return { ...out, skipped: "muted" };
  const devices = await listDevices(deps.db, ev.for, now);
  if (devices.length === 0) return { ...out, skipped: "no_devices" };
  const env = await vaultEnvelope(ev, reach.vault, label);
  const quiet = devices.filter((d) => (d.quiet_until ?? 0) > now).length;
  const due = devices.filter((d) => !((d.quiet_until ?? 0) > now || (ev.kind === "read" && d.visible_only === 1)));
  out.passed = devices.length - due.length;
  const urgency = ev.kind === "read" ? "normal" : ev.priority === "high" ? "high" : "normal";
  const ttl = ev.kind === "read" ? 3600 : 86400;
  // A few at a time (PUSH_SEND_CONCURRENCY), and one device's fault never fails the rest: a failed hand-over makes the
  // vault try again, which would repeat the push on every device that got it.
  const send = (d: PushDevice) => sendToDevice(deps, d, env, { label, vault: reach.vault.name }, { urgency, ttl }).catch((): DeviceOutcome => "unreachable");
  for (const r of await mapBounded(due, PUSH_SEND_CONCURRENCY, send)) {
    if (r === "sent") out.sent++;
    else if (r === "refused") out.refused++;
    else if (r === "unreachable") out.unreachable++;
    else out.passed++;
  }
  // Nothing went out and a device couldn't take it now (unreachable, or quiet after a 429): the vault tries again.
  out.retry = out.sent === 0 && (out.unreachable > 0 || quiet > 0);
  return out;
}

/** Send Test: a visible test push to one device, answered in one word. */
export async function sendTest(deps: SendDeps, device: PushDevice): Promise<"sent" | "refused" | "unreachable"> {
  const now = deps.now?.() ?? Date.now();
  const id = b64u.encode(crypto.getRandomValues(new Uint8Array(12)));
  const env: Envelope = {
    v: 2,
    kind: "test",
    subject: await hashToken("parachute-cloud", "account", device.user_id),
    to: device.user_id,
    thread: "test",
    id,
    ts: Math.floor(now / 1000),
    from: { name: "Parachute" },
    title: "Test notification",
    body: "Notifications from Parachute reach this device.",
  };
  const r = await sendToDevice(deps, device, env, { label: "Parachute", vault: null }, { urgency: "normal", ttl: 600 }).catch((): DeviceOutcome => "unreachable");
  return r === "skipped" ? "refused" : r;
}
