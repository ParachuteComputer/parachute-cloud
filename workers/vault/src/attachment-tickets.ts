/**
 * Attachment tickets — the DO mirror of bun's runtime-lane implementation
 * (parachute-vault src/attachment-tickets.ts). Ground truth for the wire
 * shape is core's `core/src/attachment/tickets.ts` (the `AttachmentTicket`
 * record, `AttachmentTicketProvider` seam, TTL math, id generation) and
 * `core/src/mcp.ts`'s `request-attachment-upload` / `-download` mint tools —
 * this module supplies ONLY the cloud-specific storage + spend halves.
 *
 * `DoAttachmentTicketProvider` persists tickets in the vault DO's own
 * SQLite storage (the same `ctx.storage.sql` handle `DoSqliteStore` boots
 * against, via a private table this module owns — no core schema change).
 * `take` is an atomic SELECT+DELETE under `ctx.storage.transactionSync`
 * (single-writer DO ⇒ race-free single-use by construction, unlike bun's
 * plain `Map.delete` which needs no such guard because bun has no
 * concurrent-request model to race). `put` opportunistically deletes
 * already-expired rows first — see its doc comment for why this replaces a
 * dedicated sweep alarm.
 *
 * `handleTicketSpend` is the bare (no auth beyond the ticket itself) HTTP
 * handler `VaultDO.fetch()` dispatches to for `/vault/<name>/tickets/<id>`
 * — BEFORE `authenticateVaultRequest` runs, mirroring bun's `routing.ts`
 * placement exactly: the ticket IS the credential, and a bearer-less
 * `curl` must be able to spend it.
 */
import { getGrant, grantState } from "@openparachute/core/src/grants.js";
import { getNote } from "@openparachute/core/src/notes.js";
import { noteVisibleWithSkillsPin } from "@openparachute/core/src/rest/scope.js";
import { transaction } from "@openparachute/core/src/txn.js";
import { isTagScoped, tagScopeFor } from "./cloud-scope.js";
import { noteIdHiddenBySkillsPin } from "@openparachute/core/src/skills-rev.js";
import type {
  AttachmentTicket,
  AttachmentTicketProvider,
} from "@openparachute/core/src/attachment/tickets.js";
import {
  ATTACHMENT_MIME_TYPES,
  BLOCKED_ATTACHMENT_EXTENSIONS,
  BLOCKED_ATTACHMENT_MIME_EXTENSIONS,
  mimeForAttachmentExtension,
  sanitizeAttachmentExtension,
  sanitizeOriginalName,
} from "@openparachute/core/src/attachment/policy.js";
import { hasAppletType, isSkillTags, skillTypeNames, type SkillAuthority } from "@openparachute/core/src/skills.js";
import { json } from "@openparachute/core/src/rest/json.js";
import { appletWriteRefusal, skillWriteRefusal } from "./rest/applet-refusal.js";
import type { ProviderAvailability } from "@openparachute/core/src/transcription/provider.js";
import type { Attachment, Store } from "@openparachute/core/src/types.js";
import {
  bodyWithFailureMarker,
  diarizeStampFor,
  resolveEffectiveDiarize,
  unavailableMarker,
  type DiarizeHint,
} from "./transcription/pipeline.js";
import { decideCloudTranscription } from "./cloud-door-host.js";

/** Cloud extension of core's `AttachmentTicket` carrying the optional per-upload diarize hint (T-701 §4.1) and grant folders. */
export type CloudAttachmentTicket = AttachmentTicket & { transcribeDiarize?: DiarizeHint; scopedPaths?: string[] };

function encodeDiarizeCol(v: DiarizeHint | undefined): string | null {
  if (v === true) return "true";
  if (v === false) return "false";
  if (v === "auto") return "auto";
  return null;
}

function decodeDiarizeCol(v: string | null | undefined): DiarizeHint | undefined {
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "auto") return "auto";
  return undefined;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// `Record<string, SqlStorageValue>` (the index signature) is what
// `SqlStorage.exec<T>`'s generic constraint requires — every field below is
// already `ArrayBuffer | string | number | null`-shaped, so this is purely
// a type-system formality, not a behavior change.
interface TicketRow extends Record<string, SqlStorageValue> {
  id: string;
  kind: string;
  vault_name: string;
  created_at: number;
  expires_at: number;
  mime_type: string | null;
  size_bytes: number | null;
  note_id: string | null;
  filename: string | null;
  transcribe: number | null;
  attachment_id: string | null;
  /** A typed key's ticket (T-476): its grant id, its types, and its folders as JSON. Absent on a table made before them. */
  grant_id: string | null;
  scoped_tags: string | null;
  scoped_paths: string | null;
  /** Upload only (T-641 K0): caller's skill-write standing at mint time; absent fails closed as `"caller-may-not"`. */
  skill_authority: string | null;
  /** T-641 C3: minting session's `permissions.skills_pin`, re-checked at spend time. */
  skills_pin: string | null;
  /** T-701 W2 (K7): the part of a multi-part recording (`segment_index`), null when not one. */
  segment_index: number | null;
  /** T-701 W5 (§4.1): optional per-upload diarize hint ("true" | "false" | "auto"), null when omitted. */
  transcribe_diarize: string | null;
}

/** How long past expiry a staged row stays while a finalize holds it (pruneExpiredStagedRows). */
const FINALIZE_HOLD_MS = 30 * 60 * 1000;

export type StoredTicketKind = AttachmentTicket["kind"] | "staged_upload";

export interface StagedUploadRow extends Record<string, SqlStorageValue> {
  ticket_id: string;
  vault_name: string;
  note_id: string;
  filename: string;
  mime_type: string;
  expected_size: number;
  actual_size: number | null;
  expected_digest: string | null;
  r2_key: string | null;
  relative_path: string | null;
  transcribe: number;
  transcribe_diarize: string | null;
  grant_id: string | null;
  scoped_tags: string | null;
  scoped_paths: string | null;
  skill_authority: string;
  skills_pin: string | null;
  state: string;
  attachment_json: string | null;
  created_at: number;
  expires_at: number;
}

export interface StagedUploadRecord {
  ticketId: string;
  vaultName: string;
  noteId: string;
  filename: string;
  mimeType: string;
  expectedSize: number;
  actualSize: number | null;
  expectedDigest: string | null;
  r2Key: string | null;
  relativePath: string | null;
  transcribe: boolean | undefined;
  transcribeDiarize: DiarizeHint | undefined;
  grantId: string | null;
  scopedTags: string[] | null;
  scopedPaths: string[] | null;
  skillAuthority: SkillAuthority;
  skillsPin: string | null;
  /** `finalizing`: one Call 2 holds it (claimStagedForFinalize), so a concurrent retry can't store it twice. */
  state: "pending" | "uploaded" | "finalizing" | "finalized";
  attachmentJson: string | null;
  createdAt: number;
  expiresAt: number;
}

