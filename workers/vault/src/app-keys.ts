/**
 * App keys at the vault (T-414, Parachute 0.9.1): what one vault's Durable Object knows about the named,
 * long-lived keys its owner minted for apps at the identity worker (`/account/keys`, client_id
 * `parachute-app-key`, one vault, read or write, never admin).
 *
 *   - **Revoked here, refused now.** When the owner revokes a key, identity tells this vault's DO
 *     (`POST /api/internal/keys/revoke`, first-party only) and the DO refuses that jti on its very next request,
 *     on every door (REST, MCP, the landing, the WS socket). The public revocation list still carries the jti
 *     (every isolate's 60 s cache picks it up), so a failed push only delays the refusal to that minute. Kept
 *     until the key would have expired anyway, then dropped.
 *   - **Last use.** Each authenticated request with an app key notes the time, written to storage at most once a
 *     minute per key (a busy Arcade worker costs one row write a minute, not one per reaction). Identity reads it
 *     back (`GET /api/internal/keys/used`) when the owner lists their keys.
 *
 * Both live in DO key-value storage (two keys), never in the vault's SQLite: the vault's schema, table count and
 * exports don't change (the health-counter rule).
 */
export const APP_KEY_CLIENT_ID = "parachute-app-key";
/**
 * DO key: this vault materialized but its first-request bookkeeping hasn't run yet; it runs on the first
 * authenticated request (vault-do.ts seedIfPending), or never if a bare create lands first. It seeded the welcome
 * notes until T-476; now it only marks the vault set up. Lives here beside the other T-414 keys.
 */
export const SEED_PENDING_KEY = "welcome_seed_pending";
export const KEY_USE_INTERVAL_MS = 60_000;
const REVOKED_KEY = "app_keys_revoked";
const USED_KEY = "app_keys_used";
/**
 * DO key (T-592 S3-F1): epoch ms of this vault's latest erase (POST /api/internal/destroy). The one key an erase
 * leaves behind, written right after `deleteAll()`, and kept for good: through a cold wake, and through a later bare
 * create of the same name by its next owner. Every token issued at or before that second is refused here, on every
 * door, so a token from before the erase (a 15-minute vault token, an app key whose vault-side revocation the erase
 * wiped) can neither bring the erased vault back nor reach the next owner's vault of the same name.
 */
export const DESTROYED_AT_KEY = "destroyed_at";
/** DO key (T-446): subjects a handover named, subject → {@link OwnerMark}; see {@link AppKeyLedger.handover}. */
const OWNER_CUTS_KEY = "owner_cuts";
interface OwnerMark {
  /** The subject handed this vault away and hasn't been handed it back: all its tokens are refused. */
  barred: boolean;
  /** Epoch ms of the handover that set this mark (newer handovers win). */
  at: number;
  /** Epoch s: once unbarred, tokens issued at or before this are still refused (they predate the hand-away). */
  cut?: number;
}

export class AppKeyLedger {
  private revoked: Record<string, string> | null = null; // jti → expires_at (ISO)
  private cuts: Record<string, OwnerMark> | null = null;
  private used: Record<string, { at: string; exp: number | null }> | null = null; // jti → last use, key's exp (s)
  private destroyedAt: number | null | undefined = undefined; // epoch ms of the latest erase; null: never erased

  constructor(private readonly storage: DurableObjectStorage) {}

  private async revokedMap(): Promise<Record<string, string>> {
    this.revoked ??= (await this.storage.get<Record<string, string>>(REVOKED_KEY)) ?? {};
    return this.revoked;
  }

  private async usedMap(): Promise<Record<string, { at: string; exp: number | null }>> {
    this.used ??= (await this.storage.get<Record<string, { at: string; exp: number | null }>>(USED_KEY)) ?? {};
    return this.used;
  }

  async isRevoked(jti: string): Promise<boolean> {
    return jti in (await this.revokedMap());
  }

  /** Record a revocation (idempotent). Entries past their key's expiry are dropped: the JWT's own `exp` refuses those. */
  async revoke(jti: string, expiresAt: string, now: Date = new Date()): Promise<void> {
    const map = await this.revokedMap();
    const stamp = now.toISOString();
    for (const [k, exp] of Object.entries(map)) if (exp <= stamp) delete map[k];
    map[jti] = expiresAt;
    await this.storage.put(REVOKED_KEY, map);
    const used = await this.usedMap();
    if (jti in used) {
      delete used[jti];
      await this.storage.put(USED_KEY, used);
    }
  }

  /**
   * Note that `jti` (expiring at `exp`, epoch seconds) was just used; one storage write per key per minute at most.
   * Each write drops the entries of keys that have expired, so the map holds live keys only.
   */
  async noteUse(jti: string, exp: number | null, now: Date = new Date()): Promise<void> {
    const used = await this.usedMap();
    const last = used[jti];
    if (last && now.getTime() - Date.parse(last.at) < KEY_USE_INTERVAL_MS) return;
    const nowSec = now.getTime() / 1000;
    for (const [k, v] of Object.entries(used)) if (v.exp !== null && v.exp <= nowSec) delete used[k];
    used[jti] = { at: now.toISOString(), exp };
    await this.storage.put(USED_KEY, used);
  }

