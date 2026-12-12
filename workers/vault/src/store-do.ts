/**
 * DoSqliteStore — the Durable-Object backend of core's transaction seam
 * (vault#521, design §4).
 *
 * core's atomic blocks route through the seam rather than emitting raw
 * `BEGIN`/`COMMIT` (the one construct DO's `sql.exec` blocks). `Store.transaction`
 * is the object-level entry point (core/src/types.ts): the bun backend runs it
 * as `BEGIN IMMEDIATE … COMMIT`; here the engine's own `transaction` finds the
 * shim's `transactionSync` and runs it as `ctx.storage.transactionSync`, which is
 * a REAL DO transaction — commit on return, rollback on throw — with no raw
 * `BEGIN` reaching the shim, and with the engine's post-commit callbacks.
 *
 * This makes `upsertTagRecord`'s indexed-field reconciliation atomic on DO: the
 * schema row + `ALTER TABLE … ADD COLUMN … GENERATED` + `CREATE INDEX` all
 * commit together, and a mid-block throw (e.g. a cross-tag type mismatch caught
 * inside `declareField`) rolls the whole thing back instead of leaving a schema
 * row that claims an index the engine never built.
 *
 * The other two transaction paths go through the shim (src/shim.ts), not here:
 *  - core's FREE `transaction(db, fn)` call sites (renameTag / mergeTags /
 *    batchTag / createNotes / boot migrations) prefer the shim's
 *    `transactionSync` (vault#523);
 *  - core's ASYNC batch seam (`transactionAsync`: a multi-note POST, MCP
 *    create-note / update-note batches) prefers the shim's `transactionAsync`,
 *    a real `ctx.storage.transaction` (audit L2-05, test/batch-atomic.test.ts).
 */
import { BunSqliteStore } from "@openparachute/core/src/store.js";
import type { HookRegistry } from "@openparachute/core/src/hooks.js";
import type { EmbeddingProvider } from "@openparachute/core/src/embedding/provider.js";
import { resolveHistoryPolicy, type HistoryPolicy } from "@openparachute/core/src/history.js";
import { afterCommit } from "@openparachute/core/src/txn.js";
import type { SkillAuthority } from "@openparachute/core/src/skills.js";

/**
 * SQL for "this attachment row still holds its file": a row whose file audio retention already let go
 * (`metadata.file_released`) stays only so its transcript is addressable. The same expression as core next's
 * `HOLDS_FILE` (T-684), so the rule doesn't change when the engine pin moves.
 */
export const HOLDS_FILE =
  "(CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata, '$.file_released'), 0) ELSE 0 END) != 1";

/** How a file leaves (T-700 F2): `release` keeps it for the snapshots that name it; `erase` deletes it now. */
export type FileReleaseMode = "release" | "erase";

export class DoSqliteStore extends BunSqliteStore {
  private readonly storage: DurableObjectStorage;

  constructor(
    db: unknown,
    storage: DurableObjectStorage,
    opts?: { history?: Partial<HistoryPolicy>; hooks?: HookRegistry; embeddingProvider?: EmbeddingProvider; embeddingDisabledReason?: string },
  ) {
    // BunSqliteStore's constructor runs initSchema(db) — the boot migrations use
    // core's FREE transaction helper (shim no-ops their BEGIN); `this.transaction`
    // below is only exercised post-boot, so `storage` being assigned after
    // `super()` is fine. `embeddingProvider` (semantic search MVP, C2) rides the
    // SAME constructor-injection seam core's Store already defines — the DO
    // passes a lazily-resolving proxy (vault-do.ts) so tests can swap the
    // concrete provider on an already-booted DO instance.
    super(db as never, opts);
    this.storage = storage;
  }

  /**
   * The door's file seam (T-700 F2), with the mode core's own seam (`releaseAttachmentFile`, T-684 0.2) doesn't carry.
   * Core calls {@link releaseUnreferencedAttachmentFiles} after every delete that drops a file's last row (a record's
   * delete, its erase, a notification's purge, removing one attachment, a blow-away import's wipe); the override below
   * passes each path on here with how it leaves. Core's own `releaseAttachmentFile` stays unset.
   */
  doorReleaseFile?: (path: string, mode: FileReleaseMode, noteId?: string) => void;

  /**
   * Called after an erase commits, with the erased note's id, even when the note was already deleted (T-700 F2): the
   * files released earlier from that note are still pending for snapshots, and erasing means they go too.
   */
  noteErased?: (noteId: string) => void;

  /**
   * Called after a row links `path` commits (T-700 F2): a released file linked again is live again, and back on the
   * meter. Synchronous, so nothing can run between the link and the pending row leaving.
   */
  attachmentFileLinked?: (path: string) => void;

  /** Set by the DO while a blow-away import or restore replays: the wipe keeps files (the DO settles them after). */
  keepAttachmentFiles = false;

  /** How the files of the delete in progress leave, and whose they were (set around core's delete; see below). */
  private releasing: { mode: FileReleaseMode; noteId?: string } | null = null;