function rowToStaged(r: StagedUploadRow): StagedUploadRecord {
  return {
    ticketId: r.ticket_id,
    vaultName: r.vault_name,
    noteId: r.note_id,
    filename: r.filename,
    mimeType: r.mime_type,
    expectedSize: r.expected_size,
    actualSize: r.actual_size,
    expectedDigest: r.expected_digest,
    r2Key: r.r2_key,
    relativePath: r.relative_path,
    // Tri-state in a NOT NULL INTEGER column: 1 = true, 0 = false, 2 = omitted (T-701 W2). A row written before the
    // tri-state used 0 for both false and omitted, so it still reads as false, as it did then.
    transcribe: r.transcribe === 1 ? true : r.transcribe === 2 ? undefined : false,
    transcribeDiarize: decodeDiarizeCol(r.transcribe_diarize),
    grantId: r.grant_id,
    scopedTags: r.scoped_tags !== null ? (JSON.parse(r.scoped_tags) as string[]) : null,
    scopedPaths: r.scoped_paths !== null ? (JSON.parse(r.scoped_paths) as string[]) : null,
    skillAuthority: r.skill_authority === "caller-may" ? "caller-may" : "caller-may-not",
    skillsPin: r.skills_pin ?? null,
    state: r.state === "uploaded" || r.state === "finalizing" || r.state === "finalized" ? r.state : "pending",
    attachmentJson: r.attachment_json,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  };
}

function rowToTicket(r: TicketRow): CloudAttachmentTicket {
  const skillAuthority: SkillAuthority | undefined =
    r.skill_authority === "caller-may" || r.skill_authority === "caller-may-not"
      ? r.skill_authority
      : undefined;
  const transcribeDiarize = decodeDiarizeCol(r.transcribe_diarize);
  return {
    id: r.id,
    kind: r.kind as AttachmentTicket["kind"],
    vaultName: r.vault_name,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    ...(r.mime_type !== null ? { mimeType: r.mime_type } : {}),
    ...(r.size_bytes !== null ? { sizeBytes: r.size_bytes } : {}),
    ...(r.note_id !== null ? { noteId: r.note_id } : {}),
    ...(r.filename !== null ? { filename: r.filename } : {}),
    ...(r.transcribe !== null ? { transcribe: r.transcribe === 1 } : {}),
    ...(r.attachment_id !== null ? { attachmentId: r.attachment_id } : {}),
    ...(r.grant_id ? { grant: r.grant_id } : {}),
    ...(r.scoped_tags !== null ? { scopedTags: JSON.parse(r.scoped_tags) as string[] } : {}),
    ...(r.scoped_paths !== null ? { scopedPaths: JSON.parse(r.scoped_paths) as string[] } : {}),
    ...(skillAuthority ? { skillAuthority } : {}),
    ...(r.skills_pin ? { skillsPin: r.skills_pin } : {}),
    ...(typeof r.segment_index === "number" ? { segmentIndex: r.segment_index } : {}),
    ...(transcribeDiarize !== undefined ? { transcribeDiarize } : {}),
  };
}

/**
 * DO-backed `AttachmentTicketProvider` — one table (`attachment_tickets`) in
 * the vault's own DO SQLite storage, created idempotently on first use (a
 * plain `CREATE TABLE IF NOT EXISTS`, safe to re-run every DO wake). Not at
 * construction (T-576): an object woken for a name never made must write
 * nothing, and tickets are only minted and spent on a vault that exists. Rows are small (a few dozen bytes)
 * and short-lived (≤30 min TTL, `computeTicketTtlMs`), so this never
 * competes meaningfully with the vault's own note/tag/attachment data for
 * storage.
 */
export class DoAttachmentTicketProvider implements AttachmentTicketProvider {
  private ready = false;

  constructor(private readonly storage: DurableObjectStorage) {}

