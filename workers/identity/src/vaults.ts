/**
 * Vault ownership — the matrix the cloud previously lacked. A user may only
 * obtain a `vault:<name>:*` token for a vault they OWN (a row in `vaults`).
 * Enforcement lives at two points:
 *   1. authorize-time (oauth-authorize.ts) — auth-code issuance refuses an
 *      unowned named vault (clean OAuth error to the client);
 *   2. token-mint (oauth-token.ts) — before signing any access token, the
 *      subject must own every named vault in the scope (defense-in-depth: also
 *      covers refresh rotation + direct code redemption).
 *
 * Creation (the console) enforces the slug charset + a reserved-name list; the
 * ownership CHECK only asks "is there a row `name` owned by `userId`", so a
 * reserved / malformed name is refused there too (no row can exist for it).
 */
import { randomUUID } from "./crypto.ts";
import { VAULT_VERBS } from "./audience.ts";
import { parseComposedAccountScope } from "@openparachute/door-contract";

/**
 * Vault-name slug: lowercase alnum + hyphen, 2–63 chars, must start alnum.
 * Mirrors the hub's SURFACE_NAME_RE spirit (`^[a-z0-9][a-z0-9-]{1,62}$`). The
 * router/audience code accepts a looser `[A-Za-z0-9_-]+` for BACKWARD-compat
 * addressing, but new vaults are minted only through this stricter gate.
 */
export const VAULT_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

/**
 * Names that can never be a tenant vault — platform subdomains + words we want
 * to keep for first-party surfaces. A superset of the router's
 * RESERVED_SUBDOMAINS (index.ts) so a name reserved at the edge can't be claimed
 * here either. `demo` is reserved for NEW creation but grandfathered to the dev
 * user via the seed (see scripts/seed-dev-user.ts) so the dev smoke keeps working.
 */
export const RESERVED_VAULT_NAMES = new Set([
  "www", "api", "admin", "cloud", "identity", "id", "hub", "vault", "vaults",
  "mail", "smtp", "email", "dev", "demo", "u", "app", "apps", "help", "support",
  "status", "docs", "doc", "blog", "notes", "static", "assets", "cdn", "test",
  "staging", "prod", "production", "billing", "account", "accounts", "login",
  "logout", "signup", "signin", "console", "oauth", "auth", "well-known",
  "settings", "me", "root", "system",
]);

export interface Vault {
  name: string;
  ownerUserId: string;
  createdAt: string;
  /**
   * Non-null while the row exists SOLELY to receive an import (stamped by the
   * import door at creation, cleared on import success — migration 0019). The
   * import door's retry-reuse gate: only a still-pending row may be re-imported
   * into; a populated vault (NULL) gets the "already taken" refusal instead of
   * a blow-away.
   */
  importPendingAt: string | null;
  /**
   * The immutable identity behind the (renameable-in-future) `name` slug —
   * identity-keying groundwork for handles/sharing (migration 0020). Every row
   * `createVault` mints carries one; typed nullable only to stay honest about
   * legacy rows from before the migration's backfill ran (should never be null
   * in practice once the migration has applied — see the migration file).
   */
  vaultId: string | null;
  /**
   * Non-null while the vault is soft-deleted (T-700 F3, migration 0040): the owner asked to delete it at this time and
   * has 24 hours to undo (vault-delete.ts). The row stays so the name stays reserved and the account purge still finds
   * it. Every reader that shows, counts or operates on ACTIVE vaults filters on this; the low-level helpers here
   * ({@link getVault}, {@link listVaultsForOwner}) return every row on purpose.
   */
  deletedAt: string | null;
  /** Set once the hourly purge has claimed this soft-deleted vault; undo is refused from then on. */
  deletePurgeClaimedAt: string | null;
}

interface Row {
  name: string;
  owner_user_id: string;
  created_at: string;
  import_pending_at: string | null;
  vault_id: string | null;
  deleted_at?: string | null;
  delete_purge_claimed_at?: string | null;
}

function rowToVault(r: Row): Vault {
  return {
    name: r.name,
    ownerUserId: r.owner_user_id,
    createdAt: r.created_at,
    importPendingAt: r.import_pending_at ?? null,
    vaultId: r.vault_id ?? null,
    deletedAt: r.deleted_at ?? null,
    deletePurgeClaimedAt: r.delete_purge_claimed_at ?? null,
  };
}

