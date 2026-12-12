/**
 * Tarball → vault import, through core's sink-agnostic import engine.
 *
 * TWO callers share this module (Wave 4e restore + the launch-flow IMPORT
 * door), and both replay a portable-md tarball into a DO's `Store` via core's
 * `importVault` with `{ blowAway: true }`:
 *
 *   - SNAPSHOT RESTORE (`restoreFromTar`) — the tarball is a GFS snapshot
 *     fetched from R2. Snapshots carry NO attachment binaries (the snapshot
 *     path runs the export engine without the attachment index), so the import
 *     source is text-only (`attachmentsEnabled === false`): attachment ROWS
 *     restore here, and the DO then copies their FILES from the source
 *     vault's R2 prefix (T-700 F2, vault-do.ts restoreFiles).
 *
 *   - IMPORT DOOR (`importFromTar`) — the tarball is a user upload (a Parachute
 *     export from self-host / another account / another provider we can read).
 *     An export tar CAN carry attachment binaries (since 0.0.8-rc.25:
 *     `.parachute/attachments/<id>/<basename>` sidecar entries), so this path
 *     PRESERVES the binaries. The source collects each attachment's bytes past
 *     the (synchronous) `restoreAttachment` seam into `pendingAttachments`; the
 *     DO then streams them into R2 + meters storage (see vault-do.ts
 *     handleImport). The whole tar is bounded by `MAX_IMPORT_BYTES` (already
 *     in memory as the request body), so buffering attachment bytes from it
 *     stays well under the DO's 128 MB ceiling — the export side's streaming
 *     concern (unbounded audio × many) does not apply to a size-capped upload.
 *
 * The engine (`importVault`, @openparachute/core portable-md.ts) owns ALL
 * replay policy — schema-before-notes ordering, sidecar resolution, timestamp
 * restoration, typed-link forward refs, wikilink resync, indexed-field
 * re-declaration. This module supplies only the read seam: a POSIX ustar
 * decoder (mirror of export.ts's encoder) + a `TarImportSource` over the
 * decoded entries. Same shape as the export side (engine in core, sink/source
 * here), so cloud import and `parachute-vault import` are the same code path —
 * the no-lock-in promise runs in both directions.
 *
 * Blow-away is CORRECT for both callers: each targets a FRESH vault, and the
 * wipe clears whatever the target holds (it held the welcome seed until T-476) so the imported/restored vault equals
 * the source export exactly (nothing more).
 */
import {
  READABLE_FORMATS,
  EXPORT_FORMAT_VERSION,
  SIDECAR_DIR,
  importVault,
  parseFrontmatter,
  type ImportEngineOptions,
  isExcludedPath,
  type ImportSource,
  type ImportStats,
  type SinkWriteResult,
} from "@openparachute/core/src/portable-md.js";
import type { Store } from "@openparachute/core/src/types.js";

const BLOCK = 512;

/**
 * The per-upload ceiling for the cloud import door (`MAX_IMPORT_BYTES`). 50 MiB
 * is generous for the friends-era, notes-heavy vaults this door serves in v1
 * (the vault worker rejects a larger body with a distinct 413 `import_too_large`
 * BEFORE buffering it; the identity worker refuses oversize uploads even
 * earlier). Larger vaults use the CLI import on self-host. The value is duplicated
 * (not shared) in the identity worker (console.ts) — they are separate Workers;
 * keep the two constants identical.
 */
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024;
export const MAX_IMPORT_MIB = 50;

/** A decoded text entry (notes / schemas / sidecars). */
export interface TarFile {
  name: string;
  text: string;
}

/** A decoded raw entry — bytes preserved (attachment binaries must NOT round
 *  through a `TextDecoder`, which would corrupt non-UTF-8 content). */
export interface TarBinaryFile {
  name: string;
  bytes: Uint8Array;
}

/** An attachment binary collected during import, awaiting the async R2 write
 *  the DO performs after `importVault` returns (the synchronous
 *  `restoreAttachment` seam can't await R2). `destRelPath` is the note's
 *  vault-relative attachment path — the R2 key is `r2Key(vault, destRelPath)`. */
