/**
 * The account's push routes (T-668 3.1), the same shapes a box's hub answers (parachute-core packages/hub/src
 * push-routes.ts) so the app talks to both one way:
 *
 *   GET    /account/push/key                 { key_id, vapid, account_id, relay, play }   (404: this door doesn't push)
 *   POST   /account/push/devices             register or renew this device  → { id, expires_at }
 *   GET    /account/push/devices             { devices }: the person's devices (never an endpoint or a key)
 *   DELETE /account/push/devices/:id         remove one (the app calls it on sign-out, and "Sign out that device")
 *   POST   /account/push/devices/:id/test    a real test push → { status: sent | refused | unreachable }, 6 an hour
 *   GET    /account/push/mutes               { mutes }
 *   PUT    /account/push/mutes               { vault, source? }  mute a vault ('' or no source) or one source in it
 *                                            (source: the label the app's inbox gives the sender, as a box's hub keys
 *                                            it; the via `key:<name>` matches too: push-send.ts muteNames)
 *   DELETE /account/push/mutes               { vault, source? }  unmute
 *
 * ONLY PARACHUTE'S OWN APP may call them (plan §5.4): otherwise an AI connector holding the person's token could
 * register its own endpoint and receive every notification's words, or mute them all. A caller is one of:
 *   - the web app's account token: `aud=account`, minted from a live session at /account/token (client
 *     `parachute-account`), with `account:<id>:admin`, and not an ADMIN_PUBKEYS key's;
 *   - the native app's push token: `aud=account`, client `parachute-app` (a reserved client id nobody can register),
 *     with the scope `account:<id>:push` (no route mints it yet: T-668 3.3);
 *   - the app's own vault sign-in, as the app sends it to a vault home (App #404 senders.ts: the vault's ordinary
 *     token, read or read+write): `aud=vault.<v>`, client `parachute-web` (reserved; only Parachute's own app gets
 *     one, clients.ts), a `vault:<v>:*` scope, on a live vault the subject owns or is a member of now. The box's hub
 *     asks the same of a token (`shell`, its own app) before a device changes.
 * Every other credential (an OAuth app's, an app key, the account door's AI connection) is refused 403
 * `first_party_required`. The account is always the token's subject, never a field.
 *
 * Bearer only, from any origin, no cookies (the app calls from its own origin). A field a route doesn't know is
 * ignored, never refused, so an app newer than this door works.
 */
import { checkAndBumpPushTest } from "./rate-limit.ts";
import { bearerToken } from "./account-api.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "./account-auth.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import { APP_CLIENT_ID } from "./account-descriptor.ts";
import { WEB_CLIENT_ID } from "./clients.ts";
import type { Env } from "./env.ts";
import { onP256, b64u } from "@openparachute/push";
import type { OAuthDeps } from "./oauth-shared.ts";
import { checkEndpoint, liveKey, pushConfig, sendTest, type PushConfig } from "./push-send.ts";
import {
  clearMute,
  deleteDevice,
  getDevice,
  listDevices,
  listMutes,
  publicDevice,
  PUSH_DETAILS,
  PUSH_PLATFORMS,
  registerDevice,
  setMute,
  type CredentialGuard,
  type PushDetail,
  type PushPlatform,
} from "./push-store.ts";
import { validateAccessToken } from "./tokens.ts";

export const PUSH_TEST_MAX_PER_HOUR = 6;
/** The scope the native app's push token carries, and only it (oauth-token.ts). */
export const pushScope = (accountId: string) => `account:${accountId}:push`;

const CORS = { "access-control-allow-origin": "*", vary: "Origin" };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS, ...headers },
  });
}
const err = (status: number, error: string, message: string, extra: Record<string, unknown> = {}) => json(status, { error, message, ...extra });

export function pushPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-max-age": "600",
    },
  });
}

export interface PushCaller {
  userId: string;
  clientId: string;
  /** What the credential was checked against, for a write to check again (push-store.ts registerDevice). */
  guard: CredentialGuard;
}