  private ensureTable(): void {
    if (this.ready) return;
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS attachment_tickets (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        vault_name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        mime_type TEXT,
        size_bytes INTEGER,
        note_id TEXT,
        filename TEXT,
        transcribe INTEGER,
        attachment_id TEXT
      )
    `);
    // T-476 (typed keys): a ticket remembers the grant and types it was minted under, so its spend re-checks both.
    // Added by ALTER on a table that predates them; an older worker names its columns and ignores these.
    const cols = new Set(this.storage.sql.exec<{ name: string }>("PRAGMA table_info(attachment_tickets)").toArray().map((c) => c.name));
    if (!cols.has("grant_id")) this.storage.sql.exec("ALTER TABLE attachment_tickets ADD COLUMN grant_id TEXT");
    if (!cols.has("scoped_tags")) this.storage.sql.exec("ALTER TABLE attachment_tickets ADD COLUMN scoped_tags TEXT");
    if (!cols.has("scoped_paths")) this.storage.sql.exec("ALTER TABLE attachment_tickets ADD COLUMN scoped_paths TEXT");
    if (!cols.has("skill_authority")) this.storage.sql.exec("ALTER TABLE attachment_tickets ADD COLUMN skill_authority TEXT");
    if (!cols.has("skills_pin")) this.storage.sql.exec("ALTER TABLE attachment_tickets ADD COLUMN skills_pin TEXT");
    // T-701 W2 (K7): a minted ticket keeps its part number, so a multi-part recording uploaded by ticket lands in its
    // own `(part N)` slot and the note's raw_transcript joins every part instead of keeping only the last.
    if (!cols.has("segment_index")) this.storage.sql.exec("ALTER TABLE attachment_tickets ADD COLUMN segment_index INTEGER");
    if (!cols.has("transcribe_diarize")) this.storage.sql.exec("ALTER TABLE attachment_tickets ADD COLUMN transcribe_diarize TEXT");
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS staged_uploads (
        ticket_id TEXT PRIMARY KEY,
        vault_name TEXT NOT NULL,
        note_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        expected_size INTEGER NOT NULL,
        actual_size INTEGER,
        expected_digest TEXT,
        r2_key TEXT,
        relative_path TEXT,
        transcribe INTEGER NOT NULL DEFAULT 0,
        grant_id TEXT,
        scoped_tags TEXT,
        skill_authority TEXT NOT NULL,
        state TEXT NOT NULL,
        attachment_json TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    const stagedCols = new Set(this.storage.sql.exec<{ name: string }>("PRAGMA table_info(staged_uploads)").toArray().map((c) => c.name));
    if (!stagedCols.has("transcribe_diarize")) this.storage.sql.exec("ALTER TABLE staged_uploads ADD COLUMN transcribe_diarize TEXT");
    if (!stagedCols.has("scoped_paths")) this.storage.sql.exec("ALTER TABLE staged_uploads ADD COLUMN scoped_paths TEXT");
    if (!stagedCols.has("skills_pin")) this.storage.sql.exec("ALTER TABLE staged_uploads ADD COLUMN skills_pin TEXT");
    this.ready = true;
  }

  /**
   * Insert the ticket. Opportunistically deletes already-expired rows FIRST
   * (a cheap indexed-by-nothing-but-bounded-cardinality DELETE — this
   * table only ever holds a vault's outstanding tickets, at most a handful
   * in practice) — this is the "storage-keyed sweep" the design calls for,
   * done at mint time rather than piggybacked on the DO's existing
   * transcription/embedding alarm. Deliberately NOT alarm-piggybacked: that
   * alarm's reentrancy guard (`alarmRunning`, vault-do.ts) is already
   * load-bearing and fragile-by-its-own-admission, and ticket rows are far
   * too small to need a periodic sweep — the next mint (or the `take`-time
   * expiry check every spend already runs) bounds any leak to "at most one
   * mint interval's worth of expired rows," which is negligible at a
   * ≤30-minute TTL. A vault that mints tickets rarely also grows this table
   * rarely.
   */
  async put(ticket: CloudAttachmentTicket): Promise<void> {
    this.ensureTable();
    this.storage.sql.exec(`DELETE FROM attachment_tickets WHERE expires_at < ?`, Date.now());
    this.storage.sql.exec(
      `INSERT INTO attachment_tickets
         (id, kind, vault_name, created_at, expires_at, mime_type, size_bytes, note_id, filename, transcribe, attachment_id, grant_id, scoped_tags, scoped_paths, skill_authority, skills_pin, segment_index, transcribe_diarize)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ticket.id,
      ticket.kind,
      ticket.vaultName,
      ticket.createdAt,
      ticket.expiresAt,
      ticket.mimeType ?? null,
      ticket.sizeBytes ?? null,
      ticket.noteId ?? null,
      ticket.filename ?? null,
      ticket.transcribe === undefined ? null : ticket.transcribe ? 1 : 0,
      ticket.attachmentId ?? null,
      ticket.grant ?? null,
      ticket.scopedTags != null ? JSON.stringify(ticket.scopedTags) : null,
      ticket.scopedPaths != null ? JSON.stringify(ticket.scopedPaths) : null,
      ticket.skillAuthority ?? null,
      ticket.skillsPin ?? null,
      typeof ticket.segmentIndex === "number" && Number.isInteger(ticket.segmentIndex) && ticket.segmentIndex >= 0
        ? ticket.segmentIndex
        : null,
      encodeDiarizeCol(ticket.transcribeDiarize),
    );
  }

  /**
   * Atomic check-and-consume — a single `transactionSync` wrapping a
   * SELECT + DELETE, both synchronous `ctx.storage.sql.exec` calls (the
   * ONLY operations `transactionSync`'s callback may perform — it forbids
   * `await`, so this cannot use the async KV `get`/`delete` pair, which
   * would leave a read-then-write gap another concurrent request could
   * interleave into). This is what makes single-use race-free BY
   * CONSTRUCTION on this door (core's `take` doc comment's promise) rather
   * than merely "true because bun has no concurrent-request model."
   */
  async take(id: string): Promise<CloudAttachmentTicket | null> {
    this.ensureTable();
    return this.storage.transactionSync(() => {
      const rows = this.storage.sql.exec<TicketRow>(`SELECT * FROM attachment_tickets WHERE id = ?`, id).toArray();
      const row = rows[0];
      if (!row) return null;
      this.storage.sql.exec(`DELETE FROM attachment_tickets WHERE id = ?`, id);
      return rowToTicket(row);
    });
  }

  /**
   * Persist a staged out-of-band upload (`io.modelcontextprotocol/files` Call 1): inserts both the single-use
   * `attachment_tickets` row (`kind = "staged_upload"`, valid until `uploadExpiresAt`) and the `staged_uploads`
   * tracking row (valid until `stateExpiresAt`). Returns any expired unfinalized R2 keys pruned so the caller
   * can delete orphan staged objects from R2.
   */
  putStaged(rec: {
    ticketId: string;
    vaultName: string;
    noteId: string;
    filename: string;
    mimeType: string;
    expectedSize: number;
    expectedDigest: string | null;
    transcribe?: boolean;
    transcribeDiarize?: DiarizeHint;
    grantId: string | null;
    scopedTags: string[] | null;
    scopedPaths?: string[] | null;
    skillAuthority: SkillAuthority;
    skillsPin?: string | null;
    createdAt: number;
    uploadExpiresAt: number;
    stateExpiresAt: number;
  }): string[] {
    this.ensureTable();
    const now = Date.now();
    const orphanKeys: string[] = [];
    this.storage.transactionSync(() => {
      this.storage.sql.exec(`DELETE FROM attachment_tickets WHERE expires_at < ?`, now);
      orphanKeys.push(...this.pruneExpiredStagedRows(now));
      this.storage.sql.exec(
        `INSERT INTO attachment_tickets
           (id, kind, vault_name, created_at, expires_at, mime_type, size_bytes, note_id, filename, transcribe, attachment_id, grant_id, scoped_tags, scoped_paths, skill_authority, skills_pin)
         VALUES (?, 'staged_upload', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        rec.ticketId,
        rec.vaultName,
        rec.createdAt,
        rec.uploadExpiresAt,
        rec.mimeType,
        rec.expectedSize,
        rec.noteId,
        rec.filename,
        rec.transcribe === undefined ? null : rec.transcribe ? 1 : 0,
        rec.grantId,
        rec.scopedTags != null ? JSON.stringify(rec.scopedTags) : null,
        rec.scopedPaths != null ? JSON.stringify(rec.scopedPaths) : null,
        rec.skillAuthority,
        rec.skillsPin ?? null,
      );
      this.storage.sql.exec(
        `INSERT INTO staged_uploads
           (ticket_id, vault_name, note_id, filename, mime_type, expected_size, actual_size, expected_digest, r2_key, relative_path, transcribe, transcribe_diarize, grant_id, scoped_tags, scoped_paths, skill_authority, skills_pin, state, attachment_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
        rec.ticketId,
        rec.vaultName,
        rec.noteId,
        rec.filename,
        rec.mimeType,
        rec.expectedSize,
        rec.expectedDigest,
        rec.transcribe === true ? 1 : rec.transcribe === false ? 0 : 2,
        encodeDiarizeCol(rec.transcribeDiarize),
        rec.grantId,
        rec.scopedTags != null ? JSON.stringify(rec.scopedTags) : null,
        rec.scopedPaths != null ? JSON.stringify(rec.scopedPaths) : null,
        rec.skillAuthority,
        rec.skillsPin ?? null,
        rec.createdAt,
        rec.stateExpiresAt,
      );
    });
    return orphanKeys;
  }

  /** Drop expired staged rows; returns the R2 keys of bytes that landed but were never finalized (the caller deletes them). */
  private pruneExpiredStagedRows(now: number): string[] {
    // A row a finalize holds is left alone for a while past expiry (it may be hashing a large file); one whose
    // finalize died with its isolate goes after that.
    const where = `expires_at < ? AND (state != 'finalizing' OR expires_at < ?)`;
    const held = now - FINALIZE_HOLD_MS;
    const expired = this.storage.sql
      .exec<{ r2_key: string | null; state: string }>(`SELECT r2_key, state FROM staged_uploads WHERE ${where}`, now, held)
      .toArray();
    if (expired.length > 0) this.storage.sql.exec(`DELETE FROM staged_uploads WHERE ${where}`, now, held);
    return expired.filter((e) => e.state !== "finalized" && e.r2_key).map((e) => e.r2_key!);
  }

  /** Whether the staged table exists, without creating it (a gate must not add a table to a vault that never staged). */
  private hasStagedTable(): boolean {
    if (this.ready) return true;
    return this.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'staged_uploads'`).toArray().length > 0;
  }

  /** Prune expired staged uploads; returns orphan R2 keys to delete. A no-op on a vault that never staged. */
  pruneExpiredStaged(now = Date.now()): string[] {
    if (!this.hasStagedTable()) return [];
    this.ensureTable();
    return this.storage.transactionSync(() => this.pruneExpiredStagedRows(now));
  }

  /**
   * The R2 keys unfinalized staged uploads hold, so a blow-away replay leaves them to their own prune (T-700 F2). A
   * finalized one's file belongs to its attachment row like any other, so it isn't here.
   */
  stagedKeys(): Set<string> {
    if (!this.hasStagedTable()) return new Set();
    return new Set(
      this.storage.sql
        .exec<{ r2_key: string }>("SELECT r2_key FROM staged_uploads WHERE r2_key IS NOT NULL AND state != 'finalized'")
        .toArray()
        .map((r) => r.r2_key),
    );
  }

  /**
   * Bytes already in R2 for staged uploads not yet finalized (so not yet metered). The storage gates count them (after
   * a prune, VaultDO.stagedBytesInR2), so uploads a client never finalizes can't take a vault past its cap.
   */
  pendingStagedBytes(excludeTicketId?: string): number {
    if (!this.hasStagedTable()) return 0;
    const row = this.storage.sql
      .exec<{ n: number | null }>(
        `SELECT SUM(actual_size) AS n FROM staged_uploads WHERE state IN ('uploaded', 'finalizing') AND ticket_id != ?`,
        excludeTicketId ?? "",
      )
      .toArray()[0];
    return Number(row?.n ?? 0);
  }

  /** Move an uploaded row to `finalizing` atomically; false when another Call 2 already holds it (or it isn't uploaded). */
  claimStagedForFinalize(ticketId: string): boolean {
    this.ensureTable();
    const cur = this.storage.sql.exec(`UPDATE staged_uploads SET state = 'finalizing' WHERE ticket_id = ? AND state = 'uploaded'`, ticketId);
    cur.toArray();
    return cur.rowsWritten === 1;
  }

  /** Delete a row no call holds (pending or uploaded); returns it, so the caller deletes its bytes, or null. */
  deleteStagedIfUnclaimed(ticketId: string): { r2Key: string | null } | null {
    this.ensureTable();
    const row = this.storage.sql
      .exec<{ r2_key: string | null }>(
        `DELETE FROM staged_uploads WHERE ticket_id = ? AND state IN ('pending', 'uploaded') RETURNING r2_key`,
        ticketId,
      )
      .toArray()[0];
    return row ? { r2Key: row.r2_key } : null;
  }

  /** Give a claim back after a failure that a retry may get past (an R2 error before anything was stored). */
  releaseStagedClaim(ticketId: string): void {
    this.ensureTable();
    this.storage.sql.exec(`UPDATE staged_uploads SET state = 'uploaded' WHERE ticket_id = ? AND state = 'finalizing'`, ticketId);
  }

  getStaged(ticketId: string): StagedUploadRecord | null {
    this.ensureTable();
    const rows = this.storage.sql
      .exec<StagedUploadRow>(`SELECT * FROM staged_uploads WHERE ticket_id = ?`, ticketId)
      .toArray();
    return rows[0] ? rowToStaged(rows[0]) : null;
  }

  markStagedUploaded(ticketId: string, uploaded: { actualSize: number; r2Key: string; relativePath: string }): boolean {
    this.ensureTable();
    return this.storage.transactionSync(() => {
      const rows = this.storage.sql
        .exec<{ state: string; expires_at: number }>(`SELECT state, expires_at FROM staged_uploads WHERE ticket_id = ?`, ticketId)
        .toArray();
      const row = rows[0];
      if (!row || row.state !== "pending" || row.expires_at < Date.now()) return false;
      this.storage.sql.exec(
        `UPDATE staged_uploads SET state = 'uploaded', actual_size = ?, r2_key = ?, relative_path = ? WHERE ticket_id = ? AND state = 'pending'`,
        uploaded.actualSize,
        uploaded.r2Key,
        uploaded.relativePath,
        ticketId,
      );
      return true;
    });
  }

  markStagedFinalized(ticketId: string, attachmentJson: string): void {
    this.ensureTable();
    this.storage.sql.exec(
      `UPDATE staged_uploads SET state = 'finalized', attachment_json = ? WHERE ticket_id = ?`,
      attachmentJson,
      ticketId,
    );
  }

  deleteStaged(ticketId: string): void {
    this.ensureTable();
    this.storage.sql.exec(`DELETE FROM staged_uploads WHERE ticket_id = ?`, ticketId);
  }
}

/**
 * Take + validate a ticket against the URL's vault name and the spend
 * route's expected kind — same uniform-404 no-oracle posture as bun's
 * `takeValidTicket` (parachute-vault src/attachment-tickets.ts): spent,
 * expired, unknown, wrong-vault, and wrong-kind all collapse to the same
 * `null`.
 */
/**
 * Raised inside `registerUpload` when the grant or record scope stopped allowing the attachment before commit
 * (for example, the note moved out of the granted folder or the grant changed while the upload body streamed).
 */
export class UploadScopeDeniedError extends Error {
  readonly code = "UPLOAD_SCOPE_DENIED" as const;
  readonly error_type = "not_found" as const;
  constructor(noteId: string) {
    super(`Note not found: "${noteId}"`);
    this.name = "UploadScopeDeniedError";
  }
}

/** Validate a ticket's grant and folder restriction against the live grant row, failing closed on any drift. */
function resolveAllowedTicketFolders(
  ticket: CloudAttachmentTicket,
  deps: Pick<TicketSpendDeps, "grantInForce" | "store"> | undefined,
): { ok: true; folders: string[] | null } | { ok: false } {
  let folders: string[] | null = ticket.scopedPaths ?? null;
  if (ticket.grant !== undefined) {
    if (!(deps?.grantInForce?.(ticket.grant) ?? false)) return { ok: false };
    if (!deps?.store) return { ok: false };
    let liveGrant: ReturnType<typeof getGrant> = null;
    try {
      liveGrant = getGrant(deps.store.db as never, ticket.grant);
    } catch {
      return { ok: false };
    }
    if (!liveGrant || grantState(liveGrant) !== "in_force") return { ok: false };
    folders = liveGrant.paths;
    if (JSON.stringify(ticket.scopedPaths ?? null) !== JSON.stringify(folders ?? null)) return { ok: false };
    if (folders !== null && !isTagScoped(ticket.scopedTags)) return { ok: false };
  }
  return { ok: true, folders };
}

/**
 * Re-check the ticket's live grant, folder/tag scope, and `skills_pin` (plus any caller-side check) synchronously
 * immediately before `addAttachment` inserts the row, inside the same transaction.
 */
function assertUploadScopeInTxn(ticket: CloudAttachmentTicket, deps: UploadStoreDeps): void {
  const noteId = ticket.noteId!;
  const resolved = resolveAllowedTicketFolders(ticket, deps);
  if (!resolved.ok) throw new UploadScopeDeniedError(noteId);
  const { folders } = resolved;
  if (ticket.scopedTags !== undefined || ticket.skillsPin !== undefined || folders !== null) {
    if (folders !== null && !isTagScoped(ticket.scopedTags)) throw new UploadScopeDeniedError(noteId);
    const note = getNote(deps.store.db as never, noteId);
    if (!note) throw new UploadScopeDeniedError(noteId);
    const allowed = isTagScoped(ticket.scopedTags) ? tagScopeFor(deps.store, ticket.scopedTags, folders).allowed : null;
    if (!noteVisibleWithSkillsPin(deps.store.db as never, note, allowed, ticket.scopedTags ?? null, ticket.skillsPin ?? null)) {
      throw new UploadScopeDeniedError(noteId);
    }
  }
  deps.beforeCommit?.();
}

async function takeValidTicket(
  provider: AttachmentTicketProvider,
  id: string,
  vaultName: string,
  kind: AttachmentTicket["kind"],
  deps?: Pick<TicketSpendDeps, "grantInForce" | "store">,
): Promise<AttachmentTicket | null> {
  const ticket = await provider.take(id);
  if (!ticket) return null;
  const kindMatches =
    ticket.kind === kind || (kind === "upload" && (ticket.kind as StoredTicketKind) === "staged_upload");
  if (!kindMatches || ticket.vaultName !== vaultName || ticket.expiresAt < Date.now()) {
    return null;
  }
  // A typed key's ticket (T-476) or skills_pin ticket (T-641 C3): spent only while its grant is in force with the
  // same folders it was minted under, and only for a record still visible under its types, folders, and live skills_pin.
  const resolved = resolveAllowedTicketFolders(ticket as CloudAttachmentTicket, deps);
  if (!resolved.ok) return null;
  const { folders } = resolved;
  if (ticket.scopedTags !== undefined || ticket.skillsPin !== undefined || folders !== null) {
    // The record the ticket is for: an upload names it; a download names only the file, so find its record through it.
    const noteId = ticket.noteId ?? (ticket.attachmentId && deps?.store ? (await deps.store.getAttachment(ticket.attachmentId))?.noteId : undefined);
    const note = noteId && deps?.store ? await deps.store.getNote(noteId) : null;
    if (!note || !deps?.store) return null;
    if (folders !== null && !isTagScoped(ticket.scopedTags)) return null;
    const allowed = isTagScoped(ticket.scopedTags) ? tagScopeFor(deps.store, ticket.scopedTags, folders).allowed : null;
    if (!noteVisibleWithSkillsPin(deps.store.db as never, note, allowed, ticket.scopedTags ?? null, ticket.skillsPin ?? null)) return null;
  }
  return ticket;
}

/** Byte-identical to bun's `ticketNotFound()` (src/attachment-tickets.ts). */
export function ticketNotFound(): Response {
  return json(
    {
      error: "Not found",
      error_type: "not_found",
      how_to:
        "tickets are single-use and short-lived — mint a new one with request-attachment-upload / request-attachment-download",
    },
    404,
  );
}

/**
 * Everything `handleTicketSpend` needs from the DO, bundled the same way
 * `RestDeps` bundles REST's cross-cutting needs (core rest/notes.ts, through cloud-door-host.ts). `mintGate`
 * is the SAME attachment gate ladder the mint tool runs (frozen →
 * `plan_required`; Entry `attachment_bytes===0` → `attachments_not_included`;
 * else cap math), RE-RUN here against the ACTUAL upload size — mint only
 * ever saw the caller's DECLARED size, so two tickets minted against the
 * same near-full budget must both be re-checked at spend or their combined
 * bytes could slip past the cap (the design's "re-checked against actual"
 * requirement).
 */
export interface TicketSpendDeps {
  vaultName: string;
  store: Store;
  provider: AttachmentTicketProvider;
  attachments: R2Bucket;
  mintGate: (declaredBytes: number) => Response | null;
  meterAdd: (bytes: number) => Promise<void>;
  /** The DO's post-write check (`VaultDO.refuseLateWrite`): a Response when
   *  the vault was destroyed or the account closed while the body streamed
   *  (the object is already deleted), null when the write may stand. */
  refuseLateWrite: (key: string) => Promise<Response | null>;
  scheduleTranscription: () => Promise<void>;
  /** Cheap check of whether a transcription engine is bound on this Worker (T-701 W1). */
  transcriptionAvailable?: () => Promise<ProviderAvailability>;
  /** Vault auto-transcribe switch + plan readiness + diarize default for the §2.1/§4.1 decision ladder. */
  autoTranscribePolicy?: () => { enabled: boolean; planReady: boolean; diarize?: DiarizeHint };
  /** Retention hook when `transcribe: true` is immediately marked unavailable (e.g. `audio_retention: "never"`). */
  onTranscriptionUnavailable?: (attachment: Attachment) => Promise<void>;
  /** The DO's written-since-import flag (T-379). Only a good ticket sets it: a
   *  stranger's guess at this bearerless route must not be able to stop a move. */
  markWritten: () => Promise<void>;
  /** Is a typed key's grant still in force (T-476)? A ticket minted under one is spent only while it is. */
  grantInForce?: (grant: string) => boolean;
  /** Record that a staged out-of-band upload landed in R2 (`io.modelcontextprotocol/files`). */
  markStagedUploaded?: (ticketId: string, uploaded: { actualSize: number; r2Key: string; relativePath: string }) => boolean;
}

function r2Key(vaultName: string, relativePath: string): string {
  return `vault-${vaultName}/attachments/${relativePath}`;
}

/**
 * Dispatch a ticket spend request for `/vault/<name>/tickets/<id>`. PUT or
 * POST spends an upload ticket; GET spends a download ticket. Any other
 * method collapses to the same uniform 404 `takeValidTicket` uses.
 */
export async function handleTicketSpend(req: Request, ticketId: string, deps: TicketSpendDeps): Promise<Response> {
  if (req.method === "PUT" || req.method === "POST") return handleUploadSpend(req, ticketId, deps);
  if (req.method === "GET") return handleDownloadSpend(ticketId, deps);
  return ticketNotFound();
}

async function handleUploadSpend(req: Request, ticketId: string, deps: TicketSpendDeps): Promise<Response> {
  const ticket = await takeValidTicket(deps.provider, ticketId, deps.vaultName, "upload", deps);
  if (!ticket || !ticket.noteId || !ticket.filename || !ticket.mimeType) return ticketNotFound();
  await deps.markWritten();

  // Declared size at mint IS the ceiling this spend enforces (mirrors bun's
  // `declaredMax` exactly) — a ticket somehow minted with no declared size
  // fails closed (0 bytes allowed).
  const declaredMax = ticket.sizeBytes ?? 0;

  // Cloud streams the body straight into R2 (never buffers a whole
  // attachment in the 128 MB DO — the export-work discipline), which means
  // R2's PUT needs a KNOWN length up front (`FixedLengthStream`, same
  // primitive `export.ts`'s `streamTar` uses). bun can afford to buffer
  // first and check the length after; cloud cannot, so — unlike bun's
  // ticket spend — Content-Length is REQUIRED here. In practice this is
  // never a real constraint: the mint tool's own `curl_example` uses
  // `curl --data-binary @file`, which always sends Content-Length.
  const contentLengthHeader = req.headers.get("content-length");
  if (!contentLengthHeader) {
    return json(
      {
        error: "Content-Length header is required",
        error_type: "length_required",
        how_to: "send a Content-Length header — curl --data-binary sets this automatically",
      },
      411,
    );
  }
  const contentLength = Number(contentLengthHeader);
  if (!Number.isFinite(contentLength) || contentLength < 0) {
    return json({ error: "Invalid Content-Length header", error_type: "invalid_content_length" }, 400);
  }
  if (contentLength > declaredMax) {
    return json(
      {
        error: `Upload exceeds the ticket's declared size (${declaredMax} bytes)`,
        error_type: "file_too_large",
        limit: declaredMax,
        got: contentLength,
        how_to: "mint a new ticket with an accurate size_bytes",
      },
      413,
    );
  }
  if (!req.body) {
    return json({ error: "Request body is required", error_type: "missing_body" }, 400);
  }

  // Re-run the SAME gate ladder mint ran (frozen / attachments_not_included
  // / storage_cap_exceeded), now against the ACTUAL declared-at-spend size
  // — closes the TOCTOU window between mint and spend (see TicketSpendDeps'
  // doc comment). This is a raw REST-shaped Response (this endpoint is
  // outside both REST's `/api` tree and MCP's JSON-RPC envelope), so it's
  // returned exactly as the storage-upload gate would.
  const gated = deps.mintGate(contentLength);
  if (gated) return gated;

  // Server-generated path, never caller-controlled — same discipline as
  // REST's storage upload and bun's ticket spend.
  const ext = sanitizeAttachmentExtension(ticket.filename);
  const date = new Date().toISOString().split("T")[0]!;
  const filename = `${Date.now()}-${crypto.randomUUID()}${ext}`;
  const relativePath = `${date}/${filename}`;
  const key = r2Key(deps.vaultName, relativePath);

  // Streamed R2 write: a `FixedLengthStream` declares the exact byte count
  // up front (R2 requires a known length for a streamed PUT — see the
  // `export.ts streamTar` precedent), so the request body pipes straight
  // through without ever landing whole in DO memory. `put()` consumes the
  // readable CONCURRENTLY with the pipe — start it first, await both after.
  const fixed = new FixedLengthStream(contentLength);
  const putPromise = deps.attachments.put(key, fixed.readable, {
    // vault#617 — store the extension-derived type on the object, not the
    // caller-asserted ticket mime. Cloud REST GET /storage/ prefers
    // httpMetadata.contentType; leaving the asserted type here would re-open
    // the same hole on the byte-serve door.
    httpMetadata: { contentType: mimeForAttachmentExtension(ext) },
  });
  try {
    await req.body.pipeTo(fixed.writable);
    await putPromise;
  } catch (e) {
    await putPromise.catch(() => {});
    console.error(`[ticket-upload ${deps.vaultName}] failed: ${errText(e)}`);
    return json(
      { error: "Upload failed", error_type: "upload_failed", how_to: "mint a new ticket and retry" },
      500,
    );
  }

  // The closed/destroyed checks ran when this request STARTED; the body can
  // stream for minutes. Re-check now the object exists, before any DO write.
  const late = await deps.refuseLateWrite(key);
  if (late) return late;

  if ((ticket.kind as StoredTicketKind) === "staged_upload") {
    if (contentLength === 0) {
      await deps.attachments.delete(key).catch(() => {});
      return json({ error: "Empty file is not allowed", error_type: "invalid_query" }, 400);
    }
    const marked = deps.markStagedUploaded?.(ticket.id, { actualSize: contentLength, r2Key: key, relativePath }) ?? false;
    if (!marked) {
      await deps.attachments.delete(key).catch(() => {});
      return ticketNotFound();
    }
    return json({ uploaded: true, size: contentLength }, 200);
  }

  let attachment: Attachment;
  try {
    attachment = await registerUpload(ticket, relativePath, contentLength, key, deps);
  } catch (e: any) {
    if (e instanceof UploadScopeDeniedError) return ticketNotFound();
    if (e && e.code === "SKILL_NEEDS_ADMIN") return skillWriteRefusal(e);
    if (e && e.code === "APPLET_NEEDS_ADMIN") return appletWriteRefusal("add an attachment to an applet", isTagScoped(ticket.scopedTags));
    throw e;
  }
  return json(attachment, 201);
}