export interface PendingAttachment {
  destRelPath: string;
  bytes: Uint8Array;
}

/** Signals a foreign tar this minimal decoder can't safely read (a PAX/GNU
 *  extension record). Surfaced as the existing 400 `import_unreadable` shape. */
export class UnreadableTarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnreadableTarError";
  }
}

/**
 * Minimal POSIX ustar decoder — regular files (typeflag '0'/NUL) plus the
 * PAX long-path header below, which is all `toTar`/`streamTar` (export.ts)
 * ever emit. Foreign tars with benign
 * other entry types (dirs, links) have those entries skipped rather than failing
 * the import. Preserves raw bytes; {@link parseTar} decodes to text on top of it.
 *
 * A PAX extended header ('x') is APPLIED: its `path` (and `size`) records
 * replace the FOLLOWING entry's ustar name (and size). export.ts emits one for
 * any path ustar can't hold (T-318: a note title over 100 bytes), and GNU
 * tar/bsdtar emit them for long or non-ASCII paths.
 *
 * The other extension records are REJECTED, not skipped: 'g' (PAX global) and
 * 'L'/'K' (GNU longname/longlink) also carry the real name/metadata
 * out-of-band. Silently skipping one while keeping the next entry's truncated
 * 100-byte ustar name would import notes under WRONG paths — so we abort
 * rather than mangle.
 */
export function parseTarBinary(buf: Uint8Array): TarBinaryFile[] {
  const dec = new TextDecoder();
  const str = (off: number, len: number) => dec.decode(buf.subarray(off, off + len)).replace(/\0.*$/s, "");
  const out: TarBinaryFile[] = [];
  let pax: Map<string, string> | null = null;
  let off = 0;
  while (off + BLOCK <= buf.length) {
    const header = buf.subarray(off, off + BLOCK);
    if (header.every((b) => b === 0)) break; // terminator
    const name = str(off, 100);
    const prefix = str(off + 345, 155);
    let size = parseInt(str(off + 124, 12).trim() || "0", 8);
    const typeflag = header[156];
    off += BLOCK;
    if (typeflag === 0x78) {
      pax = parsePaxRecords(buf.subarray(off, off + size));
      off += Math.ceil(size / BLOCK) * BLOCK;
      continue;
    }
    // PAX global ('g'=0x67) / GNU long-name ('L'=0x4C) / long-link ('K'=0x4B)
    // extension records → we can't apply the out-of-band name, so REJECT.
    if (typeflag === 0x67 || typeflag === 0x4c || typeflag === 0x4b) {
      throw new UnreadableTarError(
        "this tar uses an extension we can't read yet (PAX global/GNU long names) — re-export with a Parachute export, or contact us",
      );
    }
    const paxPath = pax?.get("path");
    const paxSize = pax?.get("size");
    pax = null; // a PAX header applies to the next entry only
    if (paxSize !== undefined) {
      if (!/^\d+$/.test(paxSize)) throw new UnreadableTarError("this tar has a PAX size record we can't read");
      size = Number(paxSize);
    }
    if (typeflag === 0x30 || typeflag === 0) {
      out.push({ name: paxPath ?? (prefix ? `${prefix}/${name}` : name), bytes: buf.subarray(off, off + size) });
    }
    off += Math.ceil(size / BLOCK) * BLOCK;
  }
  return out;
}

/** Decode a PAX extended-header body: "<len> <key>=<value>\n" records, each
 *  <len> bytes long including its own digits. Malformed → UnreadableTarError
 *  (never a guessed name). */
