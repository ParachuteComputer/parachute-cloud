/**
 * Undoable vault delete (T-700 F3, vault-delete.ts) — the identity half, against real D1 under workerd. The vault
 * worker is reached through the injected `vaultFetch` seam, as every identity suite does (no DO is reachable here);
 * the fake below keeps the two flags the DO keeps (`closed`, `deleted`) and records destroy and snapshot calls. What
 * the DO does with those flags (410 `vault_deleted`, sockets closed, nothing touched, `closed` never clearing
 * `deleted`) is pinned under real workerd in workers/vault/test/vault-soft-delete.test.ts.
 *
 *   1. request → 202 { undo_until }, the DO told deleted, the vault out of the active list and count, its restore
 *      points and tokens untouched, the undo email sent;
 *   2. undo before expiry → everything back, even over the vault limit;
 *   3. undo after expiry or after the purge's claim → refused cleanly;
 *   4. the hourly purge after 24 hours → DO destroyed, D1 rows gone, tokens revoked;
 *   5. cross-case 1: vault deleted, then the account → the account purge destroys it too (no orphan);
 *   6. cross-case 2: vault deleted, account deleted, account undone → the vault stays deleted, the others reopen.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import {
  handleAccountSummary,
  handleAccountVaultDelete,
  handleAccountVaultTokenMint,
  handleAccountVaultUndoDelete,
  handleAccountVaultsList,
} from "../src/account-api.ts";
import { handleAccountDelete, handleAccountDeleteUndo, runAccountDeleteSweep } from "../src/account-delete.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import type { EmailSender, OpsEmail, SendResult } from "../src/email.ts";
import type { OAuthDeps } from "../src/oauth-shared.ts";
import { vaultLimitFor } from "../src/plans.ts";
import { runSnapshotSweep } from "../src/snapshots.ts";
import { signAccessToken } from "../src/tokens.ts";
import { getUserById } from "../src/users.ts";
import { DRIP_CRON, SNAPSHOT_CRON, handleScheduled } from "../src/ops.ts";
import { VAULT_DELETE_UNDO_WINDOW_MS, handleVaultUndoLink, runVaultDeleteSweep } from "../src/vault-delete.ts";
import { countVaultsForOwner, getVault, memberLevel, unreachableNamedVaults } from "../src/vaults.ts";
import { CANONICAL_ORIGIN, CSRF, ISSUER, db, decodeJwtPayload, deps, seedSession, seedUser, seedVault } from "./helpers.ts";
import { handleConsoleVaultUndoPost } from "../src/console-leave.ts";
import { renderConsoleFor } from "../src/console.ts";
import { revokeAppKey } from "../src/account-keys.ts";
import { runUsageRollup } from "../src/usage.ts";
import app from "../src/index.ts";

type VaultFetch = NonNullable<OAuthDeps["vaultFetch"]>;

/** What the vault DO holds for one vault, as far as identity can see it. */
interface FakeVault {
  closed: boolean;
  deleted: boolean;
  deletedUntil: string | null;
  destroyed: number;
}

/** A stand-in for the vault worker's platform seam: config pushes, destroy, snapshot. */
function fakeVaults(opts: { failDestroy?: Set<string>; failConfig?: Set<string>; loseReplyFor?: (body: Record<string, unknown> | null) => boolean } = {}) {
  const state = new Map<string, FakeVault>();
  const calls: { vault: string; method: string; path: string; body: Record<string, unknown> | null }[] = [];
  const of = (v: string) => {
    if (!state.has(v)) state.set(v, { closed: false, deleted: false, deletedUntil: null, destroyed: 0 });
    return state.get(v)!;
  };
  const vaultFetch: VaultFetch = async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname.replace(/^\/vault\/[^/]+/, "");
    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/, "") ?? "";
    const vault = String(decodeJwtPayload(token).aud ?? "").replace(/^vault\./, "");
    const body = (await req.clone().json().catch(() => null)) as Record<string, unknown> | null;
    calls.push({ vault, method: req.method, path, body });
    const s = of(vault);
    if (path === "/api/internal/config" && req.method === "PUT") {
      if (opts.failConfig?.has(vault)) return Response.json({ error: "busy" }, { status: 503 });
      if (typeof body?.closed === "boolean") s.closed = body.closed;
      if (typeof body?.deleted === "boolean") {
        s.deleted = body.deleted;
        s.deletedUntil = body.deleted ? ((body.deleted_until as string | undefined) ?? null) : null;
      }
      // The change landed, but its reply is lost (a 503 on the way back).
      if (opts.loseReplyFor?.(body)) return Response.json({ error: "busy" }, { status: 503 });
      return Response.json({ name: vault, closed: s.closed, deleted: s.deleted, deleted_until: s.deletedUntil, caps: null, frozen: false, resolved_cap_bytes: 1 });
    }
    if (path === "/api/internal/config" && req.method === "GET") {
      return Response.json({ name: vault, db_bytes: 1, r2_bytes: 0, caps: null, frozen: false, transcription_enabled: false, transcribe_minutes_limit: 0, transcribe_minutes: 0, closed: s.closed, deleted: s.deleted, deleted_until: s.deletedUntil });
    }
    if (path === "/api/internal/keys/revoke") return Response.json({ revoked: true });
    if (path === "/api/internal/destroy") {
      if (opts.failDestroy?.has(vault)) return Response.json({ error: "busy" }, { status: 503 });
      s.destroyed++;
      return Response.json({ destroyed: true, r2_objects_deleted: 3 });
    }
    if (path === "/api/internal/snapshot") {
      return Response.json({ skipped: false, entry: { key: `vault-${vault}/snapshots/x.tar`, taken_at: new Date().toISOString(), bytes: 1, ranks: ["daily"] }, pruned: [], manifest: [] });
    }
    return Response.json({ ok: true });
  };
  return { vaultFetch, state, of, calls };
}