/** What storing an upload's bytes needs from the DO: the spend's deps without the ticket store. */
export type UploadStoreDeps = Omit<TicketSpendDeps, "provider" | "markWritten"> & {
  /**
   * Optional synchronous check run inside the same transaction as `addAttachment` (e.g. staged finalize
   * re-checking the finalizing caller's own live grant and record visibility when distinct from the ticket).
   */
  beforeCommit?: () => void;
};

/**
 * After the bytes are in R2 and the late-write check passed: register the attachment row (enforcing K0
 * `skillAuthority`), meter the bytes, and arm transcription if requested. The one tail for a spent upload ticket and
 * for `add-attachment` (T-476), so the two can't diverge.
 */
export async function registerUpload(ticket: CloudAttachmentTicket, relativePath: string, size: number, key: string, deps: UploadStoreDeps): Promise<Attachment> {
  const noteId = ticket.noteId!;
  const skillAuthority: SkillAuthority = ticket.skillAuthority ?? "caller-may-not";

  // Shared §2.1 decision ladder with REST's `POST /notes/:id/attachments` (cloud-door-host.ts):
  // - `transcribe: false` → skip.
  // - `transcribe: true`  → enqueue ("legacy") if engine ready, else fail ("missing_provider").
  // - omitted             → enqueue ("auto") if vault `auto_transcribe.enabled` + `audio/*` + engine & plan ready,
  //                         else save quietly with no error.
  const autoPolicy = deps.autoTranscribePolicy?.();
  const mightTranscribe =
    ticket.transcribe === true ||
    (ticket.transcribe === undefined &&
      Boolean(autoPolicy?.enabled) &&
      typeof ticket.mimeType === "string" &&
      ticket.mimeType.trim().toLowerCase().startsWith("audio/"));
  const providerAvail: ProviderAvailability | undefined = mightTranscribe
    ? deps.transcriptionAvailable
      ? await deps.transcriptionAvailable()
      : { ok: true }
    : undefined;
  const decision = decideCloudTranscription(
    { mimeType: ticket.mimeType!, transcribe: ticket.transcribe },
    providerAvail,
    autoPolicy,
  );
  // The request's own hint is stamped as a box stamps it ("wanted", "off", "auto"); an omitted one on a vault set to
  // diarize is stamped "wanted" (T-701 §4.1). A vault "auto" is the worker's to resolve (resolveWorkerDiarize).
  const diarizeStamp = resolveEffectiveDiarize(ticket.transcribeDiarize, autoPolicy?.diarize) ? "wanted" : diarizeStampFor(ticket.transcribeDiarize);
  // The name it came with is for display only: its last segment, cleaned (T-700); never a path.
  const shownName = typeof ticket.filename === "string" ? sanitizeOriginalName(ticket.filename) : undefined;
  const attMeta: Record<string, unknown> = {
    ...(shownName ? { original_name: shownName } : {}),
    size,
  };
  if (decision.action === "enqueue") {
    attMeta.transcribe_requested_at = new Date().toISOString();
    attMeta.transcribe_origin = decision.origin;
    attMeta.transcribe_status = "pending";
    if (diarizeStamp) attMeta.transcribe_diarize = diarizeStamp;
    if (skillAuthority === "caller-may") attMeta.transcribe_skill_authority = "caller-may";
    if (ticket.segmentIndex !== undefined) attMeta.segment_index = ticket.segmentIndex;
  } else if (decision.action === "fail") {
    attMeta.transcribe_requested_at = new Date().toISOString();
    attMeta.transcribe_origin = decision.origin;
    attMeta.transcribe_status = "failed";
    attMeta.transcribe_error = decision.reason;
    attMeta.transcribe_error_code = decision.code;
    if (diarizeStamp) attMeta.transcribe_diarize = diarizeStamp;
    if (ticket.segmentIndex !== undefined) attMeta.segment_index = ticket.segmentIndex;
  }

  // Ticket mint + register in one shot (vs REST's two-step upload-then-
  // attach) — the spend response is the attachment row itself. Revalidate the
  // live grant, folder/tag scope, and skills_pin synchronously in the same
  // transaction as addAttachment so a move or grant mutation during streaming,
  // digest verification, or transcription availability checks cannot commit.
  let attachment: Attachment;
  try {
    let pending!: Promise<Attachment>;
    transaction(deps.store.db as never, () => {
      assertUploadScopeInTxn(ticket, deps);
      pending = deps.store.addAttachment(noteId, relativePath, ticket.mimeType!, attMeta, { skillAuthority });
    });
    attachment = await pending;
  } catch (err) {
    try { await deps.attachments.delete(key); } catch {}
    throw err;
  }
  await deps.meterAdd(size);

  if (decision.action === "enqueue") {
    if (decision.origin === "legacy") {
      const note = await deps.store.getNote(noteId);
      // T-641 / T-685: a skill's or applet's body never takes a transcript (the alarm skips it; the transcript stays
      // on the attachment), so never stamp `transcribe_stub` on a skill or applet record.
      if (note && !isSkillTags(note.tags, skillTypeNames(deps.store.db)) && !hasAppletType(note.tags)) {
        const noteMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};
        if (noteMeta.transcribe_stub !== true) {
          await deps.store.updateNote(noteId, {
            metadata: { ...noteMeta, transcribe_stub: true },
            skipUpdatedAt: true,
            skillAuthority,
          });
        }
      }
    }
    await deps.scheduleTranscription();
  } else if (decision.action === "fail") {
    if (decision.origin === "legacy") {
      const note = await deps.store.getNote(noteId);
      if (note && !isSkillTags(note.tags, skillTypeNames(deps.store.db)) && !hasAppletType(note.tags)) {
        const part = ticket.segmentIndex !== undefined ? ticket.segmentIndex + 1 : undefined;
        const nextContent = bodyWithFailureMarker(note.content, unavailableMarker(part), part);
        if (nextContent !== note.content) {
          await deps.store.updateNote(noteId, {
            content: nextContent,
            skipUpdatedAt: true,
            skillAuthority,
          });
        }
      }
    }
    if (deps.onTranscriptionUnavailable) await deps.onTranscriptionUnavailable(attachment);
  }

  return attachment;
}

