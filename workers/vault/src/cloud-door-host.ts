/**
 * Cloud's `DoorHost` (T-700 C-2, One Door): the one seam through which the engine's REST handlers
 * (`@openparachute/core/src/rest/`, the same code a box runs) reach what is Cloud's own. Everything the handlers
 * decide (shapes, refusals, scope, skills, links) is the engine's; this file only says how a Cloud vault answers the
 * questions a door is asked:
 *
 * - private tags: none (a Cloud vault has no vault.yaml); the published tag is `publish`;
 * - tag holders: the vault's in-force typed-key grants (tag-change-guard.ts `cloudTagHolders`);
 * - vault info and settings: the Durable Object's stored config, with Cloud's own defaults (auto-transcribe off,
 *   auto hybrid search `CLOUD_HYBRID_AUTO_DEFAULT`);
 * - attachments: R2 (a path in its one spelling; a typed key attaches only a file it can already read or one it just
 *   uploaded; the size is the object's own). A file no row holds any more goes through the DO's one release path
 *   (store-do.ts `doorReleaseFile`, file-release.ts), never from here;
 * - transcription: the Worker's engine readiness (T-701 W1) and the vault's `auto_transcribe` switch decide; the DO
 *   alarm does the work;
 * - background work outlives the answer through `ctx.waitUntil`.
 *
 * Plan caps are not a hook here: the DO refuses a byte-growing write before any handler runs (`capBlockIfFull`), and
 * the upload routes keep their own gate.
 */
import type { Note, Store } from "@openparachute/core/src/types.js";
import type { SkillAuthority } from "@openparachute/core/src/skills.js";
import type { ProviderAvailability } from "@openparachute/core/src/transcription/provider.js";
import { currentStarterDescription } from "@openparachute/core/src/seed-packs.js";
import type {
  AttachmentTranscriptionDecision,
  AudioRetention,
  DoorHost,
  EmbeddingCapability,
  RetryTranscriptionOptions,
  TranscriptionCapability,
  VaultConfigPatch,
  VaultInfoState,
} from "@openparachute/core/src/rest/host.js";
import { cloudTagHolders } from "./tag-change-guard.js";
import { logStrictBypass } from "./rest/shims.js";
import { r2Key } from "./rest/storage-constants.js";
import { bodyWithFailureMarker, unavailableMarker } from "./transcription/pipeline.js";
import { handleRetryTranscription } from "./transcription/retry.js";

/** The vault settings a Cloud vault keeps in its Durable Object (vault-do.ts `VaultConfigState`, the fields read here). */
export interface CloudVaultSettings {
  name: string;
  description: string | null;
  audio_retention?: AudioRetention;
  auto_transcribe?: { enabled: boolean };
  search?: { auto_hybrid: boolean };
}

/** What the Durable Object hands the host for one request. */
export interface CloudDoorHostDeps {
  store: Store;
  vaultName: string;
  /** The vault's stored settings, read fresh on each use. */
  settings: () => CloudVaultSettings;
  /** Persist a settings change (the DO writes its `config` key). */
  saveSettings: (next: CloudVaultSettings) => void;
  /** Cloud's default for auto hybrid search when the vault has not chosen (mcp.ts `CLOUD_HYBRID_AUTO_DEFAULT`). */
  hybridAutoDefault: boolean;
  /** `ctx.waitUntil`. */
  waitUntil: (p: Promise<unknown>) => void;
  /** The attachment bucket. */
  attachments: R2Bucket;
  /**
   * Whether the Worker's transcription engine (and, for retry requests, the vault's voice entitlement on metered
   * engines) can take work now, read by the DO before the handler runs. Absent: not read for this request, so an
   * attach or retry that asks is refused.
   */
  transcriptionReady?: ProviderAvailability;
  /**
   * Whether the vault's plan/voice entitlement (and monthly voice budget) allow auto-transcription on the active
   * engine (`true` for the unmetered `http` engine). Read alongside `transcriptionReady` for attach requests.
   */
  transcriptionPlanReady?: boolean;
  /** Arm the DO alarm that drains pending transcriptions. */
  scheduleTranscription: () => Promise<void>;
  /** `GET /api/vault`'s `transcription` (with Cloud's `diarize` + `minutes_remaining`). */
  transcriptionCapability: () => Promise<TranscriptionCapability & { diarize?: boolean; minutes_remaining?: number }>;
  /** `GET /api/vault`'s `embeddings` (the box's shape, with `state`; the landing carries the same). */
  embeddingCapability: () => Promise<EmbeddingCapability>;
}