function recordingSender(): { sender: EmailSender; ops: OpsEmail[] } {
  const ops: OpsEmail[] = [];
  const sender: EmailSender = {
    kind: "devlog",
    async sendMagicLink(): Promise<SendResult> {
      return { ok: true };
    },
    async sendOps(msg: OpsEmail): Promise<SendResult> {
      ops.push(msg);
      return { ok: true };
    },
    async sendDrip(): Promise<SendResult> {
      return { ok: true };
    },
  };
  return { sender, ops };
}

const T0 = new Date("2026-12-11T09:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const HOUR = 60 * 60 * 1000;

function d(now: Date, vaultFetch: VaultFetch): OAuthDeps {
  return { ...deps(() => now), vaultFetch };
}

async function accountToken(userId: string, verb: "admin" | "read" = "admin"): Promise<string> {
  const signed = await signAccessToken(db(), {
    sub: userId,
    scopes: [`account:${userId}:${verb}`],
    audience: ACCOUNT_TOKEN_AUDIENCE,
    clientId: ACCOUNT_TOKEN_CLIENT_ID,
    issuer: ISSUER,
    vaultScope: [],
    ttlSeconds: 600,
  });
  return signed.token;
}

function del(token: string, name: string, confirm: string = name): Request {
  return new Request(`${ISSUER}/account/vaults/${name}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ confirm }),
  });
}

function undo(token: string, name: string): Request {
  return new Request(`${ISSUER}/account/vaults/${name}/undo-delete`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
}

/** A live registry token naming the vault (a connected app's refresh token). */
async function seedVaultToken(userId: string, vault: string): Promise<string> {
  const jti = `jti-${crypto.randomUUID()}`;
  await env.DB.prepare(
    "INSERT INTO tokens (jti, user_id, client_id, scopes, expires_at, created_at, created_via) VALUES (?, ?, 'some-app', ?, ?, ?, 'oauth_refresh')",
  )
    .bind(jti, userId, `vault:${vault}:read vault:${vault}:write`, "2027-12-31T00:00:00.000Z", T0.toISOString())
    .run();
  return jti;
}

async function seedSnapshotRow(vault: string, n: number): Promise<void> {
  await env.DB.prepare("INSERT INTO vault_snapshots (vault_name, key, taken_at, bytes, ranks) VALUES (?, ?, ?, 10, '[\"daily\"]')")
    .bind(vault, `vault-${vault}/snapshots/${n}.tar`, at(-n * 24 * HOUR).toISOString())
    .run();
}

async function snapshotRows(vault: string): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM vault_snapshots WHERE vault_name = ?").bind(vault).first<number>("n")) ?? 0;
}

async function revokedAt(jti: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT revoked_at FROM tokens WHERE jti = ?").bind(jti).first<string | null>("revoked_at")) ?? null;
}

async function json(res: Response): Promise<Record<string, any>> {
  return (await res.json()) as Record<string, any>;
}

async function setup(email: string, vaults: string[]) {
  const { id } = await seedUser(email);
  for (const v of vaults) await seedVault(v, id);
  return { userId: id, token: await accountToken(id), read: await accountToken(id, "read") };
}

describe("1. request: 202 + undo window, nothing destroyed", () => {
  test("deletes softly: DO told deleted, out of the list and the count, restore points and tokens kept, email sent", async () => {
    const { userId, token, read } = await setup("sd1@example.com", ["sd1-keep", "sd1-gone"]);
    await seedSnapshotRow("sd1-gone", 1);
    await seedSnapshotRow("sd1-gone", 2);
    const jti = await seedVaultToken(userId, "sd1-gone");
    const fake = fakeVaults();
    const mail = recordingSender();

    const res = await handleAccountVaultDelete(db(), del(token, "sd1-gone"), d(T0, fake.vaultFetch), mail.sender);
    expect(res.status).toBe(202);
    const body = await json(res);
    expect(body).toMatchObject({ deleted: true, name: "sd1-gone", deleted_at: T0.toISOString(), undo_until: at(24 * HOUR).toISOString(), notice_sent: true });
    expect(typeof body.undo_token).toBe("string");

    // The DO is locked with its own flag, and nothing is destroyed.
    expect(fake.of("sd1-gone")).toMatchObject({ deleted: true, deletedUntil: at(24 * HOUR).toISOString(), closed: false, destroyed: 0 });
    expect(fake.calls.some((c) => c.path === "/api/internal/destroy" || c.path === "/api/internal/snapshot")).toBe(false);

    // The row stays (the name is reserved), its restore points and tokens are untouched.
    const row = await getVault(db(), "sd1-gone");
    expect(row?.deletedAt).toBe(T0.toISOString());
    expect(await snapshotRows("sd1-gone")).toBe(2);
    expect(await revokedAt(jti)).toBeNull();

    // Out of the active list (shown apart) and the vault count.
    const list = await json(await handleAccountVaultsList(db(), new Request(`${ISSUER}/account/vaults`, { headers: { authorization: `Bearer ${read}` } }), deps(() => T0)));
    expect(list.vaults.map((v: { name: string }) => v.name)).toEqual(["sd1-keep"]);
    expect(list.deleted_vaults).toEqual([{ name: "sd1-gone", deleted_at: T0.toISOString(), undo_until: at(24 * HOUR).toISOString() }]);
    expect(await countVaultsForOwner(db(), userId)).toBe(1);
    expect(await countVaultsForOwner(db(), userId, { includeDeleted: true })).toBe(2);
    const summary = await json(await handleAccountSummary(db(), new Request(`${ISSUER}/account/summary`, { headers: { authorization: `Bearer ${read}` } }), deps(() => T0)));
    expect(summary.plan.vaults_used).toBe(1);

    // The owner is mailed the undo link.
    expect(mail.ops).toHaveLength(1);
    expect(mail.ops[0]!.to).toBe("sd1@example.com");
    expect(mail.ops[0]!.text).toContain(`${ISSUER}/account/undo-vault-delete?token=${encodeURIComponent(body.undo_token)}`);

    // Nothing new is minted for it, and a second delete says it's already deleted.
    const mint = await handleAccountVaultTokenMint(
      db(),
      new Request(`${ISSUER}/account/vaults/sd1-gone/token`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }),
      d(T0, fake.vaultFetch),
    );
    expect(mint.status).toBe(403);
    const again = await handleAccountVaultDelete(db(), del(token, "sd1-gone"), d(T0, fake.vaultFetch), mail.sender);
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ error: "already_deleted", undo_until: at(24 * HOUR).toISOString() });
  });

  test("keeps the confirm and owner checks; a DO that can't be told leaves nothing changed", async () => {
    const { token } = await setup("sd1b@example.com", ["sd1b-v"]);
    const other = await setup("sd1b-other@example.com", ["sd1b-theirs"]);
    const fake = fakeVaults({ failConfig: new Set(["sd1b-v"]) });
    expect((await handleAccountVaultDelete(db(), del(token, "sd1b-v", "nope"), d(T0, fake.vaultFetch))).status).toBe(400);
    expect((await handleAccountVaultDelete(db(), del(token, "sd1b-theirs"), d(T0, fake.vaultFetch))).status).toBe(403);
    expect((await getVault(db(), "sd1b-theirs"))?.deletedAt).toBeNull();
    void other;
    const res = await handleAccountVaultDelete(db(), del(token, "sd1b-v"), d(T0, fake.vaultFetch));
    expect(res.status).toBe(502);
    expect((await getVault(db(), "sd1b-v"))?.deletedAt).toBeNull();
  });

  test("a lock push whose reply is lost: the request fails with nothing changed, and the DO is told to reopen", async () => {
    const { token } = await setup("sd1e@example.com", ["sd1e-v"]);
    const fake = fakeVaults({ loseReplyFor: (b) => b?.deleted === true });
    const res = await handleAccountVaultDelete(db(), del(token, "sd1e-v"), d(T0, fake.vaultFetch));
    expect(res.status).toBe(502);
    expect((await getVault(db(), "sd1e-v"))?.deletedAt).toBeNull();
    expect(fake.of("sd1e-v").deleted).toBe(false);
  });

  test("the nightly snapshot sweep leaves a deleted vault alone (a new snapshot would prune its restore points)", async () => {
    const { token } = await setup("sd1c@example.com", ["sd1c-live", "sd1c-gone"]);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd1c-gone"), d(T0, fake.vaultFetch))).status).toBe(202);
    await runSnapshotSweep(env, d(at(HOUR), fake.vaultFetch), { onlyVaults: ["sd1c-live", "sd1c-gone"] });
    const snapped = fake.calls.filter((c) => c.path === "/api/internal/snapshot").map((c) => c.vault);
    expect(snapped).toEqual(["sd1c-live"]);
  });

  test("a member can't be minted a token for a deleted vault", async () => {
    const { userId, token } = await setup("sd1d@example.com", ["sd1d-shared"]);
    const member = await seedUser("sd1d-member@example.com");
    const v = await getVault(db(), "sd1d-shared");
    await env.DB.prepare(
      "INSERT INTO vault_members (vault_id, vault_name, owner_user_id, user_id, can, name, created_at) VALUES (?, ?, ?, ?, 'write', 'M', ?)",
    )
      .bind(v!.vaultId, "sd1d-shared", userId, member.id, T0.toISOString())
      .run();
    expect(await memberLevel(db(), member.id, "sd1d-shared")).toBe("write");
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd1d-shared"), d(T0, fake.vaultFetch))).status).toBe(202);
    expect(await memberLevel(db(), member.id, "sd1d-shared")).toBeNull();
    // A new mint (authorize, code) is refused; a refresh rotation keeps the member's sign-in for the undo.
    const scopes = ["vault:sd1d-shared:read", "vault:sd1d-shared:write"];
    expect(await unreachableNamedVaults(db(), member.id, scopes, { members: true })).toEqual(["sd1d-shared"]);
    expect(await unreachableNamedVaults(db(), member.id, scopes, { members: true, softDeletedOwned: true })).toEqual([]);
    // ...and that is still the member's level, never more, and never for someone who isn't one.
    const stranger = await seedUser("sd1d-stranger@example.com");
    expect(await unreachableNamedVaults(db(), stranger.id, scopes, { members: true, softDeletedOwned: true })).toEqual(["sd1d-shared"]);
  });
});

describe("2. undo before expiry: everything back", () => {
  test("the owner's undo reopens it with its restore points and tokens, even over the vault limit", async () => {
    const { userId, token } = await setup("sd2@example.com", ["sd2-back"]);
    await seedSnapshotRow("sd2-back", 1);
    await seedSnapshotRow("sd2-back", 2);
    await seedSnapshotRow("sd2-back", 3);
    const jti = await seedVaultToken(userId, "sd2-back");
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd2-back"), d(T0, fake.vaultFetch))).status).toBe(202);

    // Meanwhile the owner fills their slots: the deleted vault's freed slot and every other.
    const user = (await getUserById(db(), userId))!;
    const limit = vaultLimitFor(user, deps().billingMode!, "cloud");
    for (let i = 0; i < limit; i++) await seedVault(`sd2-new-${i}`, userId);
    expect(await countVaultsForOwner(db(), userId)).toBeGreaterThanOrEqual(limit);

    const res = await handleAccountVaultUndoDelete(db(), undo(token, "sd2-back"), d(at(23 * HOUR), fake.vaultFetch));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ restored: true, name: "sd2-back" });
    expect(fake.of("sd2-back")).toMatchObject({ deleted: false, destroyed: 0 });
    const row = await getVault(db(), "sd2-back");
    expect(row).toMatchObject({ deletedAt: null, deletePurgeClaimedAt: null });
    expect(await snapshotRows("sd2-back")).toBe(3);
    expect(await revokedAt(jti)).toBeNull();
    expect(await countVaultsForOwner(db(), userId)).toBe(limit + 1);

    // The purge later finds nothing to do.
    const sweep = await runVaultDeleteSweep(env, d(at(30 * HOUR), fake.vaultFetch), at(30 * HOUR));
    expect(sweep.purged).toBe(0);
    expect(fake.of("sd2-back").destroyed).toBe(0);
  });

  test("the mailed link: GET changes nothing, POST brings it back, and the token is single-use", async () => {
    const { token } = await setup("sd2b@example.com", ["sd2b-v"]);
    const fake = fakeVaults();
    const undoToken = (await json(await handleAccountVaultDelete(db(), del(token, "sd2b-v"), d(T0, fake.vaultFetch)))).undo_token as string;
    const dd = d(at(2 * HOUR), fake.vaultFetch);

    const peek = await handleVaultUndoLink(db(), new Request(`${ISSUER}/account/undo-vault-delete?token=${undoToken}`, { headers: { accept: "application/json" } }), dd);
    expect(peek.status).toBe(200);
    expect(await json(peek)).toEqual({ restorable: true, name: "sd2b-v", undo_until: at(24 * HOUR).toISOString() });
    const page = await handleVaultUndoLink(db(), new Request(`${ISSUER}/account/undo-vault-delete?token=${undoToken}`, { headers: { accept: "text/html" } }), dd);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('action="/account/undo-vault-delete"');
    expect((await getVault(db(), "sd2b-v"))?.deletedAt).not.toBeNull();

    const post = () =>
      handleVaultUndoLink(db(), new Request(`${ISSUER}/account/undo-vault-delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: undoToken }) }), dd);
    const first = await post();
    expect(first.status).toBe(200);
    expect(await json(first)).toEqual({ restored: true, name: "sd2b-v" });
    expect(fake.of("sd2b-v").deleted).toBe(false);
    const second = await post();
    expect(second.status).toBe(400);
    expect((await json(second)).error).toBe("invalid_undo_token");
  });
});

