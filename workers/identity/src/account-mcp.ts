/**
 * The account-level MCP tools (Wave A PR3; writes added in 0.9.1, T-446) — the payload behind the account-MCP
 * door. Read and create tools, plus the record writes (and their old note names) shown only to a connection that can write somewhere
 * ({@link toolsFor}), ONE tenant key (the account id from the validated bearer),
 * and the enforcement seam PR2 deferred: **coverage resolves by OWNERSHIP at
 * request time, never by scope-name alone.**
 *
 *   - `list-vaults`   — the coverage set (the account's granted, currently-owned
 *     vaults) with usage + `covered: "all" | "listed"`.
 *   - `create-vault`  — the EXACT REST-create machinery inline (plan vault-count
 *     cap, `createVault`, best-effort cap push). Returns `{ name, url }` and
 *     NEVER a vault_token (a token in model context is a credential leak).
 *   - `query-records` (and its old name `query-notes`) — the vault's own query tool, every argument passed on: an
 *     optional `vault` targets one vault; omitted → every vault of the person's own the connection covers, per-vault
 *     attribution, no cross-vault ranking (a semantic or hybrid search, `aggregate`, `cursor` and the like need `vault`;
 *     see runQuery).
 *   - `create-record` / `update-record` / `delete-record` (and the old note names) — the vault's own tools, forwarded through
 *     one hop at write to the ONE vault the call names in `vault` (required), only where this connection's level on
 *     that vault ({@link keyLevelOnVault}, THE LEVEL SEAM) is write or more, stamped with the key that made it.
 *
 * THE OWNERSHIP SEAM (hard requirement from the PR2 review). Every tool call
 * computes the coverage set LIVE as `buildAccountConnectionGrant(scopes, sub)` ∩
 * `listActiveVaultsForOwner(sub)` — {@link resolveCoverage}. A narrowed grant naming a
 * since-deleted (or re-registered-to-someone-else) vault silently DROPS it
 * (fail-closed); a blanket grant means every vault the account CURRENTLY owns,
 * resolved fresh each call (future vaults auto-included). The 4-part scope names
 * are never trusted as an access grant on their own.
 *
 * VAULTS SHARED WITH THE PERSON (T-476 several vaults, Aaron 11-30) are the one thing outside ownership this door
 * reaches: a vault another account shares with them on this door ({@link sharedTarget}) or one on another door
 * ({@link doorTarget}). Only when the call names it, only for a connection given every vault, at the lowest of the
 * grant, the member's level and what the person allowed their AI there (read, until they allow writing). The
 * membership is read live at every call, and the hop is the member's, never the owner's.
 *
 * THE BRIDGE. Every real vault op mints a 60s single-vault token through the
 * SAME `vault-call.ts` seam the console uses (`aud=vault.<name>`,
 * `vault_scope=[name]`, `vault:<name>:read` — or `:write` for a write tool, never more), but stamped
 * `client_id="parachute-account"` ({@link ACCOUNT_TOKEN_CLIENT_ID}) — NOT the
 * `parachute-console` first-party id the vault worker's internal cap/snapshot
 * seam is gated on. These fan-out reads are exactly as powerful as a vault token
 * the owner can already mint through public OAuth, and no more.
 */
import { NAMES_MAX, namesFor, personNamed, sharedVaultsFor } from "./vault-members.ts";
import { DOOR_ANSWER_MAX_BYTES, DoorHopError, aiLevel, callDoorVault, doorMembershipByRef, doorMembershipsFor, doorSharePage, doorVaultRef, type DoorMembership } from "./door-shares.ts";
import { readDoorJson } from "./door-statements.ts";
import {
  type ComposedVaultVerb,
  COMPOSED_VERB_RANK,
  accountVaultsGrant,
  composedAccountGrant,
} from "@openparachute/door-contract";
import { FILES_EXTENSION, MAX_INLINE_ATTACHMENT_BYTES } from "@openparachute/core/src/attachment/inline.js";
import { MAX_TICKET_UPLOAD_BYTES } from "@openparachute/core/src/attachment/tickets.js";
import { plainMessage, refusalOfError } from "@openparachute/core/src/mcp-refusal.js";
import { buildDocsTool, type DocsContext } from "@openparachute/core/src/docs-tool.js";
import { DOWNLOAD_STREAM_TIMEOUT_MS, DownloadTooLargeError, SafeDownloadError, safeFetchStream, validateSafeDownloadUrl } from "./safe-fetch.ts";
import { hashToolArguments, signUploadRequestState, verifyUploadRequestState } from "./upload-state.ts";
import {
  DOCS_TOOL,
  OLD_QUERY_TOOL,
  OLD_TOOL_NAMES,
  OLD_WRITE_TOOLS as OLD_VAULT_WRITE_TOOLS,
  QUERY_NOTES_ACCEPTED,
  QUERY_RECORDS_ACCEPTED,
  RECORD_QUERY_TOOL,
  RECORD_WRITE_TOOLS,
  VAULT_READ_TOOLS,
  VAULT_WRITE_TOOLS,
  vaultToolAnnotations,
  vaultToolNeed,
  type ListedVaultTool,
} from "./account-vault-tools.ts";
import { ACCOUNT_DOCS } from "./docs.ts";
import { unknownParams } from "@openparachute/core/src/mcp-short.js";
import { type BriefVault, CREATE_VAULT_RULE, cleanLabel, mainOf } from "@openparachute/core/src/account-brief.js";
import {
  SKILLS_PIN_NONE,
  aiLevelHere,
  fetchVaultSkills,
  followsForUserVault,
  sharedHereByName,
  sharedHereFor,
  sharedStates,
  sharedVaultPage,
  wordsFor,
  type SharedHere,
} from "./vault-words.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import { type AttributionPrincipal, principalAttributionClaims } from "./tokens.ts";
import { type OAuthDeps, billingModeOf, doorOf, vaultAdvertisedUrl } from "./oauth-shared.ts";
import {
  entitlementPlanFor,
  planEntitlement,
  vaultCapMessage,
  vaultLimitFor,
} from "./plans.ts";
import type { User } from "./users.ts";
import { callVaultApi, pushVaultCap } from "./vault-call.ts";
import {
  type Vault,
  VaultNameInvalidError,
  VaultNameTakenError,
  countVaultsForOwner,
  createVault,
  getVault,
  listActiveVaultsForOwner,
} from "./vaults.ts";
import { latestUsageForVaults } from "./usage.ts";

/** Per-vault timeout for the query-notes fan-out — a single server-side hop that
 *  must never let one slow/hung vault stall the whole cross-vault read. */
export const FANOUT_TIMEOUT_MS = 10_000;

/** The per-vault `limit` ceiling on a fan-out query. Clamped at this seam
 *  (runQuery) as defense-in-depth: the vault RS enforces its own cap,
 *  but a fan-out multiplies per-call cost across every covered vault, so an
 *  unbounded `limit` is capped BEFORE the mint. */
export const MAX_NOTES_LIMIT = 100;

/**
 * The grant an authenticated account-MCP token carries — the verb-aware,
 * OWNERSHIP-agnostic form straight off the scope string. Unifies the legacy
 * Wave A account-vaults family AND the composed grammar (unified `/mcp`):
 *   - `wildcard` — a grant over EVERY owned vault at this verb: `read` for a
 *     legacy blanket (`account:<id>:vaults`, Wave A read-level, FROZEN) or the
 *     composed wildcard's own verb (`account:<id>:vaults:*:<verb>`); `null` if
 *     no all-vaults grant is present.
 *   - `vaults` — a per-vault-name → verb map: `read` for a legacy narrowed vault
 *     (`account:<id>:vaults:<vault>`), the composed per-vault verb for a 5-part
 *     grant (`account:<id>:vaults:<vault>:<verb>`).
 *   - `create` — the create-vault capability: ALWAYS true under a legacy
 *     account-vaults grant (Wave A create is unconditional), or the composed
 *     `account:<id>:vault-create` flag.
 * The auth gate has already proven it confers SOME coverage (non-null);
 * {@link resolveCoverage} turns it into a live, ownership-checked set.
 */
export interface AccountConnectionGrant {
  wildcard: ComposedVaultVerb | null;
  vaults: Map<string, ComposedVaultVerb>;
  create: boolean;
}

/** Fold `verb` into `map[name]`, keeping the higher rung (`admin ⊇ write ⊇ read`). */
function raiseVaultVerb(map: Map<string, ComposedVaultVerb>, name: string, verb: ComposedVaultVerb): void {
  const cur = map.get(name);
  if (!cur || COMPOSED_VERB_RANK[verb] > COMPOSED_VERB_RANK[cur]) map.set(name, verb);
}

/**
 * Build the connection grant for the account-MCP door from a validated token's
 * account scopes, unifying legacy Wave A + composed. Returns `null` when the set
 * confers NOTHING that opens the door (no all-vaults grant, no per-vault grant,
 * no create capability) — the auth gate maps that to a 403.
 *
 * LEGACY (Wave A) semantics are FROZEN — a legacy grant always confers `create`
 * and read-level vault coverage, byte-identically to the pre-composed behavior:
 * a deployed Wave A account token opens the same tools at the same coverage.
 * COMPOSED grants add verb-awareness (a per-vault write/admin, a wildcard verb)
 * and a distinct create capability. Module grants are NOT part of THIS door
 * (Phase 3) and never open it on their own.
 */
export function buildAccountConnectionGrant(
  scopes: readonly string[],
  accountId: string,
): AccountConnectionGrant | null {
  const composed = composedAccountGrant(scopes, accountId);
  let wildcard = composed.wildcard;
  const vaults = new Map(composed.vaults);
  let create = composed.create;

  // Fold in the legacy Wave A account-vaults family at read-level (FROZEN).
  const legacy = accountVaultsGrant(scopes, accountId);
  if (legacy !== null) {
    create = true; // a Wave A account-vaults connection can always create
    if ("blanket" in legacy) {
      if (wildcard === null) wildcard = "read"; // blanket → all owned, read
    } else {
      for (const name of legacy.vaults) raiseVaultVerb(vaults, name, "read");
    }
  }

  const opensDoor = wildcard !== null || vaults.size > 0 || create;
  return opensDoor ? { wildcard, vaults, create } : null;
}

/**
 * A business-level tool failure: the account door answers it as a refusal (one way to refuse, T-476: an `isError`
 * result with structuredContent `{error_type, message, ...extra}`, the engine's mcp-refusal.ts), the same shape the
 * vault door answers, so an agent keys off the SAME `error_type` on either door.
 */
export class AccountToolError extends Error {
  constructor(
    public readonly errorType: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AccountToolError";
  }
}

/**
 * A protocol-level JSON-RPC error returned directly as `{ jsonrpc, id, error }` (used for MCP `-32021`
 * MissingRequiredClientCapabilityError and `-32602` invalid/expired/mismatched `requestState`, per the
 * `io.modelcontextprotocol/files` and MRTR specifications).
 */
export class AccountRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "AccountRpcError";
  }
}

/** Client-declared `io.modelcontextprotocol/files` capabilities from `params._meta["io.modelcontextprotocol/clientCapabilities"]`. */
export interface ClientFilesCapability {
  declared: boolean;
  upload: boolean;
}

/** Interim result returned on Call 1 of an out-of-band `io.modelcontextprotocol/files` upload. */
export interface UploadRequiredResult {
  resultType: "upload_required";
  content: [];
  uploads: Array<{
    fileId: string;
    url: string;
    headers: Record<string, string>;
    credentials: "omit";
    expiresAt: string;
  }>;
  requestState: string;
}