/**
 * A gate's or a late write's REST refusal, thrown from an MCP tool. It carries the REST body whole (`gateBody`), so the
 * MCP layer answers it exactly as a refusal at the call's own gate (`mcp.ts` `gateError`): the same code and data,
 * `meter` and the byte counts included, whichever gate caught it.
 */
export class UploadRefused extends Error {
  constructor(
    readonly gateBody: Record<string, unknown>,
    readonly status: number,
  ) {
    super(typeof gateBody.message === "string" ? gateBody.message : "This write is not permitted.");
  }
}

async function refusalError(res: Response): Promise<UploadRefused> {
  return new UploadRefused((await res.json().catch(() => ({}))) as Record<string, unknown>, res.status);
}

/**
 * `add-attachment` (T-476): store bytes that came in the MCP call, as a spent upload ticket stores them. The gate
 * ladder runs again on the actual size, then the R2 write, the late-write check and `registerUpload`. The core tool
 * has already checked the size, the SHA-256, the cap, the record and the extension.
 */
export async function storeTicketUpload(ticket: CloudAttachmentTicket, bytes: Uint8Array, deps: UploadStoreDeps): Promise<Attachment> {
  const gated = deps.mintGate(bytes.length);
  if (gated) throw await refusalError(gated);
  const ext = sanitizeAttachmentExtension(ticket.filename ?? "");
  const date = new Date().toISOString().split("T")[0]!;
  const relativePath = `${date}/${Date.now()}-${crypto.randomUUID()}${ext}`;
  const key = r2Key(deps.vaultName, relativePath);
  // vault#617, as the spend: the extension's type on the object, never the caller's.
  try {
    await deps.attachments.put(key, bytes, { httpMetadata: { contentType: mimeForAttachmentExtension(ext) } });
  } catch (e) {
    // As the spend answers it (`upload_failed`), not R2's own words.
    console.error(`[add-attachment ${deps.vaultName}] failed: ${errText(e)}`);
    throw Object.assign(new Error("Upload failed"), { error_type: "upload_failed", hint: "nothing was stored; send the call again" });
  }
  const late = await deps.refuseLateWrite(key);
  if (late) throw await refusalError(late);
  return registerUpload(ticket, relativePath, bytes.length, key, deps);
}