describe("2b. an undo whose reopen reply is lost stays deleted on both sides", () => {
  test("D1 is marked deleted again and the DO is locked again, so the purge never erases a vault that is serving", async () => {
    const { token } = await setup("sd2c@example.com", ["sd2c-v"]);
    const ok = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd2c-v"), d(T0, ok.vaultFetch))).status).toBe(202);
    const lossy = fakeVaults({ loseReplyFor: (b) => b?.deleted === false });
    lossy.of("sd2c-v").deleted = true;
    const res = await handleAccountVaultUndoDelete(db(), undo(token, "sd2c-v"), d(at(HOUR), lossy.vaultFetch));
    expect(res.status).toBe(502);
    expect((await getVault(db(), "sd2c-v"))?.deletedAt).toBe(T0.toISOString());
    expect(lossy.of("sd2c-v")).toMatchObject({ deleted: true, deletedUntil: at(24 * HOUR).toISOString() });
    // And the same undo works once the vault answers.
    expect((await handleAccountVaultUndoDelete(db(), undo(token, "sd2c-v"), d(at(2 * HOUR), ok.vaultFetch))).status).toBe(200);
  });
});

describe("3. undo after expiry, or after the purge claimed it, is refused", () => {
  test("after 24 hours: 410 undo_window_expired, and the vault stays deleted", async () => {
    const { token } = await setup("sd3@example.com", ["sd3-v"]);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd3-v"), d(T0, fake.vaultFetch))).status).toBe(202);
    const res = await handleAccountVaultUndoDelete(db(), undo(token, "sd3-v"), d(at(24 * HOUR), fake.vaultFetch));
    expect(res.status).toBe(410);
    expect((await json(res)).error).toBe("undo_window_expired");
    expect(fake.of("sd3-v").deleted).toBe(true);
  });

  test("a purge that claimed it first wins, even inside the clock window; the purge then finishes", async () => {
    const { token } = await setup("sd3b@example.com", ["sd3b-v"]);
    const fake = fakeVaults({ failDestroy: new Set(["sd3b-v"]) });
    expect((await handleAccountVaultDelete(db(), del(token, "sd3b-v"), d(T0, fake.vaultFetch))).status).toBe(202);
    // The purge claims and its destroy fails: the claim stands, the row stays for the retry.
    const first = await runVaultDeleteSweep(env, d(at(25 * HOUR), fake.vaultFetch), at(25 * HOUR));
    expect(first).toMatchObject({ due: 1, purged: 0, deferred: 1 });
    expect((await getVault(db(), "sd3b-v"))?.deletePurgeClaimedAt).toBe(at(25 * HOUR).toISOString());
    // An undo whose clock still says "inside" (a skewed clock, or the race) loses to the claim.
    const res = await handleAccountVaultUndoDelete(db(), undo(token, "sd3b-v"), d(at(20 * HOUR), fake.vaultFetch));
    expect(res.status).toBe(410);
    expect(fake.of("sd3b-v").deleted).toBe(true);
    fake.state.get("sd3b-v")!.destroyed = 0;
    const retry = fakeVaults();
    const second = await runVaultDeleteSweep(env, d(at(26 * HOUR), retry.vaultFetch), at(26 * HOUR));
    expect(second).toMatchObject({ purged: 1 });
    expect(await getVault(db(), "sd3b-v")).toBeNull();
  });

  test("a vault undone and deleted again inside one pass keeps its new window", async () => {
    const { token } = await setup("sd3c@example.com", ["sd3c-v"]);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd3c-v"), d(T0, fake.vaultFetch))).status).toBe(202);
    expect((await handleAccountVaultUndoDelete(db(), undo(token, "sd3c-v"), d(at(HOUR), fake.vaultFetch))).status).toBe(200);
    expect((await handleAccountVaultDelete(db(), del(token, "sd3c-v"), d(at(2 * HOUR), fake.vaultFetch))).status).toBe(202);
    const sweep = await runVaultDeleteSweep(env, d(at(25 * HOUR), fake.vaultFetch), at(25 * HOUR));
    expect(sweep.due).toBe(0);
    expect(fake.of("sd3c-v").destroyed).toBe(0);
  });
});