export function isUploadRequiredResult(value: unknown): value is UploadRequiredResult {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { resultType?: unknown }).resultType === "upload_required" &&
    Array.isArray((value as { uploads?: unknown }).uploads) &&
    typeof (value as { requestState?: unknown }).requestState === "string"
  );
}

/** The live coverage set for a call: the vaults the grant covers AND the account
 *  CURRENTLY owns. `covered` distinguishes the blanket grant ("all") from a
 *  consent-narrowed one ("listed") for the model's benefit. */
export interface Coverage {
  covered: "all" | "listed";
  /** The covered Vault rows (owned ∩ grant), in ownership order. */
  vaults: Vault[];
  /** Just the names — the fan-out target set. */
  names: string[];
  /** Whether the connection may create new vaults (grant.create). */
  create: boolean;
}

/**
 * THE ENFORCEMENT SEAM. Resolve what a grant covers by OWNERSHIP, live, at call
 * time:
 *   - a wildcard grant (legacy blanket OR composed `vaults:*:<verb>`) → every
 *     vault the account currently owns (future vaults auto-included; an unowned
 *     vault can never appear);
 *   - otherwise the per-vault names INTERSECTED with current ownership (a name
 *     for a since-deleted / re-registered vault silently drops — fail-closed).
 * Never trusts the scope names alone. `create` rides through from the grant (it
 * is an account-level capability, independent of any specific vault's ownership).
 */
export async function resolveCoverage(
  db: D1Database,
  accountId: string,
  grant: AccountConnectionGrant,
): Promise<Coverage> {
  // Live vaults only (T-700 F3): a soft-deleted vault is out of every connection's reach until it is undone.
  const owned = await listActiveVaultsForOwner(db, accountId);
  if (grant.wildcard !== null) {
    return { covered: "all", vaults: owned, names: owned.map((v) => v.name), create: grant.create };
  }
  const byName = new Map(owned.map((v) => [v.name, v]));
  const vaults = [...grant.vaults.keys()]
    .map((n) => byName.get(n))
    .filter((v): v is Vault => v !== undefined);
  return { covered: "listed", vaults, names: vaults.map((v) => v.name), create: grant.create };
}

/**
 * THE LEVEL SEAM (0.9.1 "one multi-vault door"): the level this key (or connection) has on this vault, from its own
 * grant — `null` when the grant doesn't name it. Every hop the account door mints is held to it: a read hop never
 * asks for more than read, a write hop needs `write` here and asks for exactly write, and nothing through this door
 * ever asks for admin (the bridge write-clamp in vault-call.ts refuses it too). The person's own role on the vault
 * plays no part, and neither does the grant's highest level on another vault.
 *
 * OWNERSHIP is a separate check ({@link resolveCoverage}): call this only for a vault already in the live coverage.
 * The 1.0 grants (core `contracts/suites/door-v1`) replace this one function; nothing else reads levels.
 *
 * A level-less grant (the Wave A `account:<id>:vaults` family) reads as `read`, exactly what it reached before.
 */
export function keyLevelOnVault(grant: AccountConnectionGrant, vault: string): ComposedVaultVerb | null {
  const named = grant.vaults.get(vault) ?? null;
  const all = grant.wildcard;
  if (named === null) return all;
  if (all === null) return named;
  // Both: the token carries both scopes, so it holds the higher of the two (never more than it carries).
  return COMPOSED_VERB_RANK[all] > COMPOSED_VERB_RANK[named] ? all : named;
}

/** The per-call context the tool executors run against. */
export interface AccountToolContext {
  db: D1Database;
  deps: OAuthDeps;
  accountId: string;
  grant: AccountConnectionGrant;
  /** The account owner, loaded once by the auth gate (suspended-refusal) and
   *  reused by create-vault's plan gate — never re-read per tool. */
  user: User;
  /**
   * How this connection authenticated (cloud#278 / hub#937). The cloud door
   * is Bearer-only today (`authKind: "bearer"`) — there is no NIP-98 path in
   * this worker, so hop tokens never carry `permissions.principal_pubkey`.
   * When a NIP-98 door lands, set `authKind: "nostr"` and `pubkey` from the
   * VERIFIED event; {@link principalAttributionClaims} is the only producer.
   */
  principal: AttributionPrincipal;
  /**
   * The named key this connection is (`{name, kind}`), from the account token's signed `key` claim: a multi-vault
   * key minted at `POST /account/keys {vaults}`, or an approved OAuth app (named for its client id, oauth-token.ts
   * oauthAppKey). Every write hop carries it, so the vault stamps the write `via key:<name>` exactly as if the key had
   * written there itself.
   */
  key?: { name: string; kind: "person" | "agent" | "app" | "service" };
  /** The key's plain name (`key_label`, an OAuth app's approved name), carried on the hop beside `key`; shown only. */
  keyLabel?: string;
  /** Count one use of an account-door tool name, old or new (T-456; account-mcp-http.ts). */
  countName?: (tool: string, kind: "old" | "new") => void;
  /** Client-declared `io.modelcontextprotocol/files` capability on this request (T-646). */
  clientFiles?: ClientFilesCapability;
  /** True when `params.requestState` was present on this `tools/call` (even if null/empty/malformed). */
  hasRequestState?: boolean;
  /** Raw `params.requestState` echoed by the client on a retry (never logged or echoed in errors). */
  requestState?: unknown;
}

/**
 * MCP tool annotations (T-456, T-573, as the box's account door, parachute-core packages/hub/src/account-mcp.ts):
 * display title and what a tool does, so a client can tell a read from a change. With none, ChatGPT treats every tool
 * as a write and asks before each read. Honest, not generous: a client may skip asking for a read-only tool.
 */
export interface AccountToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** A single account-MCP tool: a pure definition + an executor that throws
 *  {@link AccountToolError} on a business failure. */
export interface AccountMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: AccountToolAnnotations;
  /** Hints that depend on whether the connection can write somewhere (attachment-url): they win over
   *  `annotations` in {@link toolsFor}. */
  annotationsFor?: (canWrite: boolean) => AccountToolAnnotations;
  /** Optional client-capability-adapted descriptor for `tools/list` (T-646: Claude `x-mcp-file` vs ChatGPT `openai/fileParams`). */
  descriptorFor?: (clientFiles: ClientFilesCapability) => {
    description?: string;
    inputSchema: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
  /** The executor returns the vault's own MCP `result` (content blocks), passed through untouched. */
  passThrough?: boolean;
  /** Listed only to a connection that can write somewhere ({@link grantCanWrite}). */
  writeOnly?: boolean;
  execute(args: Record<string, unknown>, ctx: AccountToolContext): Promise<unknown>;
}

// --- list-vaults -------------------------------------------------------------

/**
 * `permissions.skills_pin` for one account-door hop to a vault on THIS door (T-641, C4). A vault someone else owns and
 * shared with the person: the revision of its working rules they read and follow (`vault_words.follows.rev`), else
 * `"none"`, so the vault withholds every skill from their AI. The person's own vault, shared or not: no pin. Only its
 * owner can write its skills (core K0's store rule), so they are the owner's own instructions, as the brief tells the
 * owner's AI (core account-brief.ts: "the skills in a vault that is theirs (alone or shared)"); a pin there could only
 * hide the owner's own rules from them.
 */
async function hopSkillsPin(ctx: AccountToolContext, vaultName: string): Promise<string | undefined> {
  const vault = await getVault(ctx.db, vaultName);
  if (vault && vault.ownerUserId === ctx.accountId) return undefined;
  if (!vault) return SKILLS_PIN_NONE;
  const follows = await followsForUserVault(ctx.db, ctx.accountId, vault.name);
  return follows?.rev ?? SKILLS_PIN_NONE;
}

/** Merge principal attribution permissions (if any) with `skills_pin` (if any); never replace existing keys. */
function mergeHopPermissions(
  attribution: ReturnType<typeof principalAttributionClaims>,
  skillsPin: string | undefined,
): Record<string, unknown> | undefined {
  const base = attribution?.permissions;
  if (skillsPin === undefined) return base;
  return { ...(base ?? {}), skills_pin: skillsPin };
}

/**
 * What this connection is told about each vault it reaches (T-476 several vaults; the box's twin is parachute-core
 * packages/hub/src/account-mcp.ts briefRows): its level there, whether other people read it, the person's own line on
 * what it is for, which one is main, and (for shared vaults with `follows` set, T-641 C4) whether its working rules
 * still match the revision the person read (`"followed"`) or changed (`"changed"`). The connect brief and `list-vaults`
 * are both built from these rows, so they never disagree. A vault shared with the person (on this door, or on another)
 * is a row only for a connection that reaches it ({@link sharedTarget}, {@link doorTarget}), named as a tool's `vault`
 * names it. A vault's own description is never read here: another person can write it.
 */
export async function briefRows(ctx: AccountToolContext, coverage?: Coverage, here?: SharedHere[]): Promise<BriefVault[]> {
  const cov = coverage ?? (await resolveCoverage(ctx.db, ctx.accountId, ctx.grant));
  const now = ctx.deps.now?.() ?? new Date();
  const words = await wordsFor(ctx.db, ctx.accountId);
  const rows: Omit<BriefVault, "main">[] = [];
  const states = await sharedStates(ctx.db, cov.vaults.map((v) => v.vaultId), now);
  for (const v of cov.vaults) {
    const level = keyLevelOnVault(ctx.grant, v.name);
    if (level === null) continue;
    // T-641: vaults in cov.vaults are owned by this account (members on Cloud never hold admin/skill standing).
    rows.push({ name: v.name, level, ...((v.vaultId ? states.get(v.vaultId) : undefined) ?? { shared: false, othersWrite: false }), owned: true, for: words.get(v.name)?.for ?? null });
  }
  if (ctx.grant.wildcard !== null) {
    for (const m of here ?? (await sharedHereFor(ctx.db, ctx.accountId))) {
      rows.push({ name: m.vault, level: lowerLevel(ctx.grant.wildcard, aiLevelHere(m)), shared: true, owned: false, othersWrite: true, for: words.get(m.vault)?.for ?? null });
    }
    if (ctx.deps.crossDoor) {
      for (const m of await doorMembershipsFor(ctx.db, ctx.deps, ctx.accountId)) {
        const ref = doorVaultRef(m);
        rows.push({ name: ref, level: lowerLevel(ctx.grant.wildcard, aiLevel(m)), shared: true, owned: false, othersWrite: true, for: words.get(ref)?.for ?? null });
      }
    }
  }
  // T-641 C4: for every local shared vault where this person has `follows`, verify live GET /api/skills.
  // Never on the person's own vault: its working rules are theirs, and its hops carry no pin (hopSkillsPin).
  const toCheck = rows.filter((r) => r.shared && r.owned !== true && !r.name.includes("@") && words.get(r.name)?.follows != null);
  if (toCheck.length > 0) {
    const liveRevs = new Map<string, string | null>();
    await Promise.all(
      toCheck.map(async (r) => {
        const snap = await fetchVaultSkills(ctx.db, ctx.deps, ctx.accountId, r.name);
        liveRevs.set(r.name, snap?.rev ?? null);
      }),
    );
    for (const r of toCheck) {
      const follows = words.get(r.name)!.follows!;
      const liveRev = liveRevs.get(r.name) ?? null;
      r.skills = liveRev !== null && liveRev === follows.rev ? "followed" : "changed";
    }
  }
  const hint = [...words].find(([, w]) => w.main)?.[0] ?? null;
  const main = mainOf(rows, hint);
  return rows.map((r) => ({ ...r, main: r.name === main }));
}