async function handleDownloadSpend(ticketId: string, deps: TicketSpendDeps): Promise<Response> {
  const ticket = await takeValidTicket(deps.provider, ticketId, deps.vaultName, "download", deps);
  if (!ticket || !ticket.attachmentId) return ticketNotFound();

  // The row can vanish between mint and spend (rare — a delete racing a
  // slow curl); fold that into the same uniform 404 rather than a 500.
  const attachment = await deps.store.getAttachment(ticket.attachmentId);
  if (!attachment) return ticketNotFound();

  const obj = await deps.attachments.get(r2Key(deps.vaultName, attachment.path));
  if (!obj) {
    return json(
      {
        error: "Not found",
        error_type: "attachment_binary_missing",
        how_to: "the attachment row exists but its bytes are gone — this ticket can't be re-spent",
      },
      404,
    );
  }
  // TOCTOU barrier (T-641 C3): re-verify skills_pin visibility AFTER reading from R2 so a concurrent skill edit
  // landing during the R2 read cannot slip unapproved skill attachment bytes out.
  if (ticket.skillsPin && noteIdHiddenBySkillsPin(deps.store.db as never, attachment.noteId, ticket.skillsPin)) {
    try { await obj.body?.cancel(); } catch {}
    return ticketNotFound();
  }

  // Streams straight from R2 (native chunk-wise `ReadableStream`, same as
  // the existing `GET /api/storage/<path>` byte-serve and `handleExport`'s
  // final serve) — never whole-buffered.
  // vault#617 — same discipline as bun ticket spend and bun REST GET
  // /storage/: extension wins over the row's caller-asserted mime_type.
  const contentType = mimeForAttachmentExtension(sanitizeAttachmentExtension(attachment.path));
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(obj.size),
      // Same defense-in-depth as every other byte-serve response on this
      // door: never let a browser MIME-sniff a stored asset into an active
      // type.
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// --- Shared helpers for staged out-of-band + streamed attachment uploads (T-646) ---

export type ValidatedAttachmentMeta =
  | { ok: true; filename: string; ext: string; mimeType: string; storedContentType: string }
  | { ok: false; error_type: string; field: string; message: string; extension?: string; how_to?: string };

/**
 * Validate caller-provided filename + MIME type against core's active-content blocklists
 * (exact parity with core `add-attachment`, vault#517 + vault#617).
 */
export function validateAttachmentNameAndMime(
  rawFilename: string | undefined,
  rawMimeType: string | undefined,
): ValidatedAttachmentMeta {
  const cleanMime = typeof rawMimeType === "string" ? rawMimeType.trim() : "";
  const typed = cleanMime.split(";")[0]!.trim().toLowerCase();
  const blockedType = typed ? BLOCKED_ATTACHMENT_MIME_EXTENSIONS[typed] : undefined;
  if (blockedType) {
    return {
      ok: false,
      error_type: "blocked_upload_extension",
      field: "file.mimeType",
      message: `File type ${typed} not allowed (active/executable content)`,
      extension: blockedType,
      how_to: "send it as text/plain or another passive type, or store the content as record text instead",
    };
  }
  const typeExt = typed
    ? Object.entries(ATTACHMENT_MIME_TYPES).find(([, m]) => m.split(";")[0]!.trim() === typed)?.[0] ?? ""
    : "";
  // Reduce caller filename to a clean display basename (T-700: last path segment, no control/bidi/invisible chars, capped at 255).
  const safeBase = typeof rawFilename === "string" ? sanitizeOriginalName(rawFilename) : undefined;
  const filename = safeBase || `file${typeExt}`;
  const ext = sanitizeAttachmentExtension(filename);
  const rawExt = typeof rawFilename === "string" ? sanitizeAttachmentExtension(rawFilename) : "";
  const blockedExt = BLOCKED_ATTACHMENT_EXTENSIONS.has(ext)
    ? ext
    : BLOCKED_ATTACHMENT_EXTENSIONS.has(rawExt)
      ? rawExt
      : null;
  if (blockedExt) {
    return {
      ok: false,
      error_type: "blocked_upload_extension",
      field: "file.name",
      message: `File type ${blockedExt} not allowed (active/executable content)`,
      extension: blockedExt,
      how_to: "rename with a non-executable extension, or store the content as record text instead",
    };
  }
  const mimeType = ATTACHMENT_MIME_TYPES[ext] ?? (typed === "" ? mimeForAttachmentExtension(ext) : cleanMime);
  const storedContentType = mimeForAttachmentExtension(ext);
  return { ok: true, filename, ext, mimeType, storedContentType };
}

function bytesToBase64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

type DigestStreamCtor = new (algorithm: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> };

/**
 * Stream an R2 object through Cloudflare Workers' `crypto.DigestStream("SHA-256")` (with
 * `crypto.subtle.digest` fallback) to verify its SHA-256 digest without buffering large objects
 * in DO memory. Accepts base64url (no padding), plain base64, or hex.
 */
export async function verifyR2ObjectDigest(
  attachments: R2Bucket,
  key: string,
  expectedDigest: string,
): Promise<boolean> {
  const obj = await attachments.get(key);
  if (!obj) return false;
  const DigestStreamClass = (crypto as unknown as { DigestStream?: DigestStreamCtor }).DigestStream;
  let digestBuf: ArrayBuffer;
  if (typeof DigestStreamClass === "function") {
    const digestStream = new DigestStreamClass("SHA-256");
    await obj.body.pipeTo(digestStream);
    digestBuf = await digestStream.digest;
  } else {
    digestBuf = await crypto.subtle.digest("SHA-256", await obj.arrayBuffer());
  }
  const sum = new Uint8Array(digestBuf);
  const want = expectedDigest.trim();
  if (/^[0-9a-fA-F]{64}$/.test(want)) {
    return want.toLowerCase() === bytesToHex(sum);
  }
  return want.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_") === bytesToBase64url(sum);
}

export class StreamTooLargeError extends Error {
  constructor(
    public readonly limit: number,
    public readonly got: number,
  ) {
    super(`Upload exceeds maximum allowed size (${limit} bytes)`);
    this.name = "StreamTooLargeError";
  }
}

export class StreamEmptyError extends Error {
  constructor() {
    super("The file is empty; there is nothing to store");
    this.name = "StreamEmptyError";
  }
}

/** R2 minimum multipart upload part size (5 MiB). */
const R2_MIN_PART_BYTES = 5 * 1024 * 1024;

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Stream an incoming `ReadableStream` straight into R2 with a hard `maxBytes` cap, never buffering
 * unbounded bodies in DO memory:
 *   - When `declaredLength` is provided (`0 < declaredLength <= maxBytes`), pipes through a counting
 *     `TransformStream` + `FixedLengthStream(declaredLength)` directly into `attachments.put`.
 *   - When `declaredLength` is absent (chunked transfer), buffers at most `R2_MIN_PART_BYTES` (5 MiB)
 *     at a time: files <= 5 MiB land in a single `put`, larger streams escalate lazily to
 *     `attachments.createMultipartUpload` flushing 5 MiB parts, aborting on cap overflow or error.
 */
export async function streamUploadToR2(opts: {
  attachments: R2Bucket;
  key: string;
  body: ReadableStream<Uint8Array>;
  contentType: string;
  maxBytes: number;
  declaredLength: number | null;
}): Promise<number> {
  const { attachments, key, body, contentType, maxBytes, declaredLength } = opts;

  if (declaredLength !== null) {
    if (declaredLength <= 0) throw new StreamEmptyError();
    if (declaredLength > maxBytes) throw new StreamTooLargeError(maxBytes, declaredLength);

    let seen = 0;
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > declaredLength) {
          controller.error(new StreamTooLargeError(declaredLength, seen));
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const fixed = new FixedLengthStream(declaredLength);
    const putPromise = attachments.put(key, fixed.readable, { httpMetadata: { contentType } });
    try {
      await body.pipeThrough(limiter).pipeTo(fixed.writable);
      await putPromise;
    } catch (err) {
      await putPromise.catch(() => {});
      await attachments.delete(key).catch(() => {});
      throw err;
    }
    return seen;
  }

  // Unknown length (chunked): stream with at most 5 MiB buffered in memory.
  const reader = body.getReader();
  let total = 0;
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let multipart: R2MultipartUpload | null = null;
  const parts: R2UploadedPart[] = [];
  let partNumber = 1;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new StreamTooLargeError(maxBytes, total);
      }
      buffered.push(value);
      bufferedBytes += value.byteLength;
      while (bufferedBytes >= R2_MIN_PART_BYTES) {
        if (!multipart) {
          multipart = await attachments.createMultipartUpload(key, { httpMetadata: { contentType } });
        }
        const merged = concatChunks(buffered, bufferedBytes);
        const slice = merged.subarray(0, R2_MIN_PART_BYTES);
        const rest = merged.subarray(R2_MIN_PART_BYTES);
        const uploaded = await multipart.uploadPart(partNumber++, slice);
        parts.push(uploaded);
        buffered = rest.byteLength > 0 ? [rest] : [];
        bufferedBytes = rest.byteLength;
      }
    }

    if (total === 0) throw new StreamEmptyError();

    if (!multipart) {
      await attachments.put(key, concatChunks(buffered, bufferedBytes), { httpMetadata: { contentType } });
    } else {
      if (bufferedBytes > 0) {
        const uploaded = await multipart.uploadPart(partNumber++, concatChunks(buffered, bufferedBytes));
        parts.push(uploaded);
      }
      await multipart.complete(parts);
    }
    return total;
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (multipart) await multipart.abort().catch(() => {});
    throw err;
  }
}