describe("4. the hourly purge after 24 hours", () => {
  test("destroys the DO, removes its D1 rows, revokes its tokens, and frees the name", async () => {
    const { userId, token } = await setup("sd4@example.com", ["sd4-v", "sd4-keep"]);
    await seedSnapshotRow("sd4-v", 1);
    const jti = await seedVaultToken(userId, "sd4-v");
    const keepJti = await seedVaultToken(userId, "sd4-keep");
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd4-v"), d(T0, fake.vaultFetch))).status).toBe(202);

    // Not before the window closes.
    expect((await runVaultDeleteSweep(env, d(at(23 * HOUR), fake.vaultFetch), at(23 * HOUR))).due).toBe(0);
    expect(fake.of("sd4-v").destroyed).toBe(0);

    const sweep = await runVaultDeleteSweep(env, d(at(24 * HOUR), fake.vaultFetch), at(24 * HOUR));
    expect(sweep).toMatchObject({ due: 1, purged: 1, deferred: 0 });
    const destroy = fake.calls.find((c) => c.path === "/api/internal/destroy");
    expect(destroy).toMatchObject({ vault: "sd4-v", method: "POST", body: { confirm: "sd4-v" } });
    expect(fake.of("sd4-v").destroyed).toBe(1);
    expect(await getVault(db(), "sd4-v")).toBeNull();
    expect(await snapshotRows("sd4-v")).toBe(0);
    expect(await revokedAt(jti)).not.toBeNull();
    expect(await revokedAt(keepJti)).toBeNull();
    expect(fake.of("sd4-keep").destroyed).toBe(0);
  });

  test("the hourly tick runs it", async () => {
    // Drives the real scheduled entrypoint. Its vault calls go to the real vault origin, unreachable in-test, so the
    // destroy fails and the purge defers; what this pins is that the tick claimed the row, so the sweep is wired.
    const { token } = await setup("sd4b@example.com", ["sd4b-v"]);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd4b-v"), d(T0, fake.vaultFetch))).status).toBe(202);
    await handleScheduled(DRIP_CRON, env, recordingSender().sender, { now: () => at(25 * HOUR) });
    expect((await getVault(db(), "sd4b-v"))?.deletePurgeClaimedAt).toBe(at(25 * HOUR).toISOString());
  });

  test("the nightly snapshot tick runs it too (a personal door has no hourly tick)", async () => {
    const { token } = await setup("sd4c@example.com", ["sd4c-v"]);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd4c-v"), d(T0, fake.vaultFetch))).status).toBe(202);
    await handleScheduled(SNAPSHOT_CRON, env, recordingSender().sender, { now: () => at(25 * HOUR) }).catch(() => {});
    expect((await getVault(db(), "sd4c-v"))?.deletePurgeClaimedAt).toBe(at(25 * HOUR).toISOString());
  });
});