/** What a vault shared with the person says to an AI that may only read it but could be allowed to write. */
export const toWrite = (page: string) => `only the person can allow writing for this vault (once): give them this link, do not open it yourself: ${page}`;

/** What a shared vault whose working rules changed says to an AI (T-641 C4, shape of {@link toWrite}). */
export const toReview = (page: string) =>
  `the working rules changed since the person last read them: give them this link to read and accept them, do not open it yourself: ${page}`;

const listVaultsTool: AccountMcpTool = {
  name: "list-vaults",
  annotations: { title: "List vaults", ...READ_ONLY },
  description:
    "List the vaults this account can reach through the connection: the granted, currently-owned vaults, and under " +
    "`shared` the vaults other people share with the person. Returns each vault's name, URL, creation time and latest " +
    "recorded storage usage, this connection's level there (`level`: read, write or admin; a write needs write), " +
    "whether other people read it (`shared`), which is the person's main vault (`main`), and their own line on what " +
    "it is for (`for`). `covered` says whether the grant covers ALL of the account's vaults or a listed subset.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async execute(_args, ctx) {
    const coverage = await resolveCoverage(ctx.db, ctx.accountId, ctx.grant);
    const usage = await latestUsageForVaults(ctx.db, coverage.names);
    const hereRows = await sharedHereFor(ctx.db, ctx.accountId);
    const told = new Map((await briefRows(ctx, coverage, hereRows)).map((r) => [r.name, r]));
    const words = (name: string) => {
      const r = told.get(name);
      return r
        ? {
            main: r.main,
            shared: r.shared,
            ...(r.for ? { for: r.for } : {}),
            ...(r.skills ? { skills: r.skills } : {}),
            ...(r.skills === "changed" && !name.includes("@") ? { to_review: toReview(sharedVaultPage(ctx.deps, name)) } : {}),
          }
        : {};
    };
    const vaults = coverage.vaults.map((v) => {
      const row = usage.get(v.name);
      return {
        name: v.name,
        level: keyLevelOnVault(ctx.grant, v.name),
        ...words(v.name),
        vault_id: v.vaultId,
        url: vaultAdvertisedUrl(v.name, ctx.deps),
        created_at: v.createdAt,
        usage: row ? { notes_bytes: row.dbBytes, attachment_bytes: row.r2Bytes } : null,
      };
    });
    // T-476: the vaults shared with this account, apart from its own. A connection the person gave every vault reaches
    // each through this door's own tools, named by its `vault`, at the level the person allowed their AI there
    // ({@link sharedTarget}; Aaron, 11-30, call 5c). A connection narrowed to named vaults only sees that they exist.
    // Names and levels only: who shared each, and their address, are the person's to read in Parachute, not every app's.
    const here = new Map(hereRows.map((m) => [m.vault, m]));
    const shared: Record<string, unknown>[] = (await sharedVaultsFor(ctx.db, ctx.deps, ctx.accountId)).map((v) => {
      const m = here.get(v.name);
      if (ctx.grant.wildcard === null || !m) return { name: v.name, url: v.url, level: v.level };
      const level = lowerLevel(ctx.grant.wildcard, aiLevelHere(m));
      return {
        name: v.name,
        vault: v.name,
        url: v.url,
        level,
        ...words(v.name),
        reach: level === "write" ? `pass vault: "${v.name}" to query-records and the record writes` : `pass vault: "${v.name}" to query-records (read only)`,
        ...(m.can === "write" && m.ai_can !== "write" ? { to_write: toWrite(sharedVaultPage(ctx.deps, v.name)) } : {}),
      };
    });
    // And the vaults on other doors this connection reaches ({@link doorTarget}): each is read and written through this
    // door's own tools, named by its `vault` (`<name>@<door host>`). The same rule: where it is and the level, no more.
    if (ctx.grant.wildcard !== null) {
      for (const m of await doorMembershipsFor(ctx.db, ctx.deps, ctx.accountId)) {
        const ref = doorVaultRef(m);
        const level = lowerLevel(ctx.grant.wildcard, aiLevel(m));
        shared.push({
          name: m.vault,
          vault: ref,
          door: m.door,
          url: `${m.door}/vault/${m.vault}`,
          level,
          ...words(ref),
          reach: level === "write" ? `pass vault: "${ref}" to query-records and the record writes` : `pass vault: "${ref}" to query-records (read only)`,
          // The person may write there but hasn't allowed their AI to: where they do, once.
          ...(m.can === "write" && m.ai_can !== "write" ? { to_write: toWrite(doorSharePage(ctx.deps, m)) } : {}),
        });
      }
    }
    return { covered: coverage.covered, vaults, ...(shared.length ? { shared } : {}) };
  },
};

// --- vaults on other doors -------------------------------------------------------

const lowerLevel = (a: ComposedVaultVerb, b: "read" | "write"): "read" | "write" =>
  COMPOSED_VERB_RANK[a] >= COMPOSED_VERB_RANK.write && b === "write" ? "write" : "read";

/**
 * A vault on another door that a tool's `vault` names (`<name>@<door host>`; T-476, door-shares.ts), when this
 * connection reaches it: only a connection whose grant covers EVERY vault of the account does (the grant the person
 * gave "all my vaults", which takes in a vault shared with them later, as it takes in one they make later); a
 * connection narrowed to named vaults never does. Its level there is the lowest of the grant's, the member's, and
 * what the person allowed their AI in that vault: read, until they allow writing there once (door-shares.ts
 * aiLevel). Null otherwise. The other door checks the member again at every call; this is this door's own lock.
 */
async function doorTarget(ctx: AccountToolContext, named: string): Promise<{ m: DoorMembership; level: "read" | "write" } | null> {
  if (!ctx.deps.crossDoor || ctx.grant.wildcard === null || !named.includes("@")) return null;
  const m = await doorMembershipByRef(ctx.db, ctx.deps, ctx.accountId, named);
  return m ? { m, level: lowerLevel(ctx.grant.wildcard, aiLevel(m)) } : null;
}

/**
 * A vault on THIS door that someone shares with the person, when a tool's `vault` names it and this connection
 * reaches it (T-476; Aaron, 11-30, call 5c: "your AI reaches vaults shared with you through your one address, at the
 * level you were given"). The same rule as {@link doorTarget}: only a connection the person gave every vault, and its
 * level there is the lowest of the grant's, the member's, and what the person allowed their AI in that vault, which
 * is read until they allow writing there once (call 5b; vault-words.ts aiLevelHere). The membership is read live at
 * every call (the row in force, the vault still its owner's), as it is at every sign-in mint (vaults.ts memberLevel).
 * The hop is minted for the member, never the owner, so the vault stamps the write with the member and the owner's
 * End cuts it (vault-members.ts endReach bars the subject).
 */
async function sharedTarget(ctx: AccountToolContext, named: string): Promise<{ m: SharedHere; level: "read" | "write" } | null> {
  if (ctx.grant.wildcard === null || named.includes("@")) return null;
  const m = await sharedHereByName(ctx.db, ctx.accountId, named);
  return m ? { m, level: lowerLevel(ctx.grant.wildcard, aiLevelHere(m)) } : null;
}

/** A door hop's refusal, in this door's words. */
function hopRefusal(e: unknown, ref: string): never {
  if (e instanceof DoorHopError) throw new AccountToolError(e.errorType === "not_shared" ? "vault_not_covered" : "vault_unavailable", e.message, { vault: ref });
  throw e;
}

// --- create-vault ------------------------------------------------------------

/** The longest description `create-vault` takes (T-573, matching Core #243). */
const MAX_VAULT_DESCRIPTION = 10_000;

const createVaultTool: AccountMcpTool = {
  name: "create-vault",
  // Adds a vault; never overwrites one (a taken name is refused).
  annotations: { title: "Create vault", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description:
    `${CREATE_VAULT_RULE} Creates a new vault under this account. Returns the new vault's name and URL. ` +
    "The vault is subject to the account's plan vault-count limit.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description:
          "The vault name (2–63 characters: lowercase letters, numbers, and hyphens, starting with a letter or number).",
      },
      description: {
        type: "string",
        description: "Optional description for the new vault (included in AI connections' initialize instructions).",
        maxLength: MAX_VAULT_DESCRIPTION,
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const { db, deps, user } = ctx;
    // Capability gate — the connection must carry the create-vault capability.
    // Legacy Wave A account-vaults grants confer it unconditionally (create is a
    // frozen Wave A capability); a composed grant confers it only via
    // `account:<id>:vault-create`. A composed connection WITHOUT it can list +
    // query but never create.
    if (!ctx.grant.create) {
      throw new AccountToolError(
        "create_not_granted",
        "This connection was not granted permission to create vaults.",
      );
    }
    let description: string | undefined;
    if (args.description !== undefined) {
      if (typeof args.description !== "string") {
        throw new AccountToolError("invalid_description", "description must be a string.");
      }
      const trimmed = args.description.trim();
      if (trimmed.length > MAX_VAULT_DESCRIPTION) {
        throw new AccountToolError(
          "invalid_description",
          `description is ${trimmed.length} characters; at most ${MAX_VAULT_DESCRIPTION}.`,
        );
      }
      if (trimmed.length > 0) {
        description = trimmed;
      }
    }
    // Plan vault-count gate — IDENTICAL to handleAccountVaultCreate / the
    // console's handleCreateVaultPost: `>=` grandfathers users already over a
    // cap (an expired plan has vault_count=0 → refused here).
    if ((await countVaultsForOwner(db, user.id)) >= vaultLimitFor(user, billingModeOf(deps), doorOf(deps))) {
      throw new AccountToolError("vault_limit_reached", vaultCapMessage(user.plan, billingModeOf(deps), user.pendingPlan, user.vaultLimitOverride, doorOf(deps)));
    }

    const rawName = typeof args.name === "string" ? args.name : "";
    let created: Vault;
    try {
      created = await createVault(db, rawName, user.id, deps.now?.() ?? new Date());
    } catch (err) {
      if (err instanceof VaultNameInvalidError) {
        throw err.reason === "reserved"
          ? new AccountToolError("reserved", "That name is reserved. Please choose another.")
          : new AccountToolError(
              "invalid_name",
              "Use 2–63 characters: lowercase letters, numbers, and hyphens (starting with a letter or number).",
            );
      }
      if (err instanceof VaultNameTakenError) {
        throw new AccountToolError("vault_taken", "That vault name is already taken.");
      }
      throw err;
    }

    // Best-effort cap push (same contract as the console/account-API create door:
    // a hiccup leaves the DO on the more-generous env default; applyPlanToVaults /
    // the backfill reconcile). Uses the first-party `parachute-console` mint
    // (callVaultApi's default) — the internal config seam, NOT the tenant path.
    await pushVaultCap(db, deps, user.id, created.name, planEntitlement(entitlementPlanFor(user.plan, user.pendingPlan, billingModeOf(deps))));

    // T-573: when the caller supplied a description, persist it on the fresh vault DO via first-party admin
    // PATCH /api/vault so the vault carries it immediately. The vault already exists by now: a failed description
    // write is reported on the success result (never as a refusal, or an AI retries and makes a second vault).
    let descriptionSet = true;
    if (description !== undefined) {
      const descRes = await callVaultApi(db, deps, {
        userId: user.id,
        vaultName: created.name,
        method: "PATCH",
        apiPath: "/api/vault",
        verb: "admin",
        jsonBody: { description },
      }).catch((e: unknown) => {
        console.error(`event=create_vault_description_failed vault=${created.name} error=${e instanceof Error ? e.name : "unknown"}`);
        return null;
      });
      if (!descRes?.ok) {
        if (descRes) console.error(`event=create_vault_description_failed vault=${created.name} status=${descRes.status}`);
        descriptionSet = false;
      }
    }

    // NO vault_token in the result — a token in model context is a credential
    // leak. The app mints one out-of-band via POST /account/vaults/<name>/token.
    return {
      name: created.name,
      vault_id: created.vaultId,
      url: vaultAdvertisedUrl(created.name, deps),
      ...(description !== undefined && descriptionSet ? { description } : {}),
      ...(description !== undefined && !descriptionSet
        ? { description_set: false, warning: "The vault was created, but its description did not take; set it in the Parachute app." }
        : {}),
    };
  },
};