function parsePaxRecords(data: Uint8Array): Map<string, string> {
  const dec = new TextDecoder("utf-8", { fatal: true });
  const out = new Map<string, string>();
  let off = 0;
  while (off < data.length) {
    // The length is a handful of digits; never scan (or spread) further.
    let sp = off;
    while (sp < data.length && sp - off < 20 && data[sp] !== 0x20) sp++;
    const digits = String.fromCharCode(...data.subarray(off, sp));
    const len = /^\d+$/.test(digits) ? Number(digits) : NaN;
    if (!Number.isSafeInteger(len) || len <= sp - off + 1 || off + len > data.length || data[off + len - 1] !== 0x0a) {
      throw new UnreadableTarError("this tar has a PAX header we can't read");
    }
    let rec: string;
    try {
      rec = dec.decode(data.subarray(sp + 1, off + len - 1));
    } catch {
      throw new UnreadableTarError("this tar has a PAX header we can't read");
    }
    const eq = rec.indexOf("=");
    if (eq <= 0) throw new UnreadableTarError("this tar has a PAX header we can't read");
    out.set(rec.slice(0, eq), rec.slice(eq + 1));
    off += len;
  }
  return out;
}

/** Text view of {@link parseTarBinary} — the snapshot-restore + unit-test seam
 *  (snapshots hold only UTF-8 text entries, so the decode is lossless). */
export function parseTar(buf: Uint8Array): TarFile[] {
  const dec = new TextDecoder();
  return parseTarBinary(buf).map((e) => ({ name: e.name, text: dec.decode(e.bytes) }));
}

/** Drop a leading `./` and normalize any `\\` to posix `/` — the canonical key
 *  form the source's map uses (tar entry names + the engine's `srcRelPath`). */