describe("5. cross-case 1: vault deleted, then the account — no orphan", () => {
  test("the account purge destroys the soft-deleted vault too; the vault purge leaves it to the account purge", async () => {
    const { userId, token } = await setup("sd5@example.com", ["sd5-gone", "sd5-live"]);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd5-gone"), d(T0, fake.vaultFetch))).status).toBe(202);
    const acct = await handleAccountDelete(
      env,
      new Request(`${ISSUER}/account/delete`, { method: "DELETE", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ confirm: "sd5@example.com" }) }),
      d(at(HOUR), fake.vaultFetch),
    );
    expect(acct.status).toBe(200);

    // The vault's own window closes first, but its owner is tombstoned: the account purge owns it.
    const vaultSweep = await runVaultDeleteSweep(env, d(at(25 * HOUR), fake.vaultFetch), at(25 * HOUR));
    expect(vaultSweep.due).toBe(0);
    expect(fake.of("sd5-gone").destroyed).toBe(0);

    const accountSweep = await runAccountDeleteSweep(env, d(at(26 * HOUR), fake.vaultFetch), at(26 * HOUR));
    expect(accountSweep.purged).toBe(1);
    expect(fake.of("sd5-gone").destroyed).toBe(1);
    expect(fake.of("sd5-live").destroyed).toBe(1);
    expect(await getVault(db(), "sd5-gone")).toBeNull();
    expect(await getVault(db(), "sd5-live")).toBeNull();
    expect(await getUserById(db(), userId)).toBeNull();
  });
});