// --- query-records and query-notes (one named vault, or a fan-out across the person's own) ----------------------

/** One vault's row in a query's answer: its records (its notes, under the old name), or its own refusal. A failed
 *  vault never fails the whole call. */
type VaultQueryEntry =
  | { vault: string; notes: unknown }
  | { vault: string; records: unknown }
  | { vault: string; error: string; error_type?: string };

/** The query tools' `vault`: optional, unlike every other vault tool's (parachute-core hub account-mcp-backend.ts
 *  VAULT_FIELD_FAN_OUT), and a fan-out reads only the person's own vaults (a shared one is reached when named). */
const VAULT_FIELD_FAN_OUT = {
  type: "string",
  // The box's words (T-700 K-7 fingerprints them). Which questions need one vault named, the refusal says (runQuery).
  description: "Vault name; omit for all vaults",
} as const;

/** A vault's answer to `tools/call`, as much of it as a query row needs. */
type QueryRpcAnswer = {
  result?: { isError?: unknown; structuredContent?: { error_type?: unknown; message?: unknown }; content?: { type?: unknown; text?: unknown }[] };
  error?: string | { message?: unknown; data?: unknown };
  error_type?: unknown;
  message?: unknown;
};

/** A vault's answer to a query, as its row: what it found, parsed from its text, or its refusal in its own words and
 *  type (as the box's fan-out row carries them, account-mcp-backend.ts notesFromMcpResult). */
function queryRow(vault: string, status: number, body: QueryRpcAnswer | null, door: "notes" | "records"): VaultQueryEntry {
  const refusal = (error: string, type: unknown): VaultQueryEntry => ({ vault, error, ...(typeof type === "string" ? { error_type: type } : {}) });
  // The vault's router refused before MCP (busy, importing, signed out): a REST body.
  if (typeof body?.error === "string") return refusal(typeof body.message === "string" ? body.message : body.error, body.error_type);
  // A vault from before one way to refuse said a tool's refusal as a JSON-RPC error.
  if (body?.error) {
    const data = body.error.data && typeof body.error.data === "object" ? (body.error.data as Record<string, unknown>) : {};
    return refusal(typeof body.error.message === "string" ? plainMessage(body.error.message) : "query failed", data.error_type);
  }
  const result = body?.result;
  if (!result) return refusal(`vault responded ${status}`, undefined);
  const text = result.content?.find((c) => c?.type === "text" && typeof c.text === "string")?.text as string | undefined;
  if (result.isError === true) {
    const sc = result.structuredContent;
    return refusal(typeof sc?.message === "string" ? sc.message : (text ?? "query failed"), sc?.error_type);
  }
  if (text === undefined) return refusal("vault MCP result had no text content", undefined);
  let found: unknown;
  try {
    found = JSON.parse(text);
  } catch {
    return refusal("vault MCP result was not JSON", undefined);
  }
  return door === "records" ? { vault, records: found } : { vault, notes: found };
}

/**
 * Ask ONE vault its own query tool, at read (never the person's role, never admin): a vault of this door through the
 * bridge mint (`client_id` "parachute-account", a 60s `vault:<name>:read` token), a vault on another door with the
 * member's token there. Any argument the vault takes (`id`, `path_prefix`, `include_body`, `lines`, `aggregate`, …) is
 * answered exactly as that vault's own address answers it. Aborted at {@link FANOUT_TIMEOUT_MS}.
 */
async function queryOneVault(
  ctx: AccountToolContext,
  vault: string,
  there: DoorMembership | null,
  args: Record<string, unknown>,
  door: "notes" | "records",
): Promise<VaultQueryEntry> {
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: door === "records" ? "query-records" : "query-notes", arguments: args } };
  const accept = { accept: "application/json, text/event-stream" };
  if (there) {
    const ref = doorVaultRef(there);
    try {
      const res = await callDoorVault(ctx.db, ctx.deps, ctx.user, there, { method: "POST", path: "/mcp", need: "read", jsonBody: rpc, headers: accept, timeoutMs: FANOUT_TIMEOUT_MS });
      // Another door's answer is read up to a bound (door-statements.ts readDoorJson).
      const body = (await readDoorJson(res, DOOR_ANSWER_MAX_BYTES)) as QueryRpcAnswer | null;
      if (res.ok && body === null) return { vault: ref, error: "the vault's answer was larger than this door reads from another door, or not JSON" };
      return queryRow(ref, res.status, body, door);
    } catch (e) {
      hopRefusal(e, ref);
    }
  }
  const attribution = principalAttributionClaims(ctx.principal);
  const skillsPin = await hopSkillsPin(ctx, vault);
  const permissions = mergeHopPermissions(attribution, skillsPin);
  const res = await callVaultApi(ctx.db, ctx.deps, {
    userId: ctx.accountId,
    vaultName: vault,
    method: "POST",
    apiPath: "/mcp",
    verb: "read",
    clientId: ACCOUNT_TOKEN_CLIENT_ID,
    extraHeaders: accept,
    jsonBody: rpc,
    signal: AbortSignal.timeout(FANOUT_TIMEOUT_MS),
    ...(permissions !== undefined ? { permissions } : {}),
    ...(ctx.key ? { key: ctx.key, ...(ctx.keyLabel ? { keyLabel: ctx.keyLabel } : {}) } : {}),
  });
  // Each answer is read up to a bound, so a large one (or many vaults' bodies) can't fill this worker's memory.
  const body = (await readDoorJson(res, DOOR_ANSWER_MAX_BYTES)) as QueryRpcAnswer | null;
  if (res.ok && body === null) return { vault, error: "the vault's answer was larger than this door reads; ask for less (a smaller limit, or without bodies)" };
  return queryRow(vault, res.status, body, door);
}

/**
 * query-records and query-notes (its old name), as the box's account door answers them (account-mcp-backend.ts
 * queryNotesOverlay): the vault's own query tool, with every argument but `vault` passed to it unchanged. `vault`
 * names one vault this connection reaches (anything else is refused before any hop, never silently reached);
 * omitted, the call goes to every vault of the person's own that the connection covers, concurrently, grouped per
 * vault (not ranked across vaults), with `limit` clamped to {@link MAX_NOTES_LIMIT} per vault. Every answer is read
 * to a bound. A question that costs a vault an embed or a whole scan ({@link oneVaultQuery}) needs `vault` named: across
 * every vault it would multiply that cost by the vault count.
 */
async function runQuery(args: Record<string, unknown>, ctx: AccountToolContext, door: "notes" | "records") {
  const coverage = await resolveCoverage(ctx.db, ctx.accountId, ctx.grant);
  const { vault: named, ...rest } = args;
  if (named !== undefined && named !== null && named !== "" && typeof named !== "string") {
    throw new AccountToolError("invalid_vault", `\`vault\` is one vault's name, as a string. This connection reaches ${reachList(coverage, ctx.grant)}.`, { field: "vault" });
  }
  if (typeof named === "string" && named.length > 0) {
    // A vault on another door is queried only when named: the fan-out stays among the account's own vaults.
    if (ctx.deps.crossDoor && named.includes("@")) {
      const there = await doorTarget(ctx, named.toLowerCase());
      if (!there) throw new AccountToolError("vault_not_covered", `Vault "${named}" is not among the vaults this connection reaches.`, { vaults: reachMap(coverage, ctx.grant) });
      const ref = doorVaultRef(there.m);
      // Another door mints the member's token at the member's level there, so a query takes only the parameters this
      // pin's engine lists for it (refused in the engine's own words): no name another engine might run as a write.
      const problem = unknownParams(door === "records" ? "query-records" : "query-notes", rest, door === "records" ? QUERY_RECORDS_ACCEPTED : QUERY_NOTES_ACCEPTED, true)[0];
      if (problem) {
        const { error_type, message, ...fields } = problem;
        throw new AccountToolError(error_type, message, { ...fields, vault: ref });
      }
      return { vaults_queried: [ref], results: [await queryOneVault(ctx, ref, there.m, await personFilters(rest, ctx, { door: ref }), door)] };
    }
    const wanted = named.toLowerCase();
    // A vault shared with the person is queried only when named (sharedTarget): the fan-out stays among their own.
    if (!coverage.names.includes(wanted) && !(await sharedTarget(ctx, wanted))) {
      throw new AccountToolError("vault_not_covered", `Vault "${named}" is not among the vaults this connection reaches (list-vaults names them).`, { vaults: reachMap(coverage, ctx.grant) });
    }
    const here = await getVault(ctx.db, wanted);
    const asked = await personFilters(rest, ctx, { vault: here, name: wanted });
    return { vaults_queried: [wanted], results: [await withPeople(ctx, here, await settle(wanted, queryOneVault(ctx, wanted, null, asked, door)))] };
  }
  // A connection that reaches one vault asks it whatever it asks: nothing is multiplied.
  const oneVault = coverage.names.length > 1 ? Object.keys(rest).filter((k) => rest[k] !== undefined && oneVaultQuery(k, rest[k])) : [];
  if (oneVault.length > 0) {
    throw new AccountToolError(
      "invalid_vault",
      `${door === "records" ? "query-records" : "query-notes"} with ${oneVault.map((k) => `\`${k}\``).join(", ")} needs \`vault\`: name the one vault to ask. This connection reaches ${reachList(coverage, ctx.grant)}.`,
      { vaults: reachMap(coverage, ctx.grant) },
    );
  }
  // A limit as a numeric string ("10") is taken as the number it says, as the REST fan-out took it.
  const asked = typeof rest.limit === "string" && rest.limit.trim() !== "" && Number.isFinite(Number(rest.limit)) ? Number(rest.limit) : rest.limit;
  const limit = typeof asked === "number" && Number.isFinite(asked) ? Math.min(Math.max(1, Math.floor(asked)), MAX_NOTES_LIMIT) : asked;
  const people = await personFilters(rest, ctx, null);
  const fanned = limit === undefined ? people : { ...people, limit };
  const byName = new Map(coverage.vaults.map((v) => [v.name, v]));
  const results = await Promise.all(
    coverage.names.map(async (name) => withPeople(ctx, byName.get(name) ?? null, await settle(name, queryOneVault(ctx, name, null, fanned, door)))),
  );
  return { vaults_queried: coverage.names, results };
}

// --- who wrote it: `people`, `writers` and the person filters (T-641) --------------------------------------------