const scopesOf = (p: Record<string, unknown>): string[] => (typeof p.scope === "string" ? p.scope.split(" ").filter(Boolean) : []);

/** Who is asking: one of Parachute's own app credentials (above), or a refusal. */
export async function pushCaller(db: D1Database, req: Request, deps: OAuthDeps): Promise<PushCaller | Response> {
  const token = bearerToken(req);
  if (!token) return err(401, "invalid_token", "send Authorization: Bearer <token> from Parachute's own app");
  let payload: Record<string, unknown>;
  try {
    payload = (await validateAccessToken(db, token, deps.issuer)).payload as Record<string, unknown>;
  } catch {
    return err(401, "invalid_token", "the token isn't one this door signed, or it has expired or been revoked");
  }
  const sub = typeof payload.sub === "string" ? payload.sub : "";
  const user = sub
    ? await db
        .prepare("SELECT email_verified, deleted_at, suspended_at, signed_out_at FROM users WHERE id = ?")
        .bind(sub)
        .first<{ email_verified: number | null; deleted_at: string | null; suspended_at: string | null; signed_out_at: number | null }>()
    : null;
  if (!user || user.deleted_at) return err(401, "invalid_token", "account not found");
  if (user.suspended_at) return err(401, "account_suspended", "this account is suspended");
  // Minted before the address was proven, and the account has since been claimed by its owner (account-api.ts).
  if (payload.email_verified === false && user.email_verified === 1) return err(401, "invalid_token", "token predates the account's address proof");
  // Issued at or before a "Sign out everywhere" (console-portal.ts, T-668 D-2): every kind of caller, a stateless
  // account token included. A token without an iat can't show it came after, so it is refused too. Both are whole
  // seconds, so a token minted in the sign-out's own second is refused as well: the safe side, and a person signs
  // back in well after it.
  const issuedAt = typeof payload.iat === "number" ? payload.iat : 0;
  if (user.signed_out_at != null && !(issuedAt > user.signed_out_at)) {
    return err(401, "invalid_token", "token predates a sign-out everywhere on this account");
  }
  const guard: CredentialGuard = { issuedAt, emailVerified: user.email_verified ?? 0 };
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const clientId = typeof payload.client_id === "string" ? payload.client_id : "";
  const scopes = scopesOf(payload);
  const perms = (payload.permissions ?? {}) as Record<string, unknown>;
  const refused = () =>
    err(403, "first_party_required", "only Parachute's own app may change where this account's notifications go, or silence them");
  if (aud.includes(ACCOUNT_TOKEN_AUDIENCE)) {
    if (clientId === ACCOUNT_TOKEN_CLIENT_ID && scopes.includes(`account:${sub}:admin`) && perms.admin_pubkey === undefined) return { userId: sub, clientId, guard };
    if (clientId === APP_CLIENT_ID && scopes.includes(pushScope(sub))) return { userId: sub, clientId, guard };
    return refused();
  }
  const vaultAud = aud.find((a): a is string => typeof a === "string" && a.startsWith("vault."));
  if (vaultAud && clientId === WEB_CLIENT_ID) {
    const vault = vaultAud.slice("vault.".length);
    if (!scopes.some((s) => s.startsWith(`vault:${vault}:`))) return refused();
    const reaches = await db
      .prepare(
        `SELECT 1 FROM vaults v WHERE v.name = ? AND v.deleted_at IS NULL
            AND (v.owner_user_id = ? OR EXISTS (SELECT 1 FROM vault_members m WHERE m.vault_id = v.vault_id AND m.user_id = ? AND m.ended_at IS NULL))`,
      )
      .bind(vault, sub, sub)
      .first();
    if (reaches) return { userId: sub, clientId, guard };
  }
  return refused();
}