describe("6. cross-case 2: vault deleted, account deleted, account undone — the vault stays deleted", () => {
  test("the account undo reopens the other vaults and leaves the deleted one deleted; its own undo still works", async () => {
    const { userId, token } = await setup("sd6@example.com", ["sd6-gone", "sd6-live"]);
    const fake = fakeVaults();
    const vaultDel = await handleAccountVaultDelete(db(), del(token, "sd6-gone"), d(T0, fake.vaultFetch));
    expect(vaultDel.status).toBe(202);
    const vaultUndoToken = (await json(vaultDel)).undo_token as string;
    const acct = await json(
      await handleAccountDelete(
        env,
        new Request(`${ISSUER}/account/delete`, { method: "DELETE", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ confirm: "sd6@example.com" }) }),
        d(at(HOUR), fake.vaultFetch),
      ),
    );
    expect(fake.of("sd6-live").closed).toBe(true);
    expect(fake.of("sd6-gone").closed).toBe(true);

    // While the account is closed, the vault's own mailed undo is refused (restore the account first).
    const early = await handleVaultUndoLink(
      db(),
      new Request(`${ISSUER}/account/undo-vault-delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: vaultUndoToken }) }),
      d(at(2 * HOUR), fake.vaultFetch),
    );
    expect(early.status).toBe(409);
    expect((await json(early)).error).toBe("account_closed");
    expect(fake.of("sd6-gone").deleted).toBe(true);

    // The account undo's page names only what comes back.
    const page = await handleAccountDeleteUndo(env, new Request(`${ISSUER}/account/undo-delete?token=${encodeURIComponent(acct.undo_token)}`, { headers: { accept: "text/html" } }), d(at(2 * HOUR), fake.vaultFetch));
    const html = await page.text();
    expect(html).toContain("sd6-live");
    expect(html).not.toContain("sd6-gone");

    const restored = await handleAccountDeleteUndo(
      env,
      new Request(`${ISSUER}/account/undo-delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: acct.undo_token }) }),
      d(at(2 * HOUR), fake.vaultFetch),
    );
    expect(restored.status).toBe(200);
    expect(fake.of("sd6-live")).toMatchObject({ closed: false, deleted: false });
    // The account undo cleared `closed` on every vault, and never `deleted`: the DO still answers 410 vault_deleted.
    expect(fake.of("sd6-gone")).toMatchObject({ closed: false, deleted: true });
    expect((await getVault(db(), "sd6-gone"))?.deletedAt).toBe(T0.toISOString());
    expect(fake.calls.filter((c) => c.vault === "sd6-gone" && c.body && "deleted" in c.body && c.body.deleted === false)).toEqual([]);

    // The vault's own undo, still inside its window, works now that the account is back.
    const back = await handleAccountVaultUndoDelete(db(), undo(await accountToken(userId), "sd6-gone"), d(at(3 * HOUR), fake.vaultFetch));
    expect(back.status).toBe(200);
    expect(fake.of("sd6-gone").deleted).toBe(false);
  });
});