  /**
   * Hand each of `paths` no attachment row holds any more to {@link doorReleaseFile}. Core calls this after the
   * delete commits, so a delete that rolls back releases nothing. A blow-away import keeps its files.
   */
  override releaseUnreferencedAttachmentFiles(paths: Iterable<string>): void {
    const release = this.doorReleaseFile;
    if (!release || this.keepAttachmentFiles) return;
    const list = [...new Set(paths)];
    if (list.length === 0) return;
    const { mode, noteId } = this.releasing ?? { mode: "release" as const };
    const stillHeld = this.db.prepare(`SELECT 1 FROM attachments WHERE path = ? AND ${HOLDS_FILE} LIMIT 1`);
    for (const path of list) {
      if (stillHeld.get(path)) continue;
      try {
        release(path, mode, noteId);
      } catch (err) {
        console.warn(`[vault] could not release attachment file ${path}:`, err);
      }
    }
  }

  /**
   * Run core's delete with the release mode and note id its post-commit release reads. Core's delete bodies are
   * synchronous, and queue their release with `afterCommit`; this queues "set the mode" before them and "clear it"
   * after, so the three run in that order whenever the commit lands: at once, or when an enclosing transaction (a
   * skills precondition, a batch) commits. Nothing else can run between them, and a delete that rolls back drops all
   * three.
   */
  private withReleasing<T>(mode: FileReleaseMode, noteId: string, fn: () => Promise<T>): Promise<T> {
    const db = this.db as never;
    afterCommit(db, () => {
      this.releasing = { mode, noteId };
    });
    try {
      return fn();
    } finally {
      afterCommit(db, () => {
        this.releasing = null;
      });
    }
  }

  override async deleteNote(
    id: string,
    opts: Parameters<BunSqliteStore["deleteNote"]>[1],
  ): Promise<void> {
    return this.withReleasing("release", id, () => super.deleteNote(id, opts));
  }

  /** An erase (T-412) takes the note's files now, snapshots or not: erasing means gone. */
  override async forgetNote(
    id: string,
    opts: Parameters<BunSqliteStore["forgetNote"]>[1],
  ): Promise<{ deleted: boolean; versionsDeleted: number; blobsDeleted: number }> {
    const out = await this.withReleasing("erase", id, () => super.forgetNote(id, opts));
    const erased = this.noteErased;
    if (erased) afterCommit(this.db as never, () => erased(id));
    return out;
  }

  /** A replay's rows don't call {@link attachmentFileLinked}: the DO recounts the meter after a replay. */
  override async addAttachment(
    noteId: string,
    filePath: string,
    mimeType: string,
    metadata: Record<string, unknown> | undefined,
    opts: { skillAuthority: SkillAuthority },
  ): ReturnType<BunSqliteStore["addAttachment"]> {
    const out = await super.addAttachment(noteId, filePath, mimeType, metadata, opts);
    const linked = this.attachmentFileLinked;
    if (linked && !this.keepAttachmentFiles) afterCommit(this.db as never, () => linked(filePath));
    return out;
  }

  override async deleteAttachment(
    noteId: string,
    attachmentId: string,
    opts: { skillAuthority: SkillAuthority },
  ): Promise<{ deleted: boolean; path: string | null; orphaned: boolean }> {
    return this.withReleasing("release", noteId, () => super.deleteAttachment(noteId, attachmentId, opts));
  }

  // `Store.transaction` is the engine's own (core txn.ts `transaction`): it duck-types the shim's `transactionSync` (a
  // real `ctx.storage.transactionSync`) and keeps the post-commit frames, so a file is released only after its delete
  // commits (T-684 0.2). An override that called `transactionSync` directly ran those callbacks inside the transaction.

  /**
   * Replace the history policy every later capture, prune and compaction uses
   * (T-450: a vault that received an operator history import keeps all its
   * history, see vault-do.ts `HISTORY_KEEP_ALL_KEY`). `partial` is merged over
   * core's defaults by `resolveHistoryPolicy`, exactly as the constructor does.
   *
   * The engine keeps the policy in `private readonly historyPolicy`, set once in
   * BunSqliteStore's constructor, and the DO constructs the store before it can
   * read DO storage. So this writes that field through a documented cast rather
   * than editing the engine. The guard makes a renamed field fail loudly instead
   * of silently setting a field nothing reads.
   */
  setHistoryPolicy(partial?: Partial<HistoryPolicy>): HistoryPolicy {
    const self = this as unknown as { historyPolicy?: HistoryPolicy };
    if (!self.historyPolicy || typeof self.historyPolicy !== "object") {
      throw new Error("engine store has no historyPolicy field: setHistoryPolicy needs updating for this engine");
    }
    const policy = resolveHistoryPolicy(partial);
    self.historyPolicy = policy;
    return policy;
  }

  /** The policy in force (tests and the status door read it). */
  currentHistoryPolicy(): HistoryPolicy {
    return (this as unknown as { historyPolicy: HistoryPolicy }).historyPolicy;
  }
}