/** Whether a vault is live (not soft-deleted). The filter every active list, count and operate-gate applies. */
export function isActiveVault(v: Pick<Vault, "deletedAt">): boolean {
  return v.deletedAt === null;
}

export type VaultNameError = "invalid_slug" | "reserved";

/**
 * Validate a candidate vault name (creation-time). Returns the canonical
 * (lowercased) name or a reason. Whitespace is trimmed; case is folded before
 * both the slug test and the reserved check.
 */
export function validateVaultName(raw: string): { ok: true; name: string } | { ok: false; reason: VaultNameError } {
  const name = raw.trim().toLowerCase();
  if (!VAULT_SLUG_RE.test(name)) return { ok: false, reason: "invalid_slug" };
  if (RESERVED_VAULT_NAMES.has(name)) return { ok: false, reason: "reserved" };
  return { ok: true, name };
}

export class VaultNameTakenError extends Error {
  constructor(name: string) {
    super(`vault "${name}" already exists`);
    this.name = "VaultNameTakenError";
  }
}
export class VaultNameInvalidError extends Error {
  constructor(public readonly reason: VaultNameError, name: string) {
    super(`vault name "${name}" rejected: ${reason}`);
    this.name = "VaultNameInvalidError";
  }
}

export async function getVault(db: D1Database, name: string): Promise<Vault | null> {
  const row = await db.prepare("SELECT * FROM vaults WHERE name = ?").bind(name.toLowerCase()).first<Row>();
  return row ? rowToVault(row) : null;
}

/**
 * EVERY vault row the owner has, soft-deleted ones included (T-700 F3). Deliberately unfiltered: the account purge
 * (account-delete.ts) walks this list to destroy every vault, and a filtered list would leave a soft-deleted vault's
 * storage behind forever. A caller that shows or operates on live vaults filters with {@link isActiveVault}.
 */
export async function listVaultsForOwner(db: D1Database, ownerUserId: string): Promise<Vault[]> {
  const res = await db
    .prepare("SELECT * FROM vaults WHERE owner_user_id = ? ORDER BY created_at ASC")
    .bind(ownerUserId)
    .all<Row>();
  return (res.results ?? []).map(rowToVault);
}

/** The owner's LIVE vaults (not soft-deleted, T-700 F3), oldest first: what every list a person sees or picks from shows. */
export async function listActiveVaultsForOwner(db: D1Database, ownerUserId: string): Promise<Vault[]> {
  return (await listVaultsForOwner(db, ownerUserId)).filter(isActiveVault);
}

/**
 * How many LIVE vaults `ownerUserId` owns — the vault-limit gate (plans.ts vaultLimitFor) reads this. A soft-deleted
 * vault doesn't count (T-700 F3): deleting a vault frees its slot at once, and undo is allowed even over the limit.
 * `includeDeleted` counts every row (the operator's view of an account).
 */