describe("the console shows a deleted vault apart, with Undo", () => {
  const cookie = (sid: string) => `parachute_id_csrf=${CSRF}; parachute_id_session=${sid}`;

  test("the deleted vault leaves the cards for a Deleted section; its Undo button brings it back", async () => {
    const { userId, token } = await setup("sd7@example.com", ["sd7-live", "sd7-gone"]);
    const sid = await seedSession(userId);
    const fake = fakeVaults();
    const now = new Date();
    expect((await handleAccountVaultDelete(db(), del(token, "sd7-gone"), d(now, fake.vaultFetch))).status).toBe(202);

    const page = await (await app.fetch(new Request(`${CANONICAL_ORIGIN}/console`, { headers: { cookie: cookie(sid) } }), env)).text();
    const deletedAt = page.indexOf('data-testid="deleted-vaults"');
    expect(deletedAt).toBeGreaterThan(-1);
    const section = page.slice(deletedAt, page.indexOf("</div>", deletedAt));
    expect(section).toContain("sd7-gone");
    expect(section).toMatch(/You can undo until \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} UTC/);
    expect(section).toContain('action="/console/vaults/undo-delete"');
    expect(page.slice(0, deletedAt)).not.toContain("<h3>sd7-gone</h3>");
    expect(page).toContain("<h3>sd7-live</h3>");

    const res = await handleConsoleVaultUndoPost(
      db(),
      new Request(`${ISSUER}/console/vaults/undo-delete`, {
        method: "POST",
        body: new URLSearchParams({ __csrf: CSRF, vault: "sd7-gone" }),
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ISSUER, cookie: cookie(sid) },
      }),
      d(new Date(now.getTime() + HOUR), fake.vaultFetch),
    );
    expect(res.status).toBe(200);
    const after = await res.text();
    expect(after).toContain("is back, just as you left it");
    expect(after).toContain("<h3>sd7-gone</h3>");
    expect(after).not.toContain('data-testid="deleted-vaults"');
    expect(fake.of("sd7-gone").deleted).toBe(false);
  });
});