/** The shape every upload route writes (`<date>/<ms>-<uuid><ext>`), as the box's asset-paths.ts reads it. */
const UPLOAD_PATH = /^\d{4}-\d{2}-\d{2}\/(\d{13})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[^/]*$/;
/** An unowned upload may be attached for an hour after it was written (the box's `FRESH_UPLOAD_WINDOW_MS`). */
const FRESH_UPLOAD_WINDOW_MS = 60 * 60 * 1000;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * An attachment path in its one spelling (`a/./b.png` is `a/b.png`), or null when it would leave the vault's
 * attachment space (`..` past the top) or names nothing. The box resolves against its assets folder; R2 keys are flat,
 * so the same rule runs on the path's segments.
 */
export function canonicalAttachmentPath(relPath: string): string | null {
  if (typeof relPath !== "string") return null;
  const out: string[] = [];
  for (const seg of relPath.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.length > 0 ? out.join("/") : null;
}

/** Whether `relPath` has the upload routes' shape and was written within the last hour. */
export function isFreshUploadPath(relPath: string, now = Date.now()): boolean {
  const m = UPLOAD_PATH.exec(relPath);
  if (!m) return false;
  const writtenAt = Number(m[1]);
  return writtenAt >= now - FRESH_UPLOAD_WINDOW_MS && writtenAt <= now + FUTURE_SKEW_MS;
}

/**
 * The §2.1 attach transcription decision ladder for Cloud (T-701 W2 K4), shared by REST
 * (`POST /api/notes/:id/attachments`), upload tickets, inline MCP `add-attachment`, staged uploads, and stream uploads:
 *
 * 1. Explicit `transcribe: false` → NEVER transcribe (`skip`).
 * 2. Explicit `transcribe: true`  → transcribe (`enqueue`, `origin: "legacy"`) when the engine is ready (plan
 *    entitlement and monthly minutes are enforced by the alarm), else refuse immediately (`fail`, `missing_provider`).
 * 3. Omitted (`transcribe === undefined`) → when the vault's `auto_transcribe.enabled === true` AND the attachment has
 *    an `audio/*` MIME type AND engine + plan are ready, automatically enqueue (`enqueue`, `origin: "auto"`) and arm
 *    the DO alarm. Otherwise (`auto_transcribe` off by default, non-audio, or engine/plan unavailable), save quietly
 *    with NO error (`skip`).
 */
export function decideCloudTranscription(
  opts: { mimeType: string; transcribe?: boolean },
  ready: ProviderAvailability | undefined,
  auto?: { enabled: boolean; planReady: boolean },
): AttachmentTranscriptionDecision {
  if (opts.transcribe === false) return { action: "skip" };
  if (opts.transcribe === true) {
    if (ready?.ok) return { action: "enqueue", origin: "legacy" };
    return {
      action: "fail",
      origin: "legacy",
      code: ready?.code ?? "missing_provider",
      reason: ready?.reason ?? "transcription provider unavailable",
    };
  }
  if (!auto?.enabled) return { action: "skip" };
  if (typeof opts.mimeType !== "string" || !opts.mimeType.trim().toLowerCase().startsWith("audio/")) {
    return { action: "skip" };
  }
  if (!ready?.ok || !auto.planReady) return { action: "skip" };
  return { action: "enqueue", origin: "auto" };
}

export function createCloudDoorHost(deps: CloudDoorHostDeps): DoorHost {
  const { store, vaultName } = deps;

  const vaultInfo = (): VaultInfoState => {
    const s = deps.settings();
    return {
      name: s.name,
      description: typeof s.description === "string" ? currentStarterDescription(s.description) : null,
      audio_retention: s.audio_retention ?? "keep",
      auto_transcribe: { enabled: s.auto_transcribe?.enabled ?? false },
      search: { auto_hybrid: s.search?.auto_hybrid ?? deps.hybridAutoDefault },
    };
  };

  return {
    vaultName,
    privateTags: () => ({ state: "none" }),
    publishedTag: () => "publish",
    tagHolders: () => cloudTagHolders(store),
    logStrictBypass: (event) =>
      logStrictBypass({
        actor: event.actor,
        via: event.via,
        path: event.path ?? null,
        tags: event.tags ? [...event.tags] : undefined,
        violations: [...event.violations],
      }),
    afterResponse: (p) => deps.waitUntil(p),

    vaultInfo,
    patchVaultConfig(patch: VaultConfigPatch): VaultInfoState {
      const next = { ...deps.settings() };
      if ("description" in patch) next.description = patch.description ?? null;
      if (patch.audio_retention !== undefined) next.audio_retention = patch.audio_retention;
      if (patch.auto_transcribe !== undefined) next.auto_transcribe = { enabled: patch.auto_transcribe.enabled };
      if ("search" in patch) {
        if (patch.search === null) delete next.search;
        else if (patch.search !== undefined) next.search = { auto_hybrid: patch.search.auto_hybrid };
      }
      deps.saveSettings(next);
      return vaultInfo();
    },
    transcriptionCapability: () => deps.transcriptionCapability(),
    embeddingCapability: () => deps.embeddingCapability(),

    attachments: {
      confinePath: canonicalAttachmentPath,
      async mayAttachPath(relPath, ownerVisible) {
        if (typeof relPath !== "string" || relPath === "") return false;
        const owners = await store.getAttachmentsByPath(relPath);
        if (owners.length > 0) {
          for (const att of owners) {
            const note = await store.getNote(att.noteId);
            if (note && (await ownerVisible(note))) return true;
          }
          return false;
        }
        if (!isFreshUploadPath(relPath)) return false;
        return (await deps.attachments.head(r2Key(vaultName, relPath))) !== null;
      },
      async statFile(relPath) {
        const head = await deps.attachments.head(r2Key(vaultName, relPath));
        return head ? { exists: true, size: head.size } : { exists: false };
      },
    },

    autoTranscribe: {
      decide: (opts) =>
        decideCloudTranscription(opts, deps.transcriptionReady, {
          enabled: deps.settings().auto_transcribe?.enabled === true,
          planReady: deps.transcriptionPlanReady ?? false,
        }),
      onRefused: (reason) => console.warn(`[transcribe ${vaultName}] refused at attach: ${reason}`),
      // The note's pending marker becomes "unavailable", on a fresh read and only if nothing changed it since (the
      // box's markNotePendingMarkerUnavailable): an edit that landed while the upload was in flight is never
      // overwritten, and a record that became a skill meanwhile refuses the write (`caller-may-not`). The vault's
      // audio retention runs on the new attachment after the answer is made (vault-do.ts afterNotes).
      async onLegacyRefused(note: Note, segmentIndex: number | undefined) {
        const part = segmentIndex !== undefined ? segmentIndex + 1 : undefined;
        const current = await store.getNote(note.id);
        if (!current) return;
        const next = bodyWithFailureMarker(current.content, unavailableMarker(part), part);
        if (next === current.content) return;
        try {
          await store.updateNote(current.id, { content: next, skipUpdatedAt: true, if_updated_at: current.updatedAt, skillAuthority: "caller-may-not" });
        } catch {
          // Changed since, or now a skill: leave the note as its writer left it. The attachment already says `failed`.
        }
      },
      enqueue: () => deps.scheduleTranscription(),
    },

    retryTranscription: (note: Note, skillAuthority: SkillAuthority, options?: RetryTranscriptionOptions) =>
      handleRetryTranscription(
        {
          store,
          // A path that would leave the vault's attachment space is missing. Otherwise head the stored path as it is:
          // the pipeline reads that same key (vault-do.ts transcribeOne), as `statFile` does.
          audioExists: async (relPath: string) => {
            if (!canonicalAttachmentPath(relPath)) return false;
            return (await deps.attachments.head(r2Key(vaultName, relPath))) !== null;
          },
          scheduleTranscription: deps.scheduleTranscription,
          transcriptionReady: deps.transcriptionReady,
        },
        note,
        skillAuthority,
        options,
      ),
  };
}