async function body(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = (await req.json()) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The vault a mute names, among those the person reaches now (owner or member in force): its immutable id. */
async function vaultIdFor(db: D1Database, userId: string, name: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT v.vault_id AS id FROM vaults v
        WHERE v.name = ? AND v.deleted_at IS NULL AND v.vault_id IS NOT NULL
          AND (v.owner_user_id = ? OR EXISTS (SELECT 1 FROM vault_members m WHERE m.vault_id = v.vault_id AND m.user_id = ? AND m.ended_at IS NULL))`,
    )
    .bind(name.toLowerCase(), userId, userId)
    .first<{ id: string }>();
  return row?.id ?? null;
}

export interface PushRouteDeps {
  oauth: OAuthDeps;
  env: Env;
  /** Tests: the network a test push goes to. */
  fetch?: typeof fetch;
  now?: () => number;
}

/** Route `/account/push/*`. Null for any other path. */
export async function routeAccountPush(db: D1Database, req: Request, deps: PushRouteDeps): Promise<Response | null> {
  const { pathname } = new URL(req.url);
  if (!pathname.startsWith("/account/push/")) return null;
  if (req.method === "OPTIONS") return pushPreflight();
  const cfg = pushConfig(deps.env);
  if (!cfg) return err(404, "not_found", "this Parachute doesn't send notifications to devices");
  const now = deps.now?.() ?? Date.now();
  const who = await pushCaller(db, req, deps.oauth);
  if (who instanceof Response) return who;

  if (pathname === "/account/push/key") {
    if (req.method !== "GET") return err(405, "method_not_allowed", "use GET");
    const key = cfg.keys[0]!;
    // account_id: the `to` every push for this person carries (push-send.ts vaultEnvelope), so the app can check it.
    return json(200, { key_id: key.keyId, vapid: key.publicKey, account_id: who.userId, relay: cfg.relayOrigin, play: "webpush" });
  }

  if (pathname === "/account/push/devices") {
    if (req.method === "GET") return json(200, { devices: (await listDevices(db, who.userId, now)).map(publicDevice) });
    if (req.method !== "POST") return err(405, "method_not_allowed", "use GET or POST");
    return register(db, req, who, cfg, now);
  }

  const m = pathname.match(/^\/account\/push\/devices\/([A-Za-z0-9_-]{22})(\/test)?$/);
  if (m) {
    const id = m[1]!;
    const device = await getDevice(db, id);
    if (!device || device.user_id !== who.userId) return err(404, "not_found", "no such device of yours");
    if (!m[2]) {
      if (req.method !== "DELETE") return err(405, "method_not_allowed", "use DELETE");
      await deleteDevice(db, who.userId, id);
      return json(200, { deleted: id });
    }
    if (req.method !== "POST") return err(405, "method_not_allowed", "use POST");
    const limit = await checkAndBumpPushTest(deps.env.RATE_LIMITER, who.userId, new Date(now));
    if (!limit.allowed) {
      return json(
        429,
        { error: "rate_limited", message: `at most ${PUSH_TEST_MAX_PER_HOUR} test pushes an hour` },
        { "retry-after": String(limit.retryAfterSeconds || 60) },
      );
    }
    const status = await sendTest({ db, cfg, fetch: deps.fetch, now: deps.now }, device);
    return json(200, { status });
  }

  if (pathname === "/account/push/mutes") {
    if (req.method === "GET") return json(200, { mutes: await listMutes(db, who.userId) });
    if (req.method !== "PUT" && req.method !== "DELETE") return err(405, "method_not_allowed", "use GET, PUT or DELETE");
    const b = await body(req);
    const vault = b?.vault;
    const source = b?.source === undefined || b?.source === null ? "" : b.source;
    if (typeof vault !== "string" || vault.length < 1 || vault.length > 128) return err(400, "invalid_request", "vault: the vault's name", { field: "vault" });
    if (typeof source !== "string" || source.length > 96) {
      return err(400, "invalid_request", "source: the sender as a push names it, at most 96 characters ('' for the whole vault)", { field: "source" });
    }
    const vaultId = await vaultIdFor(db, who.userId, vault);
    if (!vaultId) return err(404, "not_found", "no such vault of yours", { field: "vault" });
    if (req.method === "PUT") {
      if (!(await setMute(db, who.userId, vaultId, source, who.guard, now))) return err(401, "invalid_token", "this sign-in ended while the mute was being set");
      return json(200, { muted: { vault, source } });
    }
    return json(200, { unmuted: await clearMute(db, who.userId, vaultId, source) });
  }

  return err(404, "not_found", "no such push route");
}

async function register(db: D1Database, req: Request, who: PushCaller, cfg: PushConfig, now: number): Promise<Response> {
  const b = await body(req);
  if (!b) return err(400, "invalid_request", "send JSON: { endpoint, keys: { p256dh, auth }, key_id, platform, label, visible_only?, detail? }");
  const keys = (b.keys && typeof b.keys === "object" ? b.keys : {}) as Record<string, unknown>;
  const { key_id, platform, label } = b;
  if (typeof platform !== "string" || !(PUSH_PLATFORMS as readonly string[]).includes(platform)) {
    return err(400, "invalid_request", `platform: one of ${PUSH_PLATFORMS.join(", ")}`, { field: "platform" });
  }
  const endpoint = checkEndpoint(b.endpoint, platform as PushPlatform, cfg);
  if (!endpoint.ok) return err(400, endpoint.code, endpoint.message, { field: "endpoint" });
  const p256dh = keys.p256dh;
  let pointOk = false;
  try {
    pointOk = typeof p256dh === "string" && p256dh.length === 87 && onP256(b64u.decode(p256dh));
  } catch {
    pointOk = false;
  }
  if (!pointOk) return err(400, "invalid_keys", "keys.p256dh: the subscription's P-256 public key, 87 characters of base64url", { field: "keys.p256dh" });
  const auth = keys.auth;
  let authOk = false;
  try {
    authOk = typeof auth === "string" && auth.length === 22 && b64u.decode(auth).length === 16;
  } catch {
    authOk = false;
  }
  if (!authOk) return err(400, "invalid_keys", "keys.auth: the subscription's 16-byte auth secret, 22 characters of base64url", { field: "keys.auth" });
  if (typeof key_id !== "string" || !liveKey(cfg, key_id)) {
    return err(400, "unknown_key_id", "key_id: the key_id from GET /account/push/key; subscribe again with the current key", { field: "key_id" });
  }
  if (typeof label !== "string" || label.trim().length < 1 || Array.from(label.trim()).length > 80 || /[\u0000-\u001f\u007f]/.test(label)) {
    return err(400, "invalid_request", "label: the device's name, 1 to 80 characters", { field: "label" });
  }
  const detail = b.detail === undefined || b.detail === null ? "preview" : b.detail;
  if (typeof detail !== "string" || !(PUSH_DETAILS as readonly string[]).includes(detail)) {
    return err(400, "invalid_request", `detail: one of ${PUSH_DETAILS.join(", ")}`, { field: "detail" });
  }
  // true/false, or 1/0 as the app sends it (App #404 hubDeviceBody); a browser is visible-only whatever it says.
  const vis = b.visible_only === undefined || b.visible_only === null ? false : b.visible_only;
  if (vis !== true && vis !== false && vis !== 0 && vis !== 1) return err(400, "invalid_request", "visible_only: true or false", { field: "visible_only" });
  const visibleOnly = platform === "web" || vis === true || vis === 1;
  const r = await registerDevice(
    db,
    who.userId,
    {
      endpoint: endpoint.url,
      p256dh: p256dh as string,
      auth: auth as string,
      key_id,
      platform: platform as PushPlatform,
      label: label.trim(),
      visible_only: visibleOnly,
      detail: detail as PushDetail,
      client_id: who.clientId,
    },
    who.guard,
    now,
  );
  if (!r.ok) {
    if (r.code === "credential_ended") return err(401, "invalid_token", "this sign-in ended while the device was being registered");
    return r.code === "endpoint_in_use"
      ? err(409, "endpoint_in_use", "this endpoint is registered to another account; a device's endpoint never moves between people")
      : err(429, "push_device_limit", "an account may have 16 devices; remove one first");
  }
  return json(r.created ? 201 : 200, { id: r.id, expires_at: r.expires_at });
}
