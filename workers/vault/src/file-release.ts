/**
 * Attachment files and snapshots (T-700 F2, PR 1B).
 *
 * A snapshot tar holds no attachment bytes. It names them instead:
 *
 *   - `.parachute/attachments.ndjson` inside the tar: one line per attachment row (id, note, path, type, size, whether
 *     its file was let go), so a restore knows what each row had;
 *   - `vault-<name>/snapshots/<ts>.files.json` next to the tar in R2: the R2 keys of the files that snapshot needs, so
 *     the sweep never opens a tar. A tar with no sidecar (taken before this, or a crash between the two writes) names
 *     nothing.
 *
 * When the last row holding a file goes (an attachment delete, a note delete, a blow-away import), the file is
 * RELEASED, not deleted: the vault's storage meter drops at once and the key goes into the DO table
 * `pending_file_release`. The sweep after each snapshot prune deletes the pending keys no live row and no surviving
 * sidecar names. Three exits skip the wait:
 *
 *   1. discard after transcription (`audio_retention`): the audio goes now and its row is marked `file_released`;
 *   2. erase (`DELETE /notes/<id>?erase_history=true`, MCP delete with erase): the note's files go now;
 *   3. the retention ceiling: pending bytes stay at or under 1× the vault's attachment cap; past it the oldest pending
 *      files go first.
 *
 * Objects never attached to a note (an upload refused after landing, a staged upload that expired) are deleted
 * directly, as before: no snapshot can name them.
 *
 * The table is made on first use, never for a stranger's request (T-576): only a delete, an import or a snapshot
 * reaches it, and each of those has authenticated.
 */
import { SIDECAR_DIR } from "@openparachute/core/src/portable-md.js";
import { HOLDS_FILE } from "./store-do.js";
import { r2Key } from "./rest/storage-constants.js";
import { snapshotPrefix } from "./snapshots.js";

/** The tar entry that lists a snapshot's attachment rows. */
export const ATTACHMENTS_NDJSON = `${SIDECAR_DIR}/attachments.ndjson`;

/** R2 bulk delete takes at most 1,000 keys; the sweep and the ceiling work in batches of that size. */
export const RELEASE_BATCH = 1000;

/** One line of `.parachute/attachments.ndjson`. */
export interface AttachmentListingRow {
  id: string;
  note_id: string;
  note_path: string | null;
  /** Vault-relative path (`<date>/<file>`); the R2 key is derived from it, never read from this file. */
  path: string;
  mime_type: string;
  /** Bytes of the file in R2 when the snapshot was taken; null when there was no file. */
  size_bytes: number | null;
  /** The file was let go on purpose (discarded after transcription); the row stays for its transcript. */
  released: boolean;
}

/** The sidecar `snapshots/<ts>.files.json`. */
export interface FilesSidecar {
  version: 1;
  snapshot: string;
  keys: string[];
}

/** The sidecar key of a snapshot tar. */
export function filesSidecarKey(tarKey: string): string {
  return tarKey.replace(/\.tar$/, ".files.json");
}

/**
 * Is `path` a plain vault-relative attachment path? A restore builds R2 keys from paths it read out of a tar, so a
 * path must not climb out of (or start outside) the attachments prefix: no leading `/`, no `.`/`..` segment, no
 * backslash, no control character. R2 doesn't resolve `..`, but nothing here should depend on that.
 */
export function isSafeAttachmentPath(path: string): boolean {
  if (!path || path.length > 1024 || path.startsWith("/") || path.includes("\\")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** Every object under the vault's attachments prefix, key → size (one paginated list pass). */
export async function listAttachmentObjects(bucket: R2Bucket, vaultName: string): Promise<Map<string, number>> {
  const prefix = r2Key(vaultName, "");
  const out = new Map<string, number>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const o of page.objects) out.set(o.key, o.size);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

type Db = { prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown } };

/**
 * The snapshot's attachment listing: the ndjson tar entry and the keys its sidecar names (files a live row holds and
 * R2 has).
 */
export function buildAttachmentListing(
  db: Db,
  vaultName: string,
  sizes: ReadonlyMap<string, number>,
): { ndjson: string; keys: string[] } {
  const rows = db
    .prepare(
      `SELECT a.id, a.note_id, n.path AS note_path, a.path, a.mime_type, (${HOLDS_FILE.replace(/metadata/g, "a.metadata")}) AS holds
         FROM attachments a LEFT JOIN notes n ON n.id = a.note_id ORDER BY a.created_at, a.id`,
    )
    .all() as Array<{ id: string; note_id: string; note_path: string | null; path: string; mime_type: string; holds: number }>;
  const keys = new Set<string>();
  const lines: string[] = [];
  for (const r of rows) {
    const key = r2Key(vaultName, r.path);
    const size = sizes.get(key);
    const holds = r.holds === 1;
    if (holds && size !== undefined) keys.add(key);
    const line: AttachmentListingRow = {
      id: r.id,
      note_id: r.note_id,
      note_path: r.note_path ?? null,
      path: r.path,
      mime_type: r.mime_type,
      size_bytes: holds && size !== undefined ? size : null,
      released: !holds,
    };
    lines.push(JSON.stringify(line));
  }
  return { ndjson: lines.length > 0 ? `${lines.join("\n")}\n` : "", keys: [...keys].sort() };
}

/** Parse a snapshot's ndjson listing. Unreadable lines are skipped (a listing only adds information). */
export function parseAttachmentListing(text: string): AttachmentListingRow[] {
  const out: AttachmentListingRow[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as AttachmentListingRow;
      if (r && typeof r.path === "string") out.push(r);
    } catch {
      /* skip */
    }
  }
  return out;
}