/** The query filters that name a person: the vault matches each on the exact stamp. */
const PERSON_FILTERS = ["created_by", "last_updated_by"] as const;

/** A value the vault takes as a stamp, passed on unchanged: a person's id (a UUID), any `kind:` stamp, the operator.
 *  Anything else is read as a name, on purpose (T-641): an unknown name never falls through to the vault, so a
 *  refusal stays one answer for every reason. The cost: a colon-less label stamp (a vault imported from a box) can't
 *  be filtered by at this door; the vault's own door still takes it. */
const looksLikeStamp = (v: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) || v.includes(":") || v === "operator";

/**
 * `created_by` / `last_updated_by` in a person's words: `"me"` is the person this connection works for (on any vault
 * of this door, and across all of their own), and a name is the person called that in the ONE vault named (the owner
 * or a member in force, without case; vault-members.ts personNamed). A stamp passes on unchanged. Each becomes the
 * exact stamp, so the vault still matches it on its index. A name that matches nobody now, a former member's among
 * them, gets one refusal that names no one; two people with one name, another that names no one.
 * `where`: the named vault of this door, the vault on another door (its stamps are that door's: only a stamp), or
 * null for the fan-out (names belong to one vault).
 */
async function personFilters(
  rest: Record<string, unknown>,
  ctx: AccountToolContext,
  where: { vault: Vault | null; name: string } | { door: string } | null,
): Promise<Record<string, unknown>> {
  let out = rest;
  for (const field of PERSON_FILTERS) {
    const v = rest[field];
    if (typeof v !== "string" || looksLikeStamp(v)) continue;
    const me = v.trim().toLowerCase() === "me";
    if (where && "door" in where) {
      throw new AccountToolError("invalid_query", `\`${field}\` on ${where.door} takes the stamp itself (\`createdBy\` on a record there): names and "me" are this door's.`, { field, vault: where.door });
    }
    let stamp: string;
    if (me) stamp = ctx.accountId;
    else {
      if (!where) {
        throw new AccountToolError("invalid_vault", `\`${field}\` by a person's name needs \`vault\`: a name belongs to one vault. "me" works across your vaults.`, { field });
      }
      const said = cleanLabel(v) ?? "";
      const found = where.vault ? await personNamed(ctx.db, where.vault, v) : "none";
      if (found === "none") {
        throw new AccountToolError("no_such_person", `No one in ${where.name} is called "${said}". \`people\` on any answer from this vault has the names.`, { field, vault: where.name });
      }
      if (found === "ambiguous") {
        throw new AccountToolError("ambiguous_person", `More than one person in ${where.name} is called "${said}": pass the stamp itself (each record's \`createdBy\`, named in \`people\`).`, { field, vault: where.name });
      }
      stamp = found.stamp;
    }
    out = { ...out, [field]: stamp };
  }
  return out;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * The stamps a query's answer carries: each record's `createdBy` and `lastUpdatedBy` and each version's `actor`
 * (people), and each `key:` `createdVia`, `lastUpdatedVia` and version `via` (the key that wrote). Only the records the
 * answer holds (a list, `{records|notes|versions}`, or one record), never anything inside a record's own fields.
 */
function stampsIn(found: unknown): { people: Set<string>; keys: Set<string> } {
  const people = new Set<string>();
  const keys = new Set<string>();
  const list = Array.isArray(found)
    ? found
    : isObj(found)
      ? Array.isArray(found.records) ? found.records : Array.isArray(found.notes) ? found.notes : Array.isArray(found.versions) ? found.versions : [found]
      : [];
  for (const item of list) {
    if (!isObj(item)) continue;
    for (const k of ["createdBy", "lastUpdatedBy", "actor"]) if (typeof item[k] === "string" && people.size < NAMES_MAX) people.add(item[k] as string);
    for (const k of ["createdVia", "lastUpdatedVia", "via"]) {
      const via = item[k];
      if (typeof via === "string" && via.startsWith("key:") && keys.size < NAMES_MAX) keys.add(via);
    }
  }
  return { people, keys };
}

/** The keys behind `keys`, in words, from the vault's own list (GET /api/writers): `{name, kind}`, where kind is
 *  `person` for a person's own key (their Parachute) and `app` for every other (an app, an AI, a service). A key the
 *  list doesn't name is named for itself. Nothing when the list can't be read. */
async function writersFor(ctx: AccountToolContext, vault: string, keys: Set<string>): Promise<Record<string, { name: string; kind: "person" | "app" }>> {
  let listed: { via?: unknown; name?: unknown; kind?: unknown }[] = [];
  try {
    const skillsPin = await hopSkillsPin(ctx, vault);
    const permissions = mergeHopPermissions(principalAttributionClaims(ctx.principal), skillsPin);
    const res = await callVaultApi(ctx.db, ctx.deps, {
      userId: ctx.accountId,
      vaultName: vault,
      method: "GET",
      apiPath: "/api/writers",
      verb: "read",
      clientId: ACCOUNT_TOKEN_CLIENT_ID,
      signal: AbortSignal.timeout(FANOUT_TIMEOUT_MS),
      ...(permissions !== undefined ? { permissions } : {}),
    });
    const body = (await readDoorJson(res, DOOR_ANSWER_MAX_BYTES)) as { writers?: unknown } | null;
    if (!res.ok || !Array.isArray(body?.writers)) return {};
    listed = body.writers as typeof listed;
  } catch {
    return {};
  }
  const byVia = new Map(listed.filter((w) => typeof w?.via === "string").map((w) => [w.via as string, w]));
  const out: Record<string, { name: string; kind: "person" | "app" }> = {};
  for (const via of keys) {
    const w = byVia.get(via);
    const name = (typeof w?.name === "string" ? cleanLabel(w.name) : null) ?? cleanLabel(via.slice(4)) ?? "key";
    out[via] = { name, kind: w?.kind === "person" ? "person" : "app" };
  }
  return out;
}

/**
 * A vault's row with who wrote it (T-641): `people` names each person behind the records' stamps (`{name, you}`; the
 * owner and every member, a former one too, by vault-members.ts namesFor), and `writers` each key behind a `key:` via.
 * Only on a connection the person gave every vault, and only for a vault that has ever had a second person in it: a
 * vault nobody else was ever in, and a connection narrowed to named vaults, get the vault's answer unchanged, byte for
 * byte. Only the stamps this answer carries are named (never the vault's roster); never an address, a handle or a role.
 * The records themselves are untouched.
 */
async function withPeople(ctx: AccountToolContext, vault: Vault | null, entry: VaultQueryEntry): Promise<VaultQueryEntry> {
  if (ctx.grant.wildcard === null || !vault || "error" in entry) return entry;
  const shared = await ctx.db.prepare("SELECT 1 AS n FROM vault_members WHERE vault_id = ? LIMIT 1").bind(vault.vaultId).first<{ n: number }>();
  if (!shared) return entry;
  const { people: stamps, keys } = stampsIn("records" in entry ? entry.records : entry.notes);
  const people: Record<string, { name: string | null; you: boolean }> = {};
  for (const [by, n] of Object.entries(await namesFor(ctx.db, vault, ctx.accountId, [...stamps]))) {
    people[by] = { name: n.name === null ? null : cleanLabel(n.name), you: n.you };
  }
  const writers = keys.size > 0 ? await writersFor(ctx, vault.name, keys) : {};
  return {
    ...entry,
    ...(Object.keys(people).length > 0 ? { people } : {}),
    ...(Object.keys(writers).length > 0 ? { writers } : {}),
  };
}

/**
 * What a query may ask only of one named vault: a semantic or hybrid search (a Workers AI embed and a vector scan per
 * vault, which Cloud keeps off by default for its cost), an aggregate (a scan of the whole vault), `near` and
 * `versions` (anchored to one vault's record), and `cursor` (one vault's place in its own list: a fan-out would hand
 * back one per vault, and any vault takes another's).
 */
function oneVaultQuery(key: string, value: unknown): boolean {
  if (key === "aggregate" || key === "near" || key === "near_text" || key === "versions" || key === "cursor") return true;
  return (key === "semantic" && value === true) || (key === "search_mode" && value === "hybrid");
}

/** A vault that couldn't be reached (a timeout, a transport error) is its own row, never the whole call's failure. */
function settle(vault: string, row: Promise<VaultQueryEntry>): Promise<VaultQueryEntry> {
  return row.catch((e: unknown) => ({ vault, error: e instanceof Error ? e.message : "query failed" }));
}

/** What the account door's query-records adds to the vault's own words (T-641): `people` and `writers` on its rows. */
const WHO_WROTE =
  "In a vault other people write, `people` identifies each `createdBy` and `lastUpdatedBy` (marking the caller with `you`), and `writers` names the app or key behind each `createdVia`. Authorship is recorded automatically on every record.";

/** A query tool: the vault's own (words, schema), with the optional `vault` selector. */
function queryTool(listed: ListedVaultTool, door: "notes" | "records"): AccountMcpTool {
  const schema = listed.inputSchema;
  return {
    name: listed.name,
    annotations: vaultToolAnnotations(listed.name, false),
    description: door === "records" ? `${listed.description} ${WHO_WROTE}` : listed.description,
    inputSchema: { ...schema, properties: { ...((schema.properties as Record<string, unknown> | undefined) ?? {}), vault: VAULT_FIELD_FAN_OUT } },
    async execute(args, ctx) {
      const answer = await runQuery(args, ctx, door);
      return door === "records" ? answer : { ...answer, deprecation: { tool: "query-notes", use: "query-records", removed_in: "1.0" } };
    },
  };
}

const queryRecordsTool = queryTool(RECORD_QUERY_TOOL, "records");
const queryNotesTool = queryTool(OLD_QUERY_TOOL, "notes");

// --- the vault's own tools, one named vault at a time ---------------------------

/** How long a hop to one vault's own tool (a write, or a read like doctor) may take before the door gives up on it. */
export const VAULT_TOOL_TIMEOUT_MS = 30_000;

/**
 * The most this door reads of another door's answer to read-attachment: a vault gives an image up to 4 MiB, base64 in
 * JSON (a third more). Every other answer from another door is held to DOOR_ANSWER_MAX_BYTES.
 */
export const DOOR_ATTACHMENT_MAX_BYTES = 6 * 1024 * 1024;

/** "fern (read), bake (write)": the vaults this connection reaches and its level on each, for a refusal. */
function reachList(coverage: Coverage, grant: AccountConnectionGrant): string {
  return coverage.names.map((n) => `${n} (${keyLevelOnVault(grant, n)})`).join(", ") || "none";
}

/** The refusal of a write where this connection can only read: says plainly whether the person can change that, and
 *  where (they allow it, never this connection). */
function readOnlyRefusal(tool: string, named: string, ctx: AccountToolContext, m: { can: string; ai_can: string } | null, page: string | null): never {
  const allow =
    m && page && m.can === "write" && m.ai_can !== "write" && lowerLevel(ctx.grant.wildcard ?? "read", "write") === "write"
      ? ` A vault shared with a person starts at read for their AI. Only the person can allow writing there, once: give them this link and do not open it yourself: ${page} . Nothing was written, here or anywhere else.`
      : "";
  throw new AccountToolError("vault_read_only", `This connection can only read "${named}", so ${tool} is refused there.${allow}`, allow ? { vault: named, allow_at: page } : { vault: named });
}

/**
 * Resolve the vault a call names, for a call that needs `need` there: it must be named, be EXACTLY one of the live
 * coverage names (no case folding, no path tricks — the name is compared as a whole string, never parsed; a vault on
 * another door, `<name>@<host>`, is matched lowercased, as the query tools match it, and a vault shared with the
 * person on this door is reached as {@link sharedTarget} says), and carry `need` or more at the level seam.
 * Every refusal names the vaults the connection reaches and its level on each.
 */
/** What a refusal hands back so the next call can be right: each vault this connection reaches, at its level there. */
function reachMap(coverage: { names: readonly string[] }, grant: AccountConnectionGrant): Record<string, ComposedVaultVerb | null> {
  return Object.fromEntries(coverage.names.map((n) => [n, keyLevelOnVault(grant, n)]));
}

async function vaultFor(tool: string, args: Record<string, unknown>, ctx: AccountToolContext, need: "read" | "write"): Promise<string> {
  const coverage = await resolveCoverage(ctx.db, ctx.accountId, ctx.grant);
  const named = args.vault;
  if (typeof named !== "string" || named.length === 0) {
    throw new AccountToolError(
      "invalid_vault",
      `${tool} needs \`vault\`: the vault to ${need === "write" ? "write to" : "read"}. This connection reaches ${reachList(coverage, ctx.grant)}.`,
      { vaults: reachMap(coverage, ctx.grant) },
    );
  }
  if (ctx.deps.crossDoor && named.includes("@")) {
    const there = await doorTarget(ctx, named.toLowerCase());
    if (!there) throw new AccountToolError("vault_not_covered", `Vault "${named}" is not among the vaults this connection reaches: ${reachList(coverage, ctx.grant)}.`, { vaults: reachMap(coverage, ctx.grant) });
    if (need === "write" && there.level !== "write") readOnlyRefusal(tool, named, ctx, there.m, doorSharePage(ctx.deps, there.m));
    return named;
  }
  const here = coverage.names.includes(named) ? null : await sharedTarget(ctx, named);
  if (here) {
    if (need === "write" && here.level !== "write") readOnlyRefusal(tool, named, ctx, here.m, sharedVaultPage(ctx.deps, named));
    return named;
  }
  if (!coverage.names.includes(named)) {
    throw new AccountToolError(
      "vault_not_covered",
      `Vault "${named}" is not among the vaults this connection reaches: ${reachList(coverage, ctx.grant)}.`,
      { vaults: reachMap(coverage, ctx.grant) },
    );
  }
  const level = keyLevelOnVault(ctx.grant, named);
  if (level === null || COMPOSED_VERB_RANK[level] < COMPOSED_VERB_RANK[need]) {
    throw new AccountToolError(
      need === "write" ? "vault_read_only" : "vault_not_covered",
      need === "write"
        ? `This connection can only read "${named}", so ${tool} is refused there. It reaches ${reachList(coverage, ctx.grant)}.`
        : `Vault "${named}" is not among the vaults this connection reaches: ${reachList(coverage, ctx.grant)}.`,
      { vaults: reachMap(coverage, ctx.grant) },
    );
  }
  return named;
}

/** What a vault tool's call is called in a refusal: the tool, and its action where the action needs write. */
function callLabel(name: string, args: Record<string, unknown>): string {
  if (name === "attachment-url" && args.action !== "download") return 'attachment-url (anything but {action: "download"})';
  return name;
}

/** The `vault` selector every vault tool takes here (the box's account door's words, parachute-core hub account-mcp-backend.ts). */
const VAULT_FIELD = { type: "string", description: "Vault name" } as const;

/**
 * One account-door vault tool: the vault's own MCP tool of the same name, reached through one hop at the level the call
 * needs there (`need`: read, or write; never the person's role, never admin), stamped with the key. The arguments (less
 * `vault`) go to the vault unchanged, so the engine's own schema and checks decide what a call may do; its answer comes
 * back unchanged. A vault on another door (`there`) is reached the same way with the member's own token.
 */
function vaultTool(
  listed: ListedVaultTool,
  opts: { need: (args: Record<string, unknown>) => "read" | "write"; annotations: AccountToolAnnotations; annotationsFor?: (canWrite: boolean) => AccountToolAnnotations; writeOnly?: boolean },
): AccountMcpTool {
  const { name } = listed;
  const schema = listed.inputSchema;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  return {
    name,
    description: listed.description,
    annotations: opts.annotations,
    ...(opts.annotationsFor ? { annotationsFor: opts.annotationsFor } : {}),
    ...(opts.writeOnly ? { writeOnly: true } : {}),
    inputSchema: {
      ...schema,
      properties: { ...((schema.properties as Record<string, unknown> | undefined) ?? {}), vault: VAULT_FIELD },
      required: [...required.filter((r) => r !== "vault"), "vault"],
    },
    passThrough: true,
    async execute(args, ctx) {
      const need = opts.need(args);
      const vault = await vaultFor(callLabel(name, args), args, ctx, need);
      const { vault: _named, ...rest } = args;
      const attribution = principalAttributionClaims(ctx.principal);
      const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: rest } };
      const there = ctx.deps.crossDoor && vault.includes("@") ? await doorTarget(ctx, vault.toLowerCase()) : null;
      if (ctx.deps.crossDoor && vault.includes("@") && !there) throw new AccountToolError("vault_not_covered", `Vault "${vault}" is not among the vaults this connection reaches.`);
      // Another door mints the member's token at the member's level there, whatever the call needs, so a call this door
      // reads as a read takes only the parameters this pin's engine lists for it (refused in the engine's own words,
      // core mcp-short.ts unknownParams: its fix, `_` names allowed): no name another engine might run as a write.
      if (there && need === "read" && schema.properties && typeof schema.properties === "object") {
        const problem = unknownParams(name, rest, Object.keys(schema.properties), true)[0];
        if (problem) {
          const { error_type, message, ...fields } = problem;
          throw new AccountToolError(error_type, message, { ...fields, vault });
        }
      }
      const skillsPin = there ? undefined : await hopSkillsPin(ctx, vault);
      const permissions = mergeHopPermissions(attribution, skillsPin);
      const res = there
        ? await callDoorVault(ctx.db, ctx.deps, ctx.user, there.m, {
            method: "POST",
            path: "/mcp",
            need,
            jsonBody: rpc,
            headers: { accept: "application/json, text/event-stream" },
            timeoutMs: VAULT_TOOL_TIMEOUT_MS,
          }).catch((e) => hopRefusal(e, vault))
        : await callVaultApi(ctx.db, ctx.deps, {
            userId: ctx.accountId,
            vaultName: vault,
            method: "POST",
            apiPath: "/mcp",
            verb: need,
            clientId: ACCOUNT_TOKEN_CLIENT_ID,
            extraHeaders: { accept: "application/json, text/event-stream" },
            jsonBody: rpc,
            signal: AbortSignal.timeout(VAULT_TOOL_TIMEOUT_MS),
            ...(permissions !== undefined ? { permissions } : {}),
            ...(ctx.key ? { key: ctx.key, ...(ctx.keyLabel ? { keyLabel: ctx.keyLabel } : {}) } : {}),
          });
      type RpcAnswer = {
        result?: { isError?: unknown; structuredContent?: { error_type?: unknown }; content?: { text?: unknown }[] };
        error?: string | { message?: unknown; data?: unknown };
        error_type?: unknown;
        message?: unknown;
      };
      const refused = need === "write" ? "the vault refused the write" : "the vault refused the call";
      let body: RpcAnswer | null = null;
      try {
        // Another door's answer is read up to a bound (door-statements.ts readDoorJson); a vault of this door's as before.
        body = (there ? await readDoorJson(res, name === "read-attachment" ? DOOR_ATTACHMENT_MAX_BYTES : DOOR_ANSWER_MAX_BYTES) : await res.json()) as RpcAnswer;
      } catch {
        // Not JSON-RPC: refused below.
      }
      // The vault's router refused before MCP (a REST body, `{error, error_type, message}`: busy, importing, signed
      // out): its own type, when it names one.
      if (typeof body?.error === "string") {
        if (typeof body.error_type === "string") {
          const words = typeof body.message === "string" ? body.message : body.error;
          throw new AccountToolError(body.error_type, `${vault}: ${words}`, { vault });
        }
      } else if (body?.error) {
        // A vault from before one way to refuse (T-476) said a tool's refusal as a JSON-RPC error: its own error_type
        // and fields are kept. A new vault's refusal is an isError result, passed through below as the vault said it.
        const data = body.error.data && typeof body.error.data === "object" ? (body.error.data as Record<string, unknown>) : {};
        const { error_type, ...fields } = data;
        const message = typeof body.error.message === "string" ? plainMessage(body.error.message) : refused;
        if (typeof error_type === "string") throw new AccountToolError(error_type, `${vault}: ${message}`, { ...fields, vault });
        throw new AccountToolError("vault_error", `${vault}: ${message}`, { vault });
      }
      if (there && res.ok && !body) {
        throw new AccountToolError("vault_unavailable", `${vault}: the vault's answer was larger than this door reads from another door, or not JSON${need === "write" ? "; nothing is known to be written" : ""}.`, { vault });
      }
      if (!res.ok || !body || body.result === undefined) {
        throw new AccountToolError("vault_unavailable", `${vault}: the vault answered ${res.status}${need === "write" ? "; nothing is known to be written" : ""}.`, { vault });
      }
      // An older vault's bare-text isError (an unknown tool, a crash) has no type: it is still one refusal here.
      if (body.result.isError === true && typeof body.result.structuredContent?.error_type !== "string") {
        const text = body.result.content?.find((c) => typeof c?.text === "string")?.text;
        throw new AccountToolError("vault_error", `${vault}: ${typeof text === "string" ? text : refused}`, { vault });
      }
      return body.result;
    },
  };
}