function normalizeKey(name: string): string {
  return name.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * `ImportSource` over an in-memory tar. Key-addressed and case-sensitive by
 * construction. Accepts either text entries (snapshot restore — bytes are
 * encoded on construction) or binary entries (the import door — bytes
 * preserved). Text methods decode on read; identical for both forms since a
 * text entry's bytes are its UTF-8 encoding.
 *
 * Attachment binaries: only collected when `collectAttachments` is set (the
 * import door). Then `attachmentsEnabled === true` and `restoreAttachment`
 * records each binary's bytes into {@link pendingAttachments} for the DO's
 * post-import R2 write. Without it (snapshot restore) `attachmentsEnabled`
 * stays false and the engine restores rows without a copy phase — the v1
 * snapshot posture, unchanged and conformance-pinned.
 */
export class TarImportSource implements ImportSource {
  readonly attachmentsEnabled: boolean;
  /** Attachment binaries awaiting the DO's async R2 write (import door only). */
  readonly pendingAttachments: PendingAttachment[] = [];
  private readonly files: Map<string, Uint8Array>;
  private readonly dec = new TextDecoder();

  constructor(entries: Array<TarFile | TarBinaryFile>, opts: { collectAttachments?: boolean } = {}) {
    const enc = new TextEncoder();
    this.files = new Map(
      entries.map((e) => [normalizeKey(e.name), "bytes" in e ? e.bytes : enc.encode(e.text)] as const),
    );
    this.attachmentsEnabled = opts.collectAttachments === true;
  }

  /** The `*.yaml` files directly under `.parachute/<sub>/`, by name (the engine's FsImportSource reads the same). */
  private sidecarYamls(sub: string): Array<{ name: string; text: string }> {
    const dir = `${SIDECAR_DIR}/${sub}/`;
    const out: Array<{ name: string; text: string }> = [];
    for (const [name, bytes] of this.files) {
      if (name.startsWith(dir) && name.endsWith(".yaml") && !name.slice(dir.length).includes("/")) {
        out.push({ name: name.slice(dir.length), text: this.dec.decode(bytes) });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Formats 1 and 2: a tag's schema under `.parachute/schemas/`. */
  readSchemaFiles(): Array<{ name: string; text: string }> {
    return this.sidecarYamls("schemas");
  }

  /** Formats 3 and 4: a type's definition (fields, parents, relationships) under `.parachute/types/`. */
  readTypeFiles(): Array<{ name: string; text: string }> {
    return this.sidecarYamls("types");
  }

  /** Formats 3 and 4: a plain tag's description under `.parachute/tags/`. */
  readTagFiles(): Array<{ name: string; text: string }> {
    return this.sidecarYamls("tags");
  }

  readNotesMetaFiles(): Array<{ name: string; text: string }> {
    const dir = `${SIDECAR_DIR}/notes-meta/`;
    const out: Array<{ name: string; text: string }> = [];
    for (const [name, bytes] of this.files) {
      const rest = name.slice(dir.length);
      if (name.startsWith(dir) && name.endsWith(".yaml") && !rest.startsWith(".") && !rest.includes("/")) {
        out.push({ name: rest, text: this.dec.decode(bytes) });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  listContentFiles(): string[] {
    // Content = everything outside dot-dirs/excluded segments — the same
    // canonical exclusion rule the fs walker applies (isExcludedPath), so the
    // tar and directory forms of an export import identically.
    return [...this.files.keys()].filter((name) => !isExcludedPath(name)).sort();
  }

  readContentFile(relPath: string): string {
    const bytes = this.files.get(normalizeKey(relPath));
    if (bytes === undefined) throw new Error(`tar import source: no entry "${relPath}"`);
    return this.dec.decode(bytes);
  }

  /**
   * Collect one attachment binary for the DO to write to R2 after import.
   * `srcRelPath` is the sidecar entry (`.parachute/attachments/<id>/<basename>`)
   * the export wrote; `destRelPath` is the note's vault-relative attachment
   * path (the R2 key derives from it). Returns `{ok:false}` when the binary
   * isn't in the tar (a rows-only / evicted export) so the engine records it in
   * `skipped_attachments` — same honest skip a bun import emits for a missing
   * source file.
   */
  restoreAttachment(srcRelPath: string, destRelPath: string): SinkWriteResult {
    if (!this.attachmentsEnabled) {
      return { ok: false, reason: "attachment binaries are not restored by this import source" };
    }
    const bytes = this.files.get(normalizeKey(srcRelPath));
    if (bytes === undefined) {
      return { ok: false, reason: `attachment binary "${srcRelPath}" not present in the uploaded tar` };
    }
    this.pendingAttachments.push({ destRelPath, bytes });
    return { ok: true };
  }
}

/**
 * A tar the import engine can't read, said in words a person can act on (T-700 F7). `reason` is a fixed word,
 * `message` says what is wrong and `hint` what to do; none of them carries a stack, a path inside this worker or a
 * secret, so the identity worker may pass them on to whoever uploaded the file. Anything else the engine throws stays
 * a plain Error, and the doors keep answering it with their generic words.
 */
export class ImportRefusal extends Error {
  constructor(
    readonly reason: "not_an_export" | "unsupported_format",
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = "ImportRefusal";
  }
}

/**
 * The export format a tar says it is (`export_format_version` in `.parachute/vault.yaml`, read as the engine reads it;
 * 1 when it names none, as the oldest exports didn't). Refuses, with an {@link ImportRefusal}, a tar with no
 * `vault.yaml` and a format this engine doesn't read: the engine would refuse the second too, but in words for a box's
 * command line ("Update Parachute"), which is not what a person importing into Parachute Cloud can do.
 */
export function exportFormatOfTar(files: Array<{ name: string; bytes?: Uint8Array; text?: string }>, what: "export" | "snapshot"): number {
  const want = `${SIDECAR_DIR}/vault.yaml`;
  // The last entry of that name, as TarImportSource's map keeps it, so this reads the file the engine reads.
  const meta = [...files].reverse().find((f) => normalizeKey(f.name) === want);
  if (!meta) {
    throw new ImportRefusal(
      "not_an_export",
      `This isn't a Parachute ${what}: it has no ${want}.`,
      what === "export"
        ? "Upload the .tar a Parachute export gives you, as it came, without unpacking it."
        : "This snapshot can't be restored; choose another restore point.",
    );
  }
  const text = meta.text ?? new TextDecoder().decode(meta.bytes);
  const version = parseFrontmatter(`---\n${text}${text.endsWith("\n") ? "" : "\n"}---\n`).frontmatter.export_format_version;
  if (version === undefined) return 1;
  if (typeof version === "number" && READABLE_FORMATS.includes(version)) return version;
  const readable = `${READABLE_FORMATS.slice(0, -1).join(", ")} and ${READABLE_FORMATS[READABLE_FORMATS.length - 1]}`;
  const newer = typeof version === "number" && Number.isInteger(version) && version > Math.max(...READABLE_FORMATS);
  throw new ImportRefusal(
    "unsupported_format",
    newer
      ? `This ${what} is export format ${version}, newer than this vault reads (formats ${readable}).`
      : `This ${what} names an export format this vault doesn't know (it reads formats ${readable}).`,
    what === "export"
      ? `On your Parachute, export again in format ${EXPORT_FORMAT_VERSION} (\`parachute-vault export <folder> --format ${EXPORT_FORMAT_VERSION}\`), pack the folder as a .tar (\`tar -cf export.tar -C <folder> .\`) and upload that; or wait until Parachute Cloud reads the newer format.`
      : "This snapshot can't be restored; choose another restore point.",
  );
}

/** A snapshot restore's outcome: the engine stats and the export format the snapshot was written in. */
export interface RestoreResult {
  stats: ImportStats;
  /** 1 for a snapshot taken before Cloud wrote format 2 (T-700): such a snapshot holds a list inside a list
   *  (a signed applet approval's tags, a field like `[["a","b"]]`) flattened to comma-joined text. */
  format: number;
}

/**
 * Replay a snapshot tarball into `store`, REPLACING its content (blow-away
 * import). Snapshot restore only: text-only source, attachment rows without
 * binaries — see the module note. The caller (the internal restore endpoint)
 * only ever runs this against a freshly created restore-target vault.
 */
export async function restoreFromTar(store: Store, tarBytes: Uint8Array, opts: ReplayOptions = {}): Promise<RestoreResult> {
  const files = parseTar(tarBytes);
  const format = exportFormatOfTar(files, "snapshot");
  const stats = await importVault(store, new TarImportSource(files), { blowAway: true, ...opts });
  return { stats, format };
}

/**
 * What the DO may pass to a replay. `checkpoint` (T-318) is awaited every few
 * hundred notes so the writes commit in chunks rather than as one implicit
 * storage transaction, which Cloudflare resets past ~30 s (a 2,698-note vault
 * needed ~33 s). The caller must hold the vault's import lock while it runs:
 * other events are delivered during each await. A failure part-way leaves the
 * chunks already written; the import door keeps the name import-pending, and
 * a retry blow-away-replays it.
 */
export type ReplayOptions = Pick<ImportEngineOptions, "checkpoint">;

/** The outcome of an import-door replay: the engine stats + the attachment
 *  binaries the DO still needs to write to R2 (collected past the synchronous
 *  `restoreAttachment` seam). */
export interface ImportResult {
  stats: ImportStats;
  pending: PendingAttachment[];
}

/**
 * Replay an uploaded portable-md export into `store`, REPLACING its content
 * (blow-away import — the target is a freshly created vault). PRESERVES
 * attachment binaries: the returned `pending` carries each attachment's bytes
 * for the DO to stream into R2 + meter (the sync `restoreAttachment` seam can't
 * await R2). Throws when the body isn't a readable portable-md export.
 */
export async function importFromTar(store: Store, tarBytes: Uint8Array, opts: ReplayOptions = {}): Promise<ImportResult> {
  const files = parseTarBinary(tarBytes);
  exportFormatOfTar(files, "export");
  const source = new TarImportSource(files, { collectAttachments: true });
  const stats = await importVault(store, source, { blowAway: true, ...opts });
  return { stats, pending: source.pendingAttachments };
}

/** Signals the import body exceeded {@link MAX_IMPORT_BYTES} while streaming. */
export class BodyTooLargeError extends Error {
  constructor() {
    super("import body exceeds MAX_IMPORT_BYTES");
    this.name = "BodyTooLargeError";
  }
}

/**
 * Read a request body into memory, aborting past `cap` bytes. The Content-Length
 * pre-check in the caller catches the common case before a byte is read; this
 * enforces the ceiling while streaming for the absent/untrusted-length case, so
 * an over-cap body can never be fully buffered. Throws {@link BodyTooLargeError}
 * on breach.
 */
export async function readCappedBody(request: Request, cap: number): Promise<Uint8Array> {
  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > cap) throw new BodyTooLargeError();
    return buf;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