/**
 * The keys every surviving sidecar names (a sidecar whose tar is gone names nothing). A sidecar that can't be read
 * THROWS: the sweep must then delete nothing, since it can't know what that snapshot needs.
 */
export async function keysNamedBySnapshots(bucket: R2Bucket, vaultName: string): Promise<Set<string>> {
  const prefix = snapshotPrefix(vaultName);
  const tars = new Set<string>();
  const sidecars: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const o of page.objects) {
      if (o.key.endsWith(".tar")) tars.add(o.key);
      else if (o.key.endsWith(".files.json")) sidecars.push(o.key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const named = new Set<string>();
  for (const key of sidecars) {
    if (!tars.has(key.replace(/\.files\.json$/, ".tar"))) continue;
    const obj = await bucket.get(key);
    if (!obj) continue; // pruned between the list and the read
    const parsed = JSON.parse(await obj.text()) as FilesSidecar;
    if (parsed?.version !== 1 || !Array.isArray(parsed.keys)) throw new Error(`snapshot sidecar ${key} has an unexpected shape`);
    for (const k of parsed.keys) if (typeof k === "string") named.add(k);
  }
  return named;
}

/** The DO table of released files that snapshots may still need. */
export class PendingFileRelease {
  private ready = false;
  /** Looked, and the table wasn't there: only {@link ensure} (this instance) makes it, so the answer holds. */
  private absent = false;

  constructor(private readonly sql: SqlStorage) {}

  private ensure(): void {
    if (this.ready) return;
    this.sql.exec(
      // note_id: the note the file was released from (null when a replay released it), so erasing that note later
      // erases its pending files too.
      "CREATE TABLE IF NOT EXISTS pending_file_release (key TEXT PRIMARY KEY, released_at INTEGER NOT NULL, bytes INTEGER NOT NULL, note_id TEXT)",
    );
    this.ready = true;
    this.absent = false;
  }

  /** Does the table exist yet? (Read paths never create it.) */
  private exists(): boolean {
    if (this.ready) return true;
    if (this.absent) return false;
    const row = this.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'pending_file_release'").toArray();
    if (row.length > 0) this.ready = true;
    else this.absent = true;
    return this.ready;
  }

  add(key: string, bytes: number, releasedAt: number, noteId: string | null = null): void {
    this.ensure();
    this.sql.exec(
      "INSERT INTO pending_file_release (key, released_at, bytes, note_id) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET released_at = excluded.released_at, bytes = excluded.bytes, note_id = excluded.note_id",
      key,
      releasedAt,
      bytes,
      noteId,
    );
  }

  /** The pending keys released from one note. */
  keysOfNote(noteId: string): string[] {
    if (!this.exists()) return [];
    return this.sql
      .exec<{ key: string }>("SELECT key FROM pending_file_release WHERE note_id = ?", noteId)
      .toArray()
      .map((r) => r.key);
  }

  remove(keys: readonly string[]): void {
    if (keys.length === 0 || !this.exists()) return;
    for (let i = 0; i < keys.length; i += 100) {
      const batch = keys.slice(i, i + 100);
      this.sql.exec(`DELETE FROM pending_file_release WHERE key IN (${batch.map(() => "?").join(",")})`, ...batch);
    }
  }

  totalBytes(): number {
    if (!this.exists()) return 0;
    const row = this.sql.exec<{ n: number | null }>("SELECT SUM(bytes) AS n FROM pending_file_release").one();
    return row.n ?? 0;
  }

  /** The oldest pending files first, at most `limit`. */
  oldest(limit: number): Array<{ key: string; bytes: number }> {
    if (!this.exists()) return [];
    return this.sql
      .exec<{ key: string; bytes: number }>("SELECT key, bytes FROM pending_file_release ORDER BY released_at, key LIMIT ?", limit)
      .toArray();
  }

  /** Pending keys after `after`, in key order (the sweep's pages). */
  page(after: string, limit: number): string[] {
    if (!this.exists()) return [];
    return this.sql
      .exec<{ key: string }>("SELECT key FROM pending_file_release WHERE key > ? ORDER BY key LIMIT ?", after, limit)
      .toArray()
      .map((r) => r.key);
  }

  /** The bytes a pending key was released with, or null when it isn't pending. */
  bytesOf(key: string): number | null {
    if (!this.exists()) return null;
    const rows = this.sql.exec<{ bytes: number }>("SELECT bytes FROM pending_file_release WHERE key = ?", key).toArray();
    return rows.length > 0 ? rows[0]!.bytes : null;
  }

  /** Keys released at or after `ms` (a snapshot names what was released while it exported). */
  keysReleasedSince(ms: number): string[] {
    if (!this.exists()) return [];
    return this.sql
      .exec<{ key: string }>("SELECT key FROM pending_file_release WHERE released_at >= ?", ms)
      .toArray()
      .map((r) => r.key);
  }

  has(key: string): boolean {
    if (!this.exists()) return false;
    return this.sql.exec("SELECT 1 AS x FROM pending_file_release WHERE key = ?", key).toArray().length > 0;
  }

  count(): number {
    if (!this.exists()) return 0;
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pending_file_release").one().n;
  }
}