/** A record write: the vault's own tool of that name at `write`, with core's schema + required `vault`. */
function writeTool(listed: ListedVaultTool): AccountMcpTool {
  return vaultTool(listed, {
    need: () => "write",
    annotations: vaultToolAnnotations(listed.name, true),
    writeOnly: true,
  });
}

const WRITE_TOOLS: readonly AccountMcpTool[] = RECORD_WRITE_TOOLS.map(writeTool);

/** The old note-named writes (0.9.1's), still listed through 0.9: the vault's own old tools, answered as before. */
const OLD_WRITE_TOOLS: readonly AccountMcpTool[] = OLD_VAULT_WRITE_TOOLS.map(writeTool);

// --- add-attachment: zero-token large-file uploads (Claude io.modelcontextprotocol/files + ChatGPT openai/fileParams, T-646) ---

const INVALID_PARAMS_RPC = -32602;
const MISSING_CAPABILITY_RPC = -32021;

const ADD_ATTACHMENT_CHATGPT_DESCRIPTION =
  "Attaches a file to a record in a vault. Supports images, PDFs, audio, and other documents. Set transcribe to true to transcribe audio.";
const ADD_ATTACHMENT_CLAUDE_DESCRIPTION =
  "Attaches a file to a record in a vault. Supports inline small files and out-of-band uploads for large files. Set transcribe to true to transcribe audio.";
const ADD_ATTACHMENT_INLINE_DESCRIPTION = `Attaches a file to a record in a vault, sent inline (up to ${MAX_INLINE_ATTACHMENT_BYTES / 1024} KiB). Set transcribe to true to transcribe audio.`;