export async function countVaultsForOwner(
  db: D1Database,
  ownerUserId: string,
  opts: { includeDeleted?: boolean } = {},
): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM vaults WHERE owner_user_id = ?${opts.includeDeleted ? "" : " AND deleted_at IS NULL"}`)
    .bind(ownerUserId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Whether `userId` owns a LIVE vault named `name` — the gate every operate-on-a-vault route runs (token mint, app
 * keys, grants, connections, import, snapshots, restore, OAuth). A soft-deleted vault answers false (T-700 F3), so
 * nothing new is minted for, granted on, or written into it during its undo window; the same neutral refusal an
 * unknown vault gets. Only the delete and undo routes ask about a deleted vault, and they read the row themselves.
 */
export async function userOwnsVault(db: D1Database, userId: string, name: string): Promise<boolean> {
  const v = await getVault(db, name);
  return v !== null && v.ownerUserId === userId && isActiveVault(v);
}

export interface VaultDeleteD1Summary {
  vaultRowsDeleted: number;
  usageRowsDeleted: number;
  snapshotRowsDeleted: number;
  tokensRevoked: number;
  grantsRewritten: number;
  grantsDropped: number;
}

/**
 * The needle matching any scope string that CONTAINS the `vault:<name>:`
 * segment prefix — the cheap D1-side CANDIDATE filter for the delete cascade,
 * never the authority (see {@link deleteVaultD1Rows}). Matched with
 * `instr(lower(scopes), ?)`, not LIKE: D1 refuses a LIKE pattern over 50
 * bytes, and `%vault:<name>:%` passes that for any name of 42+ characters
 * (names may be 63). `lower()` keeps LIKE's ASCII case-folding, so the
 * candidate set is still a superset; `instr` has no wildcards to escape.
 */
function vaultScopeNeedle(vaultName: string): string {
  return `vault:${vaultName}:`;
}

/** The scope strings in a space-delimited scope column, as an array. */
function splitScopes(scopes: string): string[] {
  return scopes.split(" ").filter((s) => s.length > 0);
}

/**
 * Remove the identity-side rows for one owned vault after the vault worker has
 * erased the DO and its R2 prefix. Ports the self-hosted hub twin's cascade
 * (`handleDeleteVault` → `revokeTokensNamingVault` + `rewriteGrantsRemovingVault`)
 * onto D1, in the same order — identity artifacts first, ownership claim last,
 * because revocation is the safe direction if a later step fails.
 *
 * MATCHING IS EXACT SCOPE-SEGMENT COMPARISON, NEVER `LIKE` — the twin's rule,
 * kept here. A scope names this vault iff it parses as the three-part
 * `vault:<name>:<verb>` grammar ({@link vaultScopeName}) with `<name>` equal;
 * a substring hit is not enough. The one adaptation for D1 is that a substring
 * test (`instr`, {@link vaultScopeNeedle}) PRE-FILTERS which rows are read (the hub reads the whole unrevoked
 * registry into memory; cloud's is multi-tenant and must not). That is sound in
 * exactly one direction: every true match contains the `vault:<name>:` substring,
 * so the substring test is a superset — it can over-fetch candidates, never miss one,
 * and the JS check discards the extras. Do not promote the substring test to the
 * decision; `xvault:foo:read` and `account:<id>:vaults:foo:read` are precisely
 * the strings that must survive it.
 *
 * Grants are REWRITTEN, not dropped, when they name the vault — a `grants` row
 * is keyed (user, client) and its scope set spans every vault that user ever
 * approved for that client, so dropping the row over one vault would silently
 * revoke the client's consent on the user's OTHER vaults. The row is deleted
 * only when the rewrite empties it. This also closes the re-create hole: a
 * client that held `vault:<name>:read` must face the consent screen again if a
 * vault of that name is ever created anew.
 *
 * Token registry rows are retained and marked `revoked_at`, matching the
 * identity worker's existing revocation-list convention. Only rows that were
 * still live contribute to `tokensRevoked`, so a retry after a D1 failure is
 * idempotent — as are the row deletes.
 *
 * Every write runs in ONE D1 batch (D1 has no interactive transaction; a batch
 * is the atomic unit). A batch failure therefore leaves the whole cascade
 * available for a retry, which matters because the preceding vault destroy is
 * intentionally irreversible but itself idempotent. The two candidate SELECTs
 * run before it and write nothing.
 *
 * COMPOSED ACCOUNT SCOPES (T-318). Cloud also has its own per-vault account
 * scopes with no hub counterpart: `account:<owner>:vaults:<name>` (legacy
 * consent-narrowed) and `account:<owner>:vaults:<name>:<verb>` (composed).
 * They are inert against a deleted vault, but before this they would have
 * covered a SAME-NAME vault the owner created later, with no fresh consent.
 * They are now swept exactly like the three-part form: a token naming one is
 * revoked, a grant naming one is rewritten without it (dropped if emptied).
 * Only the OWNER's composed scopes for THIS name match — the wildcard
 * `account:<owner>:vaults:*:<verb>` is a grant over "every vault I own" and
 * deliberately survives, and so does `vault-create`. Why a rewrite is safe
 * against `recordGrant`'s family-replace: the rewrite only ever REMOVES
 * scopes, so the next consent for this client compares against a strictly
 * narrower family, re-prompts for the dead name, and revokes on the move —
 * the safe direction on every path.
 *
 * Operator alert dedupe rows keyed `…:<name>` (vault-call.ts
 * `internal-config-caps-malformed:<name>`) go too: the vault they describe no
 * longer exists, and the name may be someone else's tomorrow.
 */
export async function deleteVaultD1Rows(
  db: D1Database,
  ownerUserId: string,
  name: string,
  now: Date = new Date(),
): Promise<VaultDeleteD1Summary> {
  const vaultName = name.toLowerCase();
  const needle = vaultScopeNeedle(vaultName);
  // `instr`, not LIKE, for the composed family: D1 caps LIKE pattern length
  // and `account:<uuid>:vaults:<name>` is longer than that cap. Still only a
  // superset prefilter — the JS check below is the decision.
  const composedNeedle = `account:${ownerUserId}:vaults:${vaultName}`;
  const namesThisVault = (scope: string): boolean =>
    vaultScopeName(scope) === vaultName || composedScopeNamesVault(scope, ownerUserId, vaultName);

  const [tokenCandidates, grantCandidates, composedTokens, composedGrants, clientCandidates] = await Promise.all([
    db
      .prepare("SELECT jti, scopes FROM tokens WHERE revoked_at IS NULL AND instr(lower(scopes), ?) > 0")
      .bind(needle)
      .all<{ jti: string; scopes: string }>(),
    db
      .prepare("SELECT user_id, client_id, scopes FROM grants WHERE instr(lower(scopes), ?) > 0")
      .bind(needle)
      .all<{ user_id: string; client_id: string; scopes: string }>(),
    db
      .prepare("SELECT jti, scopes FROM tokens WHERE revoked_at IS NULL AND user_id = ? AND instr(scopes, ?) > 0")
      .bind(ownerUserId, composedNeedle)
      .all<{ jti: string; scopes: string }>(),
    db
      .prepare("SELECT user_id, client_id, scopes FROM grants WHERE user_id = ? AND instr(scopes, ?) > 0")
      .bind(ownerUserId, composedNeedle)
      .all<{ user_id: string; client_id: string; scopes: string }>(),
    // DCR client registrations echo the scopes a connector asked for at
    // registration — `vault:<name>:read …` — so the deleted vault's NAME sat in
    // `clients.scopes` after everything else was gone (found by the T-318
    // end-to-end purge report). The column is informational (echoed in the
    // DCR response, never enforced), so dropping the dead name's scopes from
    // it changes no authorization.
    db
      .prepare("SELECT client_id, scopes FROM clients WHERE instr(lower(scopes), ?) > 0")
      .bind(needle)
      .all<{ client_id: string; scopes: string }>(),
  ]);

  const jtis = [
    ...new Set(
      [...(tokenCandidates.results ?? []), ...(composedTokens.results ?? [])]
        .filter((r) => splitScopes(r.scopes).some(namesThisVault))
        .map((r) => r.jti),
    ),
  ];
  const grantRows = new Map<string, { user_id: string; client_id: string; scopes: string }>();
  for (const r of [...(grantCandidates.results ?? []), ...(composedGrants.results ?? [])]) {
    grantRows.set(`${r.user_id}\u0000${r.client_id}`, r);
  }

  const statements: D1PreparedStatement[] = [];

  // Revoke in chunks: SQLite caps bound parameters (~999), and a busy account
  // can hold more live vault tokens than one IN-list should carry.
  const REVOKE_CHUNK = 100;
  const revokeStatementCount = Math.ceil(jtis.length / REVOKE_CHUNK);
  for (let i = 0; i < jtis.length; i += REVOKE_CHUNK) {
    const chunk = jtis.slice(i, i + REVOKE_CHUNK);
    statements.push(
      db
        .prepare(
          `UPDATE tokens SET revoked_at = ? WHERE revoked_at IS NULL AND jti IN (${chunk.map(() => "?").join(", ")})`,
        )
        .bind(now.toISOString(), ...chunk),
    );
  }

  let grantsRewritten = 0;
  let grantsDropped = 0;
  for (const row of grantRows.values()) {
    const scopes = splitScopes(row.scopes);
    const kept = scopes.filter((s) => !namesThisVault(s));
    if (kept.length === scopes.length) continue; // substring over-fetch — not a real match.
    if (kept.length === 0) {
      statements.push(
        db.prepare("DELETE FROM grants WHERE user_id = ? AND client_id = ?").bind(row.user_id, row.client_id),
      );
      grantsDropped++;
    } else {
      statements.push(
        db
          .prepare("UPDATE grants SET scopes = ? WHERE user_id = ? AND client_id = ?")
          .bind(kept.join(" "), row.user_id, row.client_id),
      );
      grantsRewritten++;
    }
  }

  for (const row of clientCandidates.results ?? []) {
    const scopes = splitScopes(row.scopes);
    const kept = scopes.filter((s) => vaultScopeName(s) !== vaultName);
    if (kept.length === scopes.length) continue;
    statements.push(db.prepare("UPDATE clients SET scopes = ? WHERE client_id = ?").bind(kept.join(" "), row.client_id));
  }

  statements.push(
    // T-476 sharing: the people on it end with it (their rows stay, ended, for their names), and its open invites are
    // taken back; by this vault's own id, read before its row goes below. Their tokens naming it are revoked above.
    db.prepare("UPDATE vault_members SET ended_at = ?, ended_how = 'vault_deleted' WHERE vault_id = (SELECT vault_id FROM vaults WHERE name = ? AND owner_user_id = ?) AND ended_at IS NULL").bind(now.toISOString(), vaultName, ownerUserId),
    db.prepare("UPDATE vault_invites SET state = 'taken_back', closed_at = ? WHERE vault_id = (SELECT vault_id FROM vaults WHERE name = ? AND owner_user_id = ?) AND state = 'open'").bind(now.toISOString(), vaultName, ownerUserId),
  );

  // What anyone said of it for their AI (vault-words.ts): a vault that takes the name later inherits none of it.
  // Before `mirrorsAt`: the counts below are read by position from there.
  statements.push(db.prepare("DELETE FROM vault_words WHERE vault_ref = ?").bind(vaultName));
  // T-668 3.1: everyone's push mutes of this vault (migration 0041), by its own id, read before its row goes below.
  statements.push(
    db.prepare("DELETE FROM push_mutes WHERE vault_id = (SELECT vault_id FROM vaults WHERE name = ? AND owner_user_id = ?)").bind(vaultName, ownerUserId),
  );

  const mirrorsAt = statements.length;
  statements.push(
    db.prepare("DELETE FROM vault_usage WHERE vault_name = ?").bind(vaultName),
    db.prepare("DELETE FROM vault_snapshots WHERE vault_name = ?").bind(vaultName),
    db.prepare("DELETE FROM vaults WHERE name = ? AND owner_user_id = ?").bind(vaultName, ownerUserId),
    // The exact key vault-call.ts raises for this vault: a bare `:<name>`
    // suffix also matched unrelated alerts (`snapshot:failed`, `errors:5xx`).
    db.prepare("DELETE FROM ops_alerts WHERE key IN (?, ?)").bind(`internal-config-caps-malformed:${vaultName}`, `vault-purge:${vaultName}`),
  );

  const results = await db.batch(statements);
  let tokensRevoked = 0;
  for (let i = 0; i < revokeStatementCount; i++) tokensRevoked += results[i]?.meta.changes ?? 0;
  return {
    tokensRevoked,
    grantsRewritten,
    grantsDropped,
    usageRowsDeleted: results[mirrorsAt]?.meta.changes ?? 0,
    snapshotRowsDeleted: results[mirrorsAt + 1]?.meta.changes ?? 0,
    vaultRowsDeleted: results[mirrorsAt + 2]?.meta.changes ?? 0,
  };
}

/**
 * Claim a vault name for a user. Validates slug + reserved, then inserts. Throws
 * VaultNameInvalidError (bad name) or VaultNameTakenError (name already owned by
 * anyone — the PK collision). The DO comes into existence on first access.
 *
 * `opts.importPending` (import door only): stamp `import_pending_at` IN the
 * insert — atomically, so a crash can never leave an import-created row without
 * its flag (a flagless row refuses reuse, stranding the name). Cleared via
 * {@link clearImportPending} on import success; every other creation path
 * leaves it NULL.
 *
 * `opts.pending: "restore"` (restore door only) stamps the same column with
 * {@link RESTORE_PENDING_PREFIX} + the time, so each door reuses only its own
 * unfinished vault: a restore never replays into a failed import, and an
 * upload never lands on a failed restore. The column is TEXT and otherwise
 * only checked for NULL.
 *
 * `opts.pending: "operator"` (the operator import, ops-vault-import.ts) stamps
 * {@link OPERATOR_PENDING_PREFIX} the same way: only that door may replay into,
 * add files to or finish such a vault.
 *
 * Every insert also mints a `vault_id` (migration 0020) — the immutable
 * identity groundwork for handles/sharing. `randomUUID()` (opaque, 122 bits of
 * randomness) is plenty collision-resistant for this fleet size; a UNIQUE
 * index on the column is the belt.
 */
export async function createVault(
  db: D1Database,
  rawName: string,
  ownerUserId: string,
  now: Date = new Date(),
  opts: { importPending?: boolean; pending?: "import" | "restore" | "operator" } = {},
): Promise<Vault> {
  const check = validateVaultName(rawName);
  if (!check.ok) throw new VaultNameInvalidError(check.reason, rawName);
  const name = check.name;
  const createdAt = now.toISOString();
  const pending = opts.pending ?? (opts.importPending === true ? "import" : undefined);
  const importPendingAt =
    pending === "restore"
      ? `${RESTORE_PENDING_PREFIX}${createdAt}`
      : pending === "operator"
        ? `${OPERATOR_PENDING_PREFIX}${createdAt}`
        : pending === "import"
          ? createdAt
          : null;
  const vaultId = randomUUID();
  try {
    await db
      .prepare(
        "INSERT INTO vaults (name, owner_user_id, created_at, import_pending_at, vault_id) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(name, ownerUserId, createdAt, importPendingAt, vaultId)
      .run();
  } catch (err) {
    // UNIQUE/PK collision → the name is taken (by this user or another). (A
    // vault_id collision would also land here — indistinguishable by message,
    // but at 122 bits of randomness this branch is name-collision in practice.)
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE|constraint|PRIMARY/i.test(msg)) throw new VaultNameTakenError(name);
    throw err;
  }
  return { name, ownerUserId, createdAt, importPendingAt, vaultId, deletedAt: null, deletePurgeClaimedAt: null };
}

/** Marks an `import_pending_at` value as the restore door's (see {@link createVault}). */
export const RESTORE_PENDING_PREFIX = "restore:";

/** Whether a vault is an unfinished restore target the restore door may replay into again. */
export function isRestorePending(v: Vault): boolean {
  return v.importPendingAt !== null && v.importPendingAt.startsWith(RESTORE_PENDING_PREFIX);
}

/** Whether a vault is an unfinished import the import door may replay into again. */
export function isImportPending(v: Vault): boolean {
  return (
    v.importPendingAt !== null &&
    !v.importPendingAt.startsWith(RESTORE_PENDING_PREFIX) &&
    !v.importPendingAt.startsWith(OPERATOR_PENDING_PREFIX)
  );
}

/** Marks an `import_pending_at` value as the operator import's (see {@link createVault}). */
export const OPERATOR_PENDING_PREFIX = "operator:";

/** Whether a vault is an operator import not yet finished (ops-vault-import.ts). */
export function isOperatorImportPending(v: Vault): boolean {
  return v.importPendingAt !== null && v.importPendingAt.startsWith(OPERATOR_PENDING_PREFIX);
}

/**
 * Clear the import-pending marker after a SUCCESSFUL import — the vault now
 * holds real content, so the import door's retry-reuse gate must close (a later
 * import naming this vault gets the "already taken" refusal, never a blow-away).
 * Owner-scoped for defense-in-depth (a mismatched owner is a no-op).
 */
export async function clearImportPending(db: D1Database, name: string, ownerUserId: string): Promise<void> {
  await db
    .prepare("UPDATE vaults SET import_pending_at = NULL WHERE name = ? AND owner_user_id = ?")
    .bind(name.toLowerCase(), ownerUserId)
    .run();
}

/**
 * Whether a composed ACCOUNT scope names exactly this owner's vault: the
 * legacy `account:<owner>:vaults:<name>` or the composed
 * `account:<owner>:vaults:<name>:<verb>`. The wildcard and every other
 * account's scopes never match (T-318).
 */
export function composedScopeNamesVault(scope: string, ownerUserId: string, vaultName: string): boolean {
  const parsed = parseComposedAccountScope(scope);
  if (!parsed || parsed.id !== ownerUserId) return false;
  return (parsed.kind === "legacy-vault" || parsed.kind === "vault") && parsed.vault.toLowerCase() === vaultName;
}

/**
 * The vault a single scope NAMES, or null when it names none. The one place the
 * `vault:<name>:<verb>` grammar is decided — twin of the hub's `vaultScopeName`.
 * Returns null for an unnamed vault scope (`vault:read`), for a non-vault scope,
 * and for every ACCOUNT scope family (`account:<id>:vaults:<name>:<verb>` has
 * five parts and a `vaults` head, so it can never be mistaken for this one).
 */
export function vaultScopeName(scope: string): string | null {
  const parts = scope.split(":");
  if (parts.length === 3 && parts[0] === "vault" && parts[1] && parts[2] && VAULT_VERBS.has(parts[2])) {
    return parts[1];
  }
  return null;
}

/** The distinct named vaults referenced by a scope set (`vault:<name>:<verb>`). */
export function namedVaultsInScopes(scopes: readonly string[]): string[] {
  const names = new Set<string>();
  for (const s of scopes) {
    const named = vaultScopeName(s);
    if (named !== null) names.add(named);
  }
  return Array.from(names);
}


/**
 * A person's level on a vault someone else owns (T-476, sharing by email; vault-members.ts): `"read"` or `"write"`
 * while they are a member in force, else null. Read live on every mint, never trusted from a token: the member row in
 * force, the vault still the very vault they were let into (same `vault_id`) AND still owned by the account that let
 * them in (a handover ends every member; this is the second lock), not mid-import, and both accounts live with the
 * member's address proven. Never admin: a member is never more than `write`.
 */
export async function memberLevel(
  db: D1Database,
  userId: string,
  name: string,
  opts: { includeDeleted?: boolean } = {},
): Promise<"read" | "write" | null> {
  const row = await db
    .prepare(
      `SELECT m.can AS can FROM vault_members m
         JOIN vaults v ON v.vault_id = m.vault_id AND v.owner_user_id = m.owner_user_id
         JOIN users o ON o.id = m.owner_user_id AND o.deleted_at IS NULL AND o.suspended_at IS NULL
         JOIN users u ON u.id = m.user_id AND u.deleted_at IS NULL AND u.suspended_at IS NULL AND u.email_verified = 1
        WHERE v.name = ? AND m.user_id = ? AND m.ended_at IS NULL AND v.import_pending_at IS NULL${opts.includeDeleted ? "" : " AND v.deleted_at IS NULL"} AND m.user_id <> v.owner_user_id`,
    )
    .bind(name.toLowerCase(), userId)
    .first<{ can: string }>();
  return row?.can === "write" ? "write" : row?.can === "read" ? "read" : null;
}

const VERB_RANK: Record<string, number> = { read: 0, write: 1, admin: 2 };

/**
 * The named vaults in `scopes` this subject may NOT be minted a token for: neither owned, nor (when `members` is true)
 * a vault they are a member of at a level that covers every verb asked for it. A member is never minted admin. The
 * one chokepoint for both OAuth mint paths and the authorize gates; `members` is true only for Parachute's own web
 * app (oauth-authorize.ts / oauth-token.ts decide), so no other app reaches a shared vault in this slice.
 */
export async function unreachableNamedVaults(
  db: D1Database,
  userId: string,
  scopes: readonly string[],
  opts: { members: boolean; softDeletedOwned?: boolean },
): Promise<string[]> {
  const out: string[] = [];
  for (const name of namedVaultsInScopes(scopes)) {
    if (await userOwnsVault(db, userId, name)) continue;
    if (opts.softDeletedOwned) {
      const v = await getVault(db, name);
      if (v && v.ownerUserId === userId) continue;
    }
    if (opts.members) {
      // Refresh rotation (softDeletedOwned) keeps a member's sign-in through a soft-deleted vault's window too.
      const level = await memberLevel(db, userId, name, { includeDeleted: opts.softDeletedOwned === true });
      const asked = scopes.filter((s) => vaultScopeName(s) === name).map((s) => s.split(":")[2]!);
      if (level !== null && asked.every((v) => (VERB_RANK[v] ?? 9) <= VERB_RANK[level]!)) continue;
    }
    out.push(name);
  }
  return out;
}