  /** jti → last use (ISO), for identity's key list. */
  async lastUsed(): Promise<Record<string, string>> {
    return Object.fromEntries(Object.entries(await this.usedMap()).map(([k, v]) => [k, v.at]));
  }

  private async cutsMap(): Promise<Record<string, OwnerMark>> {
    this.cuts ??= (await this.storage.get<Record<string, OwnerMark>>(OWNER_CUTS_KEY)) ?? {};
    return this.cuts;
  }

  /**
   * A handover (T-446) at `at` (epoch ms): from now on the previous owner `from` is BARRED here — every token whose
   * subject it is is refused, whenever it was issued (an app key, an OAuth access token, a vault token the account
   * minted, one minted by a request that checked ownership just before the handover and signed just after, a socket
   * already open). The new owner `to` is unbarred if an earlier handover barred it, but its tokens issued before
   * that earlier handover stay refused. Each subject keeps the time of the latest handover that named it, and an
   * older one never overrides a newer one, so pushes that arrive out of order or are replayed land the same way.
   * Kept for good: one small entry per subject. True when the marks changed (a stale or repeated push changes nothing).
   */
  async handover(from: string, to: string, at: number): Promise<boolean> {
    const map = await this.cutsMap();
    const changed = [this.markIn(map, from, true, at), this.markIn(map, to, false, at)].some(Boolean);
    if (changed) await this.storage.put(OWNER_CUTS_KEY, map);
    return changed;
  }

  /**
   * A person on this vault (T-476, sharing by email): `barred` when their membership ends (End, Leave, a handover, an
   * account delete), so every token of theirs is refused from the next request, whatever app holds it and whenever it
   * was issued; unbarred when they are let in again, with their tokens from before still refused (the same marks as a
   * handover, ordered by `at` the same way). True when the marks changed.
   */
  async member(subject: string, barred: boolean, at: number): Promise<boolean> {
    const map = await this.cutsMap();
    const changed = this.markIn(map, subject, barred, at);
    if (changed) await this.storage.put(OWNER_CUTS_KEY, map);
    return changed;
  }

  /** Set one subject's mark at `at` unless a newer one stands: barred (and cut at `at`), or unbarred keeping its cut. */
  private markIn(map: Record<string, OwnerMark>, subject: string, barred: boolean, at: number): boolean {
    const was = map[subject];
    if (was && at <= was.at) return false;
    map[subject] = barred ? { barred: true, at, cut: Math.floor(at / 1000) } : { barred: false, at, ...(was?.cut !== undefined ? { cut: was.cut } : {}) };
    return true;
  }

  /**
   * Record an erase at `at` (epoch ms), after the storage it erased is gone: `deleteAll()` dropped this ledger's maps,
   * so they are forgotten here too. A later erase only moves the cut forward.
   */
  async markDestroyed(at: number): Promise<void> {
    const was = await this.erasedAt();
    const mark = was !== null && was > at ? was : at;
    this.revoked = {};
    this.cuts = {};
    this.used = {};
    this.destroyedAt = mark;
    await this.storage.put(DESTROYED_AT_KEY, mark);
  }

  /** Epoch ms of this vault's latest erase, or null if it was never erased. */
  async erasedAt(): Promise<number | null> {
    if (this.destroyedAt === undefined) this.destroyedAt = (await this.storage.get<number>(DESTROYED_AT_KEY)) ?? null;
    return this.destroyedAt;
  }

  /**
   * Whether a token predates this vault's latest erase: issued at or before the erase's second (JWT `iat` is epoch
   * SECONDS; the mark is ms), or with no `iat` at all. The operator bearer (test/staging only, no JWT) is exempt.
   * Whole seconds, on two clocks (identity's for `iat`, this object's for the mark), both Cloudflare's: a token
   * minted in the erase's own second is refused too (fail closed; the next owner's app mints again), and a skew of a
   * second or more between the two would let through one minted just before the erase. Identity mints nothing for a
   * name between the erase and its rows' delete (the account is tombstoned; a deleted vault is no owned vault,
   * identity vaults.ts userOwnsVault).
   */
  async predatesErase(t: { jti: string | null; via?: string | null; iat?: number | null }): Promise<boolean> {
    if (t.via === "operator" && t.jti === null) return false;
    const at = await this.erasedAt();
    if (at === null) return false;
    return t.iat == null || t.iat <= Math.floor(at / 1000);
  }

  /**
   * Whether this vault refuses a token: it predates the vault's erase, its key was revoked here, or a handover
   * barred or cut its subject.
   */
  async refuses(t: { jti: string | null; actor: string | null; iat?: number | null; via?: string | null }): Promise<boolean> {
    if (await this.predatesErase(t)) return true;
    if (t.jti && (await this.isRevoked(t.jti))) return true;
    if (!t.actor) return false;
    const mark = (await this.cutsMap())[t.actor];
    if (!mark) return false;
    if (mark.barred) return true;
    return mark.cut !== undefined && (t.iat == null || t.iat <= mark.cut);
  }
}