const ADD_ATTACHMENT_CHATGPT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    vault: VAULT_FIELD,
    record: { type: "string", description: "Record id or path." },
    file: {
      type: "object",
      description: "File reference.",
      properties: {
        download_url: { type: "string" },
        file_id: { type: "string" },
        mime_type: { type: "string" },
        file_name: { type: "string" },
      },
      required: ["download_url", "file_id"],
      additionalProperties: false,
    },
    transcribe: { type: "boolean", description: "Audio: transcribe it." },
  },
  required: ["vault", "record", "file"],
};

function claudeFileInputSchema(allowOutOfBand: boolean): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      vault: VAULT_FIELD,
      record: { type: "string", description: "Record id or path." },
      file: {
        type: "object",
        "x-mcp-file": { maxSize: allowOutOfBand ? MAX_TICKET_UPLOAD_BYTES : MAX_INLINE_ATTACHMENT_BYTES },
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128 },
          name: { type: "string" },
          mimeType: { type: "string" },
          size: { type: "integer", minimum: 0 },
          digest: {
            type: "object",
            properties: {
              algorithm: { const: "sha-256" },
              value: { type: "string" },
            },
            required: ["algorithm", "value"],
          },
          data: { type: "string" },
        },
        required: ["id", "mimeType", "size"],
        // Inline bytes go to the vault's own add-attachment, which checks them against the digest (core inline.ts).
        dependentRequired: { data: ["digest"] },
      },
      transcribe: { type: "boolean", description: "Audio: transcribe it." },
    },
    required: ["vault", "record", "file"],
  };
}

/** Map a vault REST error Response (4xx/5xx JSON) to an AccountToolError without leaking secrets. */
async function throwVaultRestRefusal(vault: string, res: Response, fallbackMsg: string): Promise<never> {
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (body && typeof body === "object") {
    const errorType = typeof body.error_type === "string" ? body.error_type : "vault_error";
    const msg =
      typeof body.message === "string"
        ? body.message
        : typeof body.error === "string"
          ? body.error
          : fallbackMsg;
    const { error_type: _et, error: _e, message: _m, ...rest } = body;
    throw new AccountToolError(errorType, `${vault}: ${msg}`, { ...rest, vault });
  }
  throw new AccountToolError("vault_unavailable", `${vault}: ${fallbackMsg} (HTTP ${res.status}).`, { vault });
}

function unwrapSafeDownloadError(err: unknown): SafeDownloadError | null {
  if (err instanceof SafeDownloadError) return err;
  if (err && typeof err === "object" && "cause" in err && (err as { cause?: unknown }).cause instanceof SafeDownloadError) {
    return (err as { cause: SafeDownloadError }).cause;
  }
  return null;
}

const INCOMPLETE_FILE_MESSAGE =
  "The file reference was incomplete (no downloadable file payload was provided by the client). Please re-attach the file and try again.";

/** An answer of this door's, as an MCP result (add-attachment passes the vault's inline answer through as it is). */
const textResult = (out: unknown) => ({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });

/** The vault's own add-attachment, for bytes sent inline (`file.data`). */
const inlineAddAttachment = vaultTool(
  { name: "add-attachment", description: "", inputSchema: { type: "object", properties: {} } },
  { need: () => "write", annotations: vaultToolAnnotations("add-attachment", true), writeOnly: true },
);

const addAttachmentTool: AccountMcpTool = {
  name: "add-attachment",
  writeOnly: true,
  passThrough: true,
  annotations: vaultToolAnnotations("add-attachment", true),
  description: ADD_ATTACHMENT_CHATGPT_DESCRIPTION,
  inputSchema: ADD_ATTACHMENT_CHATGPT_SCHEMA,
  descriptorFor(clientFiles) {
    if (clientFiles.declared) {
      return {
        description: clientFiles.upload ? ADD_ATTACHMENT_CLAUDE_DESCRIPTION : ADD_ATTACHMENT_INLINE_DESCRIPTION,
        inputSchema: claudeFileInputSchema(clientFiles.upload),
      };
    }
    return {
      description: ADD_ATTACHMENT_CHATGPT_DESCRIPTION,
      inputSchema: ADD_ATTACHMENT_CHATGPT_SCHEMA,
      _meta: { "openai/fileParams": ["file"] },
    };
  },
  async execute(args, ctx) {
    const attribution = principalAttributionClaims(ctx.principal);
    const hopAuthOptsFor = async (targetVault: string) => {
      const permissions = mergeHopPermissions(attribution, await hopSkillsPin(ctx, targetVault));
      return {
        ...(permissions !== undefined ? { permissions } : {}),
        ...(ctx.key ? { key: ctx.key, ...(ctx.keyLabel ? { keyLabel: ctx.keyLabel } : {}) } : {}),
      };
    };

    // --- Call 2 (Claude io.modelcontextprotocol/files out-of-band retry with requestState) ---
    if (ctx.hasRequestState) {
      const vaultArg = typeof args.vault === "string" ? args.vault : "";
      const argsHash = await hashToolArguments(args);
      const verified = await verifyUploadRequestState(
        ctx.db,
        ctx.requestState,
        {
          sub: ctx.accountId,
          vault: vaultArg,
          tool: "add-attachment",
          argsHash,
          issuer: ctx.deps.issuer,
        },
        ctx.deps.now,
      );
      if (!verified.ok) {
        throw new AccountRpcError(INVALID_PARAMS_RPC, "Invalid or expired requestState.");
      }

      // Re-verify live write permission on the vault (fail closed if permission was revoked between Call 1 and Call 2).
      const vault = await vaultFor("add-attachment", args, ctx, "write");
      if (vault !== verified.vault) {
        throw new AccountRpcError(INVALID_PARAMS_RPC, "Invalid or expired requestState.");
      }

      const finRes = await callVaultApi(ctx.db, ctx.deps, {
        userId: ctx.accountId,
        vaultName: vault,
        method: "POST",
        apiPath: `/api/attachments/staged/${encodeURIComponent(verified.ticketId)}/finalize`,
        verb: "write",
        clientId: ACCOUNT_TOKEN_CLIENT_ID,
        signal: AbortSignal.timeout(VAULT_TOOL_TIMEOUT_MS),
        ...(await hopAuthOptsFor(vault)),
      });

      if (!finRes.ok) {
        const errBody = (await finRes.clone().json().catch(() => null)) as { error_type?: unknown } | null;
        if (errBody?.error_type === "invalid_state") {
          throw new AccountRpcError(INVALID_PARAMS_RPC, "Upload state is invalid or expired.");
        }
        await throwVaultRestRefusal(vault, finRes, "could not finalize uploaded attachment");
      }

      // The vault's own add-attachment answer ({attachment, record}), as the inline path gives it.
      const finalized = (await finRes.json()) as { attachment: unknown; record: string };
      return textResult({ attachment: finalized.attachment, record: finalized.record });
    }

    // --- Initial Call (enforce write permission on target vault first) ---
    const vault = await vaultFor("add-attachment", args, ctx, "write");
    if (ctx.deps.crossDoor && vault.includes("@")) {
      throw new AccountToolError(
        "cross_door_unsupported",
        `add-attachment is not supported for vaults hosted on another door ("${vault}").`,
        { vault },
      );
    }
    const hopAuthOpts = await hopAuthOptsFor(vault);

    const record = typeof args.record === "string" ? args.record.trim() : "";
    if (!record) {
      throw new AccountToolError("missing_required_field", "`record` is required: pass the record's id or path.", {
        field: "record",
        vault,
      });
    }

    const rawFile = args.file;
    if (rawFile === undefined || rawFile === null || typeof rawFile !== "object" || Array.isArray(rawFile)) {
      throw new AccountToolError("incomplete_file_reference", INCOMPLETE_FILE_MESSAGE, { field: "file", vault });
    }
    const f = rawFile as Record<string, unknown>;

    // --- Path 1: ChatGPT _meta["openai/fileParams"] ({ download_url, file_id, mime_type?, file_name? }) ---
    if ("download_url" in f || "file_id" in f) {
      const rawUrl = f.download_url;
      if (typeof rawUrl !== "string" || rawUrl.trim() === "" || /^chat_upload\b/i.test(rawUrl.trim())) {
        throw new AccountToolError("incomplete_file_reference", INCOMPLETE_FILE_MESSAGE, { field: "file", vault });
      }
      if (typeof f.file_id !== "string" || f.file_id.trim() === "") {
        throw new AccountToolError("incomplete_file_reference", INCOMPLETE_FILE_MESSAGE, { field: "file.file_id", vault });
      }

      // Validate SSRF rules up front before touching the vault or network (never echo download_url).
      try {
        validateSafeDownloadUrl(rawUrl);
      } catch (err) {
        const sde = unwrapSafeDownloadError(err);
        if (sde) throw new AccountToolError(sde.errorType, sde.message, { ...(sde.extra ?? {}), vault });
        throw new AccountToolError("invalid_download_url", "The file download URL is invalid.", { vault });
      }

      const fileName = typeof f.file_name === "string" && f.file_name.trim() !== "" ? f.file_name.trim() : undefined;
      const mimeType = typeof f.mime_type === "string" && f.mime_type.trim() !== "" ? f.mime_type.trim() : undefined;

      // 1. Pre-flight check on vault DO (record, tag scope, K0 skillAuthority, blocked ext/MIME, quota) BEFORE remote fetch.
      const preRes = await callVaultApi(ctx.db, ctx.deps, {
        userId: ctx.accountId,
        vaultName: vault,
        method: "POST",
        apiPath: "/api/attachments/preflight",
        verb: "write",
        clientId: ACCOUNT_TOKEN_CLIENT_ID,
        jsonBody: {
          record,
          ...(fileName !== undefined ? { filename: fileName } : {}),
          ...(mimeType !== undefined ? { mime_type: mimeType } : {}),
        },
        signal: AbortSignal.timeout(VAULT_TOOL_TIMEOUT_MS),
        ...hopAuthOpts,
      });
      if (!preRes.ok) {
        await throwVaultRestRefusal(vault, preRes, "attachment preflight refused");
      }
      const pre = (await preRes.json()) as { max_bytes?: unknown };
      const maxBytes =
        typeof pre.max_bytes === "number" && Number.isFinite(pre.max_bytes) && pre.max_bytes > 0
          ? Math.min(Math.floor(pre.max_bytes), MAX_TICKET_UPLOAD_BYTES)
          : MAX_TICKET_UPLOAD_BYTES;

      // 2. SSRF-safe streaming fetch from ChatGPT's temporary bearer URL (zero logging/echoing of download_url).
      let fetched: Awaited<ReturnType<typeof safeFetchStream>>;
      try {
        fetched = await safeFetchStream(rawUrl, { maxBytes, fetchFn: ctx.deps.remoteFetch });
      } catch (err) {
        const sde = unwrapSafeDownloadError(err);
        if (sde) throw new AccountToolError(sde.errorType, sde.message, { ...(sde.extra ?? {}), vault });
        throw new AccountToolError("download_failed", "Could not download the file from the provided host.", { vault });
      }

      const effectiveName = fileName ?? fetched.filename ?? undefined;
      // A header carries printable ASCII only; anything else is left out and the vault types the file by its name.
      const mimeCandidate = mimeType ?? fetched.contentType ?? undefined;
      const effectiveMime = mimeCandidate !== undefined && /^[\x20-\x7e]+$/.test(mimeCandidate) ? mimeCandidate : undefined;

      // 3. Stream directly into vault DO -> R2 (never buffering unbounded bytes in Worker memory).
      let streamRes: Response;
      try {
        streamRes = await callVaultApi(ctx.db, ctx.deps, {
          userId: ctx.accountId,
          vaultName: vault,
          method: "POST",
          apiPath: "/api/attachments/stream",
          verb: "write",
          clientId: ACCOUNT_TOKEN_CLIENT_ID,
          rawBody: fetched.stream,
          extraHeaders: {
            "x-parachute-record": encodeURIComponent(record),
            ...(effectiveName ? { "x-parachute-filename": encodeURIComponent(effectiveName) } : {}),
            ...(effectiveMime ? { "x-parachute-mime-type": effectiveMime } : {}),
            ...(args.transcribe === true
              ? { "x-parachute-transcribe": "true" }
              : args.transcribe === false
                ? { "x-parachute-transcribe": "false" }
                : {}),
            ...(fetched.contentLength !== null ? { "content-length": String(fetched.contentLength) } : {}),
          },
          signal: AbortSignal.timeout(DOWNLOAD_STREAM_TIMEOUT_MS),
          ...hopAuthOpts,
        });
      } catch (err) {
        fetched.abort();
        const sde = fetched.exceeded() ?? unwrapSafeDownloadError(err);
        if (sde instanceof DownloadTooLargeError) {
          throw new AccountToolError("file_too_large", sde.message, { ...(sde.extra ?? {}), vault });
        }
        if (sde) {
          throw new AccountToolError(sde.errorType, sde.message, { ...(sde.extra ?? {}), vault });
        }
        throw new AccountToolError("upload_failed", `${vault}: streaming file upload failed.`, { vault });
      }

      if (!streamRes.ok) {
        // The download went over the cap mid-stream: the vault saw a broken body, but the reason is the size.
        const over = fetched.exceeded();
        if (over) throw new AccountToolError("file_too_large", over.message, { ...(over.extra ?? {}), vault });
        await throwVaultRestRefusal(vault, streamRes, "attachment upload refused");
      }
      const stored = (await streamRes.json()) as { attachment: unknown; record: string };
      return textResult({ attachment: stored.attachment, record: stored.record });
    }

    // --- Path 2: MCP io.modelcontextprotocol/files FileInput ({ id, name?, mimeType, size, digest?, data? }) ---
    if ("size" in f || "mimeType" in f || "id" in f || "data" in f) {
      // Inline small file: the vault's own add-attachment, called as every vault tool is from here (vaultTool: its
      // refusals in its own words, its answer passed through untouched).
      if (f.data !== undefined) {
        return inlineAddAttachment.execute(
          { vault, record, file: f, ...(args.transcribe !== undefined ? { transcribe: args.transcribe } : {}) },
          ctx,
        );
      }

      // Metadata-only out-of-band upload (Call 1).
      if (f.size === 0) {
        // Spec: MUST NOT issue an upload target for empty files.
        throw new AccountToolError("invalid_query", "The file is empty; there is nothing to store.", {
          field: "file.size",
          vault,
        });
      }
      if (typeof f.id !== "string" || f.id.length < 1 || f.id.length > 128) {
        throw new AccountToolError("invalid_query", "`file.id` must be a string of 1 to 128 characters.", {
          field: "file.id",
          vault,
        });
      }
      if (typeof f.mimeType !== "string" || f.mimeType.trim() === "") {
        throw new AccountToolError("missing_required_field", "`file.mimeType` is required.", {
          field: "file.mimeType",
          vault,
        });
      }
      if (typeof f.size !== "number" || !Number.isInteger(f.size) || f.size < 0) {
        throw new AccountToolError("invalid_query", "`file.size` must be a non-negative integer byte count.", {
          field: "file.size",
          vault,
        });
      }

      // Spec: metadata-only (size > 0, no data) without client upload capability -> JSON-RPC -32021.
      if (!ctx.clientFiles?.upload) {
        throw new AccountRpcError(
          MISSING_CAPABILITY_RPC,
          "Missing required client capability: io.modelcontextprotocol/files upload",
          {
            requiredCapabilities: {
              extensions: {
                [FILES_EXTENSION]: { upload: {} },
              },
            },
          },
        );
      }

      const stageRes = await callVaultApi(ctx.db, ctx.deps, {
        userId: ctx.accountId,
        vaultName: vault,
        method: "POST",
        apiPath: "/api/attachments/staged",
        verb: "write",
        clientId: ACCOUNT_TOKEN_CLIENT_ID,
        jsonBody: {
          record,
          ...(f.name !== undefined ? { filename: f.name } : {}),
          mime_type: f.mimeType,
          size_bytes: f.size,
          ...(f.digest !== undefined ? { digest: f.digest } : {}),
          ...(args.transcribe !== undefined ? { transcribe: args.transcribe } : {}),
        },
        signal: AbortSignal.timeout(VAULT_TOOL_TIMEOUT_MS),
        ...hopAuthOpts,
      });
      if (!stageRes.ok) {
        await throwVaultRestRefusal(vault, stageRes, "could not prepare attachment upload");
      }

      const staged = (await stageRes.json()) as {
        ticket_id: string;
        expires_at: string;
        state_expires_at: string;
        mime_type: string;
      };
      const uploadUrl = `${vaultAdvertisedUrl(vault, ctx.deps)}/tickets/${encodeURIComponent(staged.ticket_id)}`;
      const argsHash = await hashToolArguments(args);
      const requestState = await signUploadRequestState(
        ctx.db,
        {
          sub: ctx.accountId,
          vault,
          tool: "add-attachment",
          argsHash,
          ticketId: staged.ticket_id,
          expiresAtMs: Date.parse(staged.state_expires_at),
          issuer: ctx.deps.issuer,
        },
        ctx.deps.now,
      );

      const uploadRequired: UploadRequiredResult = {
        resultType: "upload_required",
        content: [],
        uploads: [
          {
            fileId: f.id,
            url: uploadUrl,
            headers: { "Content-Type": staged.mime_type },
            credentials: "omit",
            expiresAt: staged.expires_at,
          },
        ],
        requestState,
      };
      return uploadRequired;
    }

    throw new AccountToolError("incomplete_file_reference", INCOMPLETE_FILE_MESSAGE, { field: "file", vault });
  },
};