test("the staging purge hook 404s in production, and purges only the vault it names elsewhere", async () => {
  const prod = { ...env, ENVIRONMENT: "production" };
  const res = await app.fetch(new Request(`${ISSUER}/__test/vault-delete/sweep?vault=x`, { method: "POST" }), prod);
  expect(res.status).toBe(404);
  const { token } = await setup("sd8@example.com", ["sd8-a", "sd8-b"]);
  const fake = fakeVaults();
  for (const v of ["sd8-a", "sd8-b"]) expect((await handleAccountVaultDelete(db(), del(token, v), d(new Date(), fake.vaultFetch))).status).toBe(202);
  // In-test the hook's vault calls go to the unreachable vault origin, so its destroy defers; it still claims only sd8-a.
  const hook = await app.fetch(new Request(`${ISSUER}/__test/vault-delete/sweep?vault=sd8-a`, { method: "POST" }), env);
  expect(hook.status).toBe(200);
  expect(await json(hook)).toMatchObject({ due: 1 });
  expect((await getVault(db(), "sd8-a"))?.deletePurgeClaimedAt).not.toBeNull();
  expect((await getVault(db(), "sd8-b"))?.deletePurgeClaimedAt).toBeNull();
});

describe("repairs and edges (review round 2)", () => {
  test("the nightly rollup repairs a DO whose deleted flag disagrees with D1, both ways", async () => {
    const { token } = await setup("sd9@example.com", ["sd9-gone", "sd9-live"]);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd9-gone"), d(T0, fake.vaultFetch))).status).toBe(202);
    // Both pushes and their compensations lost: the DO is live while D1 says deleted, and the other way round.
    fake.of("sd9-gone").deleted = false;
    fake.of("sd9-live").deleted = true;
    await runUsageRollup(env, d(at(HOUR), fake.vaultFetch), { onlyVault: "sd9-gone" });
    await runUsageRollup(env, d(at(HOUR), fake.vaultFetch), { onlyVault: "sd9-live" });
    expect(fake.of("sd9-gone")).toMatchObject({ deleted: true, deletedUntil: at(24 * HOUR).toISOString() });
    expect(fake.of("sd9-live").deleted).toBe(false);
    // Agreeing flags are left alone.
    const before = fake.calls.length;
    await runUsageRollup(env, d(at(2 * HOUR), fake.vaultFetch), { onlyVault: "sd9-gone" });
    expect(fake.calls.slice(before).filter((c) => c.method === "PUT" && c.body && "deleted" in c.body)).toEqual([]);
  });

  test("an app key revoked while its vault is deleted still reaches the vault", async () => {
    const { userId, token } = await setup("sd10@example.com", ["sd10-v"]);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd10-v"), d(T0, fake.vaultFetch))).status).toBe(202);
    const jti = await seedVaultToken(userId, "sd10-v");
    const out = await revokeAppKey(db(), d(at(HOUR), fake.vaultFetch), userId, {
      name: "leaked", jti, vault_name: "sd10-v", can: "write", created_at: T0.toISOString(), expires_at: "2027-12-31T00:00:00.000Z", last_used_at: null, revoked_at: null, permissions: null,
    } as never);
    expect(out.refused_now).toBe(true);
    expect(fake.calls.some((c) => c.vault === "sd10-v" && c.path === "/api/internal/keys/revoke")).toBe(true);
  });

  test("past its window (or claimed) a deleted vault reads 'being erased', with no Undo", async () => {
    const { userId, token, read } = await setup("sd11@example.com", ["sd11-v"]);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd11-v"), d(T0, fake.vaultFetch))).status).toBe(202);
    const list = await json(await handleAccountVaultsList(db(), new Request(`${ISSUER}/account/vaults`, { headers: { authorization: `Bearer ${read}` } }), deps(() => at(25 * HOUR))));
    expect(list.deleted_vaults).toEqual([{ name: "sd11-v", deleted_at: T0.toISOString(), undo_until: at(24 * HOUR).toISOString(), erasing: true }]);
    const sid = await seedSession(userId);
    const page = await (await renderConsoleFor(db(), new Request(`${CANONICAL_ORIGIN}/console`, { headers: { cookie: `parachute_id_session=${sid}` } }), deps(() => at(25 * HOUR)), (await getUserById(db(), userId))!)).text();
    const at0 = page.indexOf('data-testid="deleted-vaults"');
    const section = page.slice(at0, page.indexOf("</div>", at0));
    expect(section).toContain("Being erased.");
    expect(section).not.toContain("undo-vault-delete");
  });

  test("the staging purge hook refuses a vault whose owner isn't a test (@example.com) account", async () => {
    const { id: userId } = await seedUser("tester@parachute.computer");
    await seedVault("sd12-real", userId);
    const token = await accountToken(userId);
    const fake = fakeVaults();
    expect((await handleAccountVaultDelete(db(), del(token, "sd12-real"), d(new Date(), fake.vaultFetch))).status).toBe(202);
    const hook = await app.fetch(new Request(`${ISSUER}/__test/vault-delete/sweep?vault=sd12-real`, { method: "POST" }), env);
    expect(hook.status).toBe(403);
    expect((await getVault(db(), "sd12-real"))?.deletePurgeClaimedAt).toBeNull();
  });
});

test("the undo window is 24 hours", () => {
  expect(VAULT_DELETE_UNDO_WINDOW_MS).toBe(24 * HOUR);
});