/**
 * The rest of a vault's tools (T-573), so a connection at this one address loses nothing it would have at a single
 * vault's: list-types, check-applet, vault-info, doctor, read-attachment and attachment-url for every connection (each at the level
 * its call needs: attachment-url's upload needs write), and add-attachment + manage-types for one that can
 * write somewhere. Words, schemas and hints are the vault's own (account-vault-tools.ts). `docs` is answered here
 * ({@link docsTool}); it sits where a vault lists it.
 */
function vaultTools(): AccountMcpTool[] {
  const out: AccountMcpTool[] = [];
  for (const t of VAULT_READ_TOOLS) {
    if (t.name === DOCS_TOOL.name) {
      out.push(docsTool);
    } else {
      out.push(
        vaultTool(t, {
          need: (args) => vaultToolNeed(t.name, args),
          annotations: vaultToolAnnotations(t.name, false),
          annotationsFor: (canWrite) => vaultToolAnnotations(t.name, canWrite),
        }),
      );
      if (t.name === "read-attachment") out.push(addAttachmentTool);
    }
  }
  for (const t of VAULT_WRITE_TOOLS) {
    out.push(vaultTool(t, { need: () => "write", annotations: vaultToolAnnotations(t.name, true), writeOnly: true }));
  }
  return out;
}

/** Where this door's docs are (env PARACHUTE_DOCS_URL; unset: parachute.computer) and the version it runs. */
export const docsOf = (deps: OAuthDeps): DocsContext => deps.docs ?? ACCOUNT_DOCS;

/**
 * `docs` (T-573): Parachute's docs for this version, answered here by the engine's own tool (docs-tool.ts), so it
 * needs no vault: a connection that reaches none yet (a new account) reads `build/make-an-applet` as well as any. It
 * reads the docs site and nothing of any vault, so it takes no `vault`.
 */
const docsTool: AccountMcpTool = {
  name: DOCS_TOOL.name,
  description: DOCS_TOOL.description,
  inputSchema: DOCS_TOOL.inputSchema,
  annotations: vaultToolAnnotations(DOCS_TOOL.name, false),
  passThrough: true,
  async execute(args, ctx) {
    const docs = docsOf(ctx.deps);
    if (!docs.origin) throw new AccountToolError("unknown_tool", "This door serves no docs.");
    const tool = buildDocsTool({ origin: docs.origin, version: docs.version });
    try {
      return { content: tool.resultContent(await tool.execute(args)) };
    } catch (e) {
      // The tool's own refusal (invalid_topic, unknown_topic, docs_unreachable), in the one refusal shape.
      const r = refusalOfError(e);
      if (!r) throw e;
      const { error_type, message, ...fields } = r;
      throw new AccountToolError(error_type, message, fields);
    }
  },
};


/** Whether this connection holds write (or more) on any vault — the write tools are listed only then, so a read-only
 *  connection (every Wave A level-less grant among them) sees only the tools that read (and create-vault). */
export function grantCanWrite(grant: AccountConnectionGrant): boolean {
  const atLeastWrite = (v: ComposedVaultVerb | null) => v !== null && COMPOSED_VERB_RANK[v] >= COMPOSED_VERB_RANK.write;
  return atLeastWrite(grant.wildcard) || [...grant.vaults.values()].some(atLeastWrite);
}

/**
 * The tools a call by this connection may reach, with the hints that hold for it: everything but the write-only tools,
 * plus those (the record writes, their old note names, manage-types) when it can write somewhere. `docs` is here while
 * this door has docs (`docs.origin`; PARACHUTE_DOCS_URL=off: none). A tool its level doesn't reach reads as unknown.
 */
export function callableToolsFor(grant: AccountConnectionGrant, docs: DocsContext = ACCOUNT_DOCS): readonly AccountMcpTool[] {
  const canWrite = grantCanWrite(grant);
  return ACCOUNT_MCP_TOOLS.filter((t) => (canWrite || !t.writeOnly) && (t !== docsTool || docs.origin !== null)).map((t) =>
    t.annotationsFor ? { ...t, annotations: t.annotationsFor(canWrite) } : t,
  );
}

/**
 * What tools/list shows this connection, as the box's account door lists it (parachute-core hub account-mcp-backend.ts,
 * T-700 K-8): what it may call, less the old names 1.0 removes (core OLD_TOOL_NAMES: still callable, with their
 * deprecation note and use counted), and create-vault only for a connection that may create one. Unlike the box's,
 * this door lists add-attachment: its schema is shaped per client on tools/list (T-646, a Claude file input or
 * ChatGPT's file params), and that is how an AI learns it can hand this door a large file.
 */
export function toolsFor(grant: AccountConnectionGrant, docs: DocsContext = ACCOUNT_DOCS): readonly AccountMcpTool[] {
  return callableToolsFor(grant, docs).filter((t) => !Object.hasOwn(OLD_TOOL_NAMES, t.name) && (t.name !== "create-vault" || grant.create));
}

/** The account-MCP tool set: list-vaults, create-vault, the record tools, the rest of a vault's tools and docs, then
 *  the old note names. Order is stable so `tools/list` is deterministic. */
export const ACCOUNT_MCP_TOOLS: readonly AccountMcpTool[] = [
  listVaultsTool,
  createVaultTool,
  queryRecordsTool,
  ...WRITE_TOOLS,
  ...vaultTools(),
  queryNotesTool,
  ...OLD_WRITE_TOOLS,
];
