/**
 * VaultDO — one Durable Object per tenant vault.
 *
 * The single-writer keystone (design §3): every write, hook, and (later) live
 * stream for a vault co-locate in one object; isolation is structural (the DO
 * holds a handle only to its own SqlStorage). `@openparachute/core`'s
 * `BunSqliteStore` boots against DO SQLite through the `DatabaseShim` and serves
 * the REST wire contract via the ported handlers in `./rest/*`.
 *
 * This class also retains the Phase-0 spike's measurement RPC methods (boot,
 * sqlProbe, introspect, crud, indexedField, returningOC, renameTagReturning,
 * fts) so the spike conformance suite (test/spike.test.ts) keeps passing — they
 * exercise the shim + the four DO SQLite unknowns and are cheap to keep.
 */
import { allowsSkillWrite, hasAppletType, isSkillTags, mayWriteSkills, skillAuthorityFromMay, skillTypeNames, type SkillAuthority } from "@openparachute/core/src/skills.js";
import {
  buildSkillsSnapshot,
  noteIdHiddenBySkillsPin,
  SKILLS_PIN_NONE,
  skillsHiddenForPin,
} from "@openparachute/core/src/skills-rev.js";
import { MEMBER_HINT, VAULT_DESCRIPTION_MEMBER } from "@openparachute/core/src/type-write.js";
import { mcpHeaderRefusal, restWriteStamp } from "./rest/write-stamp.js";
import type { AttachmentBytesProvider } from "@openparachute/core/src/attachment/bytes-provider.js";
import { DurableObject } from "cloudflare:workers";
import { SCHEMA_VERSION } from "@openparachute/core/src/schema.js";
import { DatabaseShim } from "./shim.js";
import { DoSqliteStore } from "./store-do.js";
import type { Env } from "./env.js";
import {
  FIRST_PARTY_CLIENT_ID,
  authenticateVaultRequest,
  authenticateVaultToken,
  extractApiKey,
  hasScopeForVault,
  insufficientScope,
  isPackApply,
  isTagSchemaMutation,
  vaultVerbRank,
  verbForMethod,
  type AuthResult,
  type VaultVerb,
} from "./auth.js";
import { grantInForce, handleGrants, narrowToGrant } from "./grants.js";
import { afterCommit } from "@openparachute/core/src/txn.js";
import { clearOutbox, drainOutbox, earliestDue, enqueueNotification, type PushSender } from "./push-outbox.ts";
import { NO_TAG_SCOPE, type DoorHost, type EmbeddingCapability, type RestAuth, type RestContext, type TagScopeCtx, type WriteCtx } from "@openparachute/core/src/rest/host.js";
import {
  buildNoteVisibility,
  noteVisibleWithSkillsPin,
  noteWithinTagScope,
  scopedCountFilterWithSkillsPin,
  tagScopeForbidden,
  tagScopedVaultWideForbidden,
  tagVisibleInScope,
} from "@openparachute/core/src/rest/scope.js";
import { conflictResponse, resolveNote } from "@openparachute/core/src/rest/helpers.js";
import { handleNotes } from "@openparachute/core/src/rest/notes.js";
import { handleTags } from "@openparachute/core/src/rest/tags.js";
import { handleFindPath } from "@openparachute/core/src/rest/find-path.js";
import { handleAppletCheck } from "@openparachute/core/src/rest/applets.js";
import { handleVault, descriptionNeedsAdmin } from "@openparachute/core/src/rest/vault.js";
import { handleRecordsRest } from "@openparachute/core/src/rest/records.js";
import { handleApiBrief } from "@openparachute/core/src/rest/api-brief.js";
import { json, setRestDocs } from "@openparachute/core/src/rest/json.js";
import { notesDeprecationHeaders, recordsRoute, type RecordsRoute } from "@openparachute/core/src/rest-records.js";
import { isTagScoped, NO_PRIVATE_TAGS, scopeQueryParams, tagScopeFor } from "./cloud-scope.js";
import { createCloudDoorHost } from "./cloud-door-host.js";
import { appletWriteRefusal, skillWriteRefusal } from "./rest/applet-refusal.js";
import type { ProviderAvailability as TranscriptionAvailability } from "@openparachute/core/src/transcription/provider.js";
import { handleView, VIEW_PATH, viewMethodNotAllowed, viewNotFound } from "./view.js";
import { normalizePath } from "@openparachute/core/src/paths.js";
import { getNote, validateExtension, getVaultStats } from "@openparachute/core/src/notes.js";
import { withValidators } from "@openparachute/core/src/http-validators.js";

/** One record by id or path, on either REST door: `/vault/<v>/api/notes/<x>` or `/vault/<v>/api/records/<x>`. */
const ONE_RECORD = /^\/vault\/[^/]+\/api\/(notes|records)\/[^/]+$/;

/** A direct `/api/notes…` answer says it is leaving (SPEC §5.1, the engine's `notesDeprecationHeaders`). */
function withNotesDeprecation(pathname: string, res: Response): Response {
  const dep = notesDeprecationHeaders(pathname);
  if (!dep || res.status === 101 || res.webSocket) return res;
  const h = new Headers(res.headers);
  h.set("Deprecation", dep.Deprecation);
  h.append("Link", dep.Link);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}
import { handleDeletedNotes, handleHistoryCompact, handleWriters } from "./rest/history.js";
import { handleDoctor } from "./rest/doctor.js";
import {
  R2_METER_KEY,
  attachmentsNotIncludedResponse,
  capExceededResponse,
  planRequiredResponse,
  writesFrozen,
  resolveCap,
  usedBytes,
} from "./caps.js";
import { MAX_UPLOAD_BYTES, BLOCKED_EXTENSIONS, MIME_TYPES, extLower, r2Key } from "./rest/storage-constants.js";
import { CLOUD_HYBRID_AUTO_DEFAULT, handleMcp } from "./mcp.js";
import { cloudDocs } from "./docs.js";
import { HealthSink, NameCounts, clientOf, errorClass, responseOutcome, routeOf, utcDay, versionLabel } from "./health.js";
import { restRouteName, typesRouteName } from "@openparachute/core/src/name-routes.js";
import { logServerError } from "./error-log.js";
import { mcpWwwAuthenticate, publicOrigin } from "./discovery.js";
import { handleSubscribe } from "./live/subscribe.js";
import { SubscriptionManager, type SubscriptionHandle } from "./live/subscriptions.js";
import {
  MAX_WS_SUBSCRIPTIONS,
  WS_AUTH_DEADLINE_MS,
  createWsLiveSink,
  parseClientMessage,
  prepareLiveSubscription,
  sendLiveFrame,
  subscriptionCapResponse,
  urlFromQuery,
  validateWsSubscribeQuery,
  type PreparedLiveSubscription,
} from "@openparachute/core/src/live/index.js";
import { WS_CLOSE, RevocationTracker, buildPendingAttachment, parseAttachment, type WsAttachment } from "./live/ws-subscribe.js";
import {
  buildAttachmentIndex,
  collectExportEntries,
  exportPrefix,
  pruneExportTarballs,
  streamTar,
  tarSize,
  needsPaxPath,
  toTar,
} from "./export.js";
import {
  loadManifest,
  pruneSnapshotTarballs,
  ranksFor,
  retainedKeys,
  saveManifest,
  snapshotPrefix,
  validateRetention,
  wouldRetain,
  type SnapshotEntry,
} from "./snapshots.js";
import {
  BodyTooLargeError,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_MIB,
  ImportRefusal,
  importFromTar,
  parseTarBinary,
  readCappedBody,
  restoreFromTar,
} from "./restore.js";
import { EXPORT_FORMAT_VERSION, type ExportEngineOptions } from "@openparachute/core/src/portable-md.js";
import {
  ATTACHMENTS_NDJSON,
  PendingFileRelease,
  RELEASE_BATCH,
  buildAttachmentListing,
  filesSidecarKey,
  isSafeAttachmentPath,
  keysNamedBySnapshots,
  listAttachmentObjects,
  parseAttachmentListing,
  type FilesSidecar,
} from "./file-release.js";
import { HOLDS_FILE, type FileReleaseMode } from "./store-do.js";
import { APP_KEY_CLIENT_ID, AppKeyLedger, DESTROYED_AT_KEY, SEED_PENDING_KEY } from "./app-keys.js";
import { digestNotes, finishRun, graftBatch, graftStatus } from "./history-graft.js";
import { GRAFT_MAX_BODY_BYTES, GRAFT_OUTCOMES, HISTORY_IMPORT_CAP_SHARE, parseDigestQuery, parseGraftBatch } from "./history-graft-shared.js";
import { WELCOME_SEEDED_KEY, withCloudGuideText } from "./welcome.js";
import {
  SEED_PACK_NAMES,
  applySeedPack,
  currentStarterDescription,
  getSeedPack,
  DEFAULT_VAULT_DESCRIPTION,
  IMPORTED_VAULT_DESCRIPTION,
} from "@openparachute/core/src/seed-packs.js";
import type { Attachment, Note } from "@openparachute/core/src/types.js";
import {
  TranscriptionError,
  type TranscriptSegment,
  type TranscriptionProvider,
} from "@openparachute/core/src/transcription/provider.js";
import { MAX_TRANSCRIBE_BYTES, offEngineState, resolveTranscriptionProvider } from "./transcription/workers-ai.js";
import { resolveTranscriptionHttpExtensions } from "./transcription/http.js";
import {
  TRANSCRIPT_LIMIT_REACHED,
  bodyWithFailureMarker,
  bodyWithTranscript,
  collectSpeakers,
  formatSpeakerTurns,
  joinNoteRawTranscript,
  parseDiarizeHeader,
  parseDiarizeHint,
  parseTranscriptionHint,
  resolveEffectiveDiarize,
  resolveWorkerDiarize,
  diarizeDoneState,
  segmentIndex,
  segmentPart,
  transcriptSegmentsPath,
  unavailableMarker,
  type DiarizeHint,
  type TranscriptSegmentsDocument,
  type TranscriptSegmentsPointer,
} from "./transcription/pipeline.js";
import { cleanupTranscript, type TextGeneratorLike } from "./transcription/cleanup.js";
import type { EmbeddingProvider, EmbedInput, EmbedResult, ProviderAvailability } from "@openparachute/core/src/embedding/provider.js";
import { chunkNoteContent, type Chunk } from "@openparachute/core/src/embedding/chunker.js";
import { planStaleness, contentHash } from "@openparachute/core/src/embedding/staleness.js";
import {
  getNoteVectorRows,
  deleteObsoleteVectorRows,
  upsertNoteVector,
  getNotesPendingEmbedding,
} from "@openparachute/core/src/embedding/vectors.js";
import { normalize } from "@openparachute/core/src/embedding/vector-codec.js";
import { WorkersAiEmbeddingProvider } from "./embedding/workers-ai.js";
import { embeddingsExplicitlyDisabled } from "./embedding/select.js";
import { capEmbedText, embedSplitting, planEmbedBatches } from "./embedding/batches.js";
import {
  DoAttachmentTicketProvider,
  StreamEmptyError,
  StreamTooLargeError,
  UploadScopeDeniedError,
  handleTicketSpend,
  registerUpload,
  storeTicketUpload,
  streamUploadToR2,
  ticketNotFound,
  validateAttachmentNameAndMime,
  verifyR2ObjectDigest,
  type CloudAttachmentTicket,
  type TicketSpendDeps,
} from "./attachment-tickets.js";
import {
  MAX_TICKET_UPLOAD_BYTES,
  computeTicketTtlMs,
  generateTicketId,
  type AttachmentTicket,
} from "@openparachute/core/src/attachment/tickets.js";
import { sanitizeOriginalName } from "@openparachute/core/src/attachment/policy.js";

function errText(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return String(e);
}

/** decodeURIComponent, or null for a malformed escape. */
function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** `PUT …/transcript` onto a row the engine still has queued or running: a box's exact refusal (core rest/notes.ts). */
function transcriptionPendingResponse(): Response {
  return json(
    {
      error: "this attachment is still being transcribed; write the transcript once it is done or failed",
      error_type: "transcription_pending",
      field: "attachmentId",
    },
    409,
  );
}

/**
 * The refusal an AUTHENTICATED tenant gets from a closed vault (T-318). Never
 * sent before the caller's credential checks out — see the call sites in
 * `handleFetch`. Discards an unread body (MCP/REST POSTs) so the runtime
 * doesn't log a "read after response" error for a refusal that never needed it.
 */
async function accountClosed(
  request: Request,
  config?: { deleted?: boolean; deleted_until?: string } | null,
  auth?: { member?: boolean },
): Promise<Response> {
  await request.body?.cancel().catch(() => {});
  return lockedResponse(config, auth?.member);
}

// `detail` is heterogeneous measurement payload — see the note in the Phase-0
// spike history: `any` is required so DO RPC's `Rpc.Serializable` transform
// doesn't collapse the method stub to `never`.
type StepResult = { step: string; ok: boolean; detail?: any; error?: string };
type IntrospectResult = {
  table_info_rows?: number;
  table_info_columns?: string[];
  table_info_ok?: boolean;
  table_info_error?: string;
  table_xinfo_rows?: number;
  table_xinfo_ok?: boolean;
  table_xinfo_error?: string;
  foreign_keys_read?: Record<string, SqlStorageValue> | null;
  foreign_keys_read_error?: string;
  foreign_keys_set_ok?: boolean;
  foreign_keys_set_error?: string;
};

/** The voice-transcription entitlement the Identity Worker pushes per plan
 *  (cloud#56) — the same internal-config seam as `cap_bytes`. Absent = the
 *  free default (disabled, no minutes). */
type TranscriptionEntitlement = {
  /** Whether the owner's plan includes voice (Notes gates the mic on this). */
  enabled: boolean;
  /** Monthly transcription budget in minutes (0 when disabled). */
  minutes_limit: number;
};

/** The two-meter storage caps the Identity Worker pushes per plan (the pricing
 *  model, 2026-07-05) — the SQLite graph budget + the R2 attachment budget as
 *  SEPARATE meters. Absent → the legacy single `cap_bytes` (or env) applies. */
type PlanCaps = {
  /** SQLite-graph (notes/tags/links/schemas) budget in bytes. */
  notes_bytes: number;
  /** R2 attachment budget in bytes. 0 = notes-only (uploads 403). */
  attachment_bytes: number;
};

/** Persisted per-vault config (DO storage key "config"). */
type VaultConfigState = {
  name: string;
  description: string | null;
  createdAt: string;
  audio_retention: "keep" | "until_transcribed" | "never";
  auto_transcribe: { enabled: boolean };
  /** 0.9.3: the vault's own choice for auto hybrid search (PATCH /api/vault config.search); absent follows
   *  CLOUD_HYBRID_AUTO_DEFAULT. */
  search?: { auto_hybrid: boolean };
  /** T-701 W5 (§4.1): vault-level default diarization preference (`PATCH /api/vault config.transcription.diarize`). */
  transcription_diarize?: DiarizeHint;
  /** Legacy single summed cap (pre-two-meter). Kept for back-compat: applies
   *  only when `caps` is absent. */
  cap_bytes?: number;
  /** Two-meter storage caps (plan-pushed). Present → the DO enforces two-meter. */
  caps?: PlanCaps;
  /** The expired floor (plan-pushed): true → writes return 402 plan_required;
   *  reads + export + DELETE untouched. */
  frozen?: boolean;
  /** Voice entitlement (plan-pushed via PUT /api/internal/config). */
  transcription?: TranscriptionEntitlement;
  /**
   * The OWNER'S ACCOUNT IS CLOSED (account deletion requested — T-318).
   * Pushed `true` by the identity worker the moment a delete is requested and
   * `false` on undo (or by an operator plan set, the repair lever). A push
   * WITHOUT the key leaves it as it is. While set, every
   * TENANT request is refused 401 `account_closed` — including stateless
   * vault tokens minted before the request, which carry no registry row the
   * revocation list could name. The refusal comes AFTER authentication: a
   * caller without a valid credential gets the same answer as for an open
   * vault, so the flag is not readable by strangers. Only the platform's own
   * `/api/internal/*` calls (first-party mint / operator bearer) still pass,
   * so the sweep can destroy and undo can re-open. Data is untouched: this is a lock, not an
   * erase.
   */
  closed?: boolean;
  /**
   * THE VAULT IS DELETED (T-700 F3): its owner deleted it and has 24 hours to undo. Its own flag, never `closed`:
   * account delete, its undo, every plan push and the nightly reconciler set and clear `closed`, and any of them would
   * reopen a deleted vault. Set ONLY by the vault-delete request and cleared ONLY by its undo (identity
   * vault-delete.ts), through PUT /api/internal/config `{deleted, deleted_until}`. While set, every tenant door
   * refuses with 410 `vault_deleted` (after authentication, as `closed` does), live sockets and streams end, and
   * nothing is touched: storage, R2 files, snapshots and tokens stay for the undo. `deleted_until` is when the undo
   * window closes, given to the owner in the refusal.
   */
  deleted?: boolean;
  deleted_until?: string;
};

/** DO-storage keys for the monthly voice-minutes meter (the r2_bytes pattern):
 *  a running float of minutes used, tagged with the UTC month it accrued in so
 *  a month rollover lazily resets it on the next read/write. */
const TRANSCRIBE_MINUTES_KEY = "transcribe_minutes";
const TRANSCRIBE_MONTH_KEY = "transcribe_minutes_month";

/** Max attempts before a transcription is marked terminally unavailable
 *  (mirrors the self-host worker's DEFAULT_MAX_ATTEMPTS). */
const TRANSCRIBE_MAX_ATTEMPTS = 3;

/**
 * DO-storage value: whether the embedding backfill scan last found NOTHING
 * pending (semantic search MVP, C2), AND the `model` it was computed
 * against. Gates the cheap per-request arm-check in `ensureState` — see
 * `maybeArmEmbeddingBackfill`'s doc. The `model` field closes a staleness
 * gap: if `EMBEDDING_MODEL` ever changes (a redeploy), an idle vault whose
 * flag was persisted `true` under the OLD model must NOT read as "still
 * done" — core's own staleness semantics treat a model change as "every
 * existing row is obsolete, every current chunk is stale" (planStaleness),
 * so the backfill genuinely needs to re-run. Comparing the stored model
 * against the CURRENTLY resolved provider's model on load is what makes
 * that re-run actually happen instead of the flag masking it forever.
 */
const EMBEDDING_BACKFILL_DONE_KEY = "embedding_backfill_done";

/** DO-storage count of consecutive stalled embedding wakes (see EMBED_STALL_BASE_MS); kept in
 *  storage because an idle DO is evicted between backed-off wakes, which would reset a field. */
const EMBED_STALLS_KEY = "embedding_stalls";
/** DO-storage epoch ms before which no wake may call the embedding provider (set with
 *  {@link EMBED_STALLS_KEY}). The alarm time alone is not enough: a wake brought forward for
 *  transcription, or by a new memo, must skip the drain too. In storage, not a field, so an
 *  eviction during the backoff can't lift it early. */
const EMBED_RETRY_AT_KEY = "embedding_retry_at";
interface EmbeddingBackfillState {
  done: boolean;
  model: string;
}

/** Bounded per-wake budget: up to this many notes are CONSIDERED per alarm
 *  wake (embedding inference is fast, unlike whisper's ~240s budget — see
 *  transcription/workers-ai.ts's "one inference per wake" comment for the
 *  contrast — so batching several notes per wake is safe). Keeps a single
 *  wake's total candidate scan bounded regardless of vault size: a 3000-note
 *  vault backfills across many wakes instead of one wake scanning
 *  everything. This bounds NOTES, not the flattened CHUNK count handed to
 *  any single provider call — see {@link EMBED_MAX_TEXTS_PER_CALL} for that
 *  separate, load-bearing cap. */
const EMBED_NOTES_PER_WAKE = 25;

/**
 * Hard cap on texts per `provider.embed()` call — bge-m3 rejects a batch
 * over 100 items (Cloudflare's documented limit; NOT captured in
 * `@cloudflare/workers-types`, which carries the request/response SHAPE but
 * not this size limit). `EMBED_NOTES_PER_WAKE` bounds NOTES per wake, not
 * the flattened CHUNK count — a single long note (or several multi-chunk
 * notes) can still produce well over 100 stale chunks in one wake. Slicing
 * the flattened chunk list at this cap (comfortable headroom under 100)
 * makes an oversized call to the provider STRUCTURALLY IMPOSSIBLE, rather
 * than caught-and-retried: an uncaught oversized call would 400, and
 * because `getNotesPendingEmbedding` has no ORDER BY, the SAME oversized
 * window would be re-selected unchanged on the next wake — wedging the
 * backfill forever on that one window (never persisting
 * `embeddingBackfillDone`, never letting the DO's alarm go idle).
 */
const EMBED_MAX_TEXTS_PER_CALL = 90;

/**
 * Backoff for a wake whose provider calls ALL failed (T-318 day review 2): a
 * Workers AI outage (3040 capacity, 3036 quota, timeouts) is transient, so the
 * chunks stay stale, but an alarm re-armed for now fires at once, and every
 * vault with stale chunks would call Workers AI back to back for as long as
 * the outage lasts. The wait doubles per consecutive stalled wake, from
 * {@link EMBED_STALL_BASE_MS} up to {@link EMBED_STALL_MAX_MS}, and resets as
 * soon as a wake stores anything. A wake that made progress re-arms at once,
 * as before, so one bad chunk does not slow a backfill.
 */
const EMBED_STALL_BASE_MS = 30_000;
const EMBED_STALL_MAX_MS = 10 * 60_000;

/**
 * DO-storage record of the last import or snapshot restore into this vault
 * (T-318). Written "running" before the replay starts and "done"/"failed"
 * when it ends, so the console can ask whether an import landed when the
 * import request itself came back as an error (see GET
 * /api/internal/import-status). A record still "running" with no replay in
 * this instance means the object was reset part-way: "interrupted".
 */
const IMPORT_STATE_KEY = "import_state";
export interface ImportStateRecord {
  state: "running" | "done" | "failed";
  kind: "import" | "restore";
  /** The console's attempt id (`x-parachute-import-id`), so it can tell its own attempt from an older one. */
  import_id?: string;
  started_at: string;
  finished_at?: string;
  notes?: number;
  skipped_attachments?: number;
  error_type?: string;
}

/**
 * DO-storage flag: someone other than the platform has written since the last
 * replay (T-379). Sticky until the next replay clears it. The operator's retry
 * and abort refuse when it is set: it sees what a note's timestamp can't (a file
 * attached, a tag, a link, the description), and it is checked under the lock.
 */
const WRITTEN_SINCE_IMPORT_KEY = "written_since_import";

/**
 * DO-storage flag (T-450): this vault received an operator history import, so
 * it keeps ALL its history. Core's default policy (100 versions / 180 days /
 * 8 MiB per note) would prune the imported rows on the note's next edit. Its own
 * key, not a field of `config`: `config` is the platform's plan object (PUT
 * /api/internal/config merges the pushed fields into it and writes the whole
 * object back; a replay rewrites it for the description), and a retention
 * promise to the owner should not ride on any of those paths. Set once, never
 * cleared (a destroy wipes it with everything else).
 */
const HISTORY_KEEP_ALL_KEY = "history_keep_all";
/** The policy a keep-all vault runs, merged over core's defaults by `resolveHistoryPolicy`. */
export const HISTORY_KEEP_ALL_POLICY = { max_versions: 1_000_000, max_age_days: 36500, max_bytes_per_note: null } as const;

/** How long an import waits for in-flight requests to finish before its replay. */
const IMPORT_DRAIN_MAX_MS = 60_000;
/** How long it waits for a running alarm; past that the alarm yields to it (see alarmMustYield). */
const IMPORT_ALARM_WAIT_MS = 10_000;

/** How long a held alarm waits before it looks again while an import runs. */
const IMPORT_ALARM_HOLD_MS = 30_000;

/**
 * The import checkpoint (T-318): a short timer, awaited every few hundred
 * notes, so the DO commits the replay's writes in chunks instead of one
 * implicit storage transaction (which the platform resets past ~30 s). Other
 * events can be delivered during each wait, which is why the import lock
 * ({@link VaultDO.importRun}) exists.
 */
const importCheckpoint = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));

/**
 * Lazily resolves to the DO's live embedding provider on every property/
 * method access, rather than baking a concrete provider instance into
 * `DoSqliteStore`'s constructor-injected (and `readonly` on core's `Store`)
 * `embeddingProvider` field. This is what lets the vitest suites swap in a
 * stub via `__setTestEmbeddingProvider` on an ALREADY-BOOTED DO instance
 * (the same problem `transcriptionProvider()`'s lazy-method-call pattern
 * solves for transcription — but here the seam is a Store CONSTRUCTOR
 * option, not a method called fresh per use, so the indirection has to live
 * inside the object itself). `resolve()` always returns the CURRENTLY active
 * provider, so `model`/`dims` (used to scope `note_vectors` queries) can
 * never drift from whatever `embed()` will actually write.
 */
class LazyEmbeddingProvider implements EmbeddingProvider {
  constructor(private readonly resolve: () => EmbeddingProvider) {}
  get name(): string {
    return this.resolve().name;
  }
  get model(): string {
    return this.resolve().model;
  }
  get dims(): number {
    return this.resolve().dims;
  }
  embed(input: EmbedInput): Promise<EmbedResult> {
    return this.resolve().embed(input);
  }
  available(): Promise<ProviderAvailability> {
    return this.resolve().available();
  }
}

/** UTC "YYYY-MM" for the meter's month tag. */
function utcMonth(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** An attachment's `transcribe_backoff_until` as epoch ms (0 = no backoff, i.e.
 *  immediately due). */
function backoffUntil(att: Attachment): number {
  const meta = (att.metadata as Record<string, unknown> | undefined) ?? {};
  const until = meta.transcribe_backoff_until ? Date.parse(String(meta.transcribe_backoff_until)) : NaN;
  return Number.isFinite(until) ? until : 0;
}

/** A client asking to upgrade to a WebSocket (the live-query WS binding). */
function isWebSocketUpgrade(request: Request): boolean {
  return (request.headers.get("Upgrade") ?? "").toLowerCase() === "websocket";
}

/**
 * Count only LIVE sockets (readyState CONNECTING=0 / OPEN=1) toward the per-vault
 * cap. `getWebSockets()` also returns sockets in the CLOSING (2) / CLOSED (3)
 * state — including ones the sweep just closed on this same wake — so counting
 * raw length would keep the cap "full" of already-departing sockets and defeat
 * the pending-socket self-heal (sweep-before-cap-check runs on every fetch).
 */
function liveSocketCount(sockets: WebSocket[]): number {
  return sockets.filter((ws) => ws.readyState < 2).length;
}

/**
 * Isolate-wide revocation tracker for the WS sweep — shared across every DO in
 * the isolate (the revocation list is keyed per ISSUER_ORIGIN, so one fetch
 * serves all vaults). Best-effort, fail-open for already-authed sockets — see
 * {@link RevocationTracker}.
 */
const revocationTracker = new RevocationTracker();

/**
 * Delete every object under `prefix` (paginated, R2 bulk-delete caps at
 * 1000/call). Returns the count deleted. Used by `handleDestroy` (the
 * WHOLE `vault-<name>/` prefix in one pass — attachments/, snapshots/, and
 * exports/ together). A blow-away import no longer purges attachments: it
 * releases them (T-700 F2, `settleFilesAfterReplay`). A free function taking `bucket` explicitly, not a
 * method — same reason as `pruneExportTarballs` in `export.ts`: it lets the
 * cursor/chunking loop be pinned against a fake bucket in a test, without
 * thousands of real R2 objects and without mutating the DO's shared `env`
 * binding (which every other DO in the isolate also reads).
 */
export async function purgePrefix(bucket: R2Bucket, prefix: string): Promise<number> {
  let cursor: string | undefined;
  let deleted = 0;
  do {
    const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
    const keys = page.objects.map((o) => o.key);
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      await bucket.delete(batch);
      deleted += batch.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return deleted;
}

/**
 * The refusal every tenant door gives a locked vault: 410 `vault_deleted` when the vault is deleted (T-700 F3, wins
 * over a closed account, so a vault deleted on its own reads as deleted whatever the account does), else 401
 * `account_closed`. `undo_until` goes to the owner's own credentials and apps, never to a member (a member's token
 * carries `member`); `member: true` is also passed where the caller isn't known.
 */
function lockedResponse(config: { deleted?: boolean; deleted_until?: string } | null | undefined, member?: boolean): Response {
  if (config?.deleted === true) {
    return json(
      {
        error: "Gone",
        error_type: "vault_deleted",
        message: "This vault has been deleted.",
        ...(member !== true && config.deleted_until ? { undo_until: config.deleted_until } : {}),
      },
      410,
    );
  }
  return accountClosedResponse();
}

/** The refusal every tenant door gives once the owner closed the account (T-318). */
function accountClosedResponse(): Response {
  return json(
    { error: "Unauthorized", error_type: "account_closed", message: "This account has been closed." },
    401,
  );
}

/** Room for the multipart framing around one file at MAX_IMPORT_BYTES (T-379). */
const IMPORT_FILE_FORM_OVERHEAD = 64 * 1024;

/** Lowercase hex of a digest; "" when there is none (an object written without a sha256). */
function hexOf(digest: ArrayBuffer | undefined): string {
  if (!digest) return "";
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 409 for the operator's guarded replay or destroy once someone has written (T-379). */
function vaultInUseResponse(): Response {
  return json({ error: "Someone has written in this vault since the import.", error_type: "vault_in_use" }, 409);
}


/** 503 while the import lock is held (T-318). The console re-checks via import-status. */
function importInProgressResponse(): Response {
  const res = json(
    { error: "This vault is being imported. Try again in a moment.", error_type: "import_in_progress" },
    503,
  );
  res.headers.set("retry-after", "5");
  return res;
}

/** A segments file written after the vault was destroyed, closed or deleted (T-701 W5): dropped, never counted. */
class SegmentsWriteRefused extends Error {
  constructor() {
    super("vault no longer takes writes");
    this.name = "SegmentsWriteRefused";
  }
}

/** The alarm's segments write gave way: the row left pending while it ran (detached, or written by another path). */
class SegmentsWriteSuperseded extends Error {}

export class VaultDO extends DurableObject {
  private shim: DatabaseShim;
  /**
   * The vault's engine over this object's SQLite. Built at construction for a vault whose tables exist; for a name
   * never made, only when something first uses it, which no unauthenticated request does (T-576, Mythos 1.6): the
   * engine's boot writes its schema, and an object that has written anything is kept, and billed, for good.
   */
  private _store?: DoSqliteStore;
  private bootError: string | null = null;

  /**
   * True while an `alarm()` invocation is on the stack. `alarm()` itself
   * checks-then-sets this SYNCHRONOUSLY at entry (cloud#171 hardening) — no
   * second invocation on this same DO instance can start work while one is
   * already running, regardless of how it was dispatched (the DO's normal
   * alarm-delivery path, or a test's direct `inst.alarm()` call). This
   * closes the TOCTOU that let two overlapping invocations both read
   * `transcribe_status: "pending"` before either wrote back, double-metering
   * the same audio — including the specific mid-wake case {@link
   * scheduleEmbeddingAlarm} ALSO still guards defensively: `transcribeOne`'s
   * own `patchNoteBody` calls `store.updateNote`, which fires the SAME
   * embedding-on-write hook (constructor) any REST/MCP write does — arming a
   * NEW alarm for "now" WHILE `alarm()` is still running. That arm attempt
   * is redundant even on its own (`drainEmbeddingsOnce()` already runs later
   * in THIS SAME wake and picks up the just-patched note as newly stale, and
   * `rearmFromPending`'s trailing re-arm re-checks both queues' FINAL state
   * regardless) — skipping it costs nothing. Real Cloudflare DOs already
   * serialize alarm delivery, so neither guard fires in production today;
   * both are defensive hardening against a future workerd concurrency
   * change, and the entry-level one is what actually de-flakes cloud#171
   * under vitest-pool-workers' concurrency model (see `alarm()`'s doc).
   */
  private alarmRunning = false;
  /** T-668 3.1: one outbox drain at a time (push-outbox.ts drainOutbox), whether a write or the alarm started it. */
  private pushDraining = false;
  /** Test seam: what the outbox drain hands events to instead of the PUSH binding. */
  testPushSender?: PushSender | null;

  /**
   * The import lock (T-318): set while an import or snapshot restore replays
   * into this vault. The replay yields every few hundred notes so its writes
   * commit in chunks ({@link importCheckpoint}), and each yield lets other
   * events in. While it is set, every request except the import-status probe
   * gets 503 `import_in_progress`, `alarm()` holds the embedding and
   * transcription work, and WebSocket messages close the socket. Nothing can
   * read a half-imported vault, write into it, wipe it again or destroy it
   * mid-replay. In memory only: a reset clears it, and the vault's import
   * state record then reads "interrupted".
   */
  private importRun: ImportStateRecord["kind"] | null = null;
  protected env: Env;

  // In-memory caches of DO-storage state (a warm DO keeps these across
  // requests; loaded lazily on first fetch).
  private config: VaultConfigState | null = null;
  /** App keys revoked here and their last use (app-keys.ts; T-414). */
  private appKeys: AppKeyLedger;
  /** Whether the pending first-request bookkeeping has been looked at in this warm instance (seedIfPending). */
  private seedChecked = false;
  private r2Bytes = 0;
  private stateLoaded = false;

  /**
   * True once {@link handleDestroy} has wiped this instance's storage.
   * `fetch()` checks this BEFORE `ensureState()` — see that call site's
   * comment for why the ordering matters (it's what stops a later request on
   * this same warm instance from re-arming alarms or re-persisting config
   * into a DO whose storage was just deleted). Not itself persisted: it only
   * needs to hold for the rest of THIS warm instance's life — a later cold wake
   * (post-eviction) boots a fresh instance with `destroyed = false`, an
   * `idFromName`-addressed empty-schema DO like any never-created name. What
   * persists is the erase mark (app-keys.ts `DESTROYED_AT_KEY`, T-592 S3-F1):
   * every token issued before the erase is refused on that cold instance, so
   * it can't materialize the vault again, and the name stays free for a new
   * owner's tokens.
   *
   * Also checked, explicitly, at the top of every OTHER entry point that can
   * fire on a warm instance: `webSocketMessage`, `webSocketClose`,
   * `webSocketError`, `alarm()`. Today those four are safe without the guard
   * too — `ensureStateForWake`'s warm fast-path never re-arms, and a non-warm
   * instance reads null config from wiped storage — but that's EMERGENT
   * safety, riding on other code's current shape. It would silently break if
   * `ensureStateForWake` ever called `ensureState` unconditionally, or if the
   * embedding provider got cached in a way that survives `deleteAll`, and no
   * test would catch it. The guard makes the invariant durable instead of
   * incidental, on the exact primitive the account-delete cascade extends.
   */
  private destroyed = false;

  // Monthly voice-minutes meter (loaded lazily with the rest of DO state).
  // `transcribeMinutes` is the running float of minutes used in
  // `transcribeMonth` (UTC "YYYY-MM"); a month rollover resets it lazily.
  private transcribeMinutes = 0;
  private transcribeMonth = "";

  /**
   * TEST-ONLY provider override. The vitest suites inject a stub here (via
   * `runInDurableObject`) so the alarm pipeline runs without a live Workers AI
   * binding; production leaves it undefined and {@link transcriptionProvider}
   * builds a `WorkersAiProvider` over `env.AI`. Never set on a deployed path.
   */
  private testProvider?: TranscriptionProvider;

  /**
   * TEST-ONLY cleanup generator override. The vitest suites inject a stub text
   * generator here so the transcript-cleanup pass runs deterministically
   * without a live Workers AI text model; production/staging use `env.AI`.
   * Never set on a deployed path.
   */
  private testCleanupGen?: TextGeneratorLike;

  /**
   * TEST-ONLY embedding provider override (semantic search MVP, C2). Set via
   * `__setTestEmbeddingProvider` (vitest, `runInDurableObject`); picked up by
   * `LazyEmbeddingProvider`'s `resolve()` on next use. Production leaves it
   * undefined and resolution falls to {@link realEmbeddingProvider}.
   */
  private testEmbeddingProvider?: EmbeddingProvider;

  /** Memoized real `WorkersAiEmbeddingProvider` over `env.AI` — built once,
   *  on first resolution, mirroring `transcriptionProvider()`'s lazy-build. */
  private realEmbeddingProvider?: EmbeddingProvider;

  /**
   * Cached in-memory mirror of {@link EMBEDDING_BACKFILL_DONE_KEY} — TRUE
   * only when the persisted flag is `done: true` for the CURRENTLY resolved
   * provider's model (see the key's doc for why the model must match).
   * `undefined` = not yet loaded from DO storage this wake. See
   * `maybeArmEmbeddingBackfill`'s doc for the full arm/drain/persist cycle.
   */
  private embeddingBackfillDone: boolean | undefined = undefined;

  // Live-query fan-out for THIS vault, bound to the store's own post-commit hook
  // registry — the single-writer property (design §3): every mutation and every
  // open stream for the vault co-locate in this object, so there is no
  // cross-process dispatch. `resolveVault` is a constant (one DO === one vault).
  private _subManager?: SubscriptionManager;

  // Live-query WebSocket binding (hibernatable; WS-hibernation migration).
  // `subsRehydrated` guards the once-per-warm-DO rebuild of in-memory subs from
  // the sockets' serialized attachments; `wsSubs` maps each READY socket to its
  // manager handle for O(1) teardown on close/sweep. Both reset via field
  // initializers on EVERY constructor — i.e. every eviction/cold-wake — which is
  // exactly when rehydration must re-run. See docs/live-query-ws.md.
  private subsRehydrated = false;
  private wsSubs = new Map<WebSocket, SubscriptionHandle>();

  /**
   * Attachment tickets (Wave 1 DO mirror) — the DO-storage-backed
   * `AttachmentTicketProvider` (attachment-tickets.ts). Constructed
   * unconditionally, same as bun's `getSharedAttachmentTicketProvider()`
   * ("bun always wires the in-process provider") — so `request-attachment-
   * upload` / `-download` are always present in this door's `tools/list`
   * (core's `generateMcpTools` omits them only when NO provider is passed).
   */
  private readonly attachmentTickets: DoAttachmentTicketProvider;
  /** Released files snapshots may still need (T-700 F2, file-release.ts). */
  private readonly pendingFiles: PendingFileRelease;
  /** Serialises `.transcript.json` writes (T-701 W5, writeTranscriptSegmentsAttachment). */
  private segmentsWrites: Promise<unknown> = Promise.resolve();
  /** The tail of the file-release queue: each release runs in order, and a request's answer waits for its own. */
  private fileReleases: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.env = env;
    setRestDocs(() => cloudDocs(this.env));
    this.attachmentTickets = new DoAttachmentTicketProvider(ctx.storage);
    this.appKeys = new AppKeyLedger(ctx.storage);
    this.pendingFiles = new PendingFileRelease(ctx.storage.sql);
    const version = versionLabel(env.CF_VERSION_METADATA);
    this.health = new HealthSink(ctx.storage, version);
    this.names = new NameCounts(ctx.storage, version);
    this.logFields = { version, vaultId: ctx.id.toString() };
    // The shim carries `ctx.storage` (not just `.sql`) so its `transactionSync`
    // can delegate to the real DO transaction primitive — the free
    // `transaction(db, fn)` path (incl. boot migrations) prefers it (vault#523).
    this.shim = new DatabaseShim(ctx.storage.sql, ctx.storage);
    // A vault that exists boots its engine now (a boot failure answers every request 500, below); a name never made
    // waits, so a stranger's request writes nothing here (T-576).
    if (this.sqlHoldsVault()) this.bootStore();

    // Client-driven WS liveness: the runtime answers a literal `ping` with
    // `pong` WITHOUT waking the DO — THIS is what keeps an idle-but-open live
    // socket at ~$0 (it replaces both the 25s SSE keepalive and the 15-min SSE
    // lifetime cap; no server-side keepalive timer, which would pin the DO
    // awake). Best-effort: a runtime lacking the API must not fail DO boot.
    try {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    } catch (e) {
      console.warn("[ws] setWebSocketAutoResponse unavailable:", errText(e));
    }
  }

  /** Whether this object's SQLite already holds the vault's tables (it was made, or at least used, before). The
   *  runtime's own tables don't count: `_cf_*` (key-value storage), `sqlite_*`, and `__*` (local dev's miniflare
   *  records each object's name in `__miniflare_do_name`). */
  private sqlHoldsVault(): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 4) <> '_cf_' AND substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 2) <> '__' LIMIT 1")
        .toArray().length > 0
    );
  }

  /** Build the engine (it writes its schema), or leave the boot failure for every request to answer with. */
  private bootStore(): void {
    try {
      this.buildStore();
    } catch (e) {
      this._store = undefined;
      this.bootError = errText(e);
      this.noteBootError(e);
    }
  }

  private buildStore(): void {
    // DoSqliteStore's constructor runs initSchema(db) synchronously (idempotent
    // across DO wakes): SCHEMA v23 + all migrateToVN steps. It also wires the
    // transaction seam to ctx.storage.transactionSync (design §4) so
    // Store.transaction blocks are real DO transactions.
    //
    // embeddingProvider (semantic search MVP, C2): a LazyEmbeddingProvider
    // proxy, injected ONLY when EMBEDDINGS_ENABLED isn't explicitly "false"
    // — mirrors self-host's `buildEmbeddingProvider` returning `undefined`
    // for the off switch, so a disabled vault's `store.embeddingProvider`
    // is `undefined` and `semanticSearch` throws the SAME structured
    // `semantic_unavailable` a not-configured vault throws. The proxy (not
    // a bare `new WorkersAiEmbeddingProvider(env.AI)`) is what lets tests
    // swap the concrete provider post-construction via
    // `__setTestEmbeddingProvider`.
    this._store = new DoSqliteStore(this.shim, this.ctx.storage, {
      ...(embeddingsExplicitlyDisabled(this.env)
        ? {}
        : { embeddingProvider: new LazyEmbeddingProvider(() => this.resolveEmbeddingProvider()) }),
    });
    // T-700 F2: a file no attachment row holds any more is released through one path (file-release.ts).
    this._store.doorReleaseFile = (path, mode, noteId) => this.enqueueFileRelease(path, mode, noteId);
    this._store.noteErased = (noteId) => this.enqueueFileWork("erase", (vaultName) => this.eraseNoteFiles(vaultName, noteId));
    this._store.attachmentFileLinked = (path) => this.fileLinkedAgain(path);
    // T-668 3.1: a notification's outbox entry is written inside the record's own transaction (Gate G1,
    // push-outbox.ts); once the write commits, the drain runs and the alarm is armed for when it comes due.
    const store = this._store;
    store.onNotification = (ev) => {
      const due = enqueueNotification(this.ctx.storage as never, ev);
      afterCommit(store.db as never, () => this.notificationQueued(due));
    };
    this._subManager = new SubscriptionManager(this._store.hooks, { resolveVault: () => this.config?.name ?? "" });
    // Embedding-on-write arm (semantic search MVP, C2): any note create/
    // update arms the embedding alarm — cheap (just maybe-setAlarm, see
    // scheduleEmbeddingAlarm), so it costs nothing extra on the hot write
    // path. The ACTUAL provider call is deferred to the alarm (mirrors
    // cloud's own transcription pattern — the write path never blocks on a
    // Workers AI round-trip), which then re-scans via
    // getNotesPendingEmbedding and embeds whatever chunks are genuinely
    // stale (a no-op edit costs zero provider calls — core's staleness
    // gate, unchanged here). Resetting `embeddingBackfillDone` to false
    // in-memory closes the gap if the arm call itself is ever lost (a
    // scheduling hiccup — the same best-effort posture
    // scheduleTranscriptionAlarm documents): the NEXT request's
    // maybeArmEmbeddingBackfill will retry.
    this._store.hooks.onNote({
      name: "embedding-alarm-arm",
      event: ["created", "updated"],
      handler: async () => {
        this.embeddingBackfillDone = false;
        try {
          await this.scheduleEmbeddingAlarm();
        } catch (e) {
          console.warn("[embed-hook]", errText(e));
        }
      },
    });
  }

  private get store(): DoSqliteStore {
    if (!this._store && !this.bootError) this.bootStore();
    if (!this._store) throw new Error(`vault unavailable: ${this.bootError ?? "no store"}`);
    return this._store;
  }

  private get subManager(): SubscriptionManager {
    void this.store;
    return this._subManager!;
  }

  private set subManager(m: SubscriptionManager) {
    this._subManager = m;
  }

  private raw() {
    return this.ctx.storage.sql;
  }

  // -------------------------------------------------------------------------
  // Production REST surface
  // -------------------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    // The import lock (T-318) answers here, BEFORE the request is counted as
    // in flight: a refused request must not hold up the import's drain.
    if (this.importRun) {
      const refused = await this.answerDuringImport(request);
      if (refused) {
        await dropUnreadBody(request);
        return refused;
      }
    }
    // door/0.9: /api/records and /api/types run as their /api/notes and /api/tags twins, in record words
    // (the engine's handleRecordsRest, inside the REST dispatch); a direct /api/notes answer says it is leaving.
    const path = new URL(request.url).pathname;
    // 0.9.3 (core http-validators.ts, as a box answers): one record's GET carries an ETag and Last-Modified, and HEAD
    // on it is that GET without the body, on both doors.
    if (ONE_RECORD.test(path)) {
      // HEAD answers with the GET response itself, body and all, and the runtime sends no body for a HEAD. A Response
      // made with an empty body (core headOf) loses its Content-Length on Cloudflare's edge (seen on staging, T-456);
      // a body of known length keeps it.
      if (request.method === "HEAD") {
        const get = await this.fetch(new Request(request.url, { method: "GET", headers: request.headers }));
        const bytes = await get.arrayBuffer();
        const h = new Headers(get.headers);
        h.set("content-length", String(bytes.byteLength));
        return new Response(bytes, { status: get.status, statusText: get.statusText, headers: h });
      }
      if (request.method === "GET") return withValidators(await this.fetchOne(request, path));
    }
    return this.fetchOne(request, path);
  }

  private async fetchOne(request: Request, path: string): Promise<Response> {
    try {
      return withNotesDeprecation(path, await this.counted(() => this.countedFetch(request)));
    } finally {
      // Also when the handler threw: the 500 the router then answers must not be followed by the pipe failing.
      await dropUnreadBody(request);
    }
  }

  /**
   * {@link handleFetch}, with its outcome added to the vault's health
   * counters (T-411, health.ts): the route group and the status class, or the
   * exception's class name when the handler threw (rethrown unchanged). Not
   * counted: the staging hooks and the health read itself (routeOf → null), a
   * vault that is (or became) destroyed — its storage must stay empty — and a
   * request that never loaded the vault (ensureState did not run).
   */
  private async countedFetch(request: Request): Promise<Response> {
    const queueTail = this.fileReleases;
    let res: Response;
    try {
      res = await this.handleFetch(request);
      // A delete's files are released before its answer goes out, so the storage meter the caller reads next is
      // low. A request that queued no file work doesn't wait.
      if (this.fileReleases !== queueTail) await this.fileReleases;
    } catch (err) {
      if (this.fileReleases !== queueTail) await this.fileReleases;
      const route = this.healthRoute(request);
      if (route && this.stateLoaded && !this.destroyed) await this.health.record(`http:${route}`, `exception:${errorClass(err)}`);
      throw err;
    }
    const route = this.healthRoute(request);
    if (route && this.stateLoaded && !this.destroyed) await this.health.record(`http:${route}`, await responseOutcome(res));
    return res;
  }

  private healthRoute(request: Request): string | null {
    const m = /^\/vault\/[^/]+(\/.*)?$/.exec(new URL(request.url).pathname);
    if (!m) return null;
    const rest = m[1] ?? "";
    if (rest === "/api/internal/destroy") return null;
    return routeOf(rest, isWebSocketUpgrade(request));
  }

  /**
   * RPC from the edge router (index.ts) when a call into this object threw a
   * platform failure the object's own code never saw: the CPU or memory limit,
   * a reset for a code update, an overload (health.ts routerFailureKind).
   * RPC, not a route: no request from the internet can reach it.
   */
  async recordRouterFailure(kind: string): Promise<void> {
    // Usually a FRESH instance (the failing one was reset), so stateLoaded
    // says nothing: count only for a vault that exists — a destroyed vault's
    // storage was wiped, a never-created name has none — and must stay empty.
    if (this.destroyed || !(await this.vaultExists())) return;
    await this.health.record("do", kind);
  }

  /**
   * The engine refused to boot this instance (e.g. NewerSchemaError after a
   * rollback past a schema bump): every request will answer 500, so leave the
   * cause once per instance — one `event=do_boot_error` line and a
   * `do:boot|exception:<class>` count (server class in the health report).
   * Counted only for a vault that exists, like a router failure. The count
   * goes to DO key-value storage, outside the engine's tables, so it lands
   * while the vault is down, and GET /api/internal/health (the on-demand
   * collect) still reads it (see handleFetch). The nightly rollup's config GET
   * still 500s, which it records as `collect|fail`. The nightly copy and the
   * on-demand collect read only yesterday and today, so a `do:boot` count
   * older than that never reaches D1; while the vault is down, collect it on
   * demand.
   */
  private noteBootError(e: unknown): void {
    logServerError("do_boot_error", e, this.logFields);
    // Before the first request is served; a throw here would reset the object, so none escapes.
    void this.ctx.blockConcurrencyWhile(async () => {
      try {
        if (await this.vaultExists()) await this.health.record("do:boot", `exception:${errorClass(e)}`);
      } catch (err) {
        console.warn(`event=health_record_failed error=${errorClass(err)}`);
      }
    });
  }

  /** The vault has been materialized and not destroyed: its config is stored. */
  private async vaultExists(): Promise<boolean> {
    if (this.stateLoaded && this.config) return true;
    return (await this.ctx.storage.get("config")) !== undefined;
  }

  /** The vault's health counter sink (T-411); see health.ts. */
  private readonly health: HealthSink;
  /** Old and new names in use, per client (health.ts NameCounts, T-456). */
  private readonly names: NameCounts;

  /** Count one name's use by this request's client, unless the vault is gone (its storage must stay empty). */
  // A call through the account door is counted twice, on purpose: there under `name:account <tool>` and the caller's
  // client class (identity health counters), here under `name:mcp …`/`name:rest …` and this hop's client. The client
  // id alone can't tell a hop from a direct call (POST /account/vaults/:name/token mints the same id), so neither is
  // dropped; read the two sinks apart.
  private async countNameUse(name: string, kind: "old" | "new", request: Request, auth: { via: string | null; clientId?: string | null; writer?: { key: { kind?: string | null } } | null }): Promise<void> {
    if (!this.stateLoaded || this.destroyed) return;
    await this.names.count(name, kind, clientOf(request, auth.via, auth.clientId, auth.writer?.key.kind));
  }

  /** What every server-side error line names (error-log.ts): the worker version and the DO's id, never the vault's name. */
  private readonly logFields: { version: string; vaultId: string };

  /**
   * STAGING/DEV-ONLY planted failure (T-411 report proof): the next N
   * requests to this vault answer 500 (see /__test/fail-next). In memory only.
   */
  private plantedFailures = 0;

  /**
   * While an import or restore replays (T-318; see `importRun`): the
   * import-status probe is answered from memory and DO storage, without
   * touching the half-imported store; every other request gets 503
   * `import_in_progress`. Routes that carry no bearer (the WebSocket upgrade,
   * whose auth is its first message; ticket spends) get the 503 as is; the
   * rest authenticate first, so a stranger still sees 401. Returns null when
   * the import ended meanwhile (the request then runs normally).
   */
  private async answerDuringImport(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const m = /^\/vault\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!m) return null;
    const vaultName = decodeURIComponent(m[1]!);
    const rest = m[2] ?? "";
    if (rest === "/api/internal/import-status") {
      const auth = await this.authenticate(request, vaultName);
      if ("error" in auth) return auth.error;
      const forbidden = this.internalForbidden(auth, vaultName);
      if (forbidden) return forbidden;
      return this.handleImportStatus(request);
    }
    // A published record's page reads as it does for a vault that doesn't exist while an import runs (a 401 or 503
    // would tell a stranger the vault exists).
    if (VIEW_PATH.test(rest)) {
      await request.body?.cancel().catch(() => {});
      return request.method !== "GET" && request.method !== "HEAD" ? viewMethodNotAllowed() : viewNotFound();
    }
    const bearerless = rest.startsWith("/tickets/") || (rest === "/api/subscribe" && isWebSocketUpgrade(request));
    if (!bearerless) {
      const auth = await this.authenticate(request, vaultName);
      if ("error" in auth) {
        await request.body?.cancel().catch(() => {});
        return auth.error;
      }
    }
    if (!this.importRun) return null;
    await request.body?.cancel().catch(() => {});
    return importInProgressResponse();
  }

  /**
   * Count an event handler as in flight while it runs (T-318). The import
   * lock refuses NEW requests; an import also waits for these, and for a
   * running alarm, before its replay starts (see {@link underImportLock}), so
   * nothing that began before the lock resumes mid-replay.
   */
  private async counted<T>(fn: () => Promise<T>): Promise<T> {
    this.inflight++;
    try {
      return await fn();
    } finally {
      this.inflight--;
    }
  }

  /** Event handlers (fetch, WebSocket) currently running in this instance. */
  private inflight = 0;

  /** Cache of {@link EMBED_STALLS_KEY}; undefined until first read in this instance. */
  private embedStalls: number | undefined;

  /**
   * Bumped each time an import or restore takes the lock (T-318). Background
   * work that awaits a model captures it first; see {@link alarmMustYield}.
   */
  private importGeneration = 0;

  /**
   * True when an import is running, or has run, since background work
   * captured `generation` (T-318): its model results came from the vault as it
   * was before the import, so it writes nothing more. The work stays pending
   * and the alarm picks it up again after the import.
   */
  private alarmMustYield(generation: number): boolean {
    // A destroy that landed while the work awaited a model (T-318 review 3):
    // nothing more of the vault goes to Workers AI, and nothing is written.
    return this.destroyed || this.importRun !== null || this.importGeneration !== generation;
  }

  private async handleFetch(request: Request): Promise<Response> {
    setRestDocs(() => cloudDocs(this.env));
    if (this.bootError) {
      // The platform's health read still answers: its counters live outside
      // the engine, and they carry this instance's `do:boot` count.
      const hm = /^\/vault\/([^/]+)\/api\/internal\/health$/.exec(new URL(request.url).pathname);
      const vaultName = hm ? safeDecode(hm[1]!) : null;
      if (vaultName !== null) {
        const auth = await authenticateVaultRequest(request, this.env, vaultName);
        if ("error" in auth) return auth.error;
        const forbidden = this.internalForbidden(auth, vaultName);
        if (forbidden) return forbidden;
        return this.handleInternalHealth(request);
      }
      return json({ error: "Internal server error", detail: this.bootError }, 500);
    }

    const url = new URL(request.url);
    const m = /^\/vault\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!m) return json({ error: "Not found" }, 404);
    const vaultName = decodeURIComponent(m[1]!);
    const rest = m[2] ?? "";

    // Vault destroy (cloud#226 PR-1) — dispatched BEFORE ensureState and
    // everything else, deliberately. `handleDestroy` touches only R2 + DO
    // storage + WS sockets (never `this.config`/`this.store`), so it's safe
    // to run this early — and it MUST run this early: ensureState's
    // maybeArmEmbeddingBackfill re-arms the embedding alarm on every wake
    // unless the backfill is already known-done, which would re-fire the
    // very alarm `handleDestroy` just cleared. Running the destroy route
    // (idempotent retries included) ahead of ensureState is what keeps a
    // warm-but-destroyed instance from resurrecting any state. Auth here is
    // the SAME gate every other /internal/* route uses
    // (authenticateVaultRequest + internalForbidden) — neither depends on DO
    // state, so hoisting them ahead of ensureState changes nothing about what
    // they enforce.
    // Bare create (T-414) — POST /api/internal/bare, dispatched BEFORE ensureState for the reason destroy is:
    // the first authenticated request marks the vault set up (it seeded the welcome notes until T-476), so the
    // marker has to land first. Identity sends it as a new vault's first request; on a vault that already materialized it
    // answers 409 and changes nothing (a seeded vault is never emptied by this). Same first-party gate.
    if (rest === "/api/internal/bare") {
      const bareAuth = await authenticateVaultRequest(request, this.env, vaultName);
      if ("error" in bareAuth) return bareAuth.error;
      const bareForbidden = this.internalForbidden(bareAuth, vaultName);
      if (bareForbidden) return bareForbidden;
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      // A destroyed instance (e.g. a failed bare create's undo, then a quick retry) stays gone, as everywhere else.
      if (this.destroyed) return json({ error: "Gone", error_type: "vault_destroyed" }, 410);
      // After a cold wake `destroyed` is false and only the erase mark is left (T-668 P0-2): a token from before the
      // erase must not plant the bare marker, which would make a later erase retry 401 (the name no longer holds only
      // the mark). The next owner's token, minted after the erase, passes.
      if (await this.appKeys.predatesErase(bareAuth)) {
        return json({ error: "Unauthorized", message: "this token's account no longer owns this vault" }, 401);
      }
      // Bare is allowed while nothing has been seeded: a vault never woken, or one only woken (seed pending,
      // e.g. by a stranger's request). A vault that was seeded, or written to, is refused and left as it is.
      const hasConfig = (await this.ctx.storage.get("config")) !== undefined;
      const pending = (await this.ctx.storage.get<boolean>(SEED_PENDING_KEY)) === true;
      const seeded = (await this.ctx.storage.get<boolean>(WELCOME_SEEDED_KEY)) === true;
      // Idempotent: a repeat call (identity retrying after a lost response) on a vault that is bare and still
      // unmaterialized answers as the first did.
      if (seeded && !hasConfig) return json({ bare: true });
      if (seeded || (hasConfig && !pending)) {
        return json({ error: "Conflict", error_type: "already_materialized", message: "this vault already exists; bare applies only at create" }, 409);
      }
      await this.ctx.storage.put(WELCOME_SEEDED_KEY, true);
      await this.ctx.storage.delete(SEED_PENDING_KEY);
      this.seedChecked = true;
      return json({ bare: true });
    }
    // Handover (T-446) — POST /api/internal/handover-cut, dispatched here, ahead of the tenant door's bar check:
    // the push for a vault handed BACK is minted for its returning owner, whom the earlier handover barred. Same
    // first-party gate as every /internal/* route.
    // A person on this vault (T-476): POST /api/internal/member-cut {subject, barred, at}, the same first-party gate,
    // minted for the vault's owner (never barred by it: identity refuses to name the owner).
    if (rest === "/api/internal/member-cut") {
      const memberAuth = await authenticateVaultRequest(request, this.env, vaultName);
      if ("error" in memberAuth) return memberAuth.error;
      const memberForbidden = this.internalForbidden(memberAuth, vaultName);
      if (memberForbidden) return memberForbidden;
      if (this.destroyed) return json({ error: "Gone", error_type: "vault_destroyed" }, 410);
      // Cold wake after erase (T-668 P0-2): a token from before the erase must not write `owner_cuts`, which would
      // break an erase retry and could bar the next owner of the name. Only the erase check: the cut is minted for the
      // current owner, who may still be marked barred while a hand-back's own cut is in flight.
      if (await this.appKeys.predatesErase(memberAuth)) {
        return json({ error: "Unauthorized", message: "this token's account no longer owns this vault" }, 401);
      }
      return this.handleMemberCut(request, memberAuth.actor);
    }
    if (rest === "/api/internal/handover-cut") {
      const cutAuth = await authenticateVaultRequest(request, this.env, vaultName);
      if ("error" in cutAuth) return cutAuth.error;
      const cutForbidden = this.internalForbidden(cutAuth, vaultName);
      if (cutForbidden) return cutForbidden;
      if (this.destroyed) return json({ error: "Gone", error_type: "vault_destroyed" }, 410);
      // Cold wake after erase (T-668 P0-2): the erase check only (not `refuses`: a hand-back is minted for the
      // returning owner, whom `owner_cuts` still bars), so a token from before the erase can't write `owner_cuts`.
      if (await this.appKeys.predatesErase(cutAuth)) {
        return json({ error: "Unauthorized", message: "this token's account no longer owns this vault" }, 401);
      }
      return this.handleHandoverCut(request);
    }
    if (rest === "/api/internal/destroy") {
      const destroyAuth = await authenticateVaultRequest(request, this.env, vaultName);
      if ("error" in destroyAuth) return destroyAuth.error;
      const destroyForbidden = this.internalForbidden(destroyAuth, vaultName);
      if (destroyForbidden) return destroyForbidden;
      // A delete the previous owner started just before a handover (T-446) must not land after it. A token from
      // before this vault's erase (T-592) may repeat that erase (identity's retry after a lost answer) while the name
      // holds nothing else, but never reach a vault made under the name since.
      const repeatOfErase = (await this.appKeys.predatesErase(destroyAuth)) && !(await this.holdsMoreThanEraseMark());
      if (!repeatOfErase && (await this.appKeys.refuses(destroyAuth))) {
        return json({ error: "Unauthorized", message: "this token's account no longer owns this vault" }, 401);
      }
      return this.handleDestroy(request, vaultName, repeatOfErase);
    }
    // STAGING/DEV-ONLY purge probe (T-318 delete proof) — GET
    // /vault/<name>/__test/purge-check. Dispatched BEFORE ensureState for the
    // same reason destroy is: probing a destroyed vault must not be the thing
    // that re-persists a default config into it. Reports counts only (never
    // content): rows per SQLite table, DO key-value keys, the alarm, and the
    // R2 objects under `vault-<name>/`. 404 everywhere off the dev allowlist
    // (production included — pinned by smoke-prod). No auth: same posture as
    // the other staging hooks; it exposes numbers, not notes.
    if (rest === "/__test/purge-check") {
      const envName = this.env.ENVIRONMENT;
      if (envName !== "staging" && envName !== "development" && envName !== "test") {
        return json({ error: "Not found" }, 404);
      }
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return json(await this.purgeCheck(vaultName));
    }

    // STAGING/DEV-ONLY planted failure (T-411): POST /vault/<name>/__test/
    // fail-next?n=N makes this vault's next N requests answer 500, so a
    // staging run can prove the health report catches a real failure on one
    // vault and stays quiet on the others. 404 off the dev allowlist
    // (production included — pinned by smoke-prod).
    if (rest === "/__test/fail-next") {
      const envName = this.env.ENVIRONMENT;
      if (envName !== "staging" && envName !== "development" && envName !== "test") {
        return json({ error: "Not found" }, 404);
      }
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      const n = Number(url.searchParams.get("n") ?? "1");
      if (!Number.isInteger(n) || n < 0 || n > 50) return json({ error: "n must be 0..50" }, 400);
      this.plantedFailures = n;
      return json({ armed: n });
    }

    // A published record's page (T-476, view.ts) answers anyone, so it must not tell a stranger which vaults exist,
    // nor make one: another method is 405 for every vault alike, and a vault that was never made, or is gone, answers
    // the same 404 a private record does, before ensureState would materialize it.
    if (VIEW_PATH.test(rest)) {
      const refused = request.method !== "GET" && request.method !== "HEAD" ? viewMethodNotAllowed()
        : this.destroyed || !(await this.vaultExists()) ? viewNotFound() : null;
      if (refused) {
        await request.body?.cancel().catch(() => {});
        return refused;
      }
    }

    // Every OTHER route on an already-destroyed warm instance: 410, no
    // writes, no ensureState (the same resurrection concern as above).
    if (this.destroyed) {
      return json({ error: "Gone", error_type: "vault_destroyed" }, 410);
    }

    const res = await this.handleLive(request, url, vaultName, rest);
    // The destroyed check above runs at request START. A request that was
    // still awaiting (a streaming body, a model) when the vault was destroyed
    // may have written DO storage after destroy's wipe: a settings PATCH puts
    // `config` back, which a cold wake would load as this name's config. So a
    // request that saw the flag flip wipes again and answers 410, whatever its
    // route. R2 writers already purge their late objects (refuseLateWrite).
    if (this.destroyed) return this.wipeAfterLateDestroy(vaultName);
    return res;
  }

  /**
   * A request that started on a live vault and finished on a destroyed one
   * (see {@link handleFetch}): clear the alarm and DO storage again, with
   * other events held off, the same steps {@link handleDestroy} ran, and
   * answer the 410 a later request gets.
   */
  private async wipeAfterLateDestroy(vaultName: string): Promise<Response> {
    await this.wipeStorageAgain();
    console.log(`[destroy ${vaultName}] late request: storage wiped again`);
    return json({ error: "Gone", error_type: "vault_destroyed" }, 410);
  }

  /** Clear the alarm and DO storage again, other events held off (the steps {@link handleDestroy} ran), erase mark kept. */
  private async wipeStorageAgain(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const mark = (await this.appKeys.erasedAt()) ?? Date.now();
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      await this.appKeys.markDestroyed(mark);
    });
  }

  /** Whether DO key-value storage holds anything besides the erase mark: a vault was made (or bare-created) here since. */
  private async holdsMoreThanEraseMark(): Promise<boolean> {
    for (const key of (await this.ctx.storage.list({ limit: 2 })).keys()) if (key !== DESTROYED_AT_KEY) return true;
    return false;
  }

  private async handleLive(request: Request, url: URL, vaultName: string, rest: string): Promise<Response> {
    await this.ensureState(vaultName);
    await this.materializeIfAuthenticated(request, vaultName);
    if (this.plantedFailures > 0 && !rest.startsWith("/api/internal/")) {
      this.plantedFailures--;
      await request.body?.cancel().catch(() => {});
      return json({ error: "Internal server error", planted: true }, 500);
    }

    // Live-query WS binding: rebuild in-memory subscriptions from the sockets'
    // serialized attachments (once per warm DO), THEN sweep expired/revoked/
    // timed-out sockets — BEFORE any write's post-commit hook can dispatch to
    // them. Single-DO-per-vault makes write → wake → rehydrate(awaited) →
    // apply-write → hook → dispatch clean by construction. Both are cheap no-ops
    // when the vault has no live WebSocket. See docs/live-query-ws.md.
    await this.ensureSubscriptionsRehydrated();
    await this.sweepWsSockets();

    // STAGING-ONLY test hook — POST /vault/<name>/__test/transcribe-run drives
    // the transcription drain synchronously (the DO alarm auto-fires in seconds
    // in production, but the live smoke wants a deterministic tick — mirrors the
    // identity worker's __test/* triggers). 404 in production AND test/vitest
    // (`ENVIRONMENT !== "staging"`), pinned by smoke-prod. No auth: it only
    // fires the already-armed pipeline, exposes no data, and only exists on
    // staging (the echo-header posture).
    if (rest === "/__test/transcribe-run") {
      // (a vault never made has nothing to drain, and must stay unbuilt: T-576)
      if (this.env.ENVIRONMENT !== "staging" || !this.stateLoaded) return json({ error: "Not found" }, 404);
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      return this.handleTranscribeRun(vaultName);
    }

    // STAGING-ONLY test hook — POST /vault/<name>/__test/embed-run drives the
    // embedding drain (C2, semantic search MVP) synchronously. Same rationale
    // as /__test/transcribe-run just above: the DO alarm auto-fires in
    // seconds in production, but the live smoke wants a deterministic tick
    // against the LIVE Workers AI bge-m3 model, which vitest-workerd cannot
    // exercise (no real inference under the pool). 404 in production AND
    // test/vitest (`ENVIRONMENT !== "staging"`), pinned by smoke-prod.
    if (rest === "/__test/embed-run") {
      if (this.env.ENVIRONMENT !== "staging" || !this.stateLoaded) return json({ error: "Not found" }, 404);
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      return this.handleEmbedRun();
    }

    // ACCOUNT CLOSED (T-318): the owner asked to delete their account. Every
    // tenant door — tickets, MCP, the landing, REST, SSE, the WS socket —
    // refuses from here on, whatever credential it carries. This is the lever
    // that makes a stateless 15-minute vault token stop working at REQUEST
    // time rather than at expiry. `/api/internal/*` stays reachable (its own
    // first-party/operator gate still applies) so the purge sweep can destroy
    // and an undo can re-open.
    //
    // The check runs AFTER each door authenticates, never before: a caller
    // with no valid credential for this vault must get exactly the answer an
    // open (or never-created) vault gives, or the 401 `account_closed` body
    // tells anyone who knows the vault name that its owner asked to delete
    // their account. Only a caller that proves it holds this vault's
    // credential learns the account is closed.
    // A deleted vault (T-700 F3) is locked the same way, with its own refusal (lockedResponse).
    const closed = this.config?.closed === true || this.config?.deleted === true;

    // Attachment ticket spend (attachment-tickets design, Wave 1 DO mirror) —
    // NO auth beyond the ticket itself; the ticket IS the credential
    // (single-use, short TTL, scoped to exactly one upload slot or one
    // attachment's bytes). Dispatched BEFORE `authenticateVaultRequest`
    // below, deliberately — mirrors bun's `routing.ts` placement exactly: a
    // bearer-less runtime (a bare `curl`) must be able to spend a ticket
    // without ever holding this vault's own token. See
    // `request-attachment-upload`/`-download` (core/src/mcp.ts) for where
    // tickets are minted.
    // A published record, for anyone with its link (view.ts). A credential that reads the whole vault also sees an
    // unpublished one, as on the box; no credential, a bad one, or a narrowed one reads as a stranger.
    const viewMatch = VIEW_PATH.exec(rest);
    if (viewMatch) {
      if (closed) return viewNotFound();
      let idOrPath: string;
      try {
        idOrPath = decodeURIComponent(viewMatch[1]!);
      } catch {
        return viewNotFound();
      }
      let wholeVault = false;
      let viewVisible: ((note: import("@openparachute/core/src/types.js").Note) => boolean) | undefined;
      if (request.headers.has("Authorization") || extractApiKey(request) !== null) {
        const vauth = await this.authenticate(request, vaultName);
        if (!("error" in vauth) && vauth.scoped_tags === null && hasScopeForVault(vauth.scopes, vaultName, "read")) {
          wholeVault = true;
          if (vauth.skills_pin) {
            const pin = vauth.skills_pin;
            viewVisible = (n) => noteVisibleWithSkillsPin(this.store.db as never, n, null, null, pin);
          }
        }
      }
      return handleView(this.store, idOrPath, wholeVault, viewVisible);
    }

    const ticketMatch = rest.match(/^\/tickets\/([^/]+)$/);
    if (ticketMatch) {
      // Closed: every ticket gets the uniform not-found answer an unknown,
      // spent or expired ticket gets (so a guessed id learns nothing), and a
      // real one is refused WITHOUT being consumed (an undo inside its TTL
      // leaves it spendable). A vault never made holds no ticket: the same
      // answer, with nothing built or written (T-576).
      if (closed || !this.stateLoaded) {
        await request.body?.cancel().catch(() => {});
        return ticketNotFound();
      }
      const ticketId = decodeURIComponent(ticketMatch[1]!);
      return handleTicketSpend(request, ticketId, {
        vaultName,
        store: this.store,
        provider: this.attachmentTickets,
        attachments: this.env.ATTACHMENTS,
        mintGate: (declaredBytes) => this.attachmentMintGate(declaredBytes),
        meterAdd: (bytes) => this.meterAdd(bytes),
        refuseLateWrite: (key) => this.refuseLateWrite(vaultName, key),
        scheduleTranscription: () => this.scheduleTranscriptionAlarm(),
        transcriptionAvailable: () => this.transcriptionProvider().available(),
        autoTranscribePolicy: () => this.autoTranscribePolicy(),
        onTranscriptionUnavailable: (att) => this.handleTranscriptionUnavailable(vaultName, att),
        markWritten: () => this.markWritten(),
        // The grant id is the key's own name (identity files it so): in force for that key, here, now.
        grantInForce: (grant) => grantInForce(this.store, grant, grant) !== null,
        markStagedUploaded: (id, uploaded) => this.attachmentTickets.markStagedUploaded(id, uploaded),
      });
    }

    // MCP endpoint — /vault/<name>/mcp[/*] (the "connect your AI" moment). Auth
    // like REST (Bearer → X-API-Key; never ?key=, T-576); a 401 carries the RFC 9728
    // WWW-Authenticate challenge so a bare 401 walks the client to discovery
    // (design §3.1). Dispatched before the `/api/` gate — MCP is a sibling of it.
    if (rest === "/mcp" || rest.startsWith("/mcp/")) {
      const mauth = await this.authenticate(request, vaultName);
      if ("error" in mauth) {
        const headers = new Headers(mauth.error.headers);
        // The challenge walks a client with no usable token to sign-in; a 403 (a token for this vault that grants
        // nothing here, or another vault's pin) is not fixed by signing in again the same way.
        if (mauth.error.status === 401) headers.set("WWW-Authenticate", mcpWwwAuthenticate(request, vaultName));
        return new Response(mauth.error.body, { status: mauth.error.status, headers });
      }
      if (closed) return accountClosed(request, this.config, mauth);
      // The write stamp on MCP rides each write tool's `on_behalf_of` (rest/write-stamp.ts applyOnBehalf); the REST
      // header is never read here, so it is refused rather than dropped.
      const headerRefused = mcpHeaderRefusal(request);
      if (headerRefused) return headerRefused;
      // Any POST counts, a read too: a connected AI is the vault in use.
      if (request.method === "POST") await this.markWritten();
      // The write gate: MCP is the flagship write door, so the paywall (frozen
      // → 402) + the two-meter notes cap MUST bite on MCP write verbs exactly as
      // on REST. handleMcp applies it per-tool (write-class only; read + DELETE
      // verbs pass, mirroring the REST exemptions) — POST-JSON-RPC can't gate at
      // the HTTP layer without wrongly blocking reads.
      return handleMcp(
        request,
        this.store,
        vaultName,
        mauth,
        this.config!.description,
        () => this.capBlockIfFull(),
        {
          // vault-info's server-layer override needs a db handle (for core's
          // buildVaultProjection) + a way to persist a description update into
          // the DO config store (same seam as PUT /api/internal/config).
          db: this.store.db,
          // `string | null` — null CLEARS the description (cloud#87 widened the
          // seam's declared type to the one it always accepted; `config.description`
          // has been `string | null` all along).
          updateDescription: (description: string | null) => {
            this.config!.description = description;
            return this.ctx.storage.put("config", this.config);
          },
          hybridAuto: () => this.config?.search?.auto_hybrid,
          // T-476: links into the person's app stand on the origin that serves it (APP_ORIGIN: my.parachute.computer;
          // on staging the identity worker's own). A door that serves no web app (a personal one) sets none: no links.
          appOrigin: this.env.APP_ORIGIN ?? null,
        },
        {
          provider: this.attachmentTickets,
          mintGate: (declaredBytes) => this.attachmentMintGate(declaredBytes),
          bytes: r2AttachmentBytes(this.env.ATTACHMENTS, vaultName),
          // add-attachment (T-476, next #444): the same writer, gate, meter and late-write check as a spent upload ticket.
          storeUpload: (ticket, bytes) =>
            storeTicketUpload(ticket, bytes, {
              vaultName,
              store: this.store,
              attachments: this.env.ATTACHMENTS,
              mintGate: (declaredBytes) => this.attachmentMintGate(declaredBytes),
              meterAdd: (n) => this.meterAdd(n),
              refuseLateWrite: (key) => this.refuseLateWrite(vaultName, key),
              scheduleTranscription: () => this.scheduleTranscriptionAlarm(),
              transcriptionAvailable: () => this.transcriptionProvider().available(),
              autoTranscribePolicy: () => this.autoTranscribePolicy(),
              onTranscriptionUnavailable: (att) => this.handleTranscriptionUnavailable(vaultName, att),
              grantInForce: (grant) => grantInForce(this.store, grant, mauth.grant === grant ? (mauth.keyName ?? grant) : grant) !== null,
            }),
        },
        (subject, outcome) => this.health.record(subject, outcome),
        (tool, err) => logServerError("mcp_tool_error", err, { ...this.logFields, tool }),
        (name, kind) => void this.countNameUse(name, kind, request, mauth),
        cloudDocs(this.env),
      );
    }

    // Bare landing — GET /vault/<name>. Read-scoped. `cap_bytes` is the
    // RESOLVED effective storage cap (per-DO plan override, else the env
    // default) — a cloud-runtime ADDITIVE extension over the bun vault's
    // landing shape (self-hosted vaults have no tenant cap): the tenant's own
    // quota is not a secret from them, and the smoke/console read it here.
    if (rest === "" || rest === "/") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      const auth = await this.authenticate(request, vaultName);
      if ("error" in auth) return auth.error;
      if (closed) return accountClosed(request, this.config, auth);
      const caps = this.capsCapability();
      return json({
        name: this.config!.name,
        description: typeof this.config!.description === "string" ? currentStarterDescription(this.config!.description) : null,
        createdAt: this.config!.createdAt,
        // Legacy back-compat: the SUMMED effective cap (notes + attachment).
        cap_bytes: this.capBytes(),
        // Two-meter split (ADDITIVE, 2026-07-05) — Notes gates the attachment
        // button on `attachments_enabled`. Present only for two-meter vaults; a
        // legacy/un-pushed vault omits it (landing shape unchanged).
        ...(caps ? { caps } : {}),
        // The expired floor: writes are frozen (reads/export stay). Additive.
        ...(this.isFrozen() ? { frozen: true } : {}),
        // Voice-transcription capability (cloud#56, T-701 W1) — Notes gates the
        // mic on `enabled`. True ONLY when BOTH the owner's plan permits voice
        // AND a transcription engine is bound/available on this Worker (e.g.
        // `env.AI` for workers-ai). Unbound personal deploys (`VOICE=off`)
        // report `{ enabled: false, state: "off", diarize: false, minutes_remaining: 0 }`
        // even when `OWNER_PLAN` entitles voice. This is the cloud analogue of self-host
        // landing's `transcription` flag, extended with `minutes_remaining`.
        transcription: await this.transcriptionCapability(),
        // Semantic-search capability (C2, EXPERIMENTAL) — same placement +
        // shape as self-host's routes.ts `embeddings` field (capability.ts).
        embeddings: await this.embeddingCapability(),
        // A typed key or skills_pin: counted through visible notes only, as /api/vault does for it.
        stats: auth.scoped_tags || auth.skills_pin ? await this.scopedStats(this.scopeOf(auth)) : await this.store.getVaultStats(),
      });
    }

    if (!rest.startsWith("/api/") && rest !== "/api") {
      return json({ error: "Not found" }, 404);
    }
    const apiPath = rest.slice(4); // "/api/notes" → "/notes"

    // Live-query WebSocket upgrade — GET /api/subscribe with `Upgrade:
    // websocket`. Dispatched BEFORE the request-auth gate: a browser WebSocket
    // carries no Authorization header, so auth is the FIRST socket message
    // (`{"type":"auth","token"}`). Accepting pre-auth is bounded by the per-vault
    // cap + the pending-socket sweep (design fork 2, ratified). Non-upgrade GET
    // /subscribe falls through to the SSE handler below, unchanged.
    if (apiPath === "/subscribe" && isWebSocketUpgrade(request)) {
      return this.handleWsUpgrade(request, vaultName);
    }

    // Health is read-only + cheap; still requires read scope like the bun vault.
    const auth = await this.authenticate(request, vaultName);
    if ("error" in auth) return auth.error;
    if (closed && !apiPath.startsWith("/internal/")) return accountClosed(request, this.config, auth);
    // door/0.9: /api/records and /api/types run as their /api/notes and /api/tags twins, in record words (the
    // engine's handleRecordsRest, as a box runs them). Every gate below runs on the twin, in note words.
    const records = recordsRoute(apiPath);
    if (records) {
      // The write stamp and the scope gate first, as a box runs them before handleRecordsRest: a key without the
      // verb is refused 403 before the engine reads the body (its unknown_parameter 400 comes after, as on a box).
      const stampFirst = restWriteStamp(request, records.twin, auth);
      if ("refusal" in stampFirst) return stampFirst.refusal;
      const gate = await this.restScopeGate(request, records.twin, vaultName, auth, records);
      if ("refusal" in gate) return gate.refusal;
      return handleRecordsRest(request, records, `/vault/${vaultName}/api`, { store: this.store, tagScope: this.scopeOf(auth) }, (twin) =>
        this.restDispatch(twin, records.twin, vaultName, auth, records));
    }
    return this.restDispatch(request, apiPath, vaultName, auth, null);
  }

  /**
   * The REST scope gate (the verb a route needs, and the refusal when the token lacks it). Reads only the method, the
   * path, the query and, for PATCH /vault, the body; no side effects, so the records door also runs it before the
   * engine's record-word handling (fetch), the order a box keeps.
   */
  private async restScopeGate(
    request: Request,
    apiPath: string,
    vaultName: string,
    auth: AuthResult,
    records: RecordsRoute | null,
  ): Promise<{ requiredVerb: VaultVerb; typeWriteOnly: boolean; isReadOnlyPost: boolean; isDeletedList: boolean } | { refusal: Response }> {
    // REST scope gate — mirrors bun's routing.ts: GET/HEAD/OPTIONS → read,
    // other methods → write, EXCEPT the enumerated tag-schema mutations
    // (isTagSchemaMutation: PUT/DELETE /tags/:name, POST /tags/merge, POST
    // /tags/:name/rename, POST /tags/:name/migrate, POST /tags/:name/promote) AND seed-pack application (isPackApply: POST
    // /packs/:name — applySeedPack reaches the SAME upsertTagRecord core call
    // as PUT /tags/:name, so it carries the identical tag-schema-mutation risk
    // and MUST be gated identically; adversarial review of cloud#134 A.1 found
    // this side door), which require `vault:admin` — the vault 0.7.1
    // write/admin re-tier (cloud#134 A.1). Gating on `auth.scopes` via
    // `hasScopeForVault` (never the coarse `auth.permission` summary, which
    // collapses write and admin) is what makes the write/admin distinction
    // real on this door: a `vault:<name>:write` token keeps every genuine
    // write, and can never confer the admin tier it wasn't minted at.
    // A delete that erases history (`?erase_history=`, T-412) is admin like DELETE .../versions: any value but an
    // absent or explicit false is gated here, and the handler refuses one it can't read. Listing deleted notes takes
    // write (T-476, core #135, as core's routing.ts): write may already delete a note and put it back by id, so it may
    // list what it can put back (the app's Changes). A read pass can't put anything back, so it can't list.
    const eraseParam = request.method === "DELETE" && /^\/notes\/[^/]+$/.test(apiPath)
      ? new URL(request.url).searchParams.get("erase_history")
      : null;
    const isHistoryErase = (request.method === "DELETE" && /^\/notes\/[^/]+\/versions$/.test(apiPath)) ||
      (eraseParam !== null && eraseParam !== "false");
    const isHistoryCompact = request.method === "POST" && apiPath === "/history/compact";
    const isDeletedList = request.method === "GET" && apiPath === "/history/deleted";
    // The description is what every connected AI reads as its instructions (MCP initialize), so writing it is
    // curation: unscoped non-member admin only (T-419, audit L3-01; T-573, matching MCP `update-vault` and the bun
    // vault). A PATCH with only `config` (without `config.search`) stays at write: the Notes app connects with
    // vault:read vault:write and sets audio retention there. The gate reads a clone of the body with the same
    // Request.json() the handler uses; a body that doesn't parse isn't a description write (the handler then fails on
    // it, as before).
    let namesDescription = false;
    const isDescriptionWrite = request.method === "PATCH" && apiPath === "/vault" &&
      await request.clone().json().then(
        // The vault's search settings are vault-wide too (config.search, 0.9.3): admin, as on a box.
        (b: unknown) =>
          b !== null && typeof b === "object" && !Array.isArray(b) && ((namesDescription = "description" in b), true) &&
          ("description" in b || ((b as { config?: unknown }).config !== null && typeof (b as { config?: unknown }).config === "object" && "search" in ((b as { config: object }).config))),
        () => false,
      );
    // A member (T-476, T-573): the description is the owner's, and no level a member can hold changes that.
    if (isDescriptionWrite && namesDescription && auth.member === true) {
      return { refusal: json({ error: "Forbidden", error_type: "insufficient_scope", message: VAULT_DESCRIPTION_MEMBER, hint: MEMBER_HINT, granted_scopes: auth.scopes }, 403) };
    }
    // T-476 / T-581 (docs/contracts/write-defines-types.md, "REST"): `/api/types/*` (the record door) takes the rule
    // MCP's manage-types has: an unscoped owner write credential without admin may perform lossless schema evolution
    // (update, rename, merge, migrate, empty delete). The handler judges each change (core type-write.ts).
    // `/api/tags/*` stays admin, as on a box.
    const typeWriteOnly = records?.kind === "types" && isTagSchemaMutation(request.method, apiPath) &&
      !hasScopeForVault(auth.scopes, vaultName, "admin") && hasScopeForVault(auth.scopes, vaultName, "write");
    // Read-only POST carve-out (T-721): POST /applets/check carries the code to check and writes nothing.
    // Gate it on `read`, as Box's `isReadOnlyPost` (core packages/vault/src/routing.ts) does. Box's list also has the
    // tag conformance preview, which Cloud still gates at write (pre-existing, not part of T-721).
    const isReadOnlyPost = request.method === "POST" && apiPath === "/applets/check";
    const requiredVerb = isReadOnlyPost
      ? "read"
      : typeWriteOnly
      ? "write"
      : isTagSchemaMutation(request.method, apiPath) || isPackApply(request.method, apiPath) || isHistoryErase || isHistoryCompact || isDescriptionWrite
      ? "admin"
      : isDeletedList ? "write" : verbForMethod(request.method);
    if (!hasScopeForVault(auth.scopes, vaultName, requiredVerb)) {
      // A key without write asking to change a type on the record door is a write short, not an admin short: the
      // owner's write key may define a type there (typeWriteOnly). Only for the owner's unscoped key; a member's or a
      // tag-scoped key may change no type. The engine's rule from T-797 H4 (core routing.ts `typeWriteShort`, on core
      // as the box names it at this pin), so a read key learns what it lacks (T-592 F5).
      const typeWriteShort = records?.kind === "types" && isTagSchemaMutation(request.method, apiPath) &&
        !hasScopeForVault(auth.scopes, vaultName, "write") && auth.member !== true && !isTagScoped(auth.scoped_tags);
      return { refusal: insufficientScope(typeWriteShort ? "write" : requiredVerb, vaultName, auth.scopes, { typeWriteShort }) };
    }
    return { requiredVerb, typeWriteOnly, isReadOnlyPost, isDeletedList };
  }

  /**
   * The REST routes past sign-in: the write stamp, the typed-key gate, name use, the scope gate, the cap gate, then the
   * route. `records` says the request is a `/api/records` or `/api/types` twin (its words were already moved).
   */
  private async restDispatch(request: Request, apiPath: string, vaultName: string, auth: AuthResult, records: RecordsRoute | null): Promise<Response> {
    // The write stamp, decided once for every route below (core write-stamp.ts, rest/write-stamp.ts): `by` is the
    // token's subject unless the request names who the write is for (Parachute-On-Behalf-Of) and the token holds the
    // owner's on-behalf-of permission. Refused, never ignored, when it doesn't or when the route records no writer;
    // checked before any route runs, so a refused request writes nothing. On-behalf-of never opens access.
    const stamp = restWriteStamp(request, apiPath, auth);
    if ("refusal" in stamp) return stamp.refusal;
    // GET/HEAD /api (and /api/): self-describing HTTP API brief (T-797), scope-filtered to the caller's level and tag
    // scope so nothing leaks. Handled before grantedRestGate so tag-scoped read keys can read their scoped brief.
    if (apiPath === "" || apiPath === "/") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        const res = json({ error: "Method not allowed", error_type: "method_not_allowed", hint: "use GET to read the HTTP API brief" }, 405);
        res.headers.set("Allow", "GET, HEAD");
        return res;
      }
      if (!hasScopeForVault(auth.scopes, vaultName, "read")) {
        return insufficientScope("read", vaultName, auth.scopes, { hint: false }); // the box's brief refusal has no hint
      }
      const briefScope = this.scopeOf(auth);
      const briefAuth: RestAuth = {
        actor: stamp.by,
        via: auth.via,
        scopes: auth.scopes,
        scopedTags: auth.scoped_tags ?? null,
        scopedPaths: auth.scoped_paths ?? null,
        skillsPin: auth.skills_pin ?? null,
        admin: hasScopeForVault(auth.scopes, vaultName, "admin"),
        write: hasScopeForVault(auth.scopes, vaultName, "write"),
        member: auth.member === true,
        grant: Boolean(auth.grant),
        person: auth.person ?? null,
      };
      return handleApiBrief(
        request,
        { store: this.store, host: this.doorHost(vaultName), tagScope: briefScope, writeCtx: { actor: stamp.by, via: auth.via }, auth: briefAuth },
        {
          origin: publicOrigin(request),
          docs: cloudDocs(this.env),
          description: typeof this.config?.description === "string" ? currentStarterDescription(this.config.description) : null,
        },
      );
    }
    // A typed key (T-476): it reaches only the routes that are narrowed to its types; every other route acts on the
    // whole vault and refuses it (deny by default, the box's tag-scoped refusal).
    // T-641 C3: scopeOf(auth) also carries skillsPin + noHistory for any pinned session.
    let scope: TagScopeCtx = this.scopeOf(auth);
    if (auth.scoped_tags) {
      const gated = await this.grantedRestGate(request, apiPath, auth, scope);
      if (gated instanceof Response) return gated;
      if (gated) request = gated;
    }
    // Name use (T-456), the routes a box counts: /api/notes is the old name, /api/records and /api/types the new.
    if (records?.kind === "types") await this.countNameUse(typesRouteName(request.method, apiPath), "new", request, auth);
    else {
      const route = restRouteName(request.method, apiPath);
      if (route) {
        if (records?.kind === "records") await this.countNameUse(route.replace(" /api/notes", " /api/records"), "new", request, auth);
        else await this.countNameUse(route, "old", request, auth);
      }
    }

    const gate = await this.restScopeGate(request, apiPath, vaultName, auth, records);
    if ("refusal" in gate) return gate.refusal;
    const { requiredVerb, typeWriteOnly, isReadOnlyPost, isDeletedList } = gate;

    // Everything but the platform's own hop (first-party admin, the operator's
    // description at /finish) counts as the person writing (T-379).
    const platform = auth.clientId === FIRST_PARTY_CLIENT_ID && hasScopeForVault(auth.scopes, vaultName, "admin");
    if (!apiPath.startsWith("/internal/") && requiredVerb !== "read" && request.method !== "GET" && !platform) await this.markWritten();

    const isAdmin = hasScopeForVault(auth.scopes, vaultName, "admin");
    const isScoped = isTagScoped(auth.scoped_tags);
    const writeVisible = buildNoteVisibility(this.store.db, scope.allowed, scope.raw, scope.skillsPin);
    const writeCtx: WriteCtx = {
      actor: stamp.by,
      via: auth.via,
      // T-476: only an admin key adds or changes a skill, and never a member (core skills.ts mayWriteSkills), as on
      // a box (routing.ts writeCtx).
      maySkills: mayWriteSkills({ admin: isAdmin, scoped: isScoped, member: auth.member === true }),
      // T-476: a member may not shape the vault (core type-write.ts), as on a box (routing.ts writeCtx).
      ...(auth.member === true ? { member: true } : {}),
      ...(typeWriteOnly ? { typeWriteOnly: true } : {}),
      // Schema 34 (T-643 §6.2): the caller's standing for the built-in record types, as a box passes it. Cloud has no
      // shell claim. T-668 3.1: `person` is the account the token signed in as (auth.ts), so a notification is
      // written for it by the engine; the operator bearer has none and can't notify.
      standing: {
        admin: isAdmin,
        scoped: isScoped,
        member: auth.member === true,
        shell: false,
        requireShellClaim: false,
        actor: stamp.by,
        via: auth.via,
        person: auth.person ?? null,
        ...(writeVisible ? { isVisible: (n: Note) => writeVisible(n) } : {}),
      },
    };
    const restAuth: RestAuth = {
      actor: stamp.by,
      via: auth.via,
      scopes: auth.scopes,
      scopedTags: auth.scoped_tags ?? null,
      scopedPaths: auth.scoped_paths ?? null,
      skillsPin: auth.skills_pin ?? null,
      admin: isAdmin,
      write: hasScopeForVault(auth.scopes, vaultName, "write"),
      member: auth.member === true,
      grant: Boolean(auth.grant),
      person: auth.person ?? null,
    };
    const restCtx = (): RestContext => ({
      store: this.store,
      host: this.doorHost(vaultName, transcriptionReady, transcriptionPlanReady),
      tagScope: scope,
      writeCtx,
      auth: restAuth,
    });
    // The engine's attach decision is synchronous: read the Worker's transcription engine + plan readiness first,
    // only for an attach or retry-transcription request.
    const isAttachPost = request.method === "POST" && /^\/notes\/[^/]+\/attachments$/.test(apiPath);
    const isRetryPost = request.method === "POST" && /^\/notes\/[^/]+\/retry-transcription$/.test(apiPath);
    const transcriptionReady = isAttachPost
      ? await this.transcriptionProvider().available()
      : isRetryPost
        ? await this.retryTranscriptionReadiness()
        : undefined;
    // Plan readiness only matters to an omitted `transcribe` with auto_transcribe on (it reads the minutes meter).
    const transcriptionPlanReady =
      isAttachPost && this.config?.auto_transcribe?.enabled === true ? this.transcriptionPlanReady() : undefined;

    // Internal (platform-owned) seams — /api/internal/*. ALL dispatched BEFORE
    // the cap gate ON PURPOSE: a plan upgrade must be able to RAISE the cap of
    // a vault that is already full (the gate would 413 the very write that
    // fixes it), and a FULL vault especially needs its nightly snapshot to
    // land. One shared authorization gate (first-party/operator only — see
    // internalForbidden); the wire contract for these is cloud-runtime only.
    // NOTE: /internal/destroy is NOT listed below — it's dispatched at the
    // very top of `fetch()`, ahead of `ensureState()`; see that call site.
    if (apiPath.startsWith("/internal/")) {
      const forbidden = this.internalForbidden(auth, vaultName);
      if (forbidden) return forbidden;
      if (apiPath === "/internal/config") return this.handleInternalConfig(request);
      if (apiPath === "/internal/health") return this.handleInternalHealth(request);
      if (apiPath === "/internal/keys/revoke") return this.handleKeyRevoke(request);
      if (apiPath === "/internal/keys/used") {
        if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
        return json({ used: await this.appKeys.lastUsed() });
      }
      if (apiPath === "/internal/snapshot") return this.handleSnapshot(request, vaultName);
      if (apiPath === "/internal/snapshots") return this.handleListSnapshots(request, vaultName);
      if (apiPath === "/internal/restore") return this.handleRestore(request, vaultName);
      if (apiPath === "/internal/import") return this.handleImport(request, vaultName);
      if (apiPath === "/internal/import-status") return this.handleImportStatus(request);
      if (apiPath === "/internal/import-file") return this.handleImportFile(request, vaultName);
      if (apiPath === "/internal/import-check") return this.handleImportCheck(request, vaultName);
      if (apiPath === "/internal/history-import") return this.handleHistoryImport(request);
      if (apiPath === "/internal/history-import/finish") return this.handleHistoryImportFinish(request);
      if (apiPath === "/internal/history-digest") return this.handleHistoryDigest(request);
      return json({ error: "Not found" }, 404);
    }

    // Cap gate for byte-growing writes (POST/PATCH/PUT). DELETE is exempt so a
    // tenant at the cap can always delete their way back under it. Storage
    // upload runs its own precise (file-size-aware) check.
    if (
      !isReadOnlyPost &&
      (request.method === "POST" || request.method === "PATCH" || request.method === "PUT") &&
      !apiPath.startsWith("/storage") &&
      !apiPath.startsWith("/attachments/")
    ) {
      const over = this.capBlockIfFull();
      if (over) return over;
    }

    // Live-query SSE — GET /api/subscribe. Read-scoped (GET → verb=read above).
    // snapshot → upsert/remove over text/event-stream; the DO's own subscription
    // manager fans out from the post-commit hook (design §3.1).
    if (apiPath === "/subscribe") {
      return handleSubscribe(request, this.store, scope, this.subManager, auth.grant ? { id: auth.grant, keyName: auth.keyName ?? null } : undefined, {
        actor: auth.actor,
        jti: auth.jti ?? null,
      });
    }

    // Portable-markdown export — GET /api/export. Read-scoped; streams core's
    // export engine into a tar, also stored to R2 for the backup story (§3.3).
    if (apiPath === "/export") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return this.handleExport(request, vaultName, auth.skills_pin ?? null);
    }

    // T-641 C3: GET /api/skills — atomic snapshot { rev, skills } for shared-vault working rules.
    // Read level; refused for tag-limited keys (403 tag_scope_violation); refused for stale/"none" skills_pin
    // (403 skills_withheld, withheld: true, zero skill text or live rev leaked).
    if (apiPath === "/skills") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
      }
      if (auth.scoped_tags !== null) {
        return tagScopedVaultWideForbidden(auth.scoped_tags);
      }
      const snapshot = buildSkillsSnapshot(this.store.db as never);
      if (auth.skills_pin) {
        if (auth.skills_pin === SKILLS_PIN_NONE || auth.skills_pin !== snapshot.rev) {
          return json(
            {
              error: "Forbidden",
              error_type: "skills_withheld",
              withheld: true,
              message: "This vault's working rules are withheld for this token until its skills_pin matches the current revision.",
            },
            403,
          );
        }
      }
      return Response.json(snapshot, { status: 200, headers: { "Cache-Control": "no-store" } });
    }

    if (apiPath.startsWith("/notes")) {
      // T-701 W5 (§4.3): explicit transcript write-back `PUT /api/notes/:id/attachments/:attachmentId/transcript`
      // (and `/api/records/:id/attachments/:attachmentId/transcript` via `handleRecordsRest`).
      const transcriptWriteMatch = /^\/notes\/([^/]+)\/attachments\/([^/]+)\/transcript$/.exec(apiPath);
      if (transcriptWriteMatch) {
        return this.handleTranscriptWriteBack(
          request,
          transcriptWriteMatch[1]!,
          transcriptWriteMatch[2]!,
          vaultName,
          scope,
          writeCtx,
        );
      }
      // T-701 W5 (§4.1): validate & capture optional `transcription: { diarize?: boolean | "auto" }` on REST attach.
      let attachDiarizeHint: DiarizeHint | undefined;
      if (isAttachPost) {
        const cloned = await request.clone().json().catch(() => null);
        if (cloned && typeof cloned === "object" && !Array.isArray(cloned) && "transcription" in cloned) {
          const parsedHint = parseTranscriptionHint((cloned as Record<string, unknown>).transcription);
          if (!parsedHint.ok) {
            return json(
              {
                error: parsedHint.message,
                error_type: "invalid_query",
                field: parsedHint.field,
                hint: 'pass true, false, or "auto"',
              },
              400,
            );
          }
          attachDiarizeHint = parsedHint.diarize;
        }
      }
      try {
        const res = await handleNotes(request, apiPath.slice(6), restCtx());
        const callerSkillAuthority: SkillAuthority = writeCtx.maySkills ? "caller-may" : "caller-may-not";
        return await this.afterNotes(request, apiPath, vaultName, res, attachDiarizeHint, callerSkillAuthority);
      } catch (e) {
        // A create a type's default would publish, for a key that can't see the publish tag: the engine refuses it
        // (enforceStrictWrite) but its create path doesn't turn the refusal into its answer, so it would leave as a
        // 500. Answered with the engine's own words (conflictResponse) until core maps it there (T-700 C-2 open item).
        if ((e as { code?: unknown })?.code === "PUBLISH_OUT_OF_SCOPE") return conflictResponse(e)!;
        throw e;
      }
    }
    if (isDeletedList) return handleDeletedNotes(request, this.store, scope);
    if (request.method === "GET" && apiPath === "/writers") return handleWriters(this.store, scope);
    if (apiPath === "/history/compact") {
      if (request.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
      return handleHistoryCompact(request, this.store);
    }
    if (apiPath.startsWith("/tags")) {
      // Schema 34: the twin of `/api/types` answers types only (the engine marks its own twin request).
      return handleTags(request, apiPath.slice(5), restCtx());
    }
    if (apiPath === "/find-path") return handleFindPath(request, { store: this.store, tagScope: scope });
    // Applet check — POST /api/applets/check (T-721). Read-tier via isReadOnlyPost above; enforces tagScope inside.
    if (apiPath === "/applets/check") return handleAppletCheck(request, { store: this.store, tagScope: scope });
    // Doctor — GET /api/doctor (vault#552; cloud#118 item 3, B4). Read-tier:
    // GET → read via the generic gate above, the same way /find-path is gated.
    // A typed key or skills_pin reader gets the scan through its scope; every other credential's is unscoped.
    if (apiPath === "/doctor") {
      return handleDoctor(request, this.store, scope);
    }
    // Seed-pack application — POST /api/packs/<name>. Admin-scoped (isPackApply
    // → verb=admin above, cloud#134 A.1 review follow-up): the applier upserts
    // tag schemas, the same operation PUT /tags/:name requires admin for.
    // Idempotent per item via core's applier, so re-POSTing is always safe.
    // Callers: the identity worker's POST /console/packs (a server-side admin mint; the account page no longer shows its
    // button, T-476 picks) and any admin key.
    if (apiPath.startsWith("/packs/")) {
      return this.handleApplyPack(request, apiPath.slice(7));
    }
    if (apiPath === "/grants" || apiPath.startsWith("/grants/")) {
      return handleGrants(request, this.store, apiPath.slice(7), vaultName, auth, (id) => this.subManager.closeGrant(id));
    }
    if (apiPath === "/vault") {
      // T-701 W5 (§4.1): accept & validate `config.transcription.diarize` (`boolean | "auto"`) on PATCH /api/vault.
      let diarizePatch: DiarizeHint | undefined;
      if (request.method === "PATCH") {
        const cloned = await request.clone().json().catch(() => null);
        if (cloned && typeof cloned === "object" && !Array.isArray(cloned)) {
          const cfg = (cloned as { config?: unknown }).config;
          if (cfg && typeof cfg === "object" && !Array.isArray(cfg) && "transcription" in cfg) {
            const tr = (cfg as { transcription?: unknown }).transcription;
            if (!tr || typeof tr !== "object" || Array.isArray(tr)) {
              return json(
                {
                  error: "invalid_transcription_diarize",
                  error_type: "invalid_transcription_diarize",
                  field: "config.transcription.diarize",
                  got: tr,
                  message: 'transcription must be an object with diarize set to a boolean or "auto"',
                  hint: 'pass { "diarize": true | false | "auto" }',
                },
                400,
              );
            }
            const rawDiarize = (tr as Record<string, unknown>).diarize;
            const parsedDiarize = parseDiarizeHint(rawDiarize);
            if (!parsedDiarize.ok || parsedDiarize.value === undefined) {
              return json(
                {
                  error: "invalid_transcription_diarize",
                  error_type: "invalid_transcription_diarize",
                  field: "config.transcription.diarize",
                  got: rawDiarize,
                  message: 'transcription.diarize must be a boolean or "auto"',
                  hint: 'pass true, false, or "auto"',
                },
                400,
              );
            }
            diarizePatch = parsedDiarize.value;
          }
        }
      }
      // A typed key changes nothing vault-wide (its gate above refuses the PATCH before here).
      const card = await handleVault(request, restCtx(), {
        descriptionForbidden: isAdmin ? null : (what?: string) => descriptionNeedsAdmin(vaultName, auth.scopes, what, auth.member === true),
      });
      if (request.method === "PATCH" && card.ok && diarizePatch !== undefined) {
        this.config = { ...this.config!, transcription_diarize: diarizePatch };
        await this.ctx.storage.put("config", this.config);
      }
      // A grant's key sees the vault, not the owner's plan: no settings, no voice minutes left.
      if (auth.scoped_tags && request.method === "GET" && card.ok) {
        const body = (await card.json()) as Record<string, unknown>;
        delete body.config;
        const t = body.transcription as Record<string, unknown> | undefined;
        if (t && typeof t === "object") delete t.minutes_remaining;
        return Response.json(body, { status: card.status, headers: card.headers });
      }
      if (!auth.scoped_tags && card.ok && this.config?.transcription_diarize !== undefined) {
        const body = (await card.json()) as Record<string, unknown>;
        if (body.config && typeof body.config === "object" && !Array.isArray(body.config)) {
          (body.config as Record<string, unknown>).transcription = { diarize: this.config.transcription_diarize };
        }
        return Response.json(body, { status: card.status, headers: card.headers });
      }
      return card;
    }
    if (apiPath.startsWith("/storage")) {
      return this.handleStorage(request, apiPath.slice(8), vaultName, scope);
    }
    if (apiPath.startsWith("/attachments/")) {
      return this.handleAttachmentsApi(request, apiPath.slice(12), vaultName, auth, scope, { actor: writeCtx.actor, via: writeCtx.via, maySkills: writeCtx.maySkills === true, member: writeCtx.member });
    }
    if (apiPath === "/health") {
      return json({ status: "ok", vault: vaultName });
    }
    return json({ error: "Not found" }, 404);
  }

  /**
   * Load persisted config + R2 meter into memory (once per warm DO). A benign
   * double-cold-start race exists — two concurrent first-requests can each write
   * a default config, last write winning on `createdAt`. Harmless for a
   * single-tenant DO (both defaults are equivalent bar a millisecond); a real
   * write only lands via the config `put` after this, and note/meter state is
   * authoritative in SQLite/the meter row regardless.
   */
  /** The config a vault starts with, the first time it is made. */
  private defaultConfig(vaultName: string): VaultConfigState {
    return {
      name: vaultName,
      // A brand-new vault ships with core's DEFAULT_VAULT_DESCRIPTION so a
      // connected AI is oriented from the first session (on cloud the
      // connect-time MCP instruction is essentially just this description —
      // a null here left the assistant with no onboarding brief). EXISTING
      // vaults are untouched: they already carry a stored config, so this
      // default only applies at first materialization. An import/restore
      // overwrites it with IMPORTED_VAULT_DESCRIPTION (learn-not-seed).
      description: DEFAULT_VAULT_DESCRIPTION,
      createdAt: new Date().toISOString(),
      audio_retention: "keep",
      auto_transcribe: { enabled: false },
    };
  }

  /**
   * A vault not yet made is made by the first request whose credential authenticates for it (T-576, Mythos 1.6): a
   * token identity minted for this vault, or the operator bearer where it is honoured. No credential, or a bad one,
   * leaves it unmade: the route then answers exactly as it would on a vault that exists (its own 401), with nothing
   * written. The credential is checked again by the route itself.
   */
  private async materializeIfAuthenticated(request: Request, vaultName: string): Promise<void> {
    if (this.stateLoaded) return;
    if (!request.headers.has("Authorization") && extractApiKey(request) === null) return;
    const auth = await authenticateVaultRequest(request, this.env, vaultName);
    if ("error" in auth) return;
    // The same key-value checks `authenticate` runs (no engine needed): a revoked key, a bar from a handover or a
    // member's end, or a token from before this name's erase (T-592), makes nothing either.
    if (auth.jti && (await this.appKeys.isRevoked(auth.jti))) return;
    if (await this.appKeys.refuses(auth)) return;
    await this.ensureState(vaultName, true);
  }

  private async ensureState(vaultName: string, materialize = false): Promise<void> {
    if (this.stateLoaded) {
      // A DO id is 1:1 with a name, but keep config.name honest if the first
      // request arrived before any config existed.
      if (this.config && this.config.name !== vaultName) {
        this.config.name = vaultName;
        void this.ctx.storage.put("config", this.config);
      }
      await this.maybeArmEmbeddingBackfill();
      return;
    }
    const stored = (await this.ctx.storage.get<VaultConfigState>("config")) ?? null;
    // A name never made (T-576, Mythos 1.6): its default config is held in memory only, the engine stays unbuilt and
    // nothing is written, so a stranger probing names leaves no state behind. `stateLoaded` stays false: nothing is
    // counted for it, and the next request looks again. The first request that authenticates for this vault
    // ({@link materializeIfAuthenticated}) calls back with `materialize`, and the vault is made as before.
    if (!stored && !materialize) {
      this.config = this.defaultConfig(vaultName);
      return;
    }
    this.config = stored ?? this.defaultConfig(vaultName);
    if (!stored) {
      await this.ctx.storage.put("config", this.config);
      // First-ever materialization of this vault. Since T-476 nothing is seeded (a new vault starts empty; packs
      // are opt-in through POST /api/packs/<name>), but the first-request bookkeeping below stays. This is
      // the create-time seam: the console's createVault is only a D1 ownership
      // claim ("the DO comes into existence on first access"), so the vault-as-
      // data first exists HERE, and this DO is the single writer for it.
      // Existing vaults are untouched — they all carry a stored config already.
      // T-414: the seed waits for the request to pass `authenticate` (→ seedIfPending). Since T-576 only a request
      // that authenticates for this vault gets here at all (a stranger's wake writes nothing), but the order stays:
      // the owner's `bare` create must still be able to say no first. Until then it is pending.
      await this.ctx.storage.put(SEED_PENDING_KEY, true);
    }
    this.r2Bytes = (await this.ctx.storage.get<number>(R2_METER_KEY)) ?? 0;
    this.transcribeMinutes = (await this.ctx.storage.get<number>(TRANSCRIBE_MINUTES_KEY)) ?? 0;
    this.transcribeMonth = (await this.ctx.storage.get<string>(TRANSCRIBE_MONTH_KEY)) ?? "";
    // Before anything can capture, prune or compact (the maintenance below, any
    // write): a keep-all vault must never run one step under the default policy.
    this.historyKeepAll = (await this.ctx.storage.get<boolean>(HISTORY_KEEP_ALL_KEY)) === true;
    if (!this.historyKeepAll && this.holdsHistoryReceipts()) {
      // The receipts are the fact; the flag is a note of it. A vault that holds grafted history runs keep-all even
      // if its flag was ever lost, and the flag is put back.
      this.historyKeepAll = true;
      await this.ctx.storage.put(HISTORY_KEEP_ALL_KEY, true);
    }
    this.applyHistoryPolicy();
    this.stateLoaded = true;
    // Once per loaded instance, using core's bounded defaults. No separate
    // recurring alarm: idle vaults stay asleep, and transcription/embedding
    // alarms retain their existing ownership. Failed maintenance never hides
    // a readable vault; an admin can inspect/retry via /history/compact.
    try {
      this.store.sweepDeletedHistory();
      this.store.compactHistory();
    } catch (error) {
      console.warn("[history-maintenance]", errText(error));
    }
    await this.maybeArmEmbeddingBackfill();
  }

  /**
   * Arms the embedding alarm when the backfill isn't known-complete yet
   * (semantic search MVP, C2). Cheap on the common (already-drained) case —
   * a cached boolean check, no storage I/O — and a no-op-when-already-armed
   * `getAlarm`/maybe-`setAlarm` check on every request until the first alarm
   * wake finds nothing left to embed and persists completion (see
   * `drainEmbeddingsOnce`).
   *
   * This is what kicks off backfill for a vault with PRE-EXISTING notes and
   * no NEW writes: a fresh v27 migration adds zero `note_vectors` rows (core's
   * `migrateToV27` is purely additive DDL — see its doc comment), so nothing
   * else would ever notice the gap for an idle-but-read vault. Note writes
   * arm independently via the `embedding-alarm-arm` hook (the constructor) —
   * this covers the complementary "no new writes" case. Disabled vaults
   * (`store.embeddingProvider` undefined) skip entirely — nothing to backfill.
   */
  private async maybeArmEmbeddingBackfill(): Promise<void> {
    const provider = this.store.embeddingProvider;
    if (!provider) return;
    if (this.embeddingBackfillDone === undefined) {
      const stored = await this.ctx.storage.get<EmbeddingBackfillState>(EMBEDDING_BACKFILL_DONE_KEY);
      // A stored "done" under a DIFFERENT model (a redeploy switched
      // EMBEDDING_MODEL) does NOT count — see EMBEDDING_BACKFILL_DONE_KEY's
      // doc. This is what makes a model change re-arm an idle vault's
      // backfill instead of the stale flag masking it forever.
      this.embeddingBackfillDone = stored?.done === true && stored.model === provider.model;
    }
    if (!this.embeddingBackfillDone) await this.scheduleEmbeddingAlarm();
  }

  /**
   * Mark the vault set up, once (the `welcome_seeded` marker). Since T-476 nothing is seeded: a new vault starts
   * empty and the welcome lives in the app's empty state. The marker still tells a later `bare` create (POST
   * /api/internal/bare) that this vault was already materialized.
   */
  private async markSetUp(): Promise<void> {
    try {
      if (await this.ctx.storage.get<boolean>(WELCOME_SEEDED_KEY)) return;
      await this.ctx.storage.put(WELCOME_SEEDED_KEY, true);
    } catch (e) {
      console.warn(`[set-up ${this.config?.name}]`, errText(e));
    }
  }

  /**
   * POST /api/packs/<name> — apply a named core seed pack, idempotently.
   * Every pack is opt-in since T-476 (a new vault starts empty): `welcome`,
   * `getting-started`, `surface-starter`, … Every item is individually guarded,
   * so a re-apply converges to {applied: [], skipped: [...]}. Unknown pack → 404 listing the available names. Errors propagate
   * to the router's 500 — unlike the create-time seed, an explicit pack apply
   * SHOULD report failure to its caller.
   */
  private async handleApplyPack(request: Request, rawName: string): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let packName: string;
    try {
      packName = decodeURIComponent(rawName);
    } catch {
      return json({ error: "Not found" }, 404);
    }
    // consoleOrigin only affects the `welcome` pack's Connect-your-AI note —
    // same origin on every apply, so a re-apply is byte-identical.
    const pack = getSeedPack(packName, { consoleOrigin: this.env.CONSOLE_PUBLIC_ORIGIN ?? this.env.ISSUER_ORIGIN });
    if (!pack) {
      return json({ error: `Unknown pack '${packName}'`, available: [...SEED_PACK_NAMES] }, 404);
    }
    // The cloud's guide-text corrections apply here too (welcome.ts
    // CLOUD_GUIDE_EDITS), so a re-applied guide never teaches what the app no
    // longer does. Tags stay core's full declared set.
    const result = await applySeedPack(this.store, withCloudGuideText(pack));
    return json({
      pack: result.pack,
      applied: result.seededNotes,
      skipped: result.skippedNotes,
      tags: result.tags,
    });
  }

  /** The effective SUMMED cap (notes + attachment in two-meter mode; else the
   *  legacy single cap / env). Back-compat surface for the landing's `cap_bytes`
   *  and the internal-config `resolved_cap_bytes`. */
  private capBytes(): number {
    const caps = this.config?.caps;
    if (caps) return caps.notes_bytes + caps.attachment_bytes;
    return resolveCap(this.config?.cap_bytes, this.env.CAP_BYTES);
  }

  /** The two-meter caps if this vault is in two-meter mode, else null (legacy). */
  private planCaps(): PlanCaps | null {
    return this.config?.caps ?? null;
  }

  /** Whether writes are frozen (the expired floor) — ENFORCED only in paid
   *  mode (caps.ts writesFrozen); the open beta never freezes. */
  private isFrozen(): boolean {
    return writesFrozen(this.config?.frozen === true, this.env.BILLING_MODE);
  }

  /** The STORED flag, mode-independent — what the internal config seam reports
   *  so the identity reconciler can see (and clear) a stale `frozen: true`. */
  private storedFrozen(): boolean {
    return this.config?.frozen === true;
  }

  /** The additive `caps` object on the landing (two-meter vaults only; a legacy
   *  / un-pushed vault omits it, keeping its landing shape unchanged). */
  private capsCapability(): { notes_bytes: number; attachment_bytes: number; attachments_enabled: boolean } | null {
    const caps = this.planCaps();
    if (!caps) return null;
    return {
      notes_bytes: caps.notes_bytes,
      attachment_bytes: caps.attachment_bytes,
      attachments_enabled: caps.attachment_bytes > 0,
    };
  }

  /**
   * Every tenant door's authentication (REST, MCP, the landing, the import gate): the token checks of
   * `authenticateVaultRequest`, then the app-key door (T-414) — a key revoked HERE is refused at once, and an app
   * key's use is noted for "last used" (app-keys.ts).
   */
  /**
   * The routes a typed key reaches (T-476), each narrowed to its types; null lets the request go on to its handler
   * with the key's scope, a Response answers it here. Everything not named is refused: it acts on the whole vault.
   *
   *   /notes (list, search, create), /notes/<id> (read, change, delete), /notes/<id>/attachments[/<id>]: the engine's
 *     handlers apply the scope (core rest/notes.ts).
   *   /notes/<id>/versions[/<ix>]: no version records the types it had yet, so none is visible under a grant
   *     (core docs/SPEC-1.0-grants.md §4.1); a record the key can't see is the same 404 as a missing one.
   *   GET /tags (the type list), GET /subscribe (live), GET /vault (counts only what the key can see).
   */
  private async grantedRestGate(request: Request, apiPath: string, auth: AuthResult, scope: TagScopeCtx): Promise<Response | Request | null> {
    const raw = auth.scoped_tags ?? [];
    const notFound = () => json({ error: "Not found", error_type: "not_found" }, 404);
    if (apiPath === "/notes" && request.method === "GET") {
      const url = new URL(request.url);
      // A rollup counts vault-wide, and the link-presence filters are decided over the whole vault's links (the box
      // re-decides them per record over the key's own records; not ported): neither is for a typed key.
      const wide = ["has_links", "has_broken_links", "has_ambiguous_links"];
      if ([...url.searchParams.keys()].some((k) => k === "aggregate" || k.startsWith("aggregate[") || wide.includes(k))) return tagScopedVaultWideForbidden(raw);
      // The engine rewrites the query's hidden tags itself (core rest/parse.ts parseNotesQueryOpts, scopeQueryTags).
      return null;
    }
    // Publishing makes a record anyone's to read (the public page): a typed key changes `metadata.published` only
    // when it may see the publish tag, as it may attach that tag only then (the box's mayChangePublished rule).
    const one = /^\/notes\/([^/]+)$/.exec(apiPath);
    if ((apiPath === "/notes" || one) && (request.method === "POST" || request.method === "PATCH" || request.method === "PUT")
      && !tagVisibleInScope("publish", scope.allowed, scope.raw)) {
      const body = await request.clone().json().catch(() => null) as unknown;
      // Every shape a handler might read, together: the body itself (PATCH and a single POST read it whatever else it
      // holds), a batch's `notes` and an array body. Checking all of them is never looser than the handler.
      const items: unknown[] = [body];
      if (Array.isArray(body)) items.push(...body);
      else if (body && typeof body === "object" && Array.isArray((body as { notes?: unknown }).notes)) items.push(...(body as { notes: unknown[] }).notes);
      const publishes = items.some((it) => {
        if (!it || typeof it !== "object") return false;
        const { metadata: meta, state_transition: st } = it as { metadata?: unknown; state_transition?: unknown };
        // a state transition sets its field directly (PATCH's state_transition), so one on `published` is a publish too
        if (st && typeof st === "object" && (st as { field?: unknown }).field === "published") return true;
        return !!meta && typeof meta === "object" && "published" in (meta as object);
      });
      if (publishes) return tagScopeForbidden(raw);
      // Nor unpublish one by replacing it (an upsert with if_exists "replace" rewrites tags and metadata, so a key that
      // can't set the flag would clear it): the box's wasPublished. Every item of a batch, looked up exactly as the
      // handler will (normalized path and extension, by path only); a lookup that fails is refused, not waved through.
      for (const it of items) {
        const item = it && typeof it === "object" ? (it as { if_exists?: unknown; path?: unknown; extension?: unknown }) : null;
        if (!item || item.if_exists !== "replace" || typeof item.path !== "string") continue;
        let existing = null;
        try {
          const target = normalizePath(item.path);
          existing = target ? await this.store.getNoteByPath(target, item.extension !== undefined ? validateExtension(item.extension) : "md") : null;
        } catch {
          return tagScopeForbidden(raw);
        }
        const wasPublished = !!existing && ((existing.tags ?? []).includes("publish") || (existing.metadata as { published?: unknown } | undefined)?.published === true);
        if (wasPublished && noteWithinTagScope(existing!, scope.allowed, scope.raw)) return tagScopeForbidden(raw);
      }
    }
    if (apiPath === "/notes") return null;
    if (one) return null;
    // A record's files (T-684, T-701 W5/C7): the engine refuses an out-of-scope record (404), an invalid path (400)
    // and a file the key may not attach (404), as on a box; `PUT .../transcript` checks tag-scope on the target note
    // (403); `POST .../retry-transcription` enforces record visibility in core rest/notes.ts (404 out of scope).
    if (/^\/notes\/[^/]+\/attachments(?:\/[^/]+(?:\/transcript)?)?$/.test(apiPath)) return null;
    if (request.method === "POST" && /^\/notes\/[^/]+\/retry-transcription$/.test(apiPath)) return null;
    // Its own uploads, and a file's bytes only when a record it can see holds that file (handleStorage), as on a box.
    if (request.method === "POST" && apiPath === "/storage/upload") return null;
    if (request.method === "GET" && apiPath.startsWith("/storage/")) return null;
    const history = /^\/notes\/([^/]+)\/versions(?:\/[^/]+)?$/.exec(apiPath);
    if (history && request.method === "GET") {
      let note = null;
      try {
        note = await resolveNote(this.store, decodeURIComponent(history[1]!));
      } catch {
        note = null;
      }
      if (!note || !noteWithinTagScope(note, scope.allowed, scope.raw)) return notFound();
      return apiPath.endsWith("/versions") ? json({ versions: [], total: 0 }) : notFound();
    }
    if (request.method === "GET" && apiPath === "/tags") return null;
    // Who wrote (T-476 picks): nothing for a typed key, as versions strip who wrote for it (the box's handleWriters).
    if (request.method === "GET" && apiPath === "/writers") return json({ writers: [] });
    // Staged and streamed attachment uploads (T-646): each handler checks noteWithinTagScope on the target record.
    if (apiPath.startsWith("/attachments/")) return null;
    // Live (SSE): a hidden tag in the subscription's query matches nothing, as on the list.
    if (request.method === "GET" && apiPath === "/subscribe") return this.scopedQueryRequest(request, new URL(request.url), scope);
    // The vault's own card: the engine counts its map and stats through the key's records only, as on a box.
    if (request.method === "GET" && apiPath === "/vault") return null;
    // Applet check (T-721): dry-run inspects the request body only; `{id}` enforces tagScope inside handleAppletCheck.
    if (apiPath === "/applets/check") return null;
    return tagScopedVaultWideForbidden(raw);
  }

  /**
   * This vault's `DoorHost` for the engine's REST handlers (cloud-door-host.ts): its settings, R2, the transcription
   * alarm and `waitUntil`. `transcriptionReady` is the Worker's engine/plan readiness on attach or retry requests.
   */
  private doorHost(
    vaultName: string,
    transcriptionReady?: TranscriptionAvailability,
    transcriptionPlanReady?: boolean,
  ): DoorHost {
    return createCloudDoorHost({
      store: this.store,
      vaultName,
      settings: () => this.config!,
      saveSettings: (next) => {
        this.config = { ...this.config!, ...next, description: next.description ?? null };
        if (!next.search) delete this.config.search;
        void this.ctx.storage.put("config", this.config);
      },
      hybridAutoDefault: CLOUD_HYBRID_AUTO_DEFAULT,
      waitUntil: (p) => this.ctx.waitUntil(p),
      attachments: this.env.ATTACHMENTS,
      transcriptionReady,
      transcriptionPlanReady,
      scheduleTranscription: () => this.scheduleTranscriptionAlarm(),
      transcriptionCapability: () => this.transcriptionCapability(),
      embeddingCapability: () => this.embeddingCapability(),
    });
  }

  /**
   * What Cloud adds to the engine's /api/notes answer:
   * - A cursor page carries its cursor as `X-Next-Cursor`.
   * - `POST /notes/:id/attachments`: stamps `transcribe_diarize: "wanted"` when effective diarization is on (T-701 §4.1),
   *   and runs audio retention + `attachment.transcribed` broadcast when attach-time transcription failed (`missing_provider`).
   * - `GET /notes/:id/attachments` and `GET /notes[/:id|/by-path]?include_attachments=true`: hides derived attachment
   *   rows (carrying `metadata.role`) by default unless `?include=derived` is passed (T-701 §4.2).
   */
  private async afterNotes(
    request: Request,
    apiPath: string,
    vaultName: string,
    res: Response,
    attachDiarizeHint?: DiarizeHint,
    callerSkillAuthority: SkillAuthority = "caller-may-not",
  ): Promise<Response> {
    const url = new URL(request.url);
    const wantsDerived = url.searchParams
      .getAll("include")
      .flatMap((v) => v.split(","))
      .some((tok) => tok.trim().toLowerCase() === "derived");
    const isDerived = (att: unknown): boolean => {
      if (!att || typeof att !== "object") return false;
      const meta = (att as { metadata?: unknown }).metadata;
      if (!meta || typeof meta !== "object") return false;
      const role = (meta as Record<string, unknown>).role;
      return typeof role === "string" && role.length > 0;
    };

    if (request.method === "GET" && res.ok) {
      // 1. GET /notes/:id/attachments — filter derived rows unless ?include=derived
      if (/^\/notes\/[^/]+\/attachments$/.test(apiPath)) {
        if (!wantsDerived) {
          const body = (await res.clone().json().catch(() => null)) as unknown;
          if (Array.isArray(body) && body.some(isDerived)) {
            const filtered = body.filter((item) => !isDerived(item));
            const h = new Headers(res.headers);
            h.delete("content-length");
            return new Response(JSON.stringify(filtered), { status: res.status, statusText: res.statusText, headers: h });
          }
        }
        return res;
      }

      // 2. GET /notes[/:id|/by-path] — handle X-Next-Cursor and/or ?include_attachments=true derived hiding
      const includeAttsRaw = url.searchParams.get("include_attachments")?.trim().toLowerCase();
      const includeAtts = includeAttsRaw === "true" || includeAttsRaw === "1";
      const hasCursor = apiPath === "/notes" && url.searchParams.has("cursor");
      if (hasCursor || (includeAtts && !wantsDerived)) {
        const parsed = (await res.clone().json().catch(() => null)) as unknown;
        // The plain list (no cursor) is a bare array of notes; filter it as a page's `notes`.
        if (Array.isArray(parsed) && includeAtts && !wantsDerived) {
          let mutated = false;
          for (const n of parsed) {
            const arr = n && typeof n === "object" ? (n as { attachments?: unknown }).attachments : undefined;
            if (Array.isArray(arr) && arr.some(isDerived)) {
              (n as { attachments: unknown[] }).attachments = arr.filter((item) => !isDerived(item));
              mutated = true;
            }
          }
          if (!mutated) return res;
          const h = new Headers(res.headers);
          h.delete("content-length");
          h.delete("etag");
          return new Response(JSON.stringify(parsed), { status: res.status, statusText: res.statusText, headers: h });
        }
        const body = parsed as Record<string, unknown> | null;
        if (body && typeof body === "object" && !Array.isArray(body)) {
          let mutated = false;
          if (includeAtts && !wantsDerived) {
            if (Array.isArray(body.attachments) && body.attachments.some(isDerived)) {
              body.attachments = body.attachments.filter((item) => !isDerived(item));
              mutated = true;
            }
            if (Array.isArray(body.notes)) {
              for (const n of body.notes) {
                if (n && typeof n === "object" && Array.isArray((n as { attachments?: unknown }).attachments)) {
                  const arr = (n as { attachments: unknown[] }).attachments;
                  if (arr.some(isDerived)) {
                    (n as { attachments: unknown[] }).attachments = arr.filter((item) => !isDerived(item));
                    mutated = true;
                  }
                }
              }
            }
          }
          const nextCursor = hasCursor && typeof body.next_cursor === "string" ? body.next_cursor : null;
          if (mutated) {
            const h = new Headers(res.headers);
            h.delete("content-length");
            h.delete("etag");
            if (nextCursor) h.set("X-Next-Cursor", nextCursor);
            const rebuilt = new Response(JSON.stringify(body), { status: res.status, statusText: res.statusText, headers: h });
            return /^\/notes\/[^/]+$/.test(apiPath) && apiPath !== "/notes/by-path" ? withValidators(rebuilt) : rebuilt;
          }
          if (nextCursor) {
            const out = new Response(res.body, res);
            out.headers.set("X-Next-Cursor", nextCursor);
            return out;
          }
        }
      }
      return res;
    }

    // Deleting a file deletes what was derived from it (its `.transcript.json`, T-701 W5): hidden from the default
    // list, it would otherwise stay behind, counted against the cap, with no one able to see it to remove it.
    const detach = /^\/notes\/([^/]+)\/attachments\/([^/]+)$/.exec(apiPath);
    if (detach && request.method === "DELETE" && res.ok) {
      const attId = safeDecode(detach[2]!);
      const note = attId ? await resolveNote(this.store, safeDecode(detach[1]!) ?? "") : null;
      if (note && attId) {
        for (const a of await this.store.getAttachments(note.id)) {
          if ((a.metadata as Record<string, unknown> | undefined)?.transcript_of !== attId) continue;
          await this.store.deleteAttachment(note.id, a.id, { skillAuthority: callerSkillAuthority }).catch((e) => {
            console.warn(`[detach ${vaultName}] derived ${a.id} left:`, errText(e));
          });
        }
      }
      return res;
    }
    const attach = /^\/notes\/([^/]+)\/attachments$/.exec(apiPath);
    if (attach && request.method === "POST" && res.status === 201) {
      const made = (await res.clone().json().catch(() => null)) as { id?: unknown; noteId?: unknown; note_id?: unknown; metadata?: Record<string, unknown> } | null;
      const m = made?.metadata ?? {};
      const effectiveDiarize = resolveEffectiveDiarize(attachDiarizeHint, this.config?.transcription_diarize);
      let updatedResponse: Response = res;
      if (
        typeof made?.id === "string" &&
        effectiveDiarize &&
        (m.transcribe_status === "pending" || m.transcribe_status === "failed") &&
        m.transcribe_diarize !== "wanted"
      ) {
        const nextMeta = { ...m, transcribe_diarize: "wanted" as const };
        await this.store.setAttachmentMetadata(made.id, nextMeta, { skillAuthority: callerSkillAuthority });
        made.metadata = nextMeta;
        const h = new Headers(res.headers);
        h.delete("content-length");
        updatedResponse = new Response(JSON.stringify(made), { status: res.status, statusText: res.statusText, headers: h });
      }
      if (typeof made?.id === "string" && m.transcribe_status === "failed" && typeof m.transcribe_error_code === "string") {
        const noteId = typeof made.noteId === "string" ? made.noteId : typeof made.note_id === "string" ? made.note_id : null;
        const att = noteId ? (await this.store.getAttachments(noteId)).find((a) => a.id === made.id) : undefined;
        if (att) await this.handleTranscriptionUnavailable(vaultName, att);
      }
      return updatedResponse;
    }
    return res;
  }

  /** A typed key's or skills_pin's counts: through visible records only, never vault-wide. */
  private async scopedStats(scope: TagScopeCtx) {
    const filter = scopedCountFilterWithSkillsPin(this.store, scope.allowed, scope.skillsPin);
    return filter ? getVaultStats(this.store.db, filter) : this.store.getVaultStats();
  }

  /** `request` with the query's hidden tags rewritten (cloud-scope.ts scopeQueryParams); null when none were. */
  private scopedQueryRequest(request: Request, url: URL, scope: TagScopeCtx): Request | null {
    const scoped = scopeQueryParams(url.searchParams, scope);
    if (scoped === url.searchParams) return null;
    url.search = scoped.toString();
    return new Request(url.toString(), request);
  }

  private async authenticate(request: Request, vaultName: string): Promise<{ error: Response } | AuthResult> {
    const auth = await authenticateVaultRequest(request, this.env, vaultName);
    if ("error" in auth) return auth;
    await this.seedIfPending();
    if (auth.jti && (await this.appKeys.isRevoked(auth.jti))) {
      return { error: json({ error: "Unauthorized", message: "this key has been revoked" }, 401) };
    }
    // Handover (T-446): the previous owner's tokens from before the handover are refused here.
    if (await this.appKeys.refuses(auth)) {
      return { error: json({ error: "Unauthorized", message: "this token's account no longer owns this vault" }, 401) };
    }
    if (auth.jti && auth.clientId === APP_KEY_CLIENT_ID) await this.appKeys.noteUse(auth.jti, auth.exp);
    // Who is about to write (T-476 picks): this vault's own store keeps the key's kind and plain name with its writes
    // (core key-names.ts; GET /api/writers). Per store, never module-wide: names are unique only per account.
    if (auth.writer) this.store.rememberWriter(auth.writer.key, auth.writer.label);
    // A typed key (T-476): its grant is read from this vault's own table now, and the request is narrowed to it.
    return narrowToGrant(auth, this.store, vaultName);
  }

  /** A typed key's tag and folder scope + skills_pin + noHistory, read from the hierarchy now. */
  private scopeOf(auth: AuthResult): TagScopeCtx {
    const base = auth.scoped_tags ? tagScopeFor(this.store, auth.scoped_tags, auth.scoped_paths ?? null) : NO_TAG_SCOPE;
    const skillsPin = auth.skills_pin ?? null;
    const noHistory = Boolean(auth.grant || skillsPin);
    if (!skillsPin && !noHistory) return base;
    return { ...base, skillsPin, noHistory };
  }

  /**
   * The first-request bookkeeping for a vault first woken by any request (T-414): runs on the first request that
   * authenticates, then never again. It used to seed the guides; since T-476 it only marks the vault set up.
   */
  private async seedIfPending(): Promise<void> {
    if (this.seedChecked) return;
    if ((await this.ctx.storage.get<boolean>(SEED_PENDING_KEY)) === true) {
      await this.markSetUp();
      await this.ctx.storage.delete(SEED_PENDING_KEY);
    }
    this.seedChecked = true;
  }

  /**
   * POST /api/internal/handover-cut {from, to, at} — identity's push when this vault is handed from one account to
   * another (T-446): bar `from`'s tokens on every door from the next request, unbar `to` (app-keys.ts `handover`).
   * Idempotent, and order-safe by `at` (ISO).
   */
  private async handleHandoverCut(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let body: { from?: unknown; to?: unknown; at?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "Bad request", message: "send {from, to, at}" }, 400);
    }
    const at = typeof body.at === "string" ? Date.parse(body.at) : NaN;
    const subject = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x !== "operator";
    if (!subject(body.from) || !subject(body.to) || body.from === body.to || Number.isNaN(at)) {
      return json({ error: "Bad request", message: "send {from, to, at}" }, 400);
    }
    // Streams authenticate once, at open: end `from`'s now (4401), so each reconnects through the door that bars it,
    // and `to`'s, so a stream they opened as a member (pinned to the skills they read then) reconnects as the owner's.
    // Everyone else's stay open (R4-P2-04). Only when this push changed who is barred: a stale or replayed push must
    // not become a way to drop anyone's streams.
    if (await this.appKeys.handover(body.from, body.to, at)) this.closeAccountStreams([body.from, body.to], "vault handed over");
    return json({ cut: true });
  }

  /**
   * POST /api/internal/member-cut {subject, barred, at} — identity's push when a person's membership of this vault ends
   * (`barred: true`: End, Leave, a handover, their account's delete) or begins again (`barred: false`; their tokens from
   * before stay refused). Idempotent and order-safe by `at` (ISO), like the handover cut (app-keys.ts `member`). The
   * push is minted for the vault's owner; a subject that is the push's own subject is refused, so the owner is never
   * barred this way.
   */
  private async handleMemberCut(request: Request, pushedFor: string | null): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let body: { subject?: unknown; barred?: unknown; at?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "Bad request", message: "send {subject, barred, at}" }, 400);
    }
    const at = typeof body.at === "string" ? Date.parse(body.at) : NaN;
    const subject = body.subject;
    if (typeof subject !== "string" || subject.length === 0 || subject === "operator" || subject === pushedFor || typeof body.barred !== "boolean" || Number.isNaN(at)) {
      return json({ error: "Bad request", message: "send {subject, barred, at}" }, 400);
    }
    // A barred person's open streams end now, theirs alone (4401, R4-P2-04); only on a change.
    if ((await this.appKeys.member(subject, body.barred, at)) && body.barred) this.closeAccountStreams([subject], "access ended");
    return json({ cut: true });
  }

  /**
   * End the live streams opened for these accounts, and only theirs (R4-P2-04): each ready WebSocket whose token's
   * subject is one of them closes 4401, and each SSE stream opened for one of them ends. The owner's, other members'
   * and other keys' streams stay open. No network hop (the cut answers inside identity's push timeout), and it never
   * builds the engine (T-576): a vault with no manager yet has no SSE stream, and a socket is read from its attachment.
   */
  private closeAccountStreams(subjects: string[], reason: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.readAttachment(ws);
      if (att?.state === "ready" && att.actor && subjects.includes(att.actor)) this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, reason);
    }
    for (const subject of subjects) this._subManager?.closeActor(subject, reason);
  }

  /** POST /api/internal/keys/revoke {jti, expires_at} — identity's push when the owner revokes an app key (T-414). */
  private async handleKeyRevoke(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let body: { jti?: unknown; expires_at?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "Bad request", message: "send {jti, expires_at}" }, 400);
    }
    if (typeof body.jti !== "string" || !body.jti || typeof body.expires_at !== "string" || Number.isNaN(Date.parse(body.expires_at))) {
      return json({ error: "Bad request", message: "send {jti, expires_at}" }, 400);
    }
    await this.appKeys.revoke(body.jti, body.expires_at);
    // The revoked key's open live sockets close now (4401), not at the vault's next write (R3-P2-03), and its SSE
    // streams with them.
    await this.sweepWsSockets();
    this._subManager?.closeJti(body.jti, "token revoked");
    return json({ revoked: true });
  }

  /**
   * The shared authorization gate for every /api/internal/* seam (the honest
   * seam, chosen with cloud#55): the general auth + verb gates have already
   * run, but they are NOT sufficient here — a vault owner can mint
   * `vault:<name>:admin` through the public OAuth flow, and these endpoints
   * are the PLATFORM's controls, not the tenant's. So they additionally
   * require the ISSUER'S OWN first-party mint: `client_id ===
   * FIRST_PARTY_CLIENT_ID` (unforgeable — DCR ids are server-generated UUIDs;
   * the claim rides a signature-checked JWT) AND the admin verb for this
   * vault; or the VAULT_AUTH_TOKEN operator bearer (the pre-existing
   * control-plane seam). Everything else → 403.
   *
   * NOT part of the shared wire contract (the bun vault has no such surface);
   * the cloud conformance suite pins it as cloud-runtime surface.
   */
  private internalForbidden(auth: AuthResult, vaultName: string): Response | null {
    const firstParty =
      auth.via === "operator" ||
      (auth.clientId === FIRST_PARTY_CLIENT_ID && hasScopeForVault(auth.scopes, vaultName, "admin"));
    if (firstParty) return null;
    return json(
      {
        error: "Forbidden",
        error_type: "internal_config_forbidden",
        message:
          "Per-vault platform operations (plan caps, snapshots, restore) are driven by the service, not through tenant tokens.",
      },
      403,
    );
  }

  /**
   * GET /api/internal/health?since=YYYY-MM-DD (T-411) — this vault's health
   * counters (health.ts) for each stored day from `since` on (default:
   * yesterday), for the identity worker's on-demand collection (the nightly
   * one rides GET /api/internal/config). Names and counts only.
   */
  private async handleInternalHealth(request: Request): Promise<Response> {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const since = new URL(request.url).searchParams.get("since") ?? utcDay(new Date(Date.now() - 86_400_000));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return json({ error: "since must be YYYY-MM-DD" }, 400);
    return json({ version: versionLabel(this.env.CF_VERSION_METADATA), days: await this.health.read(since), names: await this.names.read(since) });
  }

  /**
   * PUT/GET /api/internal/config — PLATFORM-owned per-vault config: the plan
   * entitlement the Identity Worker pushes on vault creation / plan change /
   * backfill. Fields (all OPTIONAL + independently applied):
   *   - `caps: { notes_bytes, attachment_bytes }` — the TWO-METER budgets;
   *   - `cap_bytes` — the LEGACY single summed cap (back-compat; ignored once
   *     `caps` is set — the DO prefers two-meter);
   *   - `frozen: boolean` — the expired floor (writes → 402);
   *   - `transcription: { enabled, minutes_limit }` — the voice entitlement.
   * Authorization: {@link internalForbidden} (already enforced by the dispatcher).
   */
  private async handleInternalConfig(request: Request): Promise<Response> {
    const shape = () => {
      const dbBytes = Number(this.raw().databaseSize);
      const ent = this.config!.transcription;
      const caps = this.config!.caps;
      return {
        name: this.config!.name,
        /** The per-DO legacy override (null = none). */
        cap_bytes: this.config!.cap_bytes ?? null,
        /** The two-meter budgets (null when the vault is legacy/un-pushed). */
        caps: caps ?? null,
        /** The STORED expired-floor flag (enforced only in paid mode — see
         *  isFrozen). Reported raw so the reconciler converges it. */
        frozen: this.storedFrozen(),
        /** The owner's account is closed (delete requested) — tenants get 401. */
        closed: this.config!.closed === true,
        /** The vault is deleted, undoable until `deleted_until` (T-700 F3) — tenants get 410. */
        deleted: this.config!.deleted === true,
        deleted_until: this.config!.deleted === true ? (this.config!.deleted_until ?? null) : null,
        /** The effective SUMMED cap (two-meter sum → legacy → env → 1 GiB). */
        resolved_cap_bytes: this.capBytes(),
        used_bytes: usedBytes(dbBytes, this.r2Bytes),
        /**
         * The usage SPLIT behind used_bytes — the daily usage rollup (identity
         * worker USAGE_CRON) GETs these and writes them to D1 `vault_usage`.
         * Same live numbers the cap gate uses: SQLite databaseSize + R2 meter.
         */
        db_bytes: dbBytes,
        r2_bytes: this.r2Bytes,
        /**
         * Voice entitlement + the monthly minutes meter (cloud#56). The usage
         * rollup reads `transcribe_minutes` (this UTC month, month-normalized)
         * into D1 alongside the byte split; `transcription_*` echo the pushed
         * plan entitlement so the admin console can render it.
         */
        transcription_enabled: ent?.enabled ?? false,
        transcribe_minutes_limit: ent?.minutes_limit ?? 0,
        transcribe_minutes: this.usedMinutesThisMonth(),
        /**
         * Notes whose last write fell in the 24 hours before this read — the
         * identity worker's daily ops line ("active vaults", "notes changed").
         * A count only, never ids or content. One indexed range count
         * (idx_notes_updated_ms). null if the count fails.
         */
        notes_changed_24h: this.notesChangedSince(Date.now() - 24 * 60 * 60 * 1000),
      };
    };

    if (request.method === "GET") {
      // The health counters (T-411, health.ts) ride the nightly usage read, so
      // collecting them costs the identity worker no extra wake or subrequest.
      // Yesterday and today: the rollup runs at 03:30 UTC, so yesterday is
      // complete; today's partial count is replaced by tomorrow's read.
      const since = utcDay(new Date(Date.now() - 86_400_000));
      return json({
        ...shape(),
        // The name counts ride along (T-456): identity copies them into D1 as `name:` rows (health-counters.ts).
        health: { version: versionLabel(this.env.CF_VERSION_METADATA), days: await this.health.read(since), names: await this.names.read(since) },
      });
    }
    if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);

    let body: {
      cap_bytes?: unknown;
      caps?: unknown;
      frozen?: unknown;
      transcription?: unknown;
      closed?: unknown;
      deleted?: unknown;
      deleted_until?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }

    // Every field is OPTIONAL and independently applied — a plan change pushes
    // caps + transcription + frozen; older callers may send only cap_bytes. At
    // least one must be present so an empty PUT is an obvious client error.
    const hasCap = body.cap_bytes !== undefined;
    const hasCaps = body.caps !== undefined;
    const hasFrozen = body.frozen !== undefined;
    const hasTranscription = body.transcription !== undefined;
    const hasClosed = body.closed !== undefined;
    const hasDeleted = body.deleted !== undefined;
    if (!hasCap && !hasCaps && !hasFrozen && !hasTranscription && !hasClosed && !hasDeleted) {
      return json({ error: "provide caps, cap_bytes, frozen, transcription, closed, and/or deleted" }, 400);
    }
    if (hasClosed && typeof body.closed !== "boolean") {
      return json({ error: "closed must be a boolean" }, 400);
    }
    if (hasDeleted && typeof body.deleted !== "boolean") {
      return json({ error: "deleted must be a boolean" }, 400);
    }
    if (body.deleted_until !== undefined && (body.deleted !== true || typeof body.deleted_until !== "string" || !Number.isFinite(Date.parse(body.deleted_until)))) {
      return json({ error: "deleted_until must be an ISO time, sent with deleted: true" }, 400);
    }

    if (hasCaps) {
      const parsed = this.parsePlanCaps(body.caps);
      if ("error" in parsed) return json({ error: parsed.error }, 400);
      this.config!.caps = parsed.value;
    }

    if (hasCap) {
      const cap = body.cap_bytes;
      if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap <= 0) {
        return json({ error: "cap_bytes must be a positive integer" }, 400);
      }
      this.config!.cap_bytes = cap;
    }

    if (hasFrozen) {
      if (typeof body.frozen !== "boolean") return json({ error: "frozen must be a boolean" }, 400);
      this.config!.frozen = body.frozen;
    }

    if (hasTranscription) {
      const ent = this.parseTranscriptionEntitlement(body.transcription);
      if ("error" in ent) return json({ error: ent.error }, 400);
      this.config!.transcription = ent.value;
    }

    const wasLocked = this.config!.closed === true || this.config!.deleted === true;
    if (hasClosed) {
      if (body.closed === true) this.config!.closed = true;
      else delete this.config!.closed;
    }
    // `deleted` is independent of `closed`: a push of one never touches the other (T-700 F3).
    if (hasDeleted) {
      if (body.deleted === true) {
        this.config!.deleted = true;
        if (typeof body.deleted_until === "string") this.config!.deleted_until = body.deleted_until;
      } else {
        delete this.config!.deleted;
        delete this.config!.deleted_until;
      }
    }
    const closing = !wasLocked && (this.config!.closed === true || this.config!.deleted === true);

    await this.ctx.storage.put("config", this.config);
    if (closing) {
      // Live streams authed BEFORE the close must end now too, not at their
      // next wake: close every WS (4401, the binding's unauthorized code) and
      // end every SSE stream. The manager re-attaches its hooks lazily on the
      // next register, so a later re-open needs nothing special.
      const why = this.config!.deleted === true ? "vault deleted" : "account closed";
      for (const ws of this.ctx.getWebSockets()) this.closeWs(ws, 4401, why);
      this.subManager.shutdown();
    }
    return json(shape());
  }

  /** Validate the pushed two-meter `{ notes_bytes, attachment_bytes }`. Notes
   *  must be a positive integer; attachment a NON-negative integer (0 = the
   *  notes-only tier). */
  private parsePlanCaps(raw: unknown): { value: PlanCaps } | { error: string } {
    if (typeof raw !== "object" || raw === null) {
      return { error: "caps must be an object { notes_bytes, attachment_bytes }" };
    }
    const r = raw as { notes_bytes?: unknown; attachment_bytes?: unknown };
    const notes = r.notes_bytes;
    const attach = r.attachment_bytes;
    if (typeof notes !== "number" || !Number.isSafeInteger(notes) || notes <= 0) {
      return { error: "caps.notes_bytes must be a positive integer" };
    }
    if (typeof attach !== "number" || !Number.isSafeInteger(attach) || attach < 0) {
      return { error: "caps.attachment_bytes must be a non-negative integer" };
    }
    return { value: { notes_bytes: notes, attachment_bytes: attach } };
  }

  /** Validate the pushed `{ enabled, minutes_limit }` entitlement. */
  private parseTranscriptionEntitlement(
    raw: unknown,
  ): { value: TranscriptionEntitlement } | { error: string } {
    if (typeof raw !== "object" || raw === null) {
      return { error: "transcription must be an object { enabled, minutes_limit }" };
    }
    const r = raw as { enabled?: unknown; minutes_limit?: unknown };
    if (typeof r.enabled !== "boolean") {
      return { error: "transcription.enabled must be a boolean" };
    }
    const limit = r.minutes_limit;
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) {
      return { error: "transcription.minutes_limit must be a non-negative number" };
    }
    return { value: { enabled: r.enabled, minutes_limit: limit } };
  }

  /**
   * POST /api/internal/snapshot — take a GFS snapshot of this vault (Wave 4e;
   * see snapshots.ts for the full promotion/retention algorithm). Body:
   * `{ retention: { daily, weekly, monthly } }` — the identity worker derives
   * the policy from the owner's plan (paid 14/8/12; free 0/1/0) so the DO
   * stays plan-agnostic. Flow: rank the would-be snapshot against the
   * manifest → skip if no rank is retained under the policy (a free vault
   * exports once per ISO week, not nightly) → export-engine → tar → R2 write
   * (`vault-<name>/snapshots/<server-ts>.tar` — server-derived key, same
   * anti-pinning rule as exports) → list-based prune → manifest write.
   * Returns the post-run manifest so the caller (the sweep) can mirror it to
   * D1 in one hop. Snapshots never touch the r2_bytes cap meter (no
   * meterAdd/meterSub — quota honesty, pinned by the conformance suite).
   *
   * CONCURRENCY: runs are SERIALIZED per vault ({@link snapshotQueue}). The
   * manifest read-modify-write + list-based prune spans many awaits (R2 I/O
   * does not hold the DO's input gate), and two interleaved runs each pruned
   * the other's new tarball and published a manifest naming a deleted one.
   * The nightly sweep and POST /ops/snapshot-run (T-318) can overlap, so the
   * queue is load-bearing. A queue, not blockConcurrencyWhile: the vault keeps
   * serving reads and writes while a snapshot exports.
   */
  private handleSnapshot(request: Request, vaultName: string): Promise<Response> {
    const run = this.snapshotQueue.then(() => this.takeSnapshot(request, vaultName));
    // The tail settles to undefined either way: it never holds the Response.
    this.snapshotQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The tail of this instance's snapshot queue (see handleSnapshot). */
  private snapshotQueue: Promise<unknown> = Promise.resolve();

  private async takeSnapshot(request: Request, vaultName: string): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let body: { retention?: unknown };
    try {
      body = (await request.json()) as { retention?: unknown };
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }
    const checked = validateRetention(body.retention);
    if ("error" in checked) return json({ error: checked.error }, 400);
    const { policy } = checked;

    // A corrupt manifest THROWS here (→ the router's 500) rather than being
    // read as empty — an empty read would mass-prune every existing tarball.
    const manifest = await loadManifest(this.env.ATTACHMENTS, vaultName);
    const now = new Date();
    const ranks = ranksFor(now, manifest.snapshots);
    if (!wouldRetain(ranks, policy)) {
      // Nothing this snapshot could be retained AS — don't do the export work
      // the prune would immediately discard (the free-tier nightly no-op).
      return json({ skipped: true, reason: "no_retained_rank", ranks, manifest: manifest.snapshots });
    }

    // T-700 F2: the tar names the vault's attachment files without carrying them (file-release.ts). Requests run
    // during the export's awaits, so a row the tar holds can be deleted before the listing reads the rows: every file
    // released since the export started goes into the sidecar too, or the sweep below would take a file this tar
    // needs.
    const exportStartedAt = Date.now();
    const { entries, stats } = await collectExportEntries(this.store, this.exportOpts(vaultName, {}));
    const sizes = await listAttachmentObjects(this.env.ATTACHMENTS, vaultName);
    const listing = buildAttachmentListing(this.store.db as never, vaultName, sizes);
    await this.fileReleases;
    const named = new Set(listing.keys);
    for (const k of this.pendingFiles.keysReleasedSince(exportStartedAt)) named.add(k);
    listing.keys = [...named].sort();
    entries.push({ name: ATTACHMENTS_NDJSON, bytes: new TextEncoder().encode(listing.ndjson) });
    const tar = toTar(entries);
    // Server-derived key (never caller input) — lexicographic order is
    // chronological, and a caller can't mint a key that outsorts the prune.
    const ts = now.toISOString().replace(/[:.]/g, "-");
    const key = `${snapshotPrefix(vaultName)}${ts}.tar`;
    // Deliberately NO meterAdd — snapshots are outside the tenant quota.
    await this.env.ATTACHMENTS.put(key, tar);
    // The tar first, then its file list: a sidecar never names files for a tar that isn't there.
    const sidecar: FilesSidecar = { version: 1, snapshot: key, keys: listing.keys };
    await this.env.ATTACHMENTS.put(filesSidecarKey(key), JSON.stringify(sidecar));

    const entry: SnapshotEntry = { key, taken_at: now.toISOString(), bytes: tar.byteLength, notes: stats.notes, ranks };
    // How many entries needed a PAX path record (count only, never names):
    // before T-318 any one of them failed the snapshot.
    const longPaths = entries.filter((e) => needsPaxPath(e.name)).length;
    if (longPaths > 0) console.log(`[snapshot ${vaultName}] long_paths=${longPaths}`);
    // Same-millisecond double snapshot overwrites one R2 key — keep the
    // manifest consistent with that (replace, never duplicate, the entry).
    manifest.snapshots = manifest.snapshots.filter((s) => s.key !== key);
    manifest.snapshots.push(entry);

    const retained = retainedKeys(manifest.snapshots, policy);
    const pruned = await pruneSnapshotTarballs(this.env.ATTACHMENTS, vaultName, retained);
    manifest.snapshots = manifest.snapshots
      .filter((s) => retained.has(s.key))
      .sort((a, b) => (a.taken_at < b.taken_at ? -1 : a.taken_at > b.taken_at ? 1 : 0));
    await saveManifest(this.env.ATTACHMENTS, manifest);
    // The snapshot's last R2 write: a destroy during the export/prune awaits
    // must not leave the tarball or the manifest behind.
    const late = await this.refuseLateWrite(vaultName);
    if (late) return late;

    if (pruned.length > 0) console.log(`[snapshot-prune ${vaultName}] deleted ${pruned.length} stale snapshot(s)`);
    // The released files no snapshot names any more go now. A failed sweep never fails the snapshot: the next one
    // sweeps again.
    let filesSwept = 0;
    try {
      filesSwept = (await this.sweepReleasedFiles(vaultName)).deleted;
    } catch (e) {
      console.warn(`[file-release ${vaultName}] sweep failed:`, errText(e));
    }
    return json({ skipped: false, entry, pruned, files_swept: filesSwept, long_paths: longPaths, manifest: manifest.snapshots });
  }

  /** GET /api/internal/snapshots — the manifest (restore points), for the
   *  console History surface + restore-time validation. */
  private async handleListSnapshots(request: Request, vaultName: string): Promise<Response> {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const manifest = await loadManifest(this.env.ATTACHMENTS, vaultName);
    return json({ vault: vaultName, snapshots: manifest.snapshots });
  }

  /**
   * POST /api/internal/restore — replay a SOURCE vault's snapshot tarball into
   * THIS vault (the restore target), REPLACING its content (blow-away import:
   * that's what clears whatever the target held so the restored vault
   * equals the snapshot exactly). Body:
   * `{ source_vault: string, snapshot_key: string }`.
   *
   * Trust model: only the platform reaches this (the /api/internal/* gate).
   * The identity worker enforces the user-facing boundary FIRST — session +
   * CSRF + ownership of the SOURCE vault + paid plan + vault-count cap — then
   * creates the new target vault and calls here with a first-party admin
   * token for the TARGET. DO-side guards (defense in depth):
   *   - the target can never be the source (a restore NEVER overwrites the
   *     original vault — 400),
   *   - `snapshot_key` must live under the source's snapshots/ prefix (no
   *     arbitrary R2 reads through this endpoint).
   *
   * The cap gate is deliberately not consulted (internal dispatch precedes
   * it): a restore larger than the target's plan cap lands fully and leaves
   * the vault over-cap → write-limited by the existing cap machinery, exactly
   * the documented downgrade posture (reads/export always work).
   */
  private async handleRestore(request: Request, vaultName: string): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let body: { source_vault?: unknown; snapshot_key?: unknown };
    try {
      body = (await request.json()) as { source_vault?: unknown; snapshot_key?: unknown };
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }
    const source = typeof body.source_vault === "string" ? body.source_vault.toLowerCase() : "";
    const key = typeof body.snapshot_key === "string" ? body.snapshot_key : "";
    if (!source || !key) return json({ error: "source_vault and snapshot_key are required" }, 400);
    if (source === vaultName) {
      return json(
        { error: "Refusing to restore a vault onto itself — restore targets are always new vaults.", error_type: "restore_into_self" },
        400,
      );
    }
    if (!key.startsWith(snapshotPrefix(source)) || !key.endsWith(".tar")) {
      return json({ error: "snapshot_key is not a snapshot of source_vault", error_type: "invalid_snapshot_key" }, 400);
    }

    const obj = await this.env.ATTACHMENTS.get(key);
    if (!obj) return json({ error: "Snapshot not found", error_type: "snapshot_not_found" }, 404);
    const tarBytes = new Uint8Array(await obj.arrayBuffer());

    return this.underImportLock("restore", () => this.replayRestore(vaultName, source, key, tarBytes));
  }

  /** The restore replay proper, under the import lock (see {@link underImportLock}). */
  private async replayRestore(vaultName: string, source: string, key: string, tarBytes: Uint8Array): Promise<Response> {
    // Chunked like the import door (T-318): a big snapshot hit the same ~30 s
    // storage-transaction reset. The wipe keeps files: a retry's rows come back
    // to the same paths, and the copy below rewrites them.
    let stats;
    let format;
    this.store.keepAttachmentFiles = true;
    try {
      ({ stats, format } = await restoreFromTar(this.store, tarBytes, { checkpoint: this.replayCheckpoint }));
    } finally {
      this.store.keepAttachmentFiles = false;
    }
    const files = await this.restoreFiles(vaultName, source, tarBytes);
    await this.settleFilesAfterReplay(vaultName);
    // Like import: the blow-away wiped whatever the target held +
    // its DEFAULT_VAULT_DESCRIPTION, and this vault now carries a snapshot's worth of
    // real content — so the connected AI should LEARN it, not re-seed. Flip the
    // vault-info description to IMPORTED_VAULT_DESCRIPTION (same config seam).
    this.config!.description = IMPORTED_VAULT_DESCRIPTION;
    await this.ctx.storage.put("config", this.config);
    console.log(
      `[restore ${vaultName}] from=${key} notes_created=${stats.notes_created} notes_wiped=${stats.notes_wiped} ` +
        `schemas=${stats.schemas_restored} links=${stats.links_restored} attachments_referenced=${stats.attachments_restored} ` +
        `files_copied=${files.copied} files_released=${files.released} files_missing=${files.missing}`,
    );
    await this.putImportState({ kind: "restore", state: "done", notes: stats.notes_created });
    return json({
      restored: true,
      source_vault: source,
      snapshot_key: key,
      /** The snapshot's export format. 1: taken before snapshots were format 2 (T-700), so a list inside a list
       *  (a signed applet approval's tags, a nested list field) came back as comma-joined text. */
      export_format_version: format,
      /** The attachment files (T-700 F2): copied from the source vault, let go on purpose, or not found. */
      files,
      stats: {
        notes_created: stats.notes_created,
        notes_updated: stats.notes_updated,
        notes_wiped: stats.notes_wiped,
        schemas_restored: stats.schemas_restored,
        links_restored: stats.links_restored,
        /** Attachment ROWS restored; their files are counted in `files`. */
        attachments_referenced: stats.attachments_restored,
        skipped_links: stats.skipped_links.length,
        skipped_sidecars: stats.skipped_sidecars.length,
      },
    });
  }

  /**
   * Copy a restored snapshot's attachment files into this vault (T-700 F2). The tar carries no file bytes; each
   * restored row's file is read from the SOURCE vault's own attachments prefix and written to this vault's, through a
   * FixedLengthStream (an R2 stream put needs its length), and metered here. A file goes on until a sweep deletes it,
   * so a file deleted after the snapshot still comes back.
   *
   * Scope: every source key is `r2Key(source, path)` for a path that {@link isSafeAttachmentPath} accepts. Nothing in
   * the tar names a key: `source` is the vault whose snapshot this is (handleRestore checked the key's prefix, and
   * identity checked the owner), so a restore reads that vault's files and no other's.
   *
   * Counts: `copied`; `released`, a file let go on purpose (discarded after transcription); `missing`, a row whose file
   * the source no longer has (`missing_paths`, at most 100). An older snapshot (no `.parachute/attachments.ndjson`)
   * restores the same way, from its rows.
   */
  private async restoreFiles(
    vaultName: string,
    source: string,
    tarBytes: Uint8Array,
  ): Promise<{ copied: number; released: number; missing: number; missing_paths?: string[] }> {
    const listingEntry = parseTarBinary(tarBytes).find((e) => e.name === ATTACHMENTS_NDJSON);
    const releasedInListing = new Set(
      listingEntry ? parseAttachmentListing(new TextDecoder().decode(listingEntry.bytes)).filter((r) => r.released).map((r) => r.path) : [],
    );
    const rows = this.store.db
      .prepare(`SELECT path, MAX(${HOLDS_FILE}) AS holds, MAX(mime_type) AS mime_type FROM attachments GROUP BY path ORDER BY path`)
      .all() as Array<{ path: string; holds: number; mime_type: string }>;
    // A retry finds some files already here (metered when they landed): one list, not a HEAD per file.
    const already = await listAttachmentObjects(this.env.ATTACHMENTS, vaultName);
    let copied = 0;
    let released = 0;
    const missing: string[] = [];
    for (const row of rows) {
      if (row.holds !== 1 || releasedInListing.has(row.path)) {
        released++;
        continue;
      }
      if (!isSafeAttachmentPath(row.path)) {
        missing.push(row.path);
        continue;
      }
      const target = r2Key(vaultName, row.path);
      if (already.has(target)) {
        copied++;
        continue;
      }
      const obj = await this.env.ATTACHMENTS.get(r2Key(source, row.path));
      if (!obj) {
        missing.push(row.path);
        continue;
      }
      const fixed = new FixedLengthStream(obj.size);
      const pump = obj.body.pipeTo(fixed.writable);
      pump.catch(() => {}); // a failed put rejects below; the pump's own rejection must not go unhandled
      await Promise.all([
        this.env.ATTACHMENTS.put(target, fixed.readable, {
          httpMetadata: { contentType: obj.httpMetadata?.contentType ?? row.mime_type ?? "application/octet-stream" },
        }),
        pump,
      ]);
      await this.meterAdd(obj.size);
      copied++;
    }
    if (missing.length > 0) {
      console.warn(`[restore ${vaultName}] files_missing=${missing.length}`);
    }
    return {
      copied,
      released,
      missing: missing.length,
      ...(missing.length > 0 ? { missing_paths: missing.slice(0, 100) } : {}),
    };
  }

  /**
   * POST /api/internal/import — the user-facing IMPORT door's engine (the other
   * half of the export door). Body: the raw bytes of a Parachute portable-md
   * export tarball (a user upload). Replays it into THIS vault (a freshly
   * created target) via core's `importVault` with `{ blowAway: true }` — the
   * SAME engine/source as snapshot restore, differing only in the tar's origin
   * (upload vs R2) and that this path PRESERVES attachment binaries.
   *
   * Trust model: identical to {@link handleRestore} — only the platform reaches
   * here (the /api/internal/* first-party gate). The identity worker enforces
   * the user-facing boundary FIRST (session + CSRF + same-origin + vault-name
   * validation + plan vault-count cap) and creates the target vault before
   * calling here.
   *
   * Size guard: a body over `MAX_IMPORT_BYTES` is refused with a distinct 413
   * `import_too_large` — Content-Length first (before buffering), and enforced
   * again while reading for an absent/untrusted length. Blow-away precedes the
   * cap gate exactly like restore: an import larger than the target's plan cap
   * lands fully and leaves the vault over-cap → write-limited (reads/export
   * untouched), the documented downgrade posture.
   */
  private async handleImport(request: Request, vaultName: string): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

    // Content-Length pre-check: refuse an oversize body before a byte is read.
    // Discard the (unread) upload stream so nothing dangles once we respond.
    const declared = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_IMPORT_BYTES) {
      await request.body?.cancel().catch(() => {});
      return this.importTooLargeResponse();
    }

    let tarBytes: Uint8Array;
    try {
      tarBytes = await readCappedBody(request, MAX_IMPORT_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) return this.importTooLargeResponse();
      return json({ error: "Could not read the import body", error_type: "import_read_failed" }, 400);
    }
    if (tarBytes.byteLength === 0) return json({ error: "Empty import body", error_type: "import_empty" }, 400);

    // The console's attempt id: opaque, bounded, recorded with the state.
    const importId = (request.headers.get("x-parachute-import-id") ?? "").slice(0, 100) || undefined;
    const ifUnwritten = request.headers.get("x-parachute-import-if-unwritten") === "1";
    return this.underImportLock("import", () => this.replayImport(vaultName, tarBytes), importId, ifUnwritten);
  }

  /**
   * Run one import or restore replay under the import lock (T-318; see
   * `importRun`), recording its progress in {@link IMPORT_STATE_KEY}. A second
   * replay while one runs gets 503 `import_in_progress` (the fetch gate
   * refuses most; this catches two that passed it before either took the
   * lock). The lock covers the whole request — the R2 writes of attachment
   * binaries and the config write too — and is released however it ends.
   * `replay` records "done" itself; a 4xx it returns or anything it throws
   * records "failed". `ifUnwritten` (the operator's import, T-379) refuses when
   * someone has written since the last replay: checked here, after the drain, so
   * no write can slip between the check and the wipe. It leaves the record alone.
   */
  private async underImportLock(
    kind: ImportStateRecord["kind"],
    replay: () => Promise<Response>,
    importId?: string,
    ifUnwritten = false,
  ): Promise<Response> {
    if (this.importRun) return importInProgressResponse();
    this.importRun = kind;
    this.importGeneration++;
    this.importStartedAt = new Date().toISOString();
    this.importId = importId;
    try {
      // Drain: the lock now refuses new requests, but one that began before it
      // could resume during a checkpoint and see a half-imported vault. Wait
      // for them (this request is the one left). A running alarm gets a short
      // wait too; one still parked in model inference after that (whisper can
      // take minutes) drops its results when it resumes (alarmMustYield).
      const started = Date.now();
      for (;;) {
        const waited = Date.now() - started;
        const requestsBusy = this.inflight > 1;
        const alarmBusy = this.alarmRunning && waited < IMPORT_ALARM_WAIT_MS;
        if (!requestsBusy && !alarmBusy) break;
        if (waited > IMPORT_DRAIN_MAX_MS) {
          return json({ error: "This vault is busy. Try again in a minute.", error_type: "vault_busy" }, 503);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (this.destroyed) return json({ error: "Gone", error_type: "vault_destroyed" }, 410);
      if (ifUnwritten && (await this.isWritten())) return vaultInUseResponse();
      await this.ctx.storage.delete(WRITTEN_SINCE_IMPORT_KEY);
      this.writtenSinceImport = false;
      await this.putImportState({ kind, state: "running" });
      let res: Response;
      try {
        res = await replay();
      } catch (err) {
        // A replay that threw may have replaced part of the vault: what was queued for the old one goes.
        await clearOutbox(this.ctx.storage as never).catch(() => {});
        throw err;
      }
      // T-668 3.1: an imported or restored vault never sends what was queued in the vault it replaced; a refused one
      // (the vault unchanged) keeps its reminders.
      if (res.ok) await clearOutbox(this.ctx.storage as never);
      if (!res.ok) await this.putImportState({ kind, state: "failed", error_type: `status_${res.status}` });
      return res;
    } catch (err) {
      await this.putImportState({ kind, state: "failed", error_type: "exception" }).catch(() => {});
      throw err;
    } finally {
      this.importRun = null;
    }
  }

  /** Mirror of {@link HISTORY_KEEP_ALL_KEY}, loaded by ensureState before the store is used. */
  private historyKeepAll = false;

  /** Whether any note here has a history-import receipt (a graft landed). False on a vault whose schema predates them. */
  private holdsHistoryReceipts(): boolean {
    try {
      return this.raw().exec("SELECT 1 FROM history_import_receipts LIMIT 1").toArray().length > 0;
    } catch (err) {
      // Only a schema from before the table is "no receipts". Anything else is said, not swallowed.
      if (!/no such table/i.test(errText(err))) console.warn(`event=history_receipts_unreadable error=${errText(err).slice(0, 120)}`);
      return false;
    }
  }

  /**
   * The cap the database is held to for a history graft: the plan's notes meter, or, on a vault with no plan caps
   * pushed, what its whole-storage cap leaves once its files are counted (the cap `capBlockIfFull` blocks writes at).
   * Every vault has one.
   */
  private historyNotesCap(): number {
    return this.planCaps()?.notes_bytes ?? Math.max(0, this.capBytes() - this.r2Bytes);
  }

  /** Put the store on the policy this vault runs: keep-all after a history import, else core's defaults. */
  private applyHistoryPolicy(): void {
    this.store.setHistoryPolicy(this.historyKeepAll ? HISTORY_KEEP_ALL_POLICY : undefined);
  }

  /** Cache of {@link WRITTEN_SINCE_IMPORT_KEY}; undefined until first read in this instance. */
  private writtenSinceImport: boolean | undefined;

  private async isWritten(): Promise<boolean> {
    this.writtenSinceImport ??= (await this.ctx.storage.get<boolean>(WRITTEN_SINCE_IMPORT_KEY)) === true;
    return this.writtenSinceImport;
  }

  /** Durable before the write it stands for runs. One put per vault until the next replay. */
  private async markWritten(): Promise<void> {
    if (await this.isWritten()) return;
    this.writtenSinceImport = true;
    await this.ctx.storage.put(WRITTEN_SINCE_IMPORT_KEY, true);
  }

  /** TEST-ONLY: see {@link __setTestImportCheckpoint}. Undefined on every deployed path. */
  private testImportCheckpoint?: () => Promise<void>;

  /** The checkpoint a replay awaits: the real yield, then the test hook if one is set. */
  private replayCheckpoint = async (): Promise<void> => {
    await importCheckpoint();
    if (this.testImportCheckpoint) await this.testImportCheckpoint();
  };

  /** Start time and console attempt id of the current (or last) replay in this instance. */
  private importStartedAt = "";
  private importId: string | undefined;

  private async putImportState(rec: Omit<ImportStateRecord, "started_at" | "finished_at">): Promise<void> {
    const full: ImportStateRecord = {
      ...rec,
      ...(this.importId ? { import_id: this.importId } : {}),
      started_at: this.importStartedAt,
      ...(rec.state === "running" ? {} : { finished_at: new Date().toISOString() }),
    };
    await this.ctx.storage.put(IMPORT_STATE_KEY, full);
  }

  /**
   * GET /api/internal/import-status — did the last import or restore land?
   * The console asks when its import request came back as an error (the
   * object can be reset after the replay committed, before it answered).
   * `running` while the lock is held; `interrupted` for a record left
   * "running" by an instance that no longer exists; `none` before any
   * import. Counts only.
   */
  private async handleImportStatus(request: Request): Promise<Response> {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const rec = (await this.ctx.storage.get<ImportStateRecord>(IMPORT_STATE_KEY)) ?? null;
    if (this.importRun) {
      return json({
        state: "running",
        kind: this.importRun,
        ...(this.importId ? { import_id: this.importId } : {}),
        started_at: this.importStartedAt,
      });
    }
    if (!rec) return json({ state: "none" });
    if (rec.state === "running") return json({ ...rec, state: "interrupted" });
    return json(rec);
  }

  /**
   * POST /api/internal/import-file — one attachment binary that did not fit the
   * 50 MiB import (T-379; identity's /ops/vault-import/file). Multipart: `path`,
   * `sha256`, `file`. The path must be one the vault already has a row for, the
   * bytes must match the digest, and it never overwrites: the same bytes again
   * answer 200 `already` (a retry), different ones 409. Body fields, not the URL,
   * so a file's name stays out of the request logs.
   */
  private async handleImportFile(request: Request, vaultName: string): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const declared = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_IMPORT_BYTES + IMPORT_FILE_FORM_OVERHEAD) {
      await request.body?.cancel().catch(() => {});
      return this.importTooLargeResponse();
    }
    const form = await request.formData().catch(() => null);
    if (!form) return json({ error: "Could not read the file", error_type: "import_read_failed" }, 400);
    const path = form.get("path");
    const sha256 = form.get("sha256");
    const file = form.get("file");
    if (typeof path !== "string" || !path || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || !(file instanceof File)) {
      return json({ error: "path, sha256 (hex) and file are required", error_type: "import_file_invalid" }, 400);
    }
    if (file.size > MAX_IMPORT_BYTES) return this.importTooLargeResponse();
    const known = this.raw().exec("SELECT 1 FROM attachments WHERE path = ? LIMIT 1", path).toArray().length > 0;
    if (!known) return json({ error: "No attachment row has this path", error_type: "import_file_unknown" }, 404);

    const key = r2Key(vaultName, path);
    const existing = await this.env.ATTACHMENTS.head(key);
    if (existing) {
      if (existing.size === file.size && hexOf(existing.checksums.sha256) === sha256) {
        return json({ written: false, already: true, size: existing.size });
      }
      return json({ error: "A different file is already stored at this path", error_type: "import_file_conflict" }, 409);
    }
    const gated = this.attachmentMintGate(file.size);
    if (gated) return gated;
    const bytes = await file.arrayBuffer();
    if (hexOf(await crypto.subtle.digest("SHA-256", bytes)) !== sha256) {
      return json({ error: "The file does not match its sha256", error_type: "import_file_digest" }, 400);
    }
    const contentType = MIME_TYPES[extLower(path)] ?? "application/octet-stream";
    await this.env.ATTACHMENTS.put(key, bytes, { httpMetadata: { contentType }, sha256 });
    const late = await this.refuseLateWrite(vaultName, key);
    if (late) return late;
    await this.meterAdd(bytes.byteLength);
    return json({ written: true, size: bytes.byteLength }, 201);
  }

  /**
   * GET /api/internal/import-check — what the vault holds after an operator
   * import: notes, attachment rows, how many of those rows have no file in R2
   * yet (T-379), and whether anyone has written since (see
   * {@link WRITTEN_SINCE_IMPORT_KEY}). Counts only. Lists the prefix rather than
   * one HEAD per row.
   */
  private async handleImportCheck(request: Request, vaultName: string): Promise<Response> {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const raw = this.raw();
    const notes = raw.exec("SELECT COUNT(*) AS n FROM notes").one().n as number;
    const paths = raw.exec("SELECT DISTINCT path FROM attachments").toArray().map((r) => r.path as string);
    const prefix = r2Key(vaultName, "");
    const stored = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.env.ATTACHMENTS.list({ prefix, ...(cursor ? { cursor } : {}) });
      for (const o of page.objects) stored.add(o.key.slice(prefix.length));
      if (!page.truncated) break;
      cursor = page.cursor;
    }
    return json({
      notes,
      attachments: paths.length,
      files_stored: stored.size,
      missing_files: paths.filter((p) => !stored.has(p)).length,
      written_since_import: await this.isWritten(),
      r2_bytes: this.r2Bytes,
    });
  }

  /**
   * POST /api/internal/history-import — graft a batch of a box's note history
   * behind the notes' current state (T-450; history-graft.ts has the rules).
   * GET — the history import's status, counts only.
   *
   * The lock: once the body is read there is no `await` until the answer is
   * built, so no other request interleaves; each note is its own transaction,
   * inside ONE outer `transactionSync` for the whole batch (DO transactions nest
   * as savepoints: an inner rollback undoes only its note, the outer one undoes
   * everything). The outer one is rolled back for a dry run, so it reports
   * exactly what a real run would, and for a batch that grafts a note and would
   * leave the database above 90% of its cap ({@link historyNotesCap}: every
   * vault has one): internal routes skip the cap gate, and a vault over its cap
   * answers every owner write 413. (Checked: `sql.databaseSize` read inside an
   * open transaction counts that transaction's pages, and falls back when it
   * rolls back.)
   *
   * Keep-all is turned on only by a batch that grafted at least one note, right
   * after the outer transaction commits and in the SAME synchronous turn:
   * `storage.put` first (its promise awaited only afterwards), then the
   * in-memory mirror and the store's policy. A SQLite-backed Durable Object keeps its KV pairs
   * in the same database (`_cf_KV`) and commits every write made with no
   * intervening `await` as one atomic batch (workerd names this "Durable
   * Objects' automatic atomic write coalescing"), so the flag and the grafted
   * rows land together or not at all. A batch that grafts nothing, or is
   * refused, leaves the flag as it was.
   *
   * Never marks the vault written (internal paths skip markWritten), fires no
   * hook or live event, never touches a `notes` row.
   */
  private async handleHistoryImport(request: Request): Promise<Response> {
    if (request.method === "GET") {
      return json({
        ...graftStatus(this.shim),
        keep_all: this.historyKeepAll,
        database_bytes: Number(this.raw().databaseSize),
        notes_cap_bytes: this.historyNotesCap(),
      });
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    // Said beside the batch, so the identity door can pass the batch's bytes through untouched: `dry_run`, and the
    // run id identity's audit row names. A batch for any other run is refused, so a batch that grafts is always the
    // run its audit row names (the row itself is written before this check, so it records an attempt).
    const params = new URL(request.url).searchParams;
    const dryFlag = params.get("dry_run");
    if (dryFlag !== null && dryFlag !== "true" && dryFlag !== "false") {
      return json({ error: 'dry_run must be "true" or "false"', error_type: "invalid_request" }, 400);
    }
    const dry = dryFlag === "true";
    const statedRun = params.get("run_id");
    const tooLarge = () =>
      json({ error: `A history batch is at most ${GRAFT_MAX_BODY_BYTES / 1048576} MiB`, error_type: "history_import_too_large" }, 413);
    const declared = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > GRAFT_MAX_BODY_BYTES) {
      await request.body?.cancel().catch(() => {});
      return tooLarge();
    }
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(await readCappedBody(request, GRAFT_MAX_BODY_BYTES)));
    } catch (err) {
      if (err instanceof BodyTooLargeError) return tooLarge();
      return json({ error: "Body is not JSON", error_type: "invalid_request" }, 400);
    }
    const parsed = parseGraftBatch(raw);
    if (!parsed.ok) return json({ error: parsed.error, error_type: "invalid_request" }, 400);
    const batch = parsed.value;
    if (statedRun !== batch.run.run_id) {
      return json({ error: "run_id beside the batch (?run_id=) must be the batch's run", error_type: "invalid_request" }, 400);
    }
    const notesCap = this.historyNotesCap();

    // ---- synchronous from here to the answer ----
    const sql = this.raw();
    const txn = <T,>(fn: () => T): T => this.ctx.storage.transactionSync(fn);
    const bytesBefore = Number(sql.databaseSize);
    let bytesAfter = bytesBefore;
    let result: ReturnType<typeof graftBatch> | undefined;
    let overCap = false;
    const rollback = new Error("history import rolled back");
    try {
      txn(() => {
        result = graftBatch(this.shim, txn, batch, { dryRun: dry });
        if (!result.ok) return; // refused before any write
        bytesAfter = Number(sql.databaseSize);
        if (dry) throw rollback;
        // A batch that grafts nothing leaves nothing, by construction: it is rolled back like a dry run (its answer
        // is already made). So a retry or a batch of refused notes is answered as usual and cannot grow the vault,
        // and only a batch that grafts is measured against the share.
        if (result.summary.totals.grafted === 0) throw rollback;
        if (bytesAfter > notesCap * HISTORY_IMPORT_CAP_SHARE) {
          overCap = true;
          throw rollback;
        }
      });
    } catch (err) {
      if (err !== rollback) throw err;
    }
    if (!result!.ok) {
      const refused = result!;
      console.log(`event=history_import_refused status=${refused.status} error_type=${String(refused.body.error_type)}`);
      return json(refused.body, refused.status);
    }
    if (overCap) {
      console.log(`event=history_import_refused status=413 error_type=history_import_over_cap database_bytes_before=${bytesBefore} database_bytes_after=${bytesAfter} notes_cap_bytes=${notesCap}`);
      return json(
        {
          error: `This batch would leave the vault above ${HISTORY_IMPORT_CAP_SHARE * 100}% of its notes storage cap. Nothing changed.`,
          error_type: "history_import_over_cap",
          database_bytes_before: bytesBefore,
          database_bytes_after: bytesAfter,
          notes_cap_bytes: notesCap,
        },
        413,
      );
    }
    const s = result!.summary;
    let keepAllWrite: Promise<void> | null = null;
    if (!dry && s.totals.grafted > 0 && !this.historyKeepAll) {
      // Same synchronous turn as the commit above: see the comment on this method.
      // The durable write first: if applying the policy ever threw, the flag is still on its way to storage (and a
      // vault that holds receipts turns keep-all on at its next load regardless).
      keepAllWrite = this.ctx.storage.put(HISTORY_KEEP_ALL_KEY, true);
      this.historyKeepAll = true;
      this.applyHistoryPolicy();
    }
    // ---- the first await ----
    if (keepAllWrite) await keepAllWrite;
    console.log(
      `event=history_import dry_run=${dry} notes=${s.notes.length} ` +
        GRAFT_OUTCOMES.map((o) => `${o}=${s.totals[o]}`).join(" ") +
        ` blobs_written=${s.blobs_written} versions_written=${s.versions_written} shifted_notes=${s.shifted_notes}` +
        ` database_bytes_before=${bytesBefore} database_bytes=${bytesAfter}`,
    );
    return json({
      ...s,
      database_bytes_before: bytesBefore,
      database_bytes: dry ? bytesAfter : Number(sql.databaseSize),
      notes_cap_bytes: notesCap,
    });
  }

  /** POST /api/internal/history-import/finish — `{ run_id, expect_receipts }`: the run is complete when it holds exactly those receipts. Idempotent. */
  private async handleHistoryImportFinish(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (
      !body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some((k) => k !== "run_id" && k !== "expect_receipts") ||
      typeof body.run_id !== "string" || !/^[0-9a-f]{64}$/.test(body.run_id) ||
      typeof body.expect_receipts !== "number" || !Number.isSafeInteger(body.expect_receipts) || body.expect_receipts < 0
    ) {
      return json({ error: "Body is { run_id: 64 hex, expect_receipts: whole number }", error_type: "invalid_request" }, 400);
    }
    const out = finishRun(this.shim, body.run_id, body.expect_receipts);
    return json(out.body, out.status);
  }

  /** POST /api/internal/history-digest — `{ notes: [{ id, through_ix }] }`: digests and a real read of every body. Read-only. */
  private async handleHistoryDigest(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(await readCappedBody(request, 1024 * 1024)));
    } catch (err) {
      if (err instanceof BodyTooLargeError) return json({ error: "Body over 1 MiB", error_type: "invalid_request" }, 413);
      return json({ error: "Body is not JSON", error_type: "invalid_request" }, 400);
    }
    const parsed = parseDigestQuery(raw);
    if (!parsed.ok) return json({ error: parsed.error, error_type: "invalid_request" }, 400);
    return json({ notes: digestNotes(this.shim, parsed.value) });
  }

  /** The import replay proper, under the import lock (see {@link underImportLock}). */
  private async replayImport(vaultName: string, tarBytes: Uint8Array): Promise<Response> {
    let result;
    // The wipe keeps files (DoSqliteStore.keepAttachmentFiles): the import restores rows to the same paths, and the
    // files it doesn't restore are released below, through the one release path (T-700 F2).
    this.store.keepAttachmentFiles = true;
    try {
      result = await importFromTar(this.store, tarBytes, { checkpoint: this.replayCheckpoint });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[import ${vaultName}] rejected: ${msg}`);
      // A refusal this door words for a person (T-700 F7) carries `reason`, `message` and `hint`, which the identity
      // worker passes on; `detail` (the engine's own words) stays for logs and operators.
      const said = err instanceof ImportRefusal ? { reason: err.reason, message: err.message, hint: err.hint } : {};
      return json({ error: "Not a readable Parachute export", error_type: "import_unreadable", ...said, detail: msg }, 400);
    } finally {
      this.store.keepAttachmentFiles = false;
    }
    const { stats, pending } = result;

    // The blow-away import replaced ALL content (whatever the target held,
    // and its DEFAULT_VAULT_DESCRIPTION), so re-point the vault-info
    // description at IMPORTED_VAULT_DESCRIPTION: this vault ARRIVED with its own
    // notes/tags/history, so a connected AI's first job is to LEARN the shape,
    // not seed one. Same config-write seam as PUT /api/internal/config.
    this.config!.description = IMPORTED_VAULT_DESCRIPTION;
    await this.ctx.storage.put("config", this.config);

    // Write attachment binaries to R2 + meter storage — deferred past the
    // synchronous restoreAttachment seam (the DO can't await R2 mid-engine).
    // The whole tar is ≤ MAX_IMPORT_BYTES in memory, so this is memory-bounded
    // (the export side's streaming concern — unbounded audio × many — doesn't
    // apply to a size-capped upload). Content-type from the extension mirrors
    // the upload path (the storage GET also falls back to it).
    // The replay replaced every row: the meter starts again from the files it writes, as before T-700 F2 (settle
    // recounts it after), so a failure part way never leaves the old content's count stacked under the new.
    this.r2Bytes = 0;
    await this.ctx.storage.put(R2_METER_KEY, 0);
    let attachmentsWritten = 0;
    let attachmentBytes = 0;
    const failedBinaries: string[] = [];
    for (const p of pending) {
      const key = r2Key(vaultName, p.destRelPath);
      const contentType = MIME_TYPES[extLower(p.destRelPath)] ?? "application/octet-stream";
      try {
        await this.env.ATTACHMENTS.put(key, p.bytes, { httpMetadata: { contentType } });
        await this.meterAdd(p.bytes.byteLength);
        attachmentsWritten++;
        attachmentBytes += p.bytes.byteLength;
      } catch (err) {
        failedBinaries.push(p.destRelPath);
        console.warn(
          `[import ${vaultName}] attachment write failed key=${key}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // Blow-away replaced the SQLite content; settle the R2 side: whatever the
    // prior content left that no row holds now is released (kept for any
    // snapshot that names it, else swept now), and the meter is recounted from
    // the files rows hold. `exports/` + `snapshots/` are separate prefixes.
    await this.settleFilesAfterReplay(vaultName);
    // skipped_attachments = engine skips (binary absent from the tar — a rows-
    // only / evicted export) + R2-write failures. 0 on a clean export→import.
    const skippedAttachments = stats.skipped_attachments.length + failedBinaries.length;
    console.log(
      `[import ${vaultName}] notes_created=${stats.notes_created} notes_wiped=${stats.notes_wiped} ` +
        `schemas=${stats.schemas_restored} links=${stats.links_restored} attachment_rows=${stats.attachments_restored} ` +
        `attachments_written=${attachmentsWritten} attachment_bytes=${attachmentBytes} skipped_attachments=${skippedAttachments}`,
    );
    await this.putImportState({
      kind: "import",
      state: "done",
      notes: stats.notes_created,
      skipped_attachments: skippedAttachments,
    });
    return json({
      imported: true,
      /** Convenience top-level count for the identity worker's redirect. */
      notes: stats.notes_created,
      stats: {
        notes_created: stats.notes_created,
        notes_updated: stats.notes_updated,
        notes_wiped: stats.notes_wiped,
        schemas_restored: stats.schemas_restored,
        links_restored: stats.links_restored,
        /** Attachment ROWS restored (from the engine). */
        attachments_restored: stats.attachments_restored,
        /** Attachment BINARIES streamed into R2 (this path preserves files). */
        attachments_written: attachmentsWritten,
        skipped_attachments: skippedAttachments,
        skipped_links: stats.skipped_links.length,
        skipped_sidecars: stats.skipped_sidecars.length,
      },
    });
  }

  /**
   * After a blow-away replay (import or restore, T-700 F2): every object under the attachments prefix that no row
   * holds is released (it may be a file an earlier snapshot names; the sweep right after deletes it if none does),
   * and the storage meter is set to the bytes rows hold, so a retry into the same vault never counts a file twice.
   */
  private async settleFilesAfterReplay(vaultName: string): Promise<void> {
    const objects = await listAttachmentObjects(this.env.ATTACHMENTS, vaultName);
    const prefix = r2Key(vaultName, "");
    const staged = this.attachmentTickets.stagedKeys();
    const now = Date.now();
    let held = 0;
    for (const [key, size] of objects) {
      if (this.fileHeld(key.slice(prefix.length))) {
        held += size;
        this.pendingFiles.remove([key]); // live again, and counted just here
      } else if (staged.has(key)) continue; // a staged upload waits for its finalize (T-646); its own prune owns it
      else if (!this.pendingFiles.has(key)) this.pendingFiles.add(key, size, now);
    }
    this.r2Bytes = held;
    await this.ctx.storage.put(R2_METER_KEY, held);
    await this.holdRetentionCeiling(vaultName);
    try {
      await this.sweepReleasedFiles(vaultName);
    } catch (e) {
      console.warn(`[file-release ${vaultName}] sweep after replay failed:`, errText(e));
    }
  }

  /**
   * POST /api/internal/destroy — irrevocably erase this vault (PR-1 of the
   * vault-delete train, cloud#226). Dispatched from `fetch()` BEFORE
   * `ensureState()` (see that call site's comment) — this method never
   * touches `this.config`/`this.store`, only R2 + DO storage + WS sockets, so
   * running it that early is safe. Body: `{"confirm":"<vault name>"}`, an
   * exact match against the canonical (already-lowercased) vault name —
   * defense-in-depth at the internal seam; the PRIMARY guard is the caller's
   * auth gate (`internalForbidden`, already enforced in `fetch()` before this
   * runs).
   *
   * Sequence (each step precedes the next), run inside a SINGLE
   * `blockConcurrencyWhile` (see below for why):
   *   1. Close every hibernatable WebSocket with 1001 (Going Away) — live-
   *      query sockets die now rather than lingering to their TTL.
   *   2. Purge every R2 object under `vault-<name>/` — ONE prefix covers all
   *      three families (attachments/, snapshots/, exports/) via
   *      {@link purgePrefix}. The trailing slash
   *      is load-bearing: `vault-foo/` must never also match `vault-foobar/`.
   *   3. `deleteAlarm()` THEN `deleteAll()` — `deleteAll()` does NOT clear a
   *      pending alarm, and this DO arms transcription/embedding alarms that
   *      must not fire against a destroyed vault.
   *      Then the erase mark (`appKeys.markDestroyed`, T-592): the one key
   *      left, so tokens from before now stay refused after a cold wake.
   *   4. Set `this.destroyed` LAST — `fetch()` checks this on every later
   *      request to this warm instance and short-circuits to 410 before
   *      `ensureState()` can re-persist anything. Setting it any earlier
   *      would let a failed purge leave a flagged instance that then SKIPS
   *      re-purge on retry — an R2 leak, worse than what this guards.
   *
   * Steps 1-4 run inside `ctx.blockConcurrencyWhile` — `purgePrefix` awaits
   * multiple R2 round-trips, and DO event interleaving across awaits means a
   * concurrent write request could otherwise land a new note in the gap
   * between the purge finishing and `deleteAll()` clearing storage (the same
   * DO-event-interleaving hazard `handleSnapshot`'s CONCURRENCY NOTE names
   * above, for a far lower-stakes verb). `blockConcurrencyWhile` defers every
   * other event on this instance — fetch, alarm, WS — until the callback
   * resolves, closing that window. The response is still only built and
   * returned AFTER the callback resolves, so this doesn't reintroduce the
   * "respond before flush" problem `ctx.abort()` would cause.
   *
   * The `this.destroyed` short-circuit ABOVE the block (next line) still
   * matters even with the lock: it's what makes a retry skip the R2 rescan
   * instead of paying for a full (now-empty) `list()` pass every time.
   *
   * Idempotent: a second call (the identity-side cascade's retry) short-
   * circuits on the flag, skips the R2 rescan, and returns the same shape
   * with zero new deletions. Deliberately does NOT call `ctx.abort()` before
   * responding — that would kill this reply in flight, and it's unnecessary:
   * the flag alone already guarantees no further write lands.
   */
  private async handleDestroy(request: Request, vaultName: string, repeatOfErase = false): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    let body: { confirm?: unknown; if_unwritten?: unknown };
    try {
      body = (await request.json()) as { confirm?: unknown; if_unwritten?: unknown };
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }
    if (body.confirm !== vaultName) {
      return json(
        { error: "confirm must exactly match the vault name", error_type: "destroy_confirm_mismatch" },
        400,
      );
    }
    if (this.destroyed) return json({ destroyed: true, r2_objects_deleted: 0 });

    const deleted = await this.ctx.blockConcurrencyWhile(async () => {
      // A token from before the erase whose name was made again while this request's body arrived reaches nothing:
      // not even the operator's abort below, which would answer about the next owner's vault.
      if (repeatOfErase && (await this.holdsMoreThanEraseMark())) return "refused" as const;
      // The operator's abort (T-379), with other events held off: a write can't slip in after this.
      if (body.if_unwritten === true && (await this.isWritten())) return null;
      // A true retry of the erase (its token predates the mark, and the name holds nothing since) keeps that erase's
      // time: moving it to now would refuse tokens minted after the erase for nothing. Any other erase, a fresh one of
      // a vault made under the name since (even one never touched), moves it to now.
      const markAt = (repeatOfErase ? await this.appKeys.erasedAt() : null) ?? Date.now();
      for (const ws of this.ctx.getWebSockets()) this.closeWs(ws, 1001, "vault destroyed");

      const n = await purgePrefix(this.env.ATTACHMENTS, `vault-${vaultName}/`);

      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      // T-592 S3-F1: the one key an erase leaves. `this.destroyed` lives only as long as this instance; this mark
      // outlives it (and a later create of the name), so a token from before now can't make the vault again on a
      // cold wake, nor reach the next owner's vault of the same name (app-keys.ts DESTROYED_AT_KEY).
      await this.appKeys.markDestroyed(markAt);

      this.destroyed = true;
      return n;
    });

    if (deleted === null) return vaultInUseResponse();
    if (deleted === "refused") {
      return json({ error: "Unauthorized", message: "this token's account no longer owns this vault" }, 401);
    }
    console.log(`[destroy ${vaultName}] r2_objects_deleted=${deleted}`);
    return json({ destroyed: true, r2_objects_deleted: deleted });
  }

  /**
   * Counts for the staging purge probe (`/__test/purge-check`). Row counts per
   * SQLite table (core's schema is re-created empty on any cold wake, so a
   * destroyed vault and a never-created one both show the schema with zero
   * user rows — compare against a never-created name, not against "no
   * tables"), the DO key-value keys, the alarm, and the R2 objects under the
   * vault's prefix. Numbers only, never content.
   */
  private async purgeCheck(vaultName: string): Promise<{
    vault: string;
    destroyed_flag: boolean;
    sql_tables: Record<string, number>;
    sql_rows_total: number;
    kv_keys: string[];
    alarm: number | null;
    r2_prefix: string;
    r2_objects: number;
  }> {
    const tables = this.raw()
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
      .toArray();
    const sqlTables: Record<string, number> = {};
    let total = 0;
    for (const { name } of tables) {
      // FTS shadow tables etc. can refuse a plain COUNT on some builds; a
      // table we can't count is reported as -1 rather than hidden.
      try {
        const row = this.raw().exec<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).one();
        sqlTables[name] = row.n;
        total += row.n;
      } catch {
        sqlTables[name] = -1;
      }
    }
    const kvKeys = [...(await this.ctx.storage.list({ limit: 1000 })).keys()];
    const alarm = await this.ctx.storage.getAlarm();
    const prefix = `vault-${vaultName}/`;
    let r2Objects = 0;
    let cursor: string | undefined;
    do {
      const page = await this.env.ATTACHMENTS.list({ prefix, ...(cursor ? { cursor } : {}) });
      r2Objects += page.objects.length;
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return {
      vault: vaultName,
      destroyed_flag: this.destroyed,
      sql_tables: sqlTables,
      sql_rows_total: total,
      kv_keys: kvKeys,
      alarm,
      r2_prefix: prefix,
      r2_objects: r2Objects,
    };
  }

  private importTooLargeResponse(): Response {
    return json(
      {
        error: `Import too large — the upload exceeds the ${MAX_IMPORT_MIB} MiB cloud import limit. For larger vaults, contact us — or use the CLI import on self-host.`,
        error_type: "import_too_large",
      },
      413,
    );
  }

  /**
   * The write gate for byte-growing NON-storage writes (notes/tags/packs).
   * Order (each fires BEFORE the next):
   *   1. FROZEN (the expired floor) → 402 plan_required (before any cap math).
   *   2. TWO-METER: the SQLite graph against `notes_bytes` → 413 meter=notes.
   *   3. LEGACY: db + r2 against the single summed cap → 413 (no meter field).
   * DELETE never reaches here (the dispatcher exempts it).
   */
  private capBlockIfFull(): Response | null {
    if (this.isFrozen()) return planRequiredResponse();
    const dbBytes = Number(this.raw().databaseSize);
    const caps = this.planCaps();
    if (caps) {
      // Two-meter: notes writes are gated by the SQLite-graph budget alone.
      if (dbBytes >= caps.notes_bytes) return capExceededResponse(dbBytes, caps.notes_bytes, 0, "notes");
      return null;
    }
    // Legacy single summed cap (un-pushed / not-yet-migrated vault) — unchanged.
    const used = usedBytes(dbBytes, this.r2Bytes);
    const cap = this.capBytes();
    if (used >= cap) return capExceededResponse(used, cap, 0);
    return null;
  }

  /**
   * The attachment-specific write gate — every ATTACHMENT-byte-growing
   * entry point shares this exact ladder: REST's `POST /api/storage/upload`
   * (below, in {@link handleStorage}), the ticket mint tool (`mcp.ts`'s
   * `request-attachment-upload`, against the caller's DECLARED size), and
   * the ticket SPEND route (`attachment-tickets.ts`, re-checked against the
   * ACTUAL size — closes the mint→spend TOCTOU window). One function, so a
   * refusal for the same numbers is byte-identical across all three. Order
   * (each fires BEFORE the next):
   *   1. FROZEN (the expired floor) → 402 plan_required.
   *   2. TWO-METER: `attachment_bytes === 0` (Entry, notes-only) → 403
   *      attachments_not_included; else r2 + declaredBytes against
   *      `attachment_bytes` → 413 meter=attachments.
   *   3. LEGACY: db + r2 + declaredBytes against the single summed cap → 413.
   * Deliberately separate from {@link capBlockIfFull} (the NOTES meter) —
   * an attachment write must never be checked against the wrong budget.
   * Staged out-of-band uploads that landed but aren't finalized yet (T-646) count as used: they are in R2 but not on
   * the meter until Call 2; `excludeStaged` leaves out the one being finalized, whose bytes are `declaredBytes`.
   */
  private attachmentMintGate(declaredBytes: number, excludeStaged?: string): Response | null {
    if (this.isFrozen()) return planRequiredResponse();
    const r2Used = this.r2Bytes + this.stagedBytesInR2(excludeStaged);
    const caps = this.planCaps();
    if (caps) {
      if (caps.attachment_bytes === 0) return attachmentsNotIncludedResponse();
      if (r2Used + declaredBytes > caps.attachment_bytes) {
        return capExceededResponse(r2Used, caps.attachment_bytes, declaredBytes, "attachments");
      }
      return null;
    }
    const used = usedBytes(Number(this.raw().databaseSize), r2Used);
    const cap = this.capBytes();
    if (used + declaredBytes > cap) return capExceededResponse(used, cap, declaredBytes);
    return null;
  }

  /**
   * Bytes of staged uploads in R2 but not yet on the meter (T-646). Expired ones are pruned first, here, so what the
   * gates count and what R2 holds can't drift apart; their objects are deleted after the answer (waitUntil).
   */
  private stagedBytesInR2(excludeStaged?: string): number {
    const orphans = this.attachmentTickets.pruneExpiredStaged();
    if (orphans.length > 0) {
      this.ctx.waitUntil(Promise.all(orphans.map((k) => this.env.ATTACHMENTS.delete(k).catch(() => {}))));
    }
    return this.attachmentTickets.pendingStagedBytes(excludeStaged);
  }

  /** Remaining attachment byte budget in this vault (0 when frozen or full). */
  private remainingAttachmentBytes(): number {
    if (this.isFrozen()) return 0;
    const r2Used = this.r2Bytes + this.stagedBytesInR2();
    const caps = this.planCaps();
    if (caps) return Math.max(0, caps.attachment_bytes - r2Used);
    const used = usedBytes(Number(this.raw().databaseSize), r2Used);
    return Math.max(0, this.capBytes() - used);
  }

  /**
   * Out-of-band staged uploads (`io.modelcontextprotocol/files`) and streamed attachment uploads
   * (ChatGPT `_meta["openai/fileParams"]`), dispatched under `/api/attachments/*` (T-646).
   * Auth (`write` verb), closed-vault lock, and tag-scope gate have already run in `fetch()`.
   */
  private async handleAttachmentsApi(
    request: Request,
    subpath: string,
    vaultName: string,
    auth: AuthResult,
    scope: TagScopeCtx,
    writeCtx: { actor: string | null; via: string | null; maySkills: boolean; member?: boolean },
  ): Promise<Response> {
    if (request.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    // Staged uploads a client never finalized (or whose finalize died holding the row): gone before anything reads them.
    for (const orphanKey of this.attachmentTickets.pruneExpiredStaged()) {
      await this.env.ATTACHMENTS.delete(orphanKey).catch(() => {});
    }

    const callerSkillAuthority: SkillAuthority = skillAuthorityFromMay(writeCtx.maySkills);
    const uploadStoreDeps = {
      vaultName,
      store: this.store,
      attachments: this.env.ATTACHMENTS,
      mintGate: (declaredBytes: number) => this.attachmentMintGate(declaredBytes),
      meterAdd: (n: number) => this.meterAdd(n),
      refuseLateWrite: (key: string) => this.refuseLateWrite(vaultName, key),
      scheduleTranscription: () => this.scheduleTranscriptionAlarm(),
      transcriptionAvailable: () => this.transcriptionProvider().available(),
      autoTranscribePolicy: () => this.autoTranscribePolicy(),
      onTranscriptionUnavailable: (att: Attachment) => this.handleTranscriptionUnavailable(vaultName, att),
      grantInForce: (grant: string) => grantInForce(this.store, grant, auth.grant === grant ? (auth.keyName ?? grant) : grant) !== null,
    };

    const resolveScopedNote = async (recordRef: string) => {
      const vis = buildNoteVisibility(this.store.db as never, scope.allowed, scope.raw, scope.skillsPin);
      const note = await resolveNote(this.store, recordRef, vis);
      if (!note) return null;
      if (!noteVisibleWithSkillsPin(this.store.db as never, note, scope.allowed, scope.raw, scope.skillsPin)) return null;
      return note;
    };

    const skillForbidden = () => skillWriteRefusal("add an attachment to a skill");
    const appletForbidden = () => appletWriteRefusal("add an attachment to an applet", scope.raw !== null);

    // 1. POST /api/attachments/staged — Call 1 of Claude io.modelcontextprotocol/files upload.
    if (subpath === "/staged") {
      let body: Record<string, unknown>;
      try {
        const parsed = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return json({ error: "Invalid JSON body", error_type: "invalid_query" }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return json({ error: "Invalid JSON body", error_type: "invalid_query" }, 400);
      }

      const recordRef = typeof body.record === "string" ? body.record.trim() : "";
      if (!recordRef) {
        return json({ error: "`record` is required", error_type: "missing_required_field", field: "record" }, 400);
      }

      const sizeBytes = body.size_bytes;
      if (typeof sizeBytes !== "number" || !Number.isInteger(sizeBytes) || sizeBytes <= 0) {
        return json(
          { error: "`file.size` must be a positive integer byte count", error_type: "invalid_query", field: "file.size" },
          400,
        );
      }
      if (sizeBytes > MAX_TICKET_UPLOAD_BYTES) {
        return json(
          {
            error: `File size (${sizeBytes} bytes) exceeds maximum upload limit (${MAX_TICKET_UPLOAD_BYTES} bytes)`,
            error_type: "file_too_large",
            field: "file.size",
            limit: MAX_TICKET_UPLOAD_BYTES,
            got: sizeBytes,
          },
          413,
        );
      }

      const rawMime = typeof body.mime_type === "string" ? body.mime_type.trim() : "";
      if (!rawMime) {
        return json({ error: "`file.mimeType` is required", error_type: "missing_required_field", field: "file.mimeType" }, 400);
      }
      const rawName = body.filename === undefined ? undefined : typeof body.filename === "string" ? body.filename : null;
      if (rawName === null) {
        return json({ error: "`file.name` must be a string", error_type: "invalid_query", field: "file.name" }, 400);
      }

      let expectedDigest: string | null = null;
      if (body.digest !== undefined) {
        const d = body.digest as Record<string, unknown> | null;
        if (!d || typeof d !== "object" || Array.isArray(d) || d.algorithm !== "sha-256" || typeof d.value !== "string" || d.value.trim() === "") {
          return json(
            { error: '`file.digest` must be {algorithm: "sha-256", value: "<sha-256>"}', error_type: "invalid_query", field: "file.digest" },
            400,
          );
        }
        expectedDigest = d.value.trim();
      }

      const gated = this.attachmentMintGate(sizeBytes);
      if (gated) return gated;

      const note = await resolveScopedNote(recordRef);
      if (!note) {
        return json({ error: `Note not found: "${recordRef}"`, error_type: "not_found", field: "record" }, 404);
      }
      if (!allowsSkillWrite(callerSkillAuthority)) {
        if (isSkillTags(note.tags, skillTypeNames(this.store.db))) return skillForbidden();
        if (hasAppletType(note.tags)) return appletForbidden();
      }

      const validated = validateAttachmentNameAndMime(rawName, rawMime);
      if (!validated.ok) {
        return json(
          {
            error: validated.message,
            error_type: validated.error_type,
            field: validated.field,
            ...(validated.extension ? { extension: validated.extension } : {}),
            ...(validated.how_to ? { how_to: validated.how_to } : {}),
          },
          400,
        );
      }

      const parsedStagedHint = parseTranscriptionHint(body.transcription);
      if (!parsedStagedHint.ok) {
        return json(
          {
            error: parsedStagedHint.message,
            error_type: "invalid_query",
            field: parsedStagedHint.field,
            hint: 'pass true, false, or "auto"',
          },
          400,
        );
      }

      const now = Date.now();
      const uploadExpiresAt = now + computeTicketTtlMs(sizeBytes);
      // Give requestState 5 extra minutes past uploadExpiresAt so a transfer started near expiry can complete Call 2.
      const stateExpiresAt = uploadExpiresAt + 5 * 60 * 1000;
      const ticketId = generateTicketId();
      const orphanKeys = this.attachmentTickets.putStaged({
        ticketId,
        vaultName,
        noteId: note.id,
        filename: validated.filename,
        mimeType: validated.mimeType,
        expectedSize: sizeBytes,
        expectedDigest,
        transcribe: body.transcribe === true ? true : body.transcribe === false ? false : undefined,
        ...(parsedStagedHint.diarize !== undefined ? { transcribeDiarize: parsedStagedHint.diarize } : {}),
        grantId: auth.grant ?? null,
        scopedTags: auth.scoped_tags ? [...auth.scoped_tags] : null,
        scopedPaths: auth.scoped_paths ? [...auth.scoped_paths] : null,
        skillAuthority: callerSkillAuthority,
        skillsPin: auth.skills_pin ?? null,
        createdAt: now,
        uploadExpiresAt,
        stateExpiresAt,
      });
      for (const orphanKey of orphanKeys) {
        await this.env.ATTACHMENTS.delete(orphanKey).catch(() => {});
      }

      return json(
        {
          ticket_id: ticketId,
          upload_path: `/vault/${vaultName}/tickets/${ticketId}`,
          expires_at: new Date(uploadExpiresAt).toISOString(),
          state_expires_at: new Date(stateExpiresAt).toISOString(),
          mime_type: validated.mimeType,
          filename: validated.filename,
          record: note.id,
        },
        201,
      );
    }

    // 2. POST /api/attachments/staged/:ticketId/finalize — Call 2 of Claude io.modelcontextprotocol/files upload.
    const finalizeMatch = /^\/staged\/([^/]+)\/finalize$/.exec(subpath);
    if (finalizeMatch) {
      const ticketId = safeDecode(finalizeMatch[1]!);
      if (!ticketId) return json({ error: "Invalid upload state", error_type: "invalid_state" }, 400);

      const staged = this.attachmentTickets.getStaged(ticketId);
      const invalidState = () => json({ error: "Upload state is invalid or expired", error_type: "invalid_state" }, 400);
      const inProgress = () =>
        json({ error: "This upload is being stored by another call; retry in a moment.", error_type: "finalize_in_progress" }, 409);
      const finalizedAnswer = (body: string) => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
      if (!staged || staged.vaultName !== vaultName) return invalidState();

      // Drop the row and its bytes with a refusal, only while no call holds it (the row as it is now, not as read above:
      // a concurrent Call 2 may have claimed it across an await). A finalized or held row stays.
      const failAndCleanup = async (body: Record<string, unknown>, status: number): Promise<Response> => {
        const dropped = this.attachmentTickets.deleteStagedIfUnclaimed(ticketId);
        if (dropped?.r2Key) await this.env.ATTACHMENTS.delete(dropped.r2Key).catch(() => {});
        return json(body, status);
      };
      // A held row past its time is pruned above; one that expired unheld is gone.
      if (staged.state !== "finalizing" && staged.state !== "finalized" && staged.expiresAt < Date.now()) {
        return failAndCleanup({ error: "Upload state is invalid or expired", error_type: "invalid_state" }, 400);
      }

      // Re-check grant (including its folders matching mint time) & record scope before returning even an idempotent result.
      let stagedFolders: string[] | null = staged.scopedPaths ?? null;
      if (staged.grantId) {
        const liveGrant = grantInForce(this.store, staged.grantId, auth.grant === staged.grantId ? (auth.keyName ?? staged.grantId) : staged.grantId);
        if (!liveGrant) {
          return failAndCleanup({ error: "Not found", error_type: "not_found" }, 404);
        }
        stagedFolders = liveGrant.paths;
        if (JSON.stringify(staged.scopedPaths ?? null) !== JSON.stringify(stagedFolders ?? null)) {
          return failAndCleanup({ error: "Not found", error_type: "not_found" }, 404);
        }
        if (stagedFolders !== null && staged.scopedTags === null) {
          return failAndCleanup({ error: "Not found", error_type: "not_found" }, 404);
        }
      }
      const note = await this.store.getNote(staged.noteId);
      if (!note) {
        return failAndCleanup({ error: `Note not found: "${staged.noteId}"`, error_type: "not_found", field: "record" }, 404);
      }
      if (!noteVisibleWithSkillsPin(this.store.db as never, note, scope.allowed, scope.raw, scope.skillsPin)) {
        return failAndCleanup({ error: `Note not found: "${staged.noteId}"`, error_type: "not_found", field: "record" }, 404);
      }
      if (staged.scopedTags !== null || staged.skillsPin !== null) {
        const ticketScope = staged.scopedTags !== null ? tagScopeFor(this.store, staged.scopedTags, stagedFolders) : null;
        if (!noteVisibleWithSkillsPin(this.store.db as never, note, ticketScope ? ticketScope.allowed : null, staged.scopedTags, staged.skillsPin)) {
          return failAndCleanup({ error: `Note not found: "${staged.noteId}"`, error_type: "not_found", field: "record" }, 404);
        }
      }

      // Idempotent completion on Call 2 retry: return the already-finalized attachment without double-storing.
      if (staged.state === "finalized" && staged.attachmentJson) return finalizedAnswer(staged.attachmentJson);
      // Another call holds this row (claimStagedForFinalize).
      if (staged.state === "finalizing") return inProgress();

      if (staged.state !== "uploaded" || !staged.r2Key || !staged.relativePath) {
        return json(
          {
            error: "Uploaded file bytes have not arrived; complete the upload to the target URL before retrying.",
            error_type: "upload_not_received",
          },
          409,
        );
      }
      const r2KeyStaged = staged.r2Key;
      const relativePath = staged.relativePath;
      // Claim the row before the first await below: R2 calls let a concurrent retry in, and only the holder stores.
      if (!this.attachmentTickets.claimStagedForFinalize(ticketId)) {
        const now = this.attachmentTickets.getStaged(ticketId);
        if (now?.state === "finalized" && now.attachmentJson) return finalizedAnswer(now.attachmentJson);
        return inProgress();
      }

      // From here this call holds the row: every exit stores it, drops it with its bytes, or gives it back.
      const drop = async (res: Response): Promise<Response> => {
        await this.env.ATTACHMENTS.delete(r2KeyStaged).catch(() => {});
        this.attachmentTickets.deleteStaged(ticketId);
        return res;
      };
      const effectiveSkillAuthority: SkillAuthority =
        staged.skillAuthority === "caller-may" && callerSkillAuthority === "caller-may" ? "caller-may" : "caller-may-not";
      let size: number;
      try {
        const head = await this.env.ATTACHMENTS.head(r2KeyStaged);
        if (!head) {
          this.attachmentTickets.deleteStaged(ticketId);
          return json({ error: "Uploaded file bytes were not found in storage.", error_type: "upload_not_received" }, 409);
        }
        size = head.size;
        if (size !== staged.expectedSize) {
          return drop(
            json(
              {
                error: `Uploaded file size (${size} bytes) does not match declared size (${staged.expectedSize} bytes).`,
                error_type: "size_mismatch",
                expected: staged.expectedSize,
                got: size,
              },
              400,
            ),
          );
        }
        if (staged.expectedDigest && !(await verifyR2ObjectDigest(this.env.ATTACHMENTS, r2KeyStaged, staged.expectedDigest))) {
          return drop(
            json({ error: "Uploaded file bytes do not match declared SHA-256 digest.", error_type: "digest_mismatch", field: "file.digest" }, 400),
          );
        }
        const gated = this.attachmentMintGate(size, ticketId);
        if (gated) return drop(gated);
        // Fail-closed K0 skillAuthority: both mint-time and live finalize-time callers must have admin standing for skills/applets.
        if (!allowsSkillWrite(effectiveSkillAuthority)) {
          if (isSkillTags(note.tags, skillTypeNames(this.store.db))) return drop(skillForbidden());
          if (hasAppletType(note.tags)) return drop(appletForbidden());
        }
        // The vault may have closed while the digest ran: nothing lands after the close (refuseLateWrite drops the bytes).
        const late = await this.refuseLateWrite(vaultName, r2KeyStaged);
        if (late) {
          this.attachmentTickets.deleteStaged(ticketId);
          return late;
        }
      } catch (e) {
        // An R2 hiccup: give the claim back so the next Call 2 can try again.
        this.attachmentTickets.releaseStagedClaim(ticketId);
        throw e;
      }

      const ticket: CloudAttachmentTicket = {
        id: staged.ticketId,
        kind: "upload",
        vaultName,
        createdAt: staged.createdAt,
        expiresAt: staged.expiresAt,
        noteId: staged.noteId,
        filename: staged.filename,
        mimeType: staged.mimeType,
        sizeBytes: size,
        ...(staged.transcribe !== undefined ? { transcribe: staged.transcribe } : {}),
        ...(staged.transcribeDiarize !== undefined ? { transcribeDiarize: staged.transcribeDiarize } : {}),
        ...(staged.scopedTags ? { scopedTags: staged.scopedTags } : {}),
        ...(staged.scopedPaths ? { scopedPaths: staged.scopedPaths } : {}),
        ...(staged.grantId ? { grant: staged.grantId } : {}),
        ...(staged.skillsPin ? { skillsPin: staged.skillsPin } : {}),
        skillAuthority: effectiveSkillAuthority,
      };
      const answer = (a: Attachment) => ({
        attachment: { id: a.id, path: a.path, mime_type: a.mimeType, size },
        record: staged.noteId,
      });

      let attachment: Attachment;
      try {
        attachment = await registerUpload(ticket, relativePath, size, r2KeyStaged, {
          ...uploadStoreDeps,
          beforeCommit: () => {
            if (auth.grant) {
              const liveCallerGrant = grantInForce(this.store, auth.grant, auth.keyName ?? auth.grant);
              if (!liveCallerGrant || JSON.stringify(auth.scoped_paths ?? null) !== JSON.stringify(liveCallerGrant.paths ?? null)) {
                throw new UploadScopeDeniedError(staged.noteId);
              }
            }
            const liveScope = this.scopeOf(auth);
            if (liveScope.raw !== null || liveScope.skillsPin) {
              const liveNote = getNote(this.store.db as never, staged.noteId);
              if (!liveNote || !noteVisibleWithSkillsPin(this.store.db as never, liveNote, liveScope.allowed, liveScope.raw, liveScope.skillsPin)) {
                throw new UploadScopeDeniedError(staged.noteId);
              }
            }
          },
        });
      } catch (e: any) {
        // The row may be written already (a later step, like the transcribe stamp, threw): then it is stored, and a
        // retry must get it rather than upload the file again.
        let written: Attachment | undefined;
        try {
          written = (await this.store.getAttachments(staged.noteId)).find((a) => a.path === relativePath);
        } catch {
          // Can't tell whether it was written: keep the row for a retry rather than lose track of it.
          this.attachmentTickets.releaseStagedClaim(ticketId);
          throw e;
        }
        if (written) {
          const out = answer(written);
          this.attachmentTickets.markStagedFinalized(ticketId, JSON.stringify(out));
          return json(out, 200);
        }
        // Not written: registerUpload already deleted the bytes.
        this.attachmentTickets.deleteStaged(ticketId);
        if (e instanceof UploadScopeDeniedError) {
          return json({ error: `Note not found: "${staged.noteId}"`, error_type: "not_found", field: "record" }, 404);
        }
        if (e && e.code === "SKILL_NEEDS_ADMIN") return skillWriteRefusal(e);
        if (e && e.code === "APPLET_NEEDS_ADMIN") return appletForbidden();
        throw e;
      }

      const out = answer(attachment);
      this.attachmentTickets.markStagedFinalized(ticketId, JSON.stringify(out));
      return json(out, 200);
    }

    // 3. POST /api/attachments/preflight — pre-fetch validation for ChatGPT openai/fileParams.
    if (subpath === "/preflight") {
      let body: Record<string, unknown>;
      try {
        const parsed = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return json({ error: "Invalid JSON body", error_type: "invalid_query" }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return json({ error: "Invalid JSON body", error_type: "invalid_query" }, 400);
      }

      const recordRef = typeof body.record === "string" ? body.record.trim() : "";
      if (!recordRef) {
        return json({ error: "`record` is required", error_type: "missing_required_field", field: "record" }, 400);
      }

      const gated = this.attachmentMintGate(1);
      if (gated) return gated;

      const note = await resolveScopedNote(recordRef);
      if (!note) {
        return json({ error: `Note not found: "${recordRef}"`, error_type: "not_found", field: "record" }, 404);
      }
      if (!allowsSkillWrite(callerSkillAuthority)) {
        if (isSkillTags(note.tags, skillTypeNames(this.store.db))) return skillForbidden();
        if (hasAppletType(note.tags)) return appletForbidden();
      }

      const rawName = typeof body.filename === "string" ? body.filename : undefined;
      const rawMime = typeof body.mime_type === "string" ? body.mime_type : undefined;
      if (rawName !== undefined || rawMime !== undefined) {
        const validated = validateAttachmentNameAndMime(rawName, rawMime);
        if (!validated.ok) {
          return json(
            {
              error: validated.message,
              error_type: validated.error_type,
              field: validated.field,
              ...(validated.extension ? { extension: validated.extension } : {}),
              ...(validated.how_to ? { how_to: validated.how_to } : {}),
            },
            400,
          );
        }
      }

      const maxBytes = Math.min(MAX_TICKET_UPLOAD_BYTES, this.remainingAttachmentBytes());
      return json({ ok: true, note_id: note.id, max_bytes: maxBytes }, 200);
    }

    // 4. POST /api/attachments/stream — streamed bytes straight to R2 + attachment row (ChatGPT fileParams).
    if (subpath === "/stream") {
      const rawRecord = request.headers.get("x-parachute-record");
      const recordRef = rawRecord ? safeDecode(rawRecord)?.trim() ?? "" : "";
      if (!recordRef) {
        return json({ error: "`record` is required", error_type: "missing_required_field", field: "record" }, 400);
      }
      const rawFilenameHeader = request.headers.get("x-parachute-filename");
      const rawFilename = rawFilenameHeader ? safeDecode(rawFilenameHeader) ?? undefined : undefined;
      const rawMime = request.headers.get("x-parachute-mime-type") ?? undefined;
      const rawTranscribeHeader = request.headers.get("x-parachute-transcribe")?.trim().toLowerCase();
      const transcribe: boolean | undefined =
        rawTranscribeHeader === "true" ? true : rawTranscribeHeader === "false" ? false : undefined;
      const parsedDiarizeHeader = parseDiarizeHeader(request.headers.get("x-parachute-transcribe-diarize"));
      if (!parsedDiarizeHeader.ok) {
        return json(
          {
            error: 'X-Parachute-Transcribe-Diarize must be "true", "false", or "auto"',
            error_type: "invalid_query",
            field: "X-Parachute-Transcribe-Diarize",
          },
          400,
        );
      }
      const transcribeDiarize = parsedDiarizeHeader.value;

      const note = await resolveScopedNote(recordRef);
      if (!note) {
        return json({ error: `Note not found: "${recordRef}"`, error_type: "not_found", field: "record" }, 404);
      }
      if (!allowsSkillWrite(callerSkillAuthority)) {
        if (isSkillTags(note.tags, skillTypeNames(this.store.db))) return skillForbidden();
        if (hasAppletType(note.tags)) return appletForbidden();
      }

      const validated = validateAttachmentNameAndMime(rawFilename, rawMime);
      if (!validated.ok) {
        return json(
          {
            error: validated.message,
            error_type: validated.error_type,
            field: validated.field,
            ...(validated.extension ? { extension: validated.extension } : {}),
            ...(validated.how_to ? { how_to: validated.how_to } : {}),
          },
          400,
        );
      }

      const clHeader = request.headers.get("content-length");
      let declaredLength: number | null = null;
      if (clHeader !== null && clHeader.trim() !== "") {
        const parsedLen = Number(clHeader);
        if (!Number.isInteger(parsedLen) || parsedLen < 0) {
          return json({ error: "Invalid Content-Length header", error_type: "invalid_content_length" }, 400);
        }
        if (parsedLen === 0) {
          return json({ error: "The file is empty; there is nothing to store", error_type: "invalid_query" }, 400);
        }
        if (parsedLen > MAX_TICKET_UPLOAD_BYTES) {
          return json(
            {
              error: `Upload exceeds maximum allowed size (${MAX_TICKET_UPLOAD_BYTES} bytes)`,
              error_type: "file_too_large",
              limit: MAX_TICKET_UPLOAD_BYTES,
              got: parsedLen,
            },
            413,
          );
        }
        const gated = this.attachmentMintGate(parsedLen);
        if (gated) return gated;
        declaredLength = parsedLen;
      } else {
        const gated = this.attachmentMintGate(1);
        if (gated) return gated;
      }

      if (!request.body) {
        return json({ error: "Request body is required", error_type: "missing_body" }, 400);
      }

      const maxBytes = Math.min(MAX_TICKET_UPLOAD_BYTES, this.remainingAttachmentBytes());
      const date = new Date().toISOString().split("T")[0]!;
      const relativePath = `${date}/${Date.now()}-${crypto.randomUUID()}${validated.ext}`;
      const key = r2Key(vaultName, relativePath);

      let actualSize: number;
      try {
        actualSize = await streamUploadToR2({
          attachments: this.env.ATTACHMENTS,
          key,
          body: request.body,
          contentType: validated.storedContentType,
          maxBytes,
          declaredLength,
        });
      } catch (err) {
        if (err instanceof StreamEmptyError) {
          return json({ error: err.message, error_type: "invalid_query" }, 400);
        }
        if (err instanceof StreamTooLargeError) {
          if (err.got > MAX_TICKET_UPLOAD_BYTES) {
            return json(
              {
                error: `Upload exceeds maximum allowed size (${MAX_TICKET_UPLOAD_BYTES} bytes)`,
                error_type: "file_too_large",
                limit: MAX_TICKET_UPLOAD_BYTES,
                got: err.got,
              },
              413,
            );
          }
          const gated = this.attachmentMintGate(err.got);
          if (gated) return gated;
          return json(
            { error: err.message, error_type: "file_too_large", limit: err.limit, got: err.got },
            413,
          );
        }
        console.error(`[attachment-stream ${vaultName}] failed: ${errText(err)}`);
        return json({ error: "Upload failed", error_type: "upload_failed" }, 500);
      }

      const late = await this.refuseLateWrite(vaultName, key);
      if (late) return late;

      const postGate = this.attachmentMintGate(actualSize);
      if (postGate) {
        await this.env.ATTACHMENTS.delete(key).catch(() => {});
        return postGate;
      }

      const now = Date.now();
      const ticket: CloudAttachmentTicket = {
        id: generateTicketId(),
        kind: "upload",
        vaultName,
        createdAt: now,
        expiresAt: now + computeTicketTtlMs(actualSize),
        noteId: note.id,
        filename: validated.filename,
        mimeType: validated.mimeType,
        sizeBytes: actualSize,
        ...(transcribe !== undefined ? { transcribe } : {}),
        ...(transcribeDiarize !== undefined ? { transcribeDiarize } : {}),
        ...(auth.scoped_tags ? { scopedTags: [...auth.scoped_tags] } : {}),
        ...(auth.scoped_paths ? { scopedPaths: [...auth.scoped_paths] } : {}),
        ...(auth.grant ? { grant: auth.grant } : {}),
        ...(auth.skills_pin ? { skillsPin: auth.skills_pin } : {}),
        skillAuthority: callerSkillAuthority,
      };

      let attachment: Attachment;
      try {
        attachment = await registerUpload(ticket, relativePath, actualSize, key, uploadStoreDeps);
      } catch (e: any) {
        if (e instanceof UploadScopeDeniedError) {
          return json({ error: `Note not found: "${recordRef}"`, error_type: "not_found", field: "record" }, 404);
        }
        if (e && e.code === "SKILL_NEEDS_ADMIN") return skillWriteRefusal(e);
        if (e && e.code === "APPLET_NEEDS_ADMIN") return appletForbidden();
        throw e;
      }

      return json(
        {
          attachment: { id: attachment.id, path: attachment.path, mime_type: attachment.mimeType, size: actualSize },
          record: note.id,
        },
        201,
      );
    }

    return json({ error: "Not found", error_type: "not_found" }, 404);
  }

  /**
   * The post-write check for a request that wrote to R2 across awaits. The
   * closed/destroyed checks in `fetch()` run at request START; a slow upload
   * (or an export, or a snapshot) can still be streaming when the account
   * closes or the vault is destroyed, and its R2 object lands AFTER
   * `handleDestroy`'s prefix purge already ran. Nothing purges a destroyed
   * vault again: the account-delete sweep calls destroy once, then deletes
   * the D1 rows that are the only record of whose prefix it was, so a late
   * object would survive forever (and a warm destroyed instance answers a
   * destroy retry from its flag without rescanning). Call this right after
   * the LAST R2 write the handler makes and BEFORE any DO-storage write
   * (`meterAdd`, an attachment row), so a destroyed instance isn't re-filled
   * either.
   *
   *   - Destroyed: purge the whole `vault-<name>/` prefix again (it must be
   *     empty, so this removes exactly the late writes, however many keys the
   *     handler made) and answer the same 410 a later request gets.
   *   - Closed (upload doors only, `closedKey` set): delete the one object
   *     this request wrote and answer the door's 401, the same way the close
   *     ends live streams that were authed before it. The bytes would be
   *     purged with the vault anyway; refusing them keeps "nothing lands
   *     after the close" true, and an undo leaves no unattached object.
   *
   * Returns null when the write may stand. Both R2 writes that completed
   * before destroy's purge listed the prefix and ones that land after are
   * covered: the former are purged by destroy, the latter here.
   */
  private async refuseLateWrite(vaultName: string, closedKey?: string): Promise<Response | null> {
    if (this.destroyed) {
      const n = await purgePrefix(this.env.ATTACHMENTS, `vault-${vaultName}/`);
      console.log(`[destroy ${vaultName}] late_r2_objects_deleted=${n}`);
      return json({ error: "Gone", error_type: "vault_destroyed" }, 410);
    }
    if (closedKey !== undefined && (this.config?.closed === true || this.config?.deleted === true)) {
      await this.env.ATTACHMENTS.delete(closedKey);
      // No caller here to tell owner from member, so no undo_until.
      return lockedResponse(this.config, true);
    }
    return null;
  }

  private async meterAdd(bytes: number): Promise<void> {
    this.r2Bytes += bytes;
    await this.ctx.storage.put(R2_METER_KEY, this.r2Bytes);
  }

  private async meterSub(bytes: number): Promise<void> {
    this.r2Bytes = Math.max(0, this.r2Bytes - bytes);
    await this.ctx.storage.put(R2_METER_KEY, this.r2Bytes);
  }

  // -------------------------------------------------------------------------
  // Releasing attachment files (T-700 F2; the design is in file-release.ts)
  // -------------------------------------------------------------------------

  /**
   * The store's file seam: queue the release of a path no row holds any more. Synchronous, as core next's
   * `releaseAttachmentFile` is; the R2 and meter work runs on the queue, and {@link countedFetch} waits for it before
   * the answer goes out.
   */
  private enqueueFileRelease(path: string, mode: FileReleaseMode, noteId?: string): void {
    this.enqueueFileWork(mode, (vaultName) => this.releaseFile(vaultName, path, mode, noteId));
  }

  /** Run `work` on the file-release queue, after everything queued before it; `label` names it in a failure log. */
  private enqueueFileWork(label: string, work: (vaultName: string) => Promise<void>): void {
    const vaultName = this.config?.name;
    if (!vaultName) return;
    const run = this.fileReleases.then(() => work(vaultName)).catch((e) => {
      console.warn(`[file-release ${vaultName}] ${label} failed:`, errText(e));
    });
    this.fileReleases = run;
    this.ctx.waitUntil(run);
  }

  /**
   * Exit 2 for a note already deleted (or whose attachments were deleted before it was erased): its files are
   * pending for snapshots; erasing the note deletes them now. A path a live row holds again stays.
   */
  private async eraseNoteFiles(vaultName: string, noteId: string): Promise<void> {
    const prefix = r2Key(vaultName, "");
    const doomed = this.pendingFiles.keysOfNote(noteId).filter((k) => !this.fileHeld(k.slice(prefix.length)));
    if (doomed.length === 0) return;
    this.pendingFiles.remove(doomed); // before the await: a link meanwhile finds nothing pending to meter back
    for (let i = 0; i < doomed.length; i += RELEASE_BATCH) await this.env.ATTACHMENTS.delete(doomed.slice(i, i + RELEASE_BATCH));
  }

  /**
   * The store's link seam: a row linked a path that was pending release, so the file is live again. Synchronous with
   * the link's commit: the pending row leaves and the meter takes the bytes back in the same turn, so no sweep,
   * ceiling or release can see the key in between. (The meter's storage write is ordered by the DO's output gate.)
   *
   * This can put a vault over its cap, by at most what it released (the ceiling bounds that at 1× the cap): the
   * file is the owner's own, and an over-cap vault is write-limited by the usual gates, as after a restore.
   */
  private fileLinkedAgain(path: string): void {
    const vaultName = this.config?.name;
    if (!vaultName) return;
    const key = r2Key(vaultName, path);
    const bytes = this.pendingFiles.bytesOf(key);
    if (bytes === null) return;
    this.pendingFiles.remove([key]);
    this.r2Bytes += bytes;
    void this.ctx.storage.put(R2_METER_KEY, this.r2Bytes);
  }

  /** Does a live attachment row still hold the file at `path`? */
  private fileHeld(path: string): boolean {
    return this.store.db.prepare(`SELECT 1 FROM attachments WHERE path = ? AND ${HOLDS_FILE} LIMIT 1`).get(path) != null;
  }

  /**
   * Release one file. The meter drops by its size now. `release` keeps it in R2 under `pending_file_release` for
   * the snapshots that may name it (the sweep deletes it once none does); `erase` deletes it now (exit 2). Either way
   * the retention ceiling (exit 3) then holds.
   */
  private async releaseFile(vaultName: string, path: string, mode: FileReleaseMode, noteId?: string): Promise<void> {
    if (this.destroyed) return;
    if (this.fileHeld(path)) return; // re-attached while queued
    const key = r2Key(vaultName, path);
    const head = await this.env.ATTACHMENTS.head(key);
    if (this.fileHeld(path)) return;
    if (mode === "erase") {
      // Pending already means metered off already.
      const wasPending = this.pendingFiles.has(key);
      this.pendingFiles.remove([key]);
      await this.env.ATTACHMENTS.delete(key);
      if (head && !wasPending) await this.meterSub(head.size);
      return;
    }
    if (!head) {
      this.pendingFiles.remove([key]);
      return;
    }
    // A key already pending was metered off when it went there: never twice. Pending first, in the same turn as the
    // held check above, so a link can't land between them.
    const wasPending = this.pendingFiles.has(key);
    this.pendingFiles.add(key, head.size, Date.now(), noteId ?? null);
    if (!wasPending) await this.meterSub(head.size);
    await this.holdRetentionCeiling(vaultName);
  }

  /**
   * Exit 1, discard after transcription (`audio_retention`): the audio goes from R2 now, the meter drops, and the row
   * is marked `file_released` (core next's mark) so it keeps its transcript, no longer holds a file, and a restore
   * counts it as released rather than missing.
   */
  private async discardFile(vaultName: string, attachment: Attachment): Promise<void> {
    const key = r2Key(vaultName, attachment.path);
    const current = await this.store.getAttachment(attachment.id);
    if (current && current.metadata?.file_released !== true) {
      await this.store.setAttachmentMetadata(
        attachment.id,
        { ...(current.metadata ?? {}), file_released: true },
        { skillAuthority: "owner-below-door" },
      );
    }
    // Another row still holding the path keeps the file (and its place on the meter).
    if (this.fileHeld(attachment.path)) return;
    // A file already pending (its note was deleted while it transcribed) was metered off when it went there.
    const wasPending = this.pendingFiles.has(key);
    this.pendingFiles.remove([key]);
    const head = await this.env.ATTACHMENTS.head(key);
    await this.env.ATTACHMENTS.delete(key);
    if (head && !wasPending) await this.meterSub(head.size);
  }

  /**
   * Exit 3, the retention ceiling: released files kept for snapshots stay at or under 1× the vault's attachment cap
   * (its plan's attachment budget; a legacy vault's single cap). Past it, the oldest go first.
   */
  private async holdRetentionCeiling(vaultName: string): Promise<void> {
    const ceiling = this.planCaps()?.attachment_bytes ?? this.capBytes();
    let total = this.pendingFiles.totalBytes();
    while (total > ceiling) {
      const doomed: string[] = [];
      const dropped: string[] = [];
      for (const p of this.pendingFiles.oldest(RELEASE_BATCH)) {
        if (total <= ceiling) break;
        total -= p.bytes;
        (this.fileHeld(p.key.slice(r2Key(vaultName, "").length)) ? dropped : doomed).push(p.key);
      }
      if (doomed.length === 0 && dropped.length === 0) break;
      // Out of the table before the await: a link meanwhile finds nothing pending to meter back.
      this.pendingFiles.remove([...doomed, ...dropped]);
      if (doomed.length > 0) await this.env.ATTACHMENTS.delete(doomed);
      if (doomed.length > 0) console.log(`[file-release ${vaultName}] ceiling evicted=${doomed.length}`);
    }
  }

  /**
   * The sweep after a snapshot prune (and after a blow-away import): delete every pending file that no live row
   * holds and no surviving snapshot names, in batches of at most 1,000, and forget it. A pending file a live row holds
   * is only forgotten, with no meter change: outside a replay a link takes its key out at once
   * ({@link fileLinkedAgain}), so such a key is one a replay restored, and the replay's recount already metered it.
   * A sidecar that can't be read stops the sweep with nothing deleted.
   */
  private async sweepReleasedFiles(vaultName: string): Promise<{ deleted: number }> {
    if (this.pendingFiles.count() === 0) return { deleted: 0 };
    const named = await keysNamedBySnapshots(this.env.ATTACHMENTS, vaultName);
    const prefix = r2Key(vaultName, "");
    let deleted = 0;
    let after = "";
    for (;;) {
      const page = this.pendingFiles.page(after, RELEASE_BATCH);
      if (page.length === 0) break;
      after = page[page.length - 1]!;
      const doomed: string[] = [];
      const dropped: string[] = [];
      for (const key of page) {
        if (this.fileHeld(key.slice(prefix.length))) dropped.push(key);
        else if (!named.has(key)) doomed.push(key);
      }
      // Out of the table before the await: a link meanwhile finds nothing pending to meter back (its row then names
      // a file that is gone, as a link to a path never uploaded does).
      this.pendingFiles.remove([...doomed, ...dropped]);
      if (doomed.length > 0) await this.env.ATTACHMENTS.delete(doomed);
      deleted += doomed.length;
    }
    if (deleted > 0) console.log(`[file-release ${vaultName}] swept=${deleted}`);
    return { deleted };
  }

  // -------------------------------------------------------------------------
  // Live-query WebSocket binding (hibernatable) — WS-hibernation migration.
  // Contract: docs/live-query-ws.md. The SSE path (handleSubscribe) is the
  // untouched fallback; this is the transport that lets an idle-but-open socket
  // evict the DO → ~$0 idle. Pure helpers live in ./live/ws-subscribe.ts.
  // -------------------------------------------------------------------------

  /**
   * GET /api/subscribe with `Upgrade: websocket`. Validates the query (same
   * rejects as SSE), enforces the per-vault cap via `getWebSockets().length`,
   * accepts the socket with a PENDING attachment (the raw query string, guarded
   * < 15 KB so it fits `serializeAttachment`'s 16 KB limit), and returns the 101.
   * NO auth here — the first socket message authenticates (see
   * {@link webSocketMessage}). Synchronous (no await) so the upgrade is cheap.
   */
  private handleWsUpgrade(request: Request, vaultName: string): Response {
    const url = new URL(request.url);
    const validated = validateWsSubscribeQuery(url);
    if ("error" in validated) return validated.error;

    // Cap via the LIVE socket count (excludes CLOSING/CLOSED — see
    // liveSocketCount). The sweep at the top of this fetch already closed any
    // stale pending sockets, so their slots are free here. A 503 the client can
    // retry — byte-identical body to the SSE cap.
    if (liveSocketCount(this.ctx.getWebSockets()) >= MAX_WS_SUBSCRIPTIONS) {
      return subscriptionCapResponse();
    }

    const built = buildPendingAttachment(url.search, vaultName);
    if ("tooLarge" in built) {
      return json(
        {
          error: "subscription query is too large to persist across hibernation — narrow the query.",
          code: "SUBSCRIPTION_QUERY_TOO_LARGE",
        },
        400,
      );
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment(built.attachment);
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Rebuild in-memory subscriptions from the sockets' serialized attachments,
   * ONCE per warm DO (guarded by `subsRehydrated`, reset on every constructor).
   * A hibernated DO loses the manager + `wsSubs`; `ctx.getWebSockets()` keeps the
   * accepted sockets + their attachments, so we re-derive the matcher from the
   * stored RAW query and re-register — NO re-snapshot (the client keeps its set;
   * the next write pushes an upsert/remove). Unparseable / version-mismatch /
   * bad-query sockets are closed 4400. Pending sockets are left for their auth
   * message. Called at the TOP of every wake entry point.
   */
  private async ensureSubscriptionsRehydrated(): Promise<void> {
    if (this.subsRehydrated) return;
    this.subsRehydrated = true;
    this.wsSubs = new Map();

    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      const att = this.readAttachment(ws);
      if (!att) {
        this.closeWs(ws, WS_CLOSE.PROTOCOL, "unparseable subscription");
        continue;
      }
      if (att.state !== "ready") continue; // pending: registers on auth
      if (ws.readyState !== WebSocket.OPEN) continue; // already closing: nothing to prepare

      // No snapshot on a wake (the client keeps its set): the engine's snapshot=none path builds the matcher and, for a
      // narrowed socket (a typed key's, or a pinned pass's, T-641), seeds the ids it holds from an ids-only query (no
      // record is read whole). A narrowed socket is told of a delete only for a record it holds.
      const prepared = await this.prepareSocket(att, { wake: true });
      if (ws.readyState !== WebSocket.OPEN) continue; // closing (a cut closed it): never registers again
      if (prepared === "invalid") {
        this.closeWs(ws, WS_CLOSE.PROTOCOL, "invalid subscription query");
        continue;
      }
      if (prepared === "failed") {
        this.closeWs(ws, WS_CLOSE.PROTOCOL, "snapshot query failed");
        continue;
      }
      if (prepared === "empty-scope") {
        this.closeWs(ws, WS_CLOSE.FORBIDDEN, "scope names no type");
        continue;
      }
      if (prepared === "grant-ended") {
        this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, "grant ended");
        continue;
      }
      const handle = this.registerWsSub(ws, prepared, att);
      if (handle) this.wsSubs.set(ws, handle);
      else this.closeWs(ws, WS_CLOSE.PROTOCOL, "could not register subscription");
    }
  }

  /**
   * Close expired / revoked / auth-timed-out sockets — the standing-timer-free
   * enforcement (a timer would pin the DO awake and defeat hibernation). Ready
   * sockets past `exp` → 4401; ready sockets whose jti is CONFIRMED revoked →
   * 4401 (best-effort, fail-open on a revocation-list outage — the socket already
   * passed full validation at auth time; see RevocationTracker); pending sockets
   * past the auth deadline → 4408. Runs before any write dispatch (top of fetch).
   */
  private async sweepWsSockets(): Promise<void> {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const issuer = (this.env.ISSUER_ORIGIN ?? "").replace(/\/$/, "");

    for (const ws of sockets) {
      const att = this.readAttachment(ws);
      if (!att) {
        this.closeWs(ws, WS_CLOSE.PROTOCOL, "unparseable subscription");
        continue;
      }
      if (att.state === "pending") {
        if (nowMs - att.connectedAt > WS_AUTH_DEADLINE_MS) this.closeWs(ws, WS_CLOSE.AUTH_TIMEOUT, "auth timeout");
        continue;
      }
      // ready
      if (att.exp !== null && att.exp <= nowSec) {
        this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token expired");
        continue;
      }
      // Revocation (best-effort). Skip the network hop under the vitest pool
      // (ENVIRONMENT=test) to keep the integration suite hermetic — the tracker
      // is unit-tested with an injected fetcher, and staging exercises the live
      // path. A null jti (operator bearer) is never revocable.
      if (await this.appKeys.refuses(att)) {
        this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token revoked");
        continue;
      }
      if (att.jti && issuer && this.env.ENVIRONMENT !== "test") {
        try {
          if (await revocationTracker.isRevoked(issuer, att.jti)) {
            this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token revoked");
          }
        } catch {
          /* fail-open for an already-authed socket */
        }
      }
    }
  }

  /** First-message auth (`{"type":"auth","token"}`) and re-auth on token
   *  refresh; the literal `ping` keepalive never reaches here (autoResponse). */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.counted(() => this.onWebSocketMessage(ws, message));
  }

  private async onWebSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.bootError) {
      this.closeWs(ws, WS_CLOSE.PROTOCOL, "vault unavailable");
      return;
    }
    // Explicit guard, not just emergent safety from `ensureStateForWake`'s
    // warm fast-path never re-arming: see the field doc on `destroyed` for
    // why this can't be left to fall out of other code incidentally.
    if (this.destroyed) return;
    if (this.importRun) {
      // Import lock (T-318): the client reconnects once the import is done.
      this.closeWs(ws, WS_CLOSE.UNAVAILABLE, "vault importing, reconnect later");
      return;
    }
    const vaultName = (await this.ensureStateForWake()) ?? (await this.socketVaultNotYetMade(ws, message));
    if (!vaultName) {
      this.closeWs(ws, WS_CLOSE.PROTOCOL, "vault not initialized");
      return;
    }
    await this.ensureSubscriptionsRehydrated();

    const att = this.readAttachment(ws);
    if (!att) {
      this.closeWs(ws, WS_CLOSE.PROTOCOL, "unparseable subscription");
      return;
    }
    const parsed = parseClientMessage(message);
    if (parsed.kind === "malformed") {
      this.closeWs(ws, WS_CLOSE.PROTOCOL, "malformed message");
      return;
    }

    // Handle THIS message BEFORE sweeping the rest — a timely re-auth refreshes
    // exp so the subsequent sweep won't close an expiring-but-refreshed socket.
    if (att.state === "pending") {
      if (parsed.kind !== "auth") {
        this.closeWs(ws, WS_CLOSE.PROTOCOL, "expected auth message");
        return;
      }
      await this.authenticatePendingSocket(vaultName, ws, att, parsed.token);
    } else if (parsed.kind === "auth") {
      await this.reauthReadySocket(vaultName, ws, att, parsed.token);
    }
    // Any other message on a ready socket: ignored (forward-compat).

    await this.sweepWsSockets();
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    return this.counted(() => this.onWebSocketGone(ws));
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    return this.counted(() => this.onWebSocketGone(ws));
  }

  private async onWebSocketGone(ws: WebSocket): Promise<void> {
    if (this.bootError) return;
    if (this.destroyed) return;
    await this.ensureStateForWake();
    await this.ensureSubscriptionsRehydrated();
    this.cleanupSocket(ws);
  }



  /**
   * Authenticate a pending socket's first message. On success: build the matcher
   * from the stored raw query, compute the snapshot (BEFORE registering, so a
   * live event can't slip ahead of it — the SSE ordering), flip the attachment
   * → ready (records exp/jti/scope for the sweep + re-auth), register, and flush
   * the chunked snapshot SYNCHRONOUSLY (no await between register and flush).
   * Failure → 4401 (auth) / 4403 (scope) / 4400 (bad query).
   */
  private async authenticatePendingSocket(
    vaultName: string,
    ws: WebSocket,
    att: WsAttachment,
    token: string,
  ): Promise<void> {
    const result = await authenticateVaultToken(token, this.env, vaultName);
    if (!result.ok) {
      this.closeWs(ws, result.reason === "unauthorized" ? WS_CLOSE.UNAUTHORIZED : WS_CLOSE.FORBIDDEN, result.reason);
      return;
    }
    // App-key door (T-414): a key revoked at this vault can't open or keep a socket.
    if (await this.appKeys.refuses(result.auth)) {
      this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token revoked");
      return;
    }
    // Closed account (T-318): the upgrade is accepted like any vault's (a
    // refused upgrade would tell a stranger the account is closed), so the
    // refusal lands here, once the token checks out. Read AFTER the await, so
    // a close that lands mid-validation is still caught.
    if (this.config?.closed === true || this.config?.deleted === true) {
      this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, this.config.deleted === true ? "vault deleted" : "account closed");
      return;
    }
    // A typed key (T-476): its grant must be in force here, and the socket sees only its types.
    const narrowed = narrowToGrant(result.auth, this.store, vaultName);
    if ("error" in narrowed) {
      this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, "grant ended");
      return;
    }
    const auth = narrowed;
    const scope = this.scopeOf(auth);
    // The socket's stored query, with hidden tags rewritten as on the list (and kept so for a rehydrated socket).
    const scopedQ = scope.raw === null ? att.q : (() => {
      const params = scopeQueryParams(new URLSearchParams(att.q.replace(/^\?/, "")), scope);
      return `?${params.toString()}`;
    })();
    att = { ...att, q: scopedQ };

    // Snapshot FIRST (await), from the engine: the scoped matching set, at most 5,000 records (`truncated: true`
    // past that), the lean shape for `include_body=false`, and nothing read whole for `snapshot=none`.
    const prepared = await this.prepareSocket(
      { ...att, grant: auth.grant ?? null, keyName: auth.keyName ?? null, scoped: auth.scoped_tags, scopedPaths: auth.scoped_paths ?? null, skillsPin: auth.skills_pin ?? null },
      { wake: false },
    );
    if (prepared === "invalid") {
      this.closeWs(ws, WS_CLOSE.PROTOCOL, "invalid subscription query");
      return;
    }
    if (prepared === "failed") {
      this.closeWs(ws, WS_CLOSE.PROTOCOL, "snapshot query failed");
      return;
    }
    if (prepared === "empty-scope") {
      this.closeWs(ws, WS_CLOSE.FORBIDDEN, "scope names no type");
      return;
    }
    if (prepared === "grant-ended") {
      this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, "grant ended");
      return;
    }

    // --- SYNCHRONOUS from here (no await) so no write interleaves between
    //     register and the snapshot flush.
    const ready: WsAttachment = {
      ...att,
      state: "ready",
      scopeRaw: auth.scopes,
      exp: auth.exp,
      jti: auth.jti,
      iat: auth.iat ?? null,
      actor: auth.actor,
      via: auth.via,
      clientId: auth.clientId,
      grant: auth.grant ?? null,
      keyName: auth.keyName ?? null,
      scoped: auth.scoped_tags,
      scopedPaths: auth.scoped_paths ?? null,
      skillsPin: auth.skills_pin ?? null,
    };
    ws.serializeAttachment(ready);

    const handle = this.registerWsSub(ws, prepared, ready);
    if (!handle) {
      this.closeWs(ws, WS_CLOSE.PROTOCOL, "could not register subscription");
      return;
    }
    this.wsSubs.set(ws, handle);

    const sink = createWsLiveSink(ws);
    for (const frame of prepared.frames) if (!sendLiveFrame(sink, frame)) break;
  }

  /**
   * Re-auth on the open socket (client re-sends `auth` on token refresh):
   * re-validate, enforce narrow-or-equal scope (a WIDEN → 4403), and update the
   * attachment's exp/jti/scope for the sweep. NO re-snapshot, NO re-register —
   * the matcher + socket are unchanged; only the auth window moves (hours-long
   * sockets at $0, no re-snapshot churn).
   */
  private async reauthReadySocket(
    vaultName: string,
    ws: WebSocket,
    att: WsAttachment,
    token: string,
  ): Promise<void> {
    const result = await authenticateVaultToken(token, this.env, vaultName);
    if (!result.ok) {
      this.closeWs(ws, result.reason === "unauthorized" ? WS_CLOSE.UNAUTHORIZED : WS_CLOSE.FORBIDDEN, result.reason);
      return;
    }
    // App-key door (T-414): a key revoked at this vault can't open or keep a socket.
    if (await this.appKeys.refuses(result.auth)) {
      this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token revoked");
      return;
    }
    // Closed account (T-318): same refusal as authenticatePendingSocket.
    if (this.config?.closed === true || this.config?.deleted === true) {
      this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, this.config.deleted === true ? "vault deleted" : "account closed");
      return;
    }
    const narrowed = narrowToGrant(result.auth, this.store, vaultName);
    if ("error" in narrowed) {
      this.closeWs(ws, WS_CLOSE.UNAUTHORIZED, "grant ended");
      return;
    }
    const auth = narrowed;
    // A typed key's socket stays the same key's (T-476): another grant, types, or folders is a re-open.
    if (
      (auth.grant ?? null) !== (att.grant ?? null) ||
      JSON.stringify(auth.scoped_tags) !== JSON.stringify(att.scoped ?? null) ||
      JSON.stringify(auth.scoped_paths ?? null) !== JSON.stringify(att.scopedPaths ?? null)
    ) {
      this.closeWs(ws, WS_CLOSE.FORBIDDEN, "re-auth changes the key's grant");
      return;
    }
    if ((auth.skills_pin ?? null) !== (att.skillsPin ?? null)) {
      this.closeWs(ws, WS_CLOSE.FORBIDDEN, "re-auth changes skills_pin");
      return;
    }
    if (vaultVerbRank(auth.scopes, vaultName) > vaultVerbRank(att.scopeRaw ?? [], vaultName)) {
      this.closeWs(ws, WS_CLOSE.FORBIDDEN, "re-auth widens scope");
      return;
    }
    const updated: WsAttachment = {
      ...att,
      scopeRaw: auth.scopes,
      exp: auth.exp,
      jti: auth.jti,
      iat: auth.iat ?? null,
      actor: auth.actor,
      via: auth.via,
      clientId: auth.clientId,
    };
    ws.serializeAttachment(updated);
  }

  /** Register a WS subscription with the manager (no manager-cap accounting — the WS cap is enforced at upgrade via
   *  getWebSockets; no flush tracking — the runtime bounds the socket's outgoing buffer). A typed key's socket (T-476)
   *  keeps its types, its grant and the key's name on the attachment across hibernation. */
  private registerWsSub(ws: WebSocket, prepared: PreparedLiveSubscription, att: WsAttachment): SubscriptionHandle | null {
    return this.subManager.register({
      matcher: prepared.matcher,
      tagScopeAllowed: prepared.tagScopeAllowed,
      tagScopeRaw: att.scoped ?? null,
      skillsPin: att.skillsPin ?? null,
      heldIds: prepared.heldIds,
      lean: prepared.lean,
      ...(att.grant ? { grant: att.grant, keyName: att.keyName ?? null } : {}),
      sink: createWsLiveSink(ws),
      tracksFlush: false,
      countsTowardCap: false,
    });
  }

  /**
   * The engine's start of a live subscription for a socket's stored query (`prepareLiveSubscription`). At auth it is
   * the query's own snapshot mode; on a wake it is always `snapshot=none` (no snapshot is re-sent; a whole-vault socket
   * reads nothing, a narrowed one seeds its held ids from an ids-only query).
   */
  private async prepareSocket(
    att: WsAttachment,
    opts: { wake: boolean },
  ): Promise<PreparedLiveSubscription | "invalid" | "failed" | "empty-scope" | "grant-ended"> {
    const validated = validateWsSubscribeQuery(urlFromQuery(att.q));
    if ("error" in validated) return "invalid";
    const scoped = att.scoped ?? null;
    // A scope that names nothing sees nothing; the engine reads an empty list as the whole vault.
    if (scoped !== null && scoped.length === 0) return "empty-scope";
    let scopedPaths: string[] | null = att.scopedPaths ?? null;
    if (att.grant) {
      const liveGrant = grantInForce(this.store, att.grant, att.keyName ?? att.grant);
      if (!liveGrant) return "grant-ended";
      scopedPaths = liveGrant.paths;
      if (JSON.stringify(att.scopedPaths ?? null) !== JSON.stringify(scopedPaths ?? null)) {
        return "grant-ended";
      }
      if (scopedPaths !== null && scoped === null) return "empty-scope";
    }
    try {
      return await prepareLiveSubscription({
        store: this.store,
        queryOpts: validated.queryOpts,
        includeContent: validated.includeContent,
        snapshotNone: opts.wake || validated.snapshotNone,
        tagScopeRaw: scoped,
        scopedPaths,
        skillsPin: att.skillsPin ?? null,
        privateTags: NO_PRIVATE_TAGS,
      });
    } catch (e) {
      return e instanceof Error && e.name === "QueryError" ? "invalid" : "failed";
    }
  }

  /** Deserialize + version-check a socket's attachment (null on absent/bad). */
  private readAttachment(ws: WebSocket): WsAttachment | null {
    try {
      return parseAttachment(ws.deserializeAttachment());
    } catch {
      return null;
    }
  }

  /** Close a socket with a specific code, then drop its manager sub. The
   *  explicit close code lands FIRST (the manager's sink.close 1011 no-ops on the
   *  already-closing socket), so the client sees the intended 4401/4403/etc. */
  private closeWs(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      /* already closing / closed */
    }
    this.cleanupSocket(ws);
  }

  /** Drop a socket's manager subscription (idempotent). */
  private cleanupSocket(ws: WebSocket): void {
    const handle = this.wsSubs.get(ws);
    if (handle) {
      handle.close();
      this.wsSubs.delete(ws);
    }
  }

  /**
   * A socket opened on a vault not yet made (T-576): the vault it was opened on. Its first message, when it is an
   * auth message whose token authenticates for that vault, makes the vault, as a REST request's credential does
   * ({@link materializeIfAuthenticated}). Anything else leaves it unmade, held in memory only, and the message is
   * answered as on a vault that exists (a bad token closes 4401), with nothing written.
   */
  private async socketVaultNotYetMade(ws: WebSocket, message: string | ArrayBuffer): Promise<string | null> {
    const att = this.readAttachment(ws);
    if (!att || att.state !== "pending" || !att.vault) return null;
    await this.ensureState(att.vault);
    const parsed = parseClientMessage(message);
    if (parsed.kind === "auth") {
      const r = await authenticateVaultToken(parsed.token, this.env, att.vault);
      if (r.ok && !(r.auth.jti && (await this.appKeys.isRevoked(r.auth.jti))) && !(await this.appKeys.refuses(r.auth))) {
        await this.ensureState(att.vault, true);
      }
    }
    return att.vault;
  }

  /**
   * Ensure DO state is loaded on a wake that carries no request URL (the WS
   * handlers). Recovers the vault name from persisted config (the DO can't derive
   * its name from its id), then runs the normal `ensureState`. Returns the name,
   * or null if the vault was never materialized (no config → nothing to do).
   */
  private async ensureStateForWake(): Promise<string | null> {
    if (this.stateLoaded && this.config) return this.config.name;
    const cfg = (await this.ctx.storage.get<VaultConfigState>("config")) ?? null;
    const name = cfg?.name;
    if (!name) return null;
    await this.ensureState(name);
    return name;
  }

  /**
   * TEST RPC: simulate a hibernation eviction WITHOUT tearing down the DO (the
   * vitest pool can't evict a SQLite DO). Drops ALL in-memory subscription state
   * (manager subs + hook registrations + `wsSubs`) and the rehydration flag,
   * while `ctx.getWebSockets()` keeps the accepted sockets + their serialized
   * attachments — exactly the post-eviction shape. The next wake (a REST write's
   * fetch → rehydrate) must rebuild from those attachments and still push, with
   * no missed event and no spurious re-snapshot. The `testProvider` precedent.
   */
  async __simulateEviction(): Promise<void> {
    // Detach the old manager's hooks WITHOUT closing sinks (a real eviction
    // leaves the hibernated sockets untouched — only the DO's in-memory state is
    // lost). `shutdown()` would close every sink → close the client sockets,
    // which an eviction never does.
    this.subManager.detachHooks();
    this.subManager = new SubscriptionManager(this.store.hooks, { resolveVault: () => this.config?.name ?? "" });
    this.wsSubs = new Map();
    this.subsRehydrated = false;
  }

  /** TEST RPC: how many live WS subscriptions the manager currently fans out to
   *  (pins rehydration rebuilt the in-memory set). */
  async __wsSubCount(): Promise<number> {
    return this.wsSubs.size;
  }

  // -------------------------------------------------------------------------
  // Voice transcription (cloud#56) — Workers AI provider + DO-alarm pipeline
  // -------------------------------------------------------------------------

  /** COUNT of notes with updated_at_ms >= sinceMs (null on error — e.g. a pre-v26 schema). */
  private notesChangedSince(sinceMs: number): number | null {
    try {
      const row = this.raw().exec("SELECT COUNT(*) AS n FROM notes WHERE updated_at_ms >= ?", sinceMs).one();
      return Number(row.n);
    } catch {
      return null;
    }
  }

  /** Minutes used in the CURRENT UTC month (a stale month tag reads as 0 — the
   *  lazy monthly reset; the stored value is only zeroed on the next accrual). */
  private usedMinutesThisMonth(): number {
    return this.transcribeMonth === utcMonth(new Date()) ? this.transcribeMinutes : 0;
  }

  /**
   * The voice capability for the landing and `/api/vault` (T-701 W1/P2, Core `#285`):
   * - `off` engine: `TRANSCRIPTION_ENGINE=off` (personal `VOICE=off`) is `state: "off"`; no engine
   *   configured or an unknown engine name is `state: "unavailable"` (Core #285). Never probed.
   * - `http` engine (e.g. personal deploy `VOICE=http`): the operator runs or
   *   pays for their own external transcription endpoint, so readiness depends
   *   purely on `provider.available().ok` (valid `TRANSCRIPTION_URL`) and is
   *   unmetered (`{ enabled: true, state: "ready", provider: "http", diarize }` when ready,
   *   `{ enabled: false, state: "unavailable", diarize: false, minutes_remaining: 0 }` when missing/invalid).
   * - `workers-ai` (hosted Cloud + personal `VOICE=workers-ai`): when the plan
   *   entitlement has voice off (`!ent?.enabled`), reports `state: "off"`. When
   *   the plan permits voice, reports `state: "ready"` if `provider.available().ok`
   *   (even when `auto_transcribe.enabled` is `false`, since on-demand transcription
   *   is ready) and `state: "unavailable"` otherwise. `minutes_remaining` =
   *   limit − used-this-month (0 when disabled).
   */
  /** Whether the active transcription provider supports speaker diarization (`http` with extensions enabled). */
  private engineSupportsDiarize(provider: TranscriptionProvider): boolean {
    if (provider.name !== "http") return false;
    if ("supportsDiarize" in provider && typeof (provider as { supportsDiarize?: unknown }).supportsDiarize === "boolean") {
      return (provider as { supportsDiarize: boolean }).supportsDiarize;
    }
    return resolveTranscriptionHttpExtensions(this.env);
  }

  private async transcriptionCapability(): Promise<{
    enabled: boolean;
    state: "ready" | "off" | "unavailable";
    provider?: string;
    diarize: boolean;
    minutes_remaining?: number;
  }> {
    const provider = this.transcriptionProvider();
    // Core #285's rule (`resolveTranscriptionCapability`): "off" only when the engine is turned off on purpose
    // (`TRANSCRIPTION_ENGINE=off`, which personal `VOICE=off` writes; or an injected "off" test provider), said before
    // probing. No engine configured, or an unknown engine name, is "unavailable": meant to run, but missing.
    if (provider.name === "off") {
      const state = this.testProvider ? "off" : offEngineState(this.env);
      return { enabled: false, state, diarize: false, minutes_remaining: 0 };
    }
    if (provider.name === "http") {
      const avail = await provider.available();
      if (!avail.ok) return { enabled: false, state: "unavailable", diarize: false, minutes_remaining: 0 };
      return { enabled: true, state: "ready", provider: "http", diarize: this.engineSupportsDiarize(provider) };
    }
    const ent = this.config?.transcription;
    if (!ent?.enabled) {
      return { enabled: false, state: "off", diarize: false, minutes_remaining: 0 };
    }
    const avail = await provider.available();
    if (!avail.ok) {
      return { enabled: false, state: "unavailable", diarize: false, minutes_remaining: 0 };
    }
    return {
      enabled: true,
      state: "ready",
      diarize: false,
      minutes_remaining: Math.max(0, ent.minutes_limit - this.usedMinutesThisMonth()),
    };
  }

  /**
   * Readiness for `POST /notes/:id/retry-transcription` (T-701 C7): mirrors `transcriptionCapability()` and
   * `transcribeOne()`'s gates so a retry refuses 409 instead of 202 when the engine is off/unavailable or the vault's
   * plan has no voice entitlement.
   */
  private async retryTranscriptionReadiness(): Promise<TranscriptionAvailability> {
    const provider = this.transcriptionProvider();
    const avail = await provider.available();
    if (!avail.ok) {
      return {
        ok: false,
        code: avail.code ?? "missing_provider",
        reason: avail.reason ?? "transcription provider unavailable",
      };
    }
    if (provider.name !== "http" && !this.config?.transcription?.enabled) {
      return {
        ok: false,
        code: "voice_not_enabled",
        reason: "voice transcription is not enabled for this plan",
      };
    }
    return { ok: true };
  }

  /** Whether the vault's plan/voice entitlement (and monthly minutes) allow auto-transcription on the active engine. */
  private transcriptionPlanReady(): boolean {
    const provider = this.transcriptionProvider();
    if (provider.name === "http") return true;
    const ent = this.config?.transcription;
    return Boolean(ent?.enabled) && ent!.minutes_limit - this.usedMinutesThisMonth() > 0;
  }

  /** Vault auto-transcribe switch + plan readiness + diarize default for the §2.1/§4.1 attach decision ladder. */
  private autoTranscribePolicy(): { enabled: boolean; planReady: boolean; diarize?: DiarizeHint } {
    return {
      enabled: this.config?.auto_transcribe?.enabled === true,
      planReady: this.transcriptionPlanReady(),
      ...(this.config?.transcription_diarize !== undefined ? { diarize: this.config.transcription_diarize } : {}),
    };
  }

  /** Honor `audio_retention: "never"` and broadcast `attachment.transcribed` (`failed`) when an upload's
   *  `transcribe: true` request is immediately marked unavailable (no engine bound, T-701 W1/W5). */
  private async handleTranscriptionUnavailable(vaultName: string, attachment: Attachment): Promise<void> {
    const meta = (attachment.metadata as Record<string, unknown> | undefined) ?? {};
    await this.broadcastAttachmentTranscribed(vaultName, attachment, meta, "failed", "attach");
    if ((this.config?.audio_retention ?? "keep") === "never") {
      try { await this.discardFile(vaultName, attachment); } catch { /* best-effort */ }
    }
  }

  /** Add `minutes` to the monthly meter, resetting first on a month rollover. */
  private async recordTranscribeMinutes(minutes: number): Promise<void> {
    if (!(minutes > 0)) return;
    const month = utcMonth(new Date());
    if (this.transcribeMonth !== month) {
      this.transcribeMonth = month;
      this.transcribeMinutes = 0;
      await this.ctx.storage.put(TRANSCRIBE_MONTH_KEY, month);
    }
    this.transcribeMinutes += minutes;
    await this.ctx.storage.put(TRANSCRIBE_MINUTES_KEY, this.transcribeMinutes);
  }

  /** Resolve the transcription provider — the injected test stub, else the
   *  Worker's configured engine ({@link resolveTranscriptionProvider}). */
  private transcriptionProvider(): TranscriptionProvider {
    return this.testProvider ?? resolveTranscriptionProvider(this.env);
  }

  /**
   * Resolve the embedding provider (semantic search MVP, C2) — the injected
   * test stub, else a memoized `WorkersAiEmbeddingProvider`. This is what
   * `LazyEmbeddingProvider` calls on every access; only reached when
   * embeddings are enabled (see the constructor's off-switch gate).
   *
   * Under the vitest harness (`ENVIRONMENT === "test"`) WITHOUT an injected
   * stub, this deliberately does NOT fall back to a bare `env.AI` — mirrors
   * `cleanupGenerator()`'s identical guard just below. Observed live: the
   * local dev/test AI binding attempts a REAL, uncredentialed Cloudflare API
   * call (`InferenceUpstreamError` on `/memberships`) and fails slowly —
   * every pre-existing alarm-touching test (e.g. transcription-do.test.ts)
   * would otherwise pay that network round-trip on every `alarm()` call,
   * purely because the embedding-on-write hook arms the SAME shared alarm.
   * Passing `undefined` makes `available()` report "not configured" cheaply
   * (no network touch) — tests that want the enabled path inject a stub via
   * `__setTestEmbeddingProvider` instead, exactly like transcription's
   * `__setTestProvider`.
   */
  private resolveEmbeddingProvider(): EmbeddingProvider {
    if (this.testEmbeddingProvider) return this.testEmbeddingProvider;
    if (this.realEmbeddingProvider) return this.realEmbeddingProvider;
    const ai = this.env.ENVIRONMENT === "test" ? undefined : this.env.AI;
    return (this.realEmbeddingProvider = new WorkersAiEmbeddingProvider(ai));
  }

  /**
   * The semantic-search capability for the landing (mirrors
   * `transcriptionCapability()`'s placement + self-host's
   * `resolveEmbeddingCapability`, wire-shape-identical): `enabled` only when
   * a provider is configured AND its cheap `available()` probe passes.
   * `undefined` `store.embeddingProvider` (the off-switch case) short-
   * circuits before ever touching the provider.
   */
  private async embeddingCapability(): Promise<EmbeddingCapability> {
    // The box's shape (its embedding/capability.ts, T-418), with `state`. Cloud's provider is unavailable only when the
    // Worker has no Workers AI binding (embedding/workers-ai.ts `available`): semantic search is not on, so "off".
    // There is no model to load, so it is never "loading"; an embed that fails is retried by the alarm.
    const provider = this.store.embeddingProvider;
    if (!provider) return { enabled: false, state: "off" };
    const avail = await provider.available();
    if (!avail.ok) return { enabled: false, state: "off" };
    return { enabled: true, state: "ready", provider: provider.name, model: provider.model };
  }

  /**
   * Resolve the transcript-cleanup text generator — the injected test stub,
   * else the `env.AI` binding (the cleanup pass reaches the same Workers AI
   * binding as whisper). Under the vitest harness (`ENVIRONMENT === "test"`) we
   * deliberately DON'T fall back to a bare `env.AI`: the pool would make a live,
   * uncredentialed model call: cleanup soft-fails to raw unless a suite injects
   * a stub via `__setTestCleanup`. Prod/staging return `env.AI` (undefined →
   * cleanup soft-fails to raw, exactly as designed).
   */
  private cleanupGenerator(): TextGeneratorLike | undefined {
    if (this.testCleanupGen) return this.testCleanupGen;
    if (this.env.ENVIRONMENT === "test") return undefined;
    return this.env.AI as TextGeneratorLike | undefined;
  }

  /**
   * T-668 3.1: `armAt(t)` (plan §4.1 item 2): the alarm goes off at the earlier of `t` and whatever is armed, never
   * later; the end-of-wake re-arm takes the outbox's earliest entry too (rearmFromPending). Best-effort: an entry
   * whose arm is lost is still sent on the next wake for any reason.
   */
  private async armAt(t: number): Promise<void> {
    if (this.destroyed) return;
    try {
      const existing = await this.ctx.storage.getAlarm();
      const at = Math.max(t, Date.now());
      if (existing === null || existing > at) await this.ctx.storage.setAlarm(at);
    } catch (e) {
      console.warn(`[push-arm ${this.config?.name}]`, errText(e));
    }
  }

  /** After a notification's write commits: send what is due now (Gate G2's fallback: no wait for an alarm wake that a
   *  transcription can hold for minutes), and arm the alarm for when the rest comes due. */
  private notificationQueued(due: number): void {
    this.ctx.waitUntil(this.armAt(due));
    if (due <= Date.now() && this.config?.name) {
      const name = this.config.name;
      this.ctx.waitUntil(
        this.drainPushOutbox(name).then(async (next) => {
          if (next !== null) await this.armAt(next);
        }),
      );
    }
  }

  private pushSender(): PushSender | null {
    if (this.testPushSender !== undefined) return this.testPushSender;
    return this.env.PUSH ?? null;
  }

  /**
   * One pass of the outbox (push-outbox.ts drainOutbox), behind the in-flight guard: returns when the earliest entry
   * left comes due, or null for none. While another pass runs, a few seconds from now (that pass re-arms itself).
   */
  private async drainPushOutbox(vaultName: string): Promise<number | null> {
    if (this.destroyed || this.importRun) return null;
    if (this.pushDraining) return Date.now() + 5_000;
    this.pushDraining = true;
    const generation = this.importGeneration;
    try {
      const r = await drainOutbox({
        storage: this.ctx.storage as never,
        vaultName,
        getNote: (id) => this.store.getNote(id),
        resolveTarget: async (ref) => (await this.store.getNote(ref))?.id ?? (await this.store.getNoteByPath(ref))?.id ?? null,
        sender: this.pushSender(),
        // an import that started, or ran, during the hand-over (alarmMustYield's test) replaced what was queued
        stillHere: () => !this.alarmMustYield(generation),
      });
      if (r.handed > 0 || r.dropped > 0) console.log(`event=push_drain handed=${r.handed} retried=${r.retried} dropped=${r.dropped}`);
      return r.next;
    } catch (e) {
      console.warn(`[push-drain ${vaultName}]`, errText(e));
      return Date.now() + 60_000;
    } finally {
      this.pushDraining = false;
    }
  }

  /**
   * Arm the transcription alarm to fire ~immediately. Called when a
   * `transcribe:true` attachment link lands (notes handler → RestDeps). If an
   * alarm is already due (a burst of uploads), leave it — the alarm drains ALL
   * pending attachments, so one wake covers the batch. An alarm parked later
   * (a backoff) is pulled in to now. Best-effort: a scheduling hiccup is caught by the fact
   * that the note keeps its `pending` attachment and a later upload re-arms.
   */
  private async scheduleTranscriptionAlarm(): Promise<void> {
    try {
      // An alarm parked in the future (a transcription retry backoff, or the
      // embedding drain's outage backoff, up to 10 min) must not hold a new
      // memo back: pull it in to now. The wake re-arms from what is pending.
      const existing = await this.ctx.storage.getAlarm();
      const now = Date.now();
      if (existing === null || existing > now) await this.ctx.storage.setAlarm(now);
    } catch (e) {
      console.warn(`[transcribe-schedule ${this.config?.name}]`, errText(e));
    }
  }

  /**
   * Arm the embedding alarm to fire ~immediately (semantic search MVP, C2).
   * DELIBERATELY SEPARATE from {@link scheduleTranscriptionAlarm} (same body
   * shape, not shared) — the transcription pipeline is LIVE in production and
   * this keeps the two arm paths independently auditable; either can be
   * reasoned about (and, if ever needed, reverted) without touching the
   * other's code. Called from the embedding-on-write hook (constructor) and
   * from `maybeArmEmbeddingBackfill` (the no-new-writes backfill-kickoff
   * path). Same idempotent "only set when nothing is already armed" contract
   * as the transcription version — `alarm()` re-checks BOTH queues on every
   * wake regardless of which one triggered it (see `alarm()`'s doc), so a
   * coalesced arm never starves either queue.
   */
  private async scheduleEmbeddingAlarm(): Promise<void> {
    // Reentrancy guard — see `alarmRunning`'s doc. `alarm()`'s own trailing
    // `rearmFromPending` re-checks both queues' FINAL state unconditionally,
    // so skipping a mid-wake arm attempt never loses work.
    if (this.alarmRunning) return;
    try {
      const existing = await this.ctx.storage.getAlarm();
      if (existing === null) await this.ctx.storage.setAlarm(Date.now());
    } catch (e) {
      console.warn(`[embed-schedule ${this.config?.name}]`, errText(e));
    }
  }

  /**
   * The transcription pipeline (cloud#56) AND the embedding backfill/on-write
   * drain (semantic search MVP, C2) — ONE alarm, TWO independently-processed
   * concerns, multiplexed by running both in sequence every wake and
   * combining their re-arm timing at the end. This is the safest design that
   * still shares the DO's single physical alarm (a DO can only hold one
   * armed time at once — two SEPARATE alarms isn't an option):
   *
   *   - Transcription's own block (`dueTranscription`/`transcribeOne`) is
   *     BYTE-FOR-BYTE UNCHANGED — same call, same try/catch, same position,
   *     first in the sequence. It still gets exactly what it got before.
   *   - The embedding drain (`drainEmbeddingsOnce`) runs AFTER, uses its OWN
   *     state (`note_vectors`/`getNotesPendingEmbedding` — a completely
   *     different table/queue than `listAttachmentsByTranscribeStatus`), and
   *     cannot observe or mutate anything transcription reads. There is no
   *     shared mutable state between the two blocks other than "did a wake
   *     happen" — so neither can starve or corrupt the other's data.
   *   - The one shared resource is the alarm's OWN re-arm timestamp
   *     (`rearmFromPending`, extended — not forked — to accept an explicit
   *     `embeddingNeedsRearm` flag; see its doc for the proof that passing
   *     `false` reproduces transcription's ORIGINAL re-arm behavior exactly).
   *
   *   Embedding's OWN per-wake budget (`EMBED_NOTES_PER_WAKE`, a bounded
   *   BATCH per Workers AI call) is far cheaper than whisper's up-to-~240s
   *   inference, so running it every wake — even a transcription-triggered
   *   one — never meaningfully lengthens a wake that already budgets for a
   *   single whisper call.
   */
  async alarm(): Promise<void> {
    try {
      await this.runAlarm();
    } catch (err) {
      // An alarm that throws is retried by the platform; count each throw
      // (T-411). Successful wakes are not counted: they are frequent and the
      // report only needs the failures here.
      if (!this.destroyed && (await this.vaultExists())) await this.health.record("alarm", `exception:${errorClass(err)}`);
      throw err;
    }
  }

  private async runAlarm(): Promise<void> {
    if (this.bootError) return;
    if (this.destroyed) return;
    // Reentrancy guard (cloud#171 hardening), checked+set SYNCHRONOUSLY
    // before any `await` — closes it against a genuinely CONCURRENT second
    // `alarm()` invocation on this same DO instance, not just a mid-wake
    // re-arm attempt (see `alarmRunning`'s doc for the narrower guard this
    // generalizes: `scheduleEmbeddingAlarm` already skips arming a SECOND
    // alarm while one is running, because a note write inside THIS
    // invocation — transcribeOne's own patchNoteBody — fires the SAME
    // embedding-on-write hook a REST/MCP write does). Because JS run-to-
    // completion means the check-then-set below can't be interleaved by
    // another call to this same method, a second invocation arriving at ANY
    // point (including one dispatched through the DO's normal alarm-
    // delivery path while a `runInDurableObject`-style direct call is still
    // in flight, or vice versa) sees `true` and returns immediately — no
    // work is lost, since the running invocation's own `rearmFromPending`
    // re-checks the full current pending set unconditionally before it
    // finishes. Real Cloudflare DOs already serialize alarm delivery, so
    // this never fires today (see cloud#171's investigation) — it is
    // defensive hardening against a future workerd concurrency change, and
    // it also closes the vitest-pool-workers TOCTOU where the pool's own
    // opportunistic alarm delivery raced a test's direct `alarm()` call and
    // both read `transcribe_status: "pending"` before either wrote back,
    // double-metering the same audio.
    if (this.alarmRunning) return;
    // Import lock (T-318): the embedding drain used to run in the import's
    // yields, over a half-imported vault, and pushed the object past its
    // memory limit. Look again later; the import's own note hooks re-arm too.
    if (this.importRun) {
      await this.ctx.storage.setAlarm(Date.now() + IMPORT_ALARM_HOLD_MS);
      return;
    }
    this.alarmRunning = true;
    try {
      // The alarm has no request → recover the vault name from persisted config.
      const cfg = (await this.ctx.storage.get<VaultConfigState>("config")) ?? null;
      const vaultName = cfg?.name;
      if (!vaultName) return;

      await this.ensureState(vaultName);

      // Wake entry point: keep the live-query subscriptions consistent (rehydrate
      // once per warm DO) and sweep stale sockets. Additive to — never touching —
      // the transcription drain below (the alarm's owner). The transcription alarm
      // and the WS binding share no state; a scheduled far-future transcription
      // alarm does NOT keep an idle-WS vault awake (hibernation still evicts; the
      // alarm re-fires the DO only when actually due).
      await this.ensureSubscriptionsRehydrated();
      await this.sweepWsSockets();

      // T-668 3.1: the notification outbox first, so a push never waits behind a transcription's inference.
      await this.drainPushOutbox(vaultName);

      // Test-env guard (cloud#171 de-flake): an alarm wake with NO injected
      // test provider, under the vitest harness, is a WAKE THAT ISN'T
      // ACTUALLY UNDER A TEST'S OWN CONTROL — the vitest pool's own
      // opportunistic alarm delivery (see this method's doc) can invoke
      // `alarm()` on its own, ahead of a test's `__setTestProvider` call,
      // between the moment `setupVoiceNote`-style setup arms the alarm and
      // the moment a test actually gets a turn to inject its stub and drive
      // it deliberately. Without this guard, that stray wake would call
      // `transcribeOne` anyway, falling back to a real (uncredentialed, in
      // this env) `WorkersAiProvider` — consuming the ONE retry attempt on a
      // real-network failure and backing the attachment off, so the test's
      // OWN later, correctly-stubbed drive finds nothing due and silently
      // does nothing (a DIFFERENT flake shape than the double-metering race
      // above: a transcript that never lands instead of one metered twice).
      // Skipping ENTIRELY — not even querying `dueTranscription` — leaves
      // the attachment byte-for-byte untouched (still genuinely "pending",
      // zero attempts spent) for whichever wake actually carries a stub.
      // Never taken in production (hosted deploys bind `env.AI`; personal
      // deploys without an engine mark missing-provider rows terminal) or in
      // any test that already injected its stub before this wake runs.
      if (this.env.ENVIRONMENT !== "test" || this.testProvider) {
        const due = await this.dueTranscription();
        if (due) {
          try {
            await this.transcribeOne(vaultName, due);
          } catch (e) {
            console.error(`[transcribe ${vaultName}] unexpected error on ${due.id}:`, errText(e));
          }
        }
      }

      // An import took the lock while transcription ran (T-318): do nothing
      // more against the half-imported vault; look again after it.
      if (this.importRun) {
        await this.ctx.storage.setAlarm(Date.now() + IMPORT_ALARM_HOLD_MS);
        return;
      }

      // Embedding drain (C2) — runs every wake, independent of whether a
      // transcription was due. See drainEmbeddingsOnce's doc for the outcome
      // shape; `more`/`failed` decide the re-arm below, `empty`/(`partial` with
      // no more) persist the backfill-complete flag so idle requests stop
      // arm-checking (maybeArmEmbeddingBackfill).
      // Inside an outage backoff (EMBED_RETRY_AT_KEY), this wake came early for
      // another reason (a transcription, a new memo): leave Workers AI alone and
      // keep the alarm armed for the retry time.
      const embedRetryAt = (await this.ctx.storage.get<number>(EMBED_RETRY_AT_KEY)) ?? 0;
      const embedHeldMs = embedRetryAt - Date.now();
      const embedOutcome = embedHeldMs > 0 ? { kind: "held" as const } : await this.drainEmbeddingsOnce();
      let embeddingDone =
        embedOutcome.kind === "empty" || (embedOutcome.kind === "partial" && !embedOutcome.more);
      let embeddingNeedsRearm =
        embedOutcome.kind === "held" ||
        embedOutcome.kind === "failed" ||
        (embedOutcome.kind === "partial" && embedOutcome.more);
      // Every provider call this wake failed and nothing was stored: wait
      // before the next try instead of re-firing at once (see EMBED_STALL_BASE_MS).
      let embedDelayMs = embedOutcome.kind === "held" ? embedHeldMs : 0;
      if (embedOutcome.kind === "failed" && embedOutcome.stalled) {
        const stalls = (this.embedStalls ?? (await this.ctx.storage.get<number>(EMBED_STALLS_KEY)) ?? 0) + 1;
        this.embedStalls = stalls;
        embedDelayMs = Math.min(EMBED_STALL_BASE_MS * 2 ** Math.min(stalls - 1, 20), EMBED_STALL_MAX_MS);
        await this.ctx.storage.put({ [EMBED_STALLS_KEY]: stalls, [EMBED_RETRY_AT_KEY]: Date.now() + embedDelayMs });
      } else if (embedOutcome.kind === "partial" || embedOutcome.kind === "failed") {
        if ((this.embedStalls ?? (await this.ctx.storage.get<number>(EMBED_STALLS_KEY)) ?? 0) !== 0) {
          await this.ctx.storage.delete([EMBED_STALLS_KEY, EMBED_RETRY_AT_KEY]);
        }
        this.embedStalls = 0;
      }

      if (embeddingDone) {
        // Concurrent-write race guard: a REST/MCP write can land (and
        // COMMIT synchronously) WHILE this wake's own `drainEmbeddingsOnce`
        // was awaiting a provider.embed() call — after that call's own
        // candidate scan already ran. Its hook is skipped from re-arming
        // (alarmRunning) and its `embeddingBackfillDone = false` would
        // otherwise be silently overwritten by the `true` below. One more
        // cheap existence check (no provider call, LIMIT 1) right before
        // persisting "done" catches that note instead of stranding it until
        // an unrelated future write arms the alarm again.
        const provider = this.store.embeddingProvider;
        const stillPending = provider ? getNotesPendingEmbedding(this.store.db, provider.model, 1) : [];
        if (stillPending.length > 0) {
          embeddingDone = false;
          embeddingNeedsRearm = true; // pick it up on THIS wake's re-arm, not a later external trigger
        }
      }
      if (embeddingDone) {
        const provider = this.store.embeddingProvider;
        if (provider) {
          this.embeddingBackfillDone = true;
          await this.ctx.storage.put(EMBEDDING_BACKFILL_DONE_KEY, { done: true, model: provider.model } satisfies EmbeddingBackfillState);
        }
      }

      // Re-arm from the CURRENT pending set on BOTH queues: soonest of (a due
      // transcription item → now, a backed-off item → its backoff time, more/
      // failed embedding work → now), or leave no alarm when NEITHER queue has
      // anything pending. One whisper inference per wake either way, and we
      // wake exactly when the next item is actually due (never spin early on a
      // backed-off item).
      await this.rearmFromPending(vaultName, embeddingNeedsRearm, embedDelayMs);
    } finally {
      this.alarmRunning = false;
      // A destroy that landed while this wake awaited a model (the alarm twin
      // of handleFetch's re-check): the wake may have written the backoff
      // keys or re-armed into the wiped object. Wipe again.
      if (this.destroyed) {
        await this.wipeStorageAgain();
        console.log(`[destroy] late alarm wake: storage wiped again`);
      }
    }
  }

  /**
   * STAGING-ONLY: drain due transcriptions NOW (bounded), synchronously, for
   * the live smoke — the same per-attachment path the alarm runs. Returns a
   * count so the smoke can assert progress. Bounded at 10 so a stuck/backed-off
   * queue can't loop; the smoke drives a single fresh attachment.
   */
  private async handleTranscribeRun(vaultName: string): Promise<Response> {
    let processed = 0;
    for (let i = 0; i < 10; i++) {
      const due = await this.dueTranscription();
      if (!due) break;
      try {
        await this.transcribeOne(vaultName, due);
      } catch (e) {
        console.error(`[transcribe-run ${vaultName}] error on ${due.id}:`, errText(e));
      }
      processed++;
    }
    return json({ processed });
  }

  /**
   * STAGING-ONLY: drain the embedding queue NOW (bounded), synchronously,
   * for the live smoke — the same `drainEmbeddingsOnce` path the alarm runs
   * (C2, semantic search MVP). Loops until a wake reports nothing left to do
   * (`empty`, or `partial` with `more: false`) so a fresh note's chunks are
   * fully embedded — and any other still-pending vault content (e.g. an
   * un-drained backfill) catches up too — before the smoke queries
   * `near_text`. Bounded at 10 wakes (up to `10 * EMBED_NOTES_PER_WAKE` = 250
   * notes' worth of stale chunks) so a stuck/unavailable provider can't loop
   * forever; `disabled`/`unavailable` stop immediately since retrying
   * wouldn't change the outcome.
   */
  private async handleEmbedRun(): Promise<Response> {
    let wakes = 0;
    let kind: string = "empty";
    for (let i = 0; i < 10; i++) {
      const outcome = await this.drainEmbeddingsOnce();
      wakes++;
      kind = outcome.kind;
      if (outcome.kind === "empty" || outcome.kind === "disabled" || outcome.kind === "unavailable") break;
      if (outcome.kind === "partial" && !outcome.more) break;
      // "failed", or "partial" with more pending — loop again.
    }
    return json({ wakes, kind });
  }

  /** The first pending attachment whose backoff (if any) has elapsed (FIFO). */
  private async dueTranscription(): Promise<Attachment | undefined> {
    let pending: Attachment[];
    try {
      pending = await this.store.listAttachmentsByTranscribeStatus("pending", 50);
    } catch (e) {
      console.error(`[transcribe ${this.config?.name}] list failed:`, errText(e));
      return undefined;
    }
    const now = Date.now();
    return pending.find((att) => backoffUntil(att) <= now);
  }

  /**
   * Set the alarm to when the next pending item becomes due, across BOTH
   * queues — transcription attachments AND (C2) the embedding backfill/
   * on-write drain. `embeddingNeedsRearm=true` means "wake again ~now"
   * plus `embedDelayMs` (0 for more-pending or a partial failure; the outage
   * backoff when every call failed or the wake fell inside that backoff).
   *
   * PROOF this is transcription-behavior-preserving when
   * `embeddingNeedsRearm=false` (the only value this function saw before
   * C2): `soonest` starts at `POSITIVE_INFINITY` exactly like the original's
   * `reduce` seed; the transcription `pending` loop computes the identical
   * value the original did; embedding contributes NOTHING to `soonest` when
   * its flag is false; `!Number.isFinite(soonest)` is true iff
   * `pending.length === 0` (a non-empty `pending` always yields a finite
   * `soonest` via the same `Math.min` reduction — `until` is always a real
   * timestamp), which reproduces the original's `if (pending.length === 0)
   * return;` early exit exactly. So this is a superset, not a rewrite, of
   * the pre-C2 transcription-only logic.
   */
  private async rearmFromPending(vaultName: string, embeddingNeedsRearm: boolean, embedDelayMs = 0): Promise<void> {
    try {
      const pending = await this.store.listAttachmentsByTranscribeStatus("pending", 50);
      const now = Date.now();
      let soonest = Number.POSITIVE_INFINITY;
      if (pending.length > 0) {
        soonest = pending.reduce((min, att) => {
          const until = backoffUntil(att);
          return Math.min(min, until <= now ? now : until);
        }, soonest);
      }
      if (embeddingNeedsRearm) soonest = Math.min(soonest, now + embedDelayMs);
      // T-668 3.1: the notification outbox's earliest entry (a reminder's deliver_at, a retry) wakes the vault too,
      // read now: a notification written during this wake armed its own alarm, which the setAlarm below replaces.
      const pushNext = await earliestDue(this.ctx.storage as never);
      // While a write's own drain is handing entries over they still read as due: wake a little later, not at once
      // again and again until the hand-over ends (it re-arms for what is left itself).
      if (pushNext !== null) soonest = Math.min(soonest, Math.max(pushNext, this.pushDraining ? now + 5_000 : now));
      if (!Number.isFinite(soonest)) return; // no queue has anything pending
      await this.ctx.storage.setAlarm(soonest);
    } catch (e) {
      console.warn(`[alarm-rearm ${vaultName}] re-arm check failed:`, errText(e));
    }
  }

  /**
   * One bounded pass of the embedding backfill/on-write drain (semantic
   * search MVP, C2). Considers up to {@link EMBED_NOTES_PER_WAKE} notes'
   * worth of stale chunks per wake — unlike transcription's "one inference
   * per wake" (whisper's ~240s budget), embedding inference is fast, so
   * processing several notes per wake is safe and keeps a large vault's
   * backfill from taking forever. The FLATTENED chunk list is then
   * sub-batched into `provider.embed()` calls of at most
   * {@link EMBED_MAX_TEXTS_PER_CALL} texts each (potentially MULTIPLE calls
   * in one wake) — `EMBED_NOTES_PER_WAKE` bounds notes, not the resulting
   * chunk count, and a single oversized call would 400 against bge-m3's
   * 100-item cap (see that constant's doc for why this must be structural,
   * not caught-and-retried).
   *
   * Mirrors self-host's `EmbeddingWorker.embedNote` shape (chunk → diff
   * against existing `note_vectors` rows via `planStaleness` → prune
   * obsolete rows BEFORE any provider call → embed only what's genuinely
   * stale) but batches MULTIPLE notes across (sub-batched) provider calls
   * instead of one note at a time. A no-op edit (identical content, same
   * model) costs ZERO provider calls — the same freshness gate core's
   * self-host worker relies on, unchanged here. Vectors are written
   * incrementally after EACH sub-batch succeeds, so one sub-batch's failure
   * never loses progress already made by earlier sub-batches in the same
   * wake.
   *
   * Returns a discriminated outcome (not a bare boolean) so `alarm()` can
   * tell "genuinely nothing pending" (safe to persist backfill-complete)
   * apart from "provider unavailable" or "at least one sub-batch failed"
   * (neither of which means the QUEUE is empty — see the call site).
   */
  private async drainEmbeddingsOnce(): Promise<
    | { kind: "disabled" | "unavailable" | "empty" }
    | { kind: "partial"; more: boolean }
    | { kind: "failed"; more: boolean; stalled?: boolean }
  > {
    const provider = this.store.embeddingProvider;
    if (!provider) return { kind: "disabled" };
    const generation = this.importGeneration;
    if (this.alarmMustYield(generation)) return { kind: "failed", more: true };
    const avail = await provider.available();
    if (this.alarmMustYield(generation)) return { kind: "failed", more: true };
    if (!avail.ok) return { kind: "unavailable" };

    const db = this.store.db;
    // +1 peeks past the wake's own batch so `more` is known without a
    // separate COUNT query.
    const pending = getNotesPendingEmbedding(db, provider.model, EMBED_NOTES_PER_WAKE + 1);
    if (pending.length === 0) return { kind: "empty" };
    const more = pending.length > EMBED_NOTES_PER_WAKE;
    const batch = more ? pending.slice(0, EMBED_NOTES_PER_WAKE) : pending;

    const toEmbed: { noteId: string; chunk: Chunk }[] = [];
    for (const row of batch) {
      const chunks = chunkNoteContent(row.content).filter((c) => c.text.trim().length > 0);
      const existing = getNoteVectorRows(db, row.id);
      const plan = planStaleness(existing, chunks, provider.model);
      // Cheap sync write — prunes ghost chunks from a shrunk note or a model
      // change BEFORE any embed call, mirroring self-host's embed-on-write
      // hook exactly (core/src/embedding/staleness.ts).
      deleteObsoleteVectorRows(db, row.id, plan.obsoleteIxs);
      for (const chunk of plan.stale) toEmbed.push({ noteId: row.id, chunk });
    }
    if (toEmbed.length === 0) {
      // Every note in this batch was already fresh (a race with a
      // concurrent write, or getNotesPendingEmbedding's coarse "zero rows"
      // definition — see its doc). Nothing to call the provider for on THIS
      // wake, but `more` still reflects whether more candidates exist.
      return { kind: "partial", more };
    }

    // Sub-batch the FLATTENED chunk list at EMBED_MAX_TEXTS_PER_CALL texts AND
    // a total-size budget, each text capped, and split a call the model still
    // rejects as too long (embedding/batches.ts, T-318). Count alone let 90
    // long chunks pass bge-m3's 60,000-token window; the same call then
    // failed on every wake, forever.
    let anyFailure = false;
    let anyStored = false;
    for (const indexes of planEmbedBatches(toEmbed.map((t) => t.chunk.text), EMBED_MAX_TEXTS_PER_CALL)) {
      const slice = indexes.map((i) => toEmbed[i]!);
      if (this.alarmMustYield(generation)) return { kind: "failed", more: true };
      try {
        // The vector may stand for a capped text; the hash below is the whole
        // chunk's, so the chunk reads as fresh and is not re-sent.
        const vectors = await embedSplitting(provider, slice.map((t) => capEmbedText(t.chunk.text)));
        if (this.alarmMustYield(generation)) return { kind: "failed", more: true };
        for (let j = 0; j < slice.length; j++) {
          const vector = vectors[j];
          if (!vector) continue; // defensive: provider returned fewer vectors than requested
          const { noteId, chunk } = slice[j]!;
          upsertNoteVector(db, noteId, chunk, normalize(vector), provider.model, contentHash(chunk.text));
          anyStored = true;
        }
      } catch (e) {
        console.error(`[embeddings ${this.config?.name}] embed sub-batch failed:`, errText(e));
        anyFailure = true;
        // Continue to the NEXT sub-batch rather than aborting the wake — an
        // unrelated slice's transient failure shouldn't block progress on
        // the rest of this wake's already-planned work. Leave the failed
        // slice's chunks stale — idempotent: the next wake re-derives the
        // same plan (planStaleness re-diffs against CURRENT content_hash
        // every time) and retries.
      }
    }
    if (anyFailure) return { kind: "failed", more, stalled: !anyStored };
    return { kind: "partial", more };
  }

  /**
   * Transcribe one pending attachment: re-read its status (skip if a concurrent
   * path already resolved it), enforce the plan entitlement + monthly soft cap,
   * read the R2 audio, call the provider, then surgically patch the note body,
   * meter the minutes, and honor `audio_retention`. Failures back off up to
   * {@link TRANSCRIBE_MAX_ATTEMPTS}, then write the "unavailable" marker.
   */
  private async transcribeOne(vaultName: string, attachment: Attachment): Promise<void> {
    const generation = this.importGeneration;
    const fresh = (await this.store.getAttachment(attachment.id)) ?? attachment;
    const meta: Record<string, unknown> = { ...(fresh.metadata ?? {}) };
    if (meta.transcribe_status !== "pending") return;
    // T-641: the uploader's skill standing, stamped on the attachment by the door at upload/retry (never from the
    // caller's body). It governs this attachment's status writes; note body writes always pass "caller-may-not", so
    // a recording never writes into a skill's instructions.
    const attSkillAuthority: SkillAuthority = meta.transcribe_skill_authority === "caller-may" ? "caller-may" : "caller-may-not";
    // A recording on a skill or applet from someone without admin standing (attached before T-641/T-685, or before the
    // record became a skill/applet) is not transcribed: mark it failed so it leaves the pending queue and the provider is never called.
    if (attSkillAuthority === "caller-may-not") {
      const owner = await this.store.getNote(fresh.noteId);
      const ownerIsSkill = owner ? isSkillTags(owner.tags, skillTypeNames(this.store.db)) : false;
      const ownerIsApplet = owner ? hasAppletType(owner.tags) : false;
      if (owner && (ownerIsSkill || ownerIsApplet)) {
        await this.markAdminBodyRefused(attachment, meta, ownerIsSkill ? "skill" : "applet");
        return;
      }
    }
    const attempts = typeof meta.transcribe_attempts === "number" ? meta.transcribe_attempts : 0;
    // Per-segment slot (voice W2): a segmented attachment resolves into its
    // OWN `(part N)` marker in the shared note body; an un-segmented one keeps
    // the bare markers byte-identically. `markTerminal` re-derives the same
    // part from `meta` for the body write — only the "unavailable" marker
    // STRING is parted here (the limit marker stays un-parted by design).
    const segIdx = segmentIndex(meta);
    const part = segmentPart(meta);
    const unavailable = unavailableMarker(part);

    // Resolve the active transcription engine (T-701 W1/P2). External `http`
    // endpoints (personal deploy `VOICE=http`) are operated/billed directly by
    // the vault owner, so they skip Workers AI plan gating and minute metering.
    // Workers AI (`workers-ai`, hosted Cloud + personal `VOICE=workers-ai`)
    // preserves full plan entitlement + monthly soft-cap metering.
    const provider = this.transcriptionProvider();
    const providerModel =
      "model" in provider && typeof (provider as { model?: unknown }).model === "string"
        ? (provider as { model: string }).model
        : null;
    const metered = provider.name !== "http";

    if (metered) {
      // --- Entitlement gate: no plan voice → honest terminal, no eternal spinner.
      const ent = this.config?.transcription;
      if (!ent?.enabled) {
        await this.markTerminal(
          vaultName,
          attachment,
          { ...meta, transcribe_error_code: "voice_not_enabled" },
          "voice not enabled for this plan",
          unavailable,
          attSkillAuthority,
        );
        return;
      }
      // --- Soft cap: out of monthly minutes → limit marker, never touch text.
      if (ent.minutes_limit - this.usedMinutesThisMonth() <= 0) {
        await this.markTerminal(
          vaultName,
          attachment,
          { ...meta, transcribe_error_code: "monthly_limit_reached" },
          "monthly voice limit reached",
          TRANSCRIPT_LIMIT_REACHED,
          attSkillAuthority,
        );
        return;
      }
    }

    // --- Engine gate (T-701 W1/P2): no bound/valid transcription engine (e.g.
    // personal deploy with `VOICE=off`, `VOICE=http` with missing/invalid URL,
    // or a pending row left over from before a redeploy) → honest terminal at
    // once, before reading R2 or retrying.
    const avail = await provider.available();
    if (!avail.ok) {
      await this.markTerminal(
        vaultName,
        attachment,
        { ...meta, transcribe_error_code: avail.code ?? "missing_provider" },
        avail.reason ?? "transcription provider unavailable",
        unavailable,
        attSkillAuthority,
      );
      return;
    }

    // --- Read the R2 audio. HEAD-gate on MAX_TRANSCRIBE_BYTES BEFORE the read
    // AND the base64 encode: an OOM in the synchronous encode is uncatchable
    // (see workers-ai.ts), so an oversized file must fail terminally here,
    // before it ever lands in memory. Uploads are capped at 100 MB, so any
    // 25–100 MB object is caught here; the provider's byteLength check is the
    // post-read, still-pre-encode backstop.
    const key = r2Key(vaultName, attachment.path);
    const head = await this.env.ATTACHMENTS.head(key);
    if (head && head.size > MAX_TRANSCRIBE_BYTES) {
      // Stamp the non-retriable code so the retry endpoint leaves this one
      // terminal (a retry can't shrink the file) — same `audio_too_large` code
      // the provider's own byteLength backstop raises, made explicit for the
      // HEAD-gate path that never reaches the provider.
      await this.markTerminal(
        vaultName,
        attachment,
        { ...meta, transcribe_error_code: "audio_too_large" },
        `audio too large (${head.size} bytes)`,
        unavailable,
        attSkillAuthority,
      );
      return;
    }
    const obj = await this.env.ATTACHMENTS.get(key);
    if (!obj) {
      // Audio gone — nothing to transcribe. Terminal (never loops).
      await this.markTerminal(
        vaultName,
        attachment,
        { ...meta, transcribe_error_code: "audio_not_found" },
        "audio file not found",
        unavailable,
        attSkillAuthority,
      );
      return;
    }
    const audio = new Uint8Array(await obj.arrayBuffer());
    // Who asks for speakers, decided as a box's worker decides (R3-P2-06): an upload's "auto" diarizes whenever the
    // engine can, whatever the vault setting; "off" never does.
    const diarize = resolveWorkerDiarize(meta.transcribe_diarize, this.config?.transcription_diarize, this.engineSupportsDiarize(provider));

    let text: string;
    let audioSeconds: number | undefined;
    let language: string | null = null;
    let segments: TranscriptSegment[] = [];
    let speakers: string[] = [];
    const startedAt = Date.now();
    try {
      const result = await provider.transcribe({
        audio,
        filename: attachment.path.split("/").pop() ?? "audio",
        mimeType: attachment.mimeType,
        ...(diarize.pass ? { diarize: true } : {}),
      });
      text = result.text;
      audioSeconds = result.audioSeconds ?? result.duration;
      language = typeof result.language === "string" && result.language.trim().length > 0 ? result.language.trim() : null;
      segments = Array.isArray(result.segments) ? result.segments : [];
      speakers = collectSpeakers(segments, result.speakers);
      // An import or a destroy began while whisper ran: the transcript must
      // not go on to the cleanup model either.
      if (this.alarmMustYield(generation)) return;
    } catch (err) {
      // An import began while whisper ran: write nothing (T-318, alarmMustYield).
      if (this.alarmMustYield(generation)) return;
      // The row left pending while the engine ran (detached, or written by another path; a write-back is refused 409
      // while it is pending, R3-P2-07): leave what is there alone.
      if (await this.transcriptSuperseded(attachment.id)) return;
      const durationMs = Math.max(0, Date.now() - startedAt);
      const errMsg = err instanceof Error ? err.message : String(err);
      const apiErr = err instanceof TranscriptionError ? err : null;
      const nonRetriable = apiErr !== null && !apiErr.retriable;
      const nextAttempts = attempts + 1;
      const terminal = nonRetriable || nextAttempts >= TRANSCRIBE_MAX_ATTEMPTS;

      if (terminal) {
        const errorCode = apiErr?.code ?? "provider_error";
        console.error(`[transcribe ${vaultName}] giving up on ${attachment.id} (${errorCode}):`, errMsg);
        await this.markTerminal(
          vaultName,
          attachment,
          {
            ...meta,
            transcribe_attempts: nextAttempts,
            transcribe_error_code: errorCode,
            transcribe_engine: provider.name,
            transcribe_model: providerModel,
            transcribe_duration_ms: durationMs,
          },
          errMsg,
          unavailable,
          attSkillAuthority,
        );
        return;
      }
      // Exponential backoff (30s, 2m, …), re-checked when the alarm re-fires.
      const backoffMs = 30_000 * Math.pow(4, nextAttempts - 1);
      const backoffUntil = new Date(Date.now() + backoffMs).toISOString();
      try {
        await this.store.setAttachmentMetadata(
          attachment.id,
          {
            ...meta,
            transcribe_status: "pending",
            transcribe_attempts: nextAttempts,
            transcribe_backoff_until: backoffUntil,
            transcribe_error: errMsg,
            ...(apiErr?.code ? { transcribe_error_code: apiErr.code } : {}),
          },
          { skillAuthority: attSkillAuthority },
        );
      } catch (e: any) {
        if (e?.code === "SKILL_NEEDS_ADMIN" || e?.code === "APPLET_NEEDS_ADMIN") {
          await this.markAdminBodyRefused(attachment, meta, e.code === "APPLET_NEEDS_ADMIN" ? "applet" : "skill");
          return;
        }
        throw e;
      }
      return;
    }
    const durationMs = Math.max(0, Date.now() - startedAt);
    // The row left pending while the engine ran (see above): what is there wins. The engine did the work, so meter it.
    const yieldIfNoLongerPending = async (): Promise<boolean> => {
      if (!(await this.transcriptSuperseded(attachment.id))) return false;
      if (metered && typeof audioSeconds === "number") await this.recordTranscribeMinutes(audioSeconds / 60);
      return true;
    };
    if (await yieldIfNoLongerPending()) return;
    const hasSpeakers = speakers.length > 0 || segments.some((s) => typeof s.speaker === "string" && s.speaker.trim().length > 0);

    // --- Cleanup pass & note body patch (T-701 W2 K7/K8, W5 §4.2):
    // Only legacy stub notes (`transcribe_origin !== "auto"` and note has
    // `transcribe_stub: true` and is not a skill) write a view to the note body.
    // When segments carry speakers, format one paragraph per turn prefixed by speaker name;
    // otherwise run the faithful cleanup pass. Auto-transcribed attachments leave the note body
    // untouched and store their canonical transcript on the attachment metadata.
    const isAutoOrigin = meta.transcribe_origin === "auto";
    let canPatchBody = !isAutoOrigin;
    const ownerForWrite = await this.store.getNote(attachment.noteId);
    const ownerIsProtected = Boolean(
      ownerForWrite && (isSkillTags(ownerForWrite.tags, skillTypeNames(this.store.db)) || hasAppletType(ownerForWrite.tags)),
    );
    if (canPatchBody) {
      const ownerMeta = (ownerForWrite?.metadata as Record<string, unknown> | undefined) ?? {};
      canPatchBody = Boolean(ownerForWrite && !ownerIsProtected && ownerMeta.transcribe_stub === true);
    }

    let display = text;
    let cleaned = false;
    let bodyWritten = false;
    if (canPatchBody) {
      // A row uploaded with diarize: false keeps a plain body even if the engine labels speakers (a box, alike).
      const speakerFormatted = meta.transcribe_diarize === "off" ? null : formatSpeakerTurns(segments);
      if (speakerFormatted !== null) {
        display = speakerFormatted;
        cleaned = false;
      } else {
        try {
          // Cleanup runs on the `[ai]` binding whichever engine transcribed; `VOICE=http` binds none, so it keeps raw.
          const result = await cleanupTranscript(this.cleanupGenerator(), text);
          display = result.text;
          cleaned = result.cleaned;
        } catch (e) {
          console.warn(`[transcribe ${vaultName}] cleanup threw, keeping raw:`, errText(e));
          display = text;
          cleaned = false;
        }
      }
      // An import began while the models ran: write nothing; the attachment
      // stays pending and is transcribed after the import (T-318).
      if (this.alarmMustYield(generation)) return;
      if (await yieldIfNoLongerPending()) return;

      // --- Success. Surgically patch the note (legacy voice-memo stub path):
      // the body shows the formatted/cleaned view; note-level `raw_transcript` joins all
      // completed parts in ascending `segment_index` order (K7 — never clobber
      // earlier parts). Keep `transcribe_stub` alive while sibling segments are
      // still pending.
      const noteAtts = await this.store.getAttachments(attachment.noteId).catch(() => [] as Attachment[]);
      const keepStub = noteAtts.some((a) => {
        const am = a.metadata as Record<string, unknown> | undefined;
        // An auto-origin sibling never writes the body, so it must not hold the stub open.
        return a.id !== attachment.id && am?.transcribe_status === "pending" && am?.transcribe_origin !== "auto";
      });
      const joinedRaw = joinNoteRawTranscript(noteAtts, {
        id: attachment.id,
        text,
        segmentIndex: segIdx,
      });
      bodyWritten = await this.patchNoteBody(
        attachment.noteId,
        (content) => bodyWithTranscript(content, display, part),
        (noteMeta) => ({ ...noteMeta, raw_transcript: joinedRaw }),
        keepStub,
      );
      // Say at once which words went into the body, so a later write-back replaces them even if this pass ends short.
      const written = bodyWritten ? await this.store.getAttachment(attachment.id) : null;
      if (written?.metadata?.transcribe_status === "pending") await this.store.setAttachmentMetadata(attachment.id, { ...(written.metadata ?? {}), transcript_body: display }, { skillAuthority: attSkillAuthority }).catch(() => {});
    }

    // Store timed segments as a derived `<audio path>.transcript.json` attachment (T-701 §4.2, K12)
    // whenever segments are present and the caller has standing to write attachments on the note.
    if (await yieldIfNoLongerPending()) return;
    let segmentsPointer: TranscriptSegmentsPointer | undefined;
    if (segments.length > 0 && (!ownerIsProtected || attSkillAuthority === "caller-may")) {
      try {
        segmentsPointer = await this.writeTranscriptSegmentsAttachment(
          vaultName,
          attachment,
          {
            version: 1,
            engine: provider.name,
            model: providerModel,
            text,
            duration: typeof audioSeconds === "number" && Number.isFinite(audioSeconds) ? audioSeconds : null,
            language,
            segments,
            speakers,
          },
          attSkillAuthority,
          () => this.transcriptSuperseded(attachment.id),
        );
      } catch (e: any) {
        if (e instanceof SegmentsWriteSuperseded) {
          if (metered && typeof audioSeconds === "number") await this.recordTranscribeMinutes(audioSeconds / 60);
          return;
        }
        if (e?.code !== "SKILL_NEEDS_ADMIN" && e?.code !== "APPLET_NEEDS_ADMIN") {
          console.warn(`[transcribe ${vaultName}] failed writing segments attachment for ${attachment.id}:`, errText(e));
        }
      }
    }

    const doneMeta: Record<string, unknown> = {
      ...meta,
      transcribe_status: "done",
      transcribe_attempts: attempts + 1,
      transcribe_done_at: new Date().toISOString(),
      transcript: text, // Canonical raw words (always).
      // Legacy transition alias kept for one release (smoke-staging.ts & existing clients); canonical field is `transcript`.
      raw_transcript: text,
      transcribe_cleaned: cleaned && bodyWritten, // true only when cleanup passed guard AND was written to the note body.
      transcribe_audio_seconds: typeof audioSeconds === "number" && Number.isFinite(audioSeconds) ? audioSeconds : null,
      transcribe_duration_ms: durationMs,
      transcribe_engine: provider.name,
      transcribe_model: providerModel,
      ...(segmentsPointer ? { transcript_segments: segmentsPointer } : {}),
      // The exact words put in the note body, so a later write-back replaces them instead of adding a second copy.
      ...(bodyWritten ? { transcript_body: display } : {}),
    };
    const diarizeState = diarizeDoneState(meta.transcribe_diarize, hasSpeakers, diarize.explicit);
    if (diarizeState === undefined) delete doneMeta.transcribe_diarize;
    else doneMeta.transcribe_diarize = diarizeState;
    delete doneMeta.transcribe_backoff_until;
    delete doneMeta.transcribe_error;
    delete doneMeta.transcribe_error_code;
    if (await yieldIfNoLongerPending()) return;
    try {
      await this.store.setAttachmentMetadata(attachment.id, doneMeta, { skillAuthority: attSkillAuthority });
    } catch (e: any) {
      // Note became a skill while transcription was in flight: mark cleanly failed so the queue never loops. The
      // transcript stays on the attachment (never in the skill's body): the raw is always preserved. The provider did
      // the work, so its minutes are metered here too (once: the attachment leaves the pending queue).
      if (e?.code === "SKILL_NEEDS_ADMIN" || e?.code === "APPLET_NEEDS_ADMIN") {
        const { transcribe_done_at: _done, ...kept } = doneMeta;
        await this.markAdminBodyRefused(attachment, kept, e.code === "APPLET_NEEDS_ADMIN" ? "applet" : "skill");
        if (metered && typeof audioSeconds === "number") await this.recordTranscribeMinutes(audioSeconds / 60);
        return;
      }
      throw e;
    }

    // --- Meter the audio duration (the plan concern, Workers AI only), once the status write took (a failed write
    // leaves the attachment pending and the alarm runs it again). External `http` endpoints skip Workers AI metering.
    if (metered && typeof audioSeconds === "number") await this.recordTranscribeMinutes(audioSeconds / 60);

    // --- Live WS notification (T-701 §4.3): broadcast `attachment.transcribed` to in-scope subscribers.
    await this.broadcastAttachmentTranscribed(vaultName, attachment, doneMeta, "done", "worker");

    // --- Retention: drop the R2 audio (+ decrement the storage meter) on
    // "until_transcribed"/"never"; keep the attachment row so the transcript
    // stays addressable.
    const retention = this.config?.audio_retention ?? "keep";
    if (retention === "until_transcribed" || retention === "never") {
      try { await this.discardFile(vaultName, attachment); } catch (e) {
        console.warn(`[transcribe ${vaultName}] retention delete failed:`, errText(e));
      }
    }
  }

  /**
   * Create or replace the derived `<audio path>.transcript.json` attachment in R2 + SQLite (T-701 §4.2, §4.3).
   * Updates the R2 storage meter accurately and removes any stale duplicate rows cleanly without triggering
   * a spurious file release on the freshly written path.
   */
  private async writeTranscriptSegmentsAttachment(
    vaultName: string,
    audioAttachment: Attachment,
    doc: TranscriptSegmentsDocument,
    skillAuthority: SkillAuthority,
    superseded?: () => Promise<boolean>,
  ): Promise<TranscriptSegmentsPointer> {
    // One write of a segments file at a time: the R2 calls below let the alarm and a write-back interleave, and two
    // writers of the same key would each meter its full size.
    const run = this.segmentsWrites.then(() => this.writeTranscriptSegmentsFile(vaultName, audioAttachment, doc, skillAuthority, superseded));
    this.segmentsWrites = run.catch(() => {});
    return run;
  }

  private async writeTranscriptSegmentsFile(
    vaultName: string,
    audioAttachment: Attachment,
    doc: TranscriptSegmentsDocument,
    skillAuthority: SkillAuthority,
    superseded?: () => Promise<boolean>,
  ): Promise<TranscriptSegmentsPointer> {
    const segPath = transcriptSegmentsPath(audioAttachment.path);
    const segKey = r2Key(vaultName, segPath);
    const bytes = new TextEncoder().encode(JSON.stringify(doc));

    const wasPending = this.pendingFiles.has(segKey);
    const prevHead = wasPending ? null : await this.env.ATTACHMENTS.head(segKey);
    const prevSize = prevHead?.size ?? 0;
    // The alarm's write gives way if the row left pending while it waited its turn (what is there must not be replaced).
    if (superseded && (await superseded())) throw new SegmentsWriteSuperseded();

    await this.env.ATTACHMENTS.put(segKey, bytes, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
    // The vault was destroyed, closed or deleted while this ran: drop the file before it is counted or held by a row.
    if (this.destroyed || this.config?.closed === true || this.config?.deleted === true) {
      await this.env.ATTACHMENTS.delete(segKey);
      throw new SegmentsWriteRefused();
    }
    if (wasPending) this.pendingFiles.remove([segKey]);
    const delta = bytes.byteLength - prevSize;
    if (delta > 0) await this.meterAdd(delta);
    else if (delta < 0) await this.meterSub(-delta);
    try {
      return await this.upsertTranscriptSegmentsRow(audioAttachment, segPath, doc, bytes.byteLength, skillAuthority);
    } catch (e) {
      // No row holds a file this call made: take it back out, bytes and meter both (an overwritten one keeps its row).
      if (!prevHead) {
        await this.env.ATTACHMENTS.delete(segKey).catch(() => {});
        await this.meterSub(bytes.byteLength);
      }
      throw e;
    }
  }

  private async upsertTranscriptSegmentsRow(
    audioAttachment: Attachment,
    segPath: string,
    doc: TranscriptSegmentsDocument,
    size: number,
    skillAuthority: SkillAuthority,
  ): Promise<TranscriptSegmentsPointer> {
    const existingAtts = await this.store.getAttachments(audioAttachment.noteId);
    const matchingRows = existingAtts.filter(
      (a) =>
        a.id !== audioAttachment.id &&
        a.metadata?.role === "transcript-segments" &&
        (a.path === segPath || a.metadata?.transcript_of === audioAttachment.id),
    );
    const segMeta: Record<string, unknown> = {
      role: "transcript-segments",
      transcript_of: audioAttachment.id,
      size,
    };

    // Update or insert the canonical row BEFORE deleting duplicates so `releaseUnreferencedAttachmentFiles`
    // sees `segPath` still held and never schedules a release for the file we just wrote.
    const exactExisting = matchingRows.find((a) => a.path === segPath && a.mimeType === "application/json");
    let keptId: string;
    if (exactExisting) {
      await this.store.setAttachmentMetadata(exactExisting.id, segMeta, { skillAuthority });
      keptId = exactExisting.id;
    } else {
      const added = await this.store.addAttachment(audioAttachment.noteId, segPath, "application/json", segMeta, {
        skillAuthority,
      });
      keptId = added.id;
    }
    for (const stale of matchingRows) {
      if (stale.id === keptId) continue;
      await this.store.deleteAttachment(audioAttachment.noteId, stale.id, { skillAuthority });
    }

    return {
      path: segPath,
      count: doc.segments.length,
      speakers: doc.speakers,
    };
  }

  /** True when the attachment is no longer pending (it was detached or written by another path while the engine ran). */
  private async transcriptSuperseded(attachmentId: string): Promise<boolean> {
    const current = await this.store.getAttachment(attachmentId).catch(() => null);
    return !current || (current.metadata as Record<string, unknown> | undefined)?.transcribe_status !== "pending";
  }

  /**
   * Broadcast `attachment.transcribed` over live WebSockets when an attachment reaches terminal `done` or `failed`
   * (T-701 §4.3). Grant, tag scope, `skills_pin` and the query are checked by the engine (`LiveHub.dispatchAttachmentTranscribed`).
   */
  private async broadcastAttachmentTranscribed(
    vaultName: string,
    attachment: Attachment,
    meta: Record<string, unknown>,
    status: "done" | "failed",
    source: "worker" | "attach" | "writeback",
  ): Promise<void> {
    if (this.subManager.size === 0) return;
    // Any stamp ("wanted", "done", "off", "auto") goes out as it is, as the engine's own event does (core rest/notes.ts).
    const diarize = typeof meta.transcribe_diarize === "string" && meta.transcribe_diarize.length > 0 ? meta.transcribe_diarize : null;
    const audioSeconds =
      typeof meta.transcribe_audio_seconds === "number" && Number.isFinite(meta.transcribe_audio_seconds)
        ? meta.transcribe_audio_seconds
        : null;
    const note = await this.store.getNote(attachment.noteId).catch(() => null);
    if (!note) return;
    await this.subManager.dispatchAttachmentTranscribed(
      {
        vault: vaultName,
        note_id: note.id,
        note_path: note.path ?? null,
        attachment_id: attachment.id,
        path: attachment.path,
        mime_type: attachment.mimeType,
        status,
        transcribe_diarize: diarize,
        audio_seconds: audioSeconds,
        source,
      },
      this.store,
    );
  }

  /**
   * `PUT /api/notes/:id/attachments/:attachmentId/transcript` (and `/api/records/:id/attachments/:attachmentId/transcript`)
   * — explicit transcript write-back seam for after-the-fact enrichers (T-701 §4.3).
   *
   * Accepts `{ text?, duration?, language?, segments?, speakers?, engine?, model? }`:
   *   - 405 for non-PUT
   *   - 404 on unknown note or attachment (or attachment not belonging to note)
   *   - 403 on out-of-scope note (tag scope, `skills_pin`, or non-admin skill write)
   *   - 400 on invalid JSON / invalid body shape / derived attachment target
   *   - 409 `transcription_pending` while the engine still has the row queued or running (R3-P2-07, a box alike)
   *   - Writes/replaces `<audio path>.transcript.json` in R2 + SQLite, updates `transcript_segments` pointer,
   *     `metadata.transcript`, `transcribe_engine`, `transcribe_model`, `transcribe_status: "done"`, clears
   *     `transcribe_diarize: "wanted"` → `"done"` when speakers are provided, updates note body (non-skill),
   *     and broadcasts `attachment.transcribed`.
   */
  private async handleTranscriptWriteBack(
    request: Request,
    rawNoteRef: string,
    rawAttachmentId: string,
    vaultName: string,
    scope: TagScopeCtx,
    writeCtx: WriteCtx,
  ): Promise<Response> {
    if (request.method !== "PUT") {
      return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    }
    const idOrPath = safeDecode(rawNoteRef);
    const attachmentId = safeDecode(rawAttachmentId);
    if (!idOrPath || !attachmentId) {
      return json({ error: "Invalid path encoding", error_type: "invalid_query" }, 400);
    }

    const note = await resolveNote(this.store, idOrPath);
    if (!note) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    // A note this key can't see (outside its tag scope, or a skill withheld by skills_pin) answers exactly as one
    // that doesn't exist, as the engine's attachment routes do: a 403 here would tell a typed key the path exists.
    if (
      (scope.raw !== null && !noteWithinTagScope(note, scope.allowed, scope.raw)) ||
      !noteVisibleWithSkillsPin(this.store.db as never, note, scope.allowed, scope.raw, scope.skillsPin)
    ) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    const callerSkillAuthority: SkillAuthority = writeCtx.maySkills ? "caller-may" : "caller-may-not";
    const noteIsSkill = isSkillTags(note.tags, skillTypeNames(this.store.db));
    const noteIsApplet = hasAppletType(note.tags);
    if (!allowsSkillWrite(callerSkillAuthority)) {
      if (noteIsSkill) return skillWriteRefusal("update a transcript on a skill");
      if (noteIsApplet) return appletWriteRefusal("update a transcript on an applet", scope.raw !== null);
    }

    const attachment = await this.store.getAttachment(attachmentId);
    if (!attachment || attachment.noteId !== note.id) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    if (typeof attachment.metadata?.role === "string" && attachment.metadata.role.length > 0) {
      return json(
        {
          error: "Cannot write transcript onto a derived attachment",
          error_type: "invalid_attachment",
          field: "attachmentId",
        },
        400,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400);
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return json({ error: "Request body must be a JSON object", error_type: "invalid_query" }, 400);
    }
    const body = rawBody as Record<string, unknown>;

    if (body.text !== undefined && typeof body.text !== "string") {
      return json({ error: "`text` must be a string", error_type: "invalid_query", field: "text" }, 400);
    }
    if (
      body.duration !== undefined &&
      body.duration !== null &&
      (typeof body.duration !== "number" || !Number.isFinite(body.duration) || body.duration < 0)
    ) {
      return json({ error: "`duration` must be a non-negative number", error_type: "invalid_query", field: "duration" }, 400);
    }
    if (body.language !== undefined && body.language !== null && typeof body.language !== "string") {
      return json({ error: "`language` must be a string", error_type: "invalid_query", field: "language" }, 400);
    }
    if (body.engine !== undefined && body.engine !== null && typeof body.engine !== "string") {
      return json({ error: "`engine` must be a string", error_type: "invalid_query", field: "engine" }, 400);
    }
    if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
      return json({ error: "`model` must be a string", error_type: "invalid_query", field: "model" }, 400);
    }

    let explicitSpeakers: string[] | undefined;
    if (body.speakers !== undefined && body.speakers !== null) {
      if (!Array.isArray(body.speakers) || !body.speakers.every((s) => typeof s === "string")) {
        return json({ error: "`speakers` must be an array of strings", error_type: "invalid_query", field: "speakers" }, 400);
      }
      explicitSpeakers = body.speakers.map((s) => s.trim()).filter((s) => s.length > 0);
    }

    let segments: TranscriptSegment[] = [];
    if (body.segments !== undefined && body.segments !== null) {
      if (!Array.isArray(body.segments)) {
        return json({ error: "`segments` must be an array", error_type: "invalid_query", field: "segments" }, 400);
      }
      for (let i = 0; i < body.segments.length; i++) {
        const item = body.segments[i];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return json({ error: `segments[${i}] must be an object`, error_type: "invalid_query", field: "segments" }, 400);
        }
        const seg = item as Record<string, unknown>;
        if (
          typeof seg.start !== "number" ||
          !Number.isFinite(seg.start) ||
          typeof seg.end !== "number" ||
          !Number.isFinite(seg.end) ||
          typeof seg.text !== "string"
        ) {
          return json(
            {
              error: `segments[${i}] must carry finite numeric start, end and string text`,
              error_type: "invalid_query",
              field: "segments",
            },
            400,
          );
        }
        if (seg.speaker !== undefined && seg.speaker !== null && typeof seg.speaker !== "string") {
          return json(
            { error: `segments[${i}].speaker must be a string`, error_type: "invalid_query", field: "segments" },
            400,
          );
        }
        const entry: TranscriptSegment = { start: seg.start, end: seg.end, text: seg.text };
        if (typeof seg.speaker === "string" && seg.speaker.trim().length > 0) {
          entry.speaker = seg.speaker.trim();
        }
        segments.push(entry);
      }
    }

    const derivedText =
      typeof body.text === "string"
        ? body.text
        : segments.length > 0
          ? segments.map((s) => s.text.trim()).filter(Boolean).join(" ")
          : null;
    if (derivedText === null || derivedText.trim().length === 0) {
      return json(
        {
          error: "Body must include `text` or non-empty `segments`",
          error_type: "missing_required_field",
          field: "text",
        },
        400,
      );
    }

    // A pending row is still the engine's to transcribe: its run (in flight or after backoff) would overwrite this
    // write-back, so the caller writes once it is done or failed (R3-P2-07; a box answers the same, core rest/notes.ts).
    if (attachment.metadata?.transcribe_status === "pending") return transcriptionPendingResponse();

    const prevMeta: Record<string, unknown> = { ...(attachment.metadata ?? {}) };
    const duration =
      typeof body.duration === "number"
        ? body.duration
        : typeof prevMeta.transcribe_audio_seconds === "number"
          ? prevMeta.transcribe_audio_seconds
          : null;
    const language =
      typeof body.language === "string" && body.language.trim().length > 0 ? body.language.trim() : null;
    // A write-back that names no engine came from outside: "external", never the engine of an earlier run (R3-P2-08,
    // as a box records it).
    const engine = typeof body.engine === "string" && body.engine.trim().length > 0 ? body.engine.trim() : "external";
    const model =
      typeof body.model === "string" && body.model.trim().length > 0
        ? body.model.trim()
        : typeof prevMeta.transcribe_model === "string"
          ? prevMeta.transcribe_model
          : null;
    const speakers = collectSpeakers(segments, explicitSpeakers);
    const hasSpeakers = speakers.length > 0 || segments.some((s) => typeof s.speaker === "string" && s.speaker.trim().length > 0);

    let segmentsPointer: TranscriptSegmentsPointer | undefined;
    if (segments.length > 0) {
      const segPath = transcriptSegmentsPath(attachment.path);
      try {
        segmentsPointer = await this.writeTranscriptSegmentsAttachment(
          vaultName,
          attachment,
          { version: 1, engine, model, text: derivedText, duration, language, segments, speakers },
          callerSkillAuthority,
        );
      } catch (e) {
        if (!(e instanceof SegmentsWriteRefused)) throw e;
        return (await this.refuseLateWrite(vaultName, r2Key(vaultName, segPath))) ?? lockedResponse(this.config, true);
      }
    }

    // Compose from the attachment as it is now: the alarm (or another write-back) may have finished while this
    // request's body and file were in flight.
    const live = await this.store.getAttachment(attachment.id);
    if (!live) return json({ error: "Not found", error_type: "not_found" }, 404);
    const liveMeta: Record<string, unknown> = { ...(live.metadata ?? {}) };
    // Raw transcript is sacred: the first transcript this attachment had (the engine's) is kept once, beside the new one,
    // when the write-back changes its words or who it says made them (same words from outside are "external" now).
    const original =
      liveMeta.transcript_original === undefined &&
      typeof liveMeta.transcript === "string" &&
      (liveMeta.transcript !== derivedText || liveMeta.transcribe_engine !== engine)
        ? {
            transcript_original: {
              text: liveMeta.transcript,
              engine: typeof liveMeta.transcribe_engine === "string" ? liveMeta.transcribe_engine : null,
              model: typeof liveMeta.transcribe_model === "string" ? liveMeta.transcribe_model : null,
            },
          }
        : {};
    const doneMeta: Record<string, unknown> = {
      ...liveMeta,
      ...original,
      transcribe_status: "done",
      transcribe_done_at: new Date().toISOString(),
      transcript: derivedText,
      raw_transcript: derivedText,
      transcribe_cleaned: false,
      transcribe_audio_seconds: duration,
      transcribe_engine: engine,
      transcribe_model: model,
      ...(segmentsPointer ? { transcript_segments: segmentsPointer } : {}),
    };
    // Speakers mark it "done", but an explicit diarize: false stays "off" (a box, alike).
    if (hasSpeakers && liveMeta.transcribe_diarize !== "off") {
      doneMeta.transcribe_diarize = "done";
    }
    delete doneMeta.transcribe_backoff_until;
    delete doneMeta.transcribe_error;
    delete doneMeta.transcribe_error_code;

    // The note body changes only where transcription already writes it: the words an earlier pass put there are
    // replaced in place (`transcript_body`), or a voice-memo stub note (non-auto) gets them as the alarm would. Any
    // other note keeps its body; the transcript lives on the attachment.
    if (!noteIsSkill && !noteIsApplet) {
      // A row uploaded with diarize: false keeps a plain body, as the worker does (a box, alike).
      const displayBody = (liveMeta.transcribe_diarize === "off" ? null : formatSpeakerTurns(segments)) ?? derivedText;
      const priorView = typeof liveMeta.transcript_body === "string" && liveMeta.transcript_body.length > 0 ? liveMeta.transcript_body : null;
      const noteAtts = await this.store.getAttachments(note.id).catch(() => [] as Attachment[]);
      const keepStub = noteAtts.some((a) => {
        const am = a.metadata as Record<string, unknown> | undefined;
        return a.id !== attachment.id && am?.transcribe_status === "pending" && am?.transcribe_origin !== "auto";
      });
      const joinedRaw = joinNoteRawTranscript(noteAtts, { id: attachment.id, text: derivedText, segmentIndex: segmentIndex(liveMeta) });
      const freshNote = await this.store.getNote(note.id);
      if (freshNote && !isSkillTags(freshNote.tags, skillTypeNames(this.store.db)) && !hasAppletType(freshNote.tags)) {
        const freshMeta = (freshNote.metadata as Record<string, unknown> | undefined) ?? {};
        const isStub = freshMeta.transcribe_stub === true && liveMeta.transcribe_origin !== "auto";
        const nextContent =
          priorView !== null && freshNote.content.includes(priorView)
            ? freshNote.content.replace(priorView, () => displayBody)
            : isStub
              ? bodyWithTranscript(freshNote.content, displayBody, segmentPart(liveMeta))
              : null;
        if (nextContent !== null) {
          const { transcribe_stub: _drop, ...restNoteMeta } = freshMeta;
          const stubStays = freshMeta.transcribe_stub === true && (!isStub || keepStub);
          try {
            await this.store.updateNote(freshNote.id, {
              content: nextContent,
              metadata: { ...(stubStays ? { ...restNoteMeta, transcribe_stub: true } : restNoteMeta), raw_transcript: joinedRaw },
              skipUpdatedAt: true,
              if_updated_at: freshNote.updatedAt,
              skillAuthority: "caller-may-not",
            });
            doneMeta.transcript_body = displayBody;
          } catch (e: any) {
            // A person's edit landed in between: theirs stands; the transcript is still on the attachment.
            if (e?.code !== "CONFLICT") throw e;
          }
        }
      }
    }

    // A write-back without segments leaves no older engine's segments beside its words.
    if (segments.length === 0) {
      delete doneMeta.transcript_segments;
      for (const a of await this.store.getAttachments(note.id)) {
        const am = a.metadata as Record<string, unknown> | undefined;
        if (am?.role === "transcript-segments" && am.transcript_of === attachment.id) {
          await this.store.deleteAttachment(note.id, a.id, { skillAuthority: callerSkillAuthority });
        }
      }
    }

    await this.store.setAttachmentMetadata(attachment.id, doneMeta, { skillAuthority: callerSkillAuthority });

    // A write-back onto a failed row ends what the alarm, which applies the vault's audio retention, never finished;
    // apply it here instead. (A pending row is refused above.)
    const retention = this.config?.audio_retention ?? "keep";
    // As first read: a retry may have queued it again while this request ran, and this write-back still ends it.
    const wasQueued = prevMeta.transcribe_status === "failed" || liveMeta.transcribe_status === "failed";
    if (wasQueued && (retention === "until_transcribed" || retention === "never")) {
      try { await this.discardFile(vaultName, attachment); } catch (e) {
        console.warn(`[transcript ${vaultName}] retention delete failed:`, errText(e));
      }
    }

    await this.broadcastAttachmentTranscribed(vaultName, attachment, doneMeta, "done", "writeback");

    const updated = (await this.store.getAttachment(attachment.id)) ?? { ...attachment, metadata: doneMeta };
    return json(updated, 200);
  }

  /**
   * T-641 / T-685: mark a pending attachment on a skill or applet whose uploader lacked admin standing as cleanly
   * failed (`skill_needs_admin` / `applet_needs_admin`) so it leaves the pending queue without infinite retries. This
   * one status write is the server recording its own refusal, so it goes below the door; an admin's retry re-arms it
   * with admin standing.
   */
  private async markAdminBodyRefused(attachment: Attachment, meta: Record<string, unknown>, kind: "skill" | "applet"): Promise<void> {
    const why =
      kind === "skill"
        ? "this recording is on a skill; only an admin key may transcribe it (retry with an admin key)"
        : "this recording is on an applet; only an admin key may transcribe it (retry with an admin key)";
    const failedMeta: Record<string, unknown> = {
      ...meta,
      transcribe_status: "failed",
      transcribe_error: why,
      transcribe_error_code: kind === "skill" ? "skill_needs_admin" : "applet_needs_admin",
    };
    await this.store.setAttachmentMetadata(
      attachment.id,
      failedMeta,
      { skillAuthority: "owner-below-door" },
    );
    if (this.config?.name) {
      await this.broadcastAttachmentTranscribed(this.config.name, attachment, failedMeta, "failed", "worker");
    }
  }

  /**
   * Record a terminal transcription outcome: flip the attachment to `failed`
   * (or, for the soft cap, leave a clear error) and stamp the note body marker
   * (only when the note still carries the `transcribe_stub` opt-in — a user
   * edit clearing it opts out). Honors `retention: "never"` (drop the audio on
   * any terminal state).
   */
  private async markTerminal(
    vaultName: string,
    attachment: Attachment,
    meta: Record<string, unknown>,
    error: string,
    marker: string,
    skillAuthority: SkillAuthority,
  ): Promise<void> {
    const failedMeta: Record<string, unknown> = {
      ...meta,
      transcribe_status: "failed",
      transcribe_error: error,
    };
    try {
      await this.store.setAttachmentMetadata(
        attachment.id,
        failedMeta,
        { skillAuthority },
      );
    } catch (e: any) {
      if (e?.code === "SKILL_NEEDS_ADMIN" || e?.code === "APPLET_NEEDS_ADMIN") {
        await this.markAdminBodyRefused(attachment, meta, e.code === "APPLET_NEEDS_ADMIN" ? "applet" : "skill");
        return;
      }
      throw e;
    }
    // An auto-origin attachment never touches the note body (T-701 W2 K4): its
    // failure lives on the attachment, and a sibling legacy upload's pending
    // marker on the same note must not be replaced by it.
    if (meta.transcribe_origin !== "auto") {
      // `part` scopes the body replace to this segment's slot; the marker STRING
      // is already parted (or the un-parted limit marker) by the caller. Keep the
      // note's stub alive while sibling segments are still pending (this
      // attachment is already `failed` above, so it can't count itself).
      const part = segmentPart(meta);
      const keepStub = await this.otherSegmentsPending(attachment.noteId, attachment.id);
      await this.patchNoteBody(
        attachment.noteId,
        (content) => bodyWithFailureMarker(content, marker, part),
        undefined,
        keepStub,
      );
    }
    await this.broadcastAttachmentTranscribed(vaultName, attachment, failedMeta, "failed", "worker");
    if ((this.config?.audio_retention ?? "keep") === "never") {
      try { await this.discardFile(vaultName, attachment); } catch { /* best-effort */ }
    }
  }

  /**
   * True when the note has an attachment OTHER than `excludeAttachmentId` still
   * in `transcribe_status: "pending"` — i.e. a multi-part voice memo whose other
   * segments haven't resolved yet. Used to keep the note's `transcribe_stub`
   * opt-in alive across segments (see {@link patchNoteBody}). A single-attachment
   * note always returns false, so its behavior is byte-identical to pre-W2.
   */
  private async otherSegmentsPending(noteId: string, excludeAttachmentId: string): Promise<boolean> {
    try {
      const atts = await this.store.getAttachments(noteId);
      return atts.some((a) => {
        const am = a.metadata as Record<string, unknown> | undefined;
        // An auto-origin sibling never writes the body (T-701 W2), so it must not hold the stub open.
        return a.id !== excludeAttachmentId && am?.transcribe_status === "pending" && am?.transcribe_origin !== "auto";
      });
    } catch {
      return false; // best-effort — a read failure just falls back to clearing the stub
    }
  }

  /**
   * Apply a surgical body transform to the voice-memo note, gated on the
   * `transcribe_stub` opt-in (the notes handler stamps it on transcribe:true;
   * a user edit clearing it opts out of the overwrite). Normally the stub is
   * CLEARED on write (one-shot) — but `keepStub` leaves it set so a multi-part
   * memo's remaining segments can still patch their own slots (the flag is only
   * dropped when the LAST pending segment resolves). Single-writer DO +
   * `if_updated_at` precondition guard a concurrent user edit: on conflict,
   * re-read once and re-apply against fresh content; best-effort thereafter
   * (never crash the alarm).
   */
  private async patchNoteBody(
    noteId: string,
    transform: (content: string) => string,
    metaTransform?: (meta: Record<string, unknown>) => Record<string, unknown>,
    keepStub = false,
  ): Promise<boolean> {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const note = await this.store.getNote(noteId);
        if (!note) return false;
        // T-641 / T-685: transcription never writes into a skill's or applet's body (even for an admin's recording;
        // the transcript stays on the attachment). The store write below also passes "caller-may-not" as defense-in-depth.
        if (isSkillTags(note.tags, skillTypeNames(this.store.db)) || hasAppletType(note.tags)) return false;
        const noteMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};
        if (noteMeta.transcribe_stub !== true) return false; // opted out / not a stub note
        const body = transform(note.content);
        const { transcribe_stub: _drop, ...restMeta } = noteMeta;
        const base = keepStub ? { ...restMeta, transcribe_stub: true } : restMeta;
        const nextMeta = metaTransform ? metaTransform(base) : base;
        try {
          await this.store.updateNote(note.id, {
            content: body,
            metadata: nextMeta,
            skipUpdatedAt: true,
            if_updated_at: note.updatedAt,
            skillAuthority: "caller-may-not",
          });
          return true;
        } catch (err: any) {
          if (!err || err.code !== "CONFLICT" || attempt === 1) throw err;
          // else: a user edit landed between read and write — re-read + retry.
        }
      }
      return false;
    } catch (e) {
      console.error(`[transcribe] patch note ${noteId} failed:`, errText(e));
      return false;
    }
  }

  /**
   * TEST RPC: inject a stub transcription provider so the alarm pipeline runs
   * without a live Workers AI binding. Set via `runInDurableObject` in the
   * vitest suite; never called on a deployed path.
   */
  __setTestProvider(provider: TranscriptionProvider): void {
    this.testProvider = provider;
  }

  /**
   * TEST RPC: inject a stub transcript-cleanup text generator so the cleanup
   * pass runs deterministically without a live Workers AI text model. Set via
   * `runInDurableObject` in the vitest suite; never called on a deployed path.
   */
  __setTestCleanup(gen: TextGeneratorLike): void {
    this.testCleanupGen = gen;
  }

  /** TEST RPC: the monthly voice-minutes meter (pins metering + soft-cap). */
  async __transcribeMeter(vaultName: string): Promise<{ minutes: number; month: string }> {
    await this.ensureState(vaultName, true);
    return { minutes: this.usedMinutesThisMonth(), month: this.transcribeMonth };
  }

  /**
   * TEST RPC: inject a stub embedding provider (semantic search MVP, C2) so
   * the alarm's embedding drain runs deterministically without a live
   * Workers AI binding. `LazyEmbeddingProvider.resolve()` picks this up on
   * its NEXT call — no re-construction needed on an already-booted DO. Set
   * via `runInDurableObject` in the vitest suite; never called on a deployed
   * path.
   */
  __setTestEmbeddingProvider(provider: EmbeddingProvider): void {
    this.testEmbeddingProvider = provider;
  }

  /**
   * TEST RPC (T-318): awaited after each real import checkpoint, so a test
   * can hold an import open mid-replay and probe the lock. Set via
   * `runInDurableObject` in the vitest suite; never called on a deployed path.
   */
  __setTestImportCheckpoint(hook: (() => Promise<void>) | undefined): void {
    this.testImportCheckpoint = hook;
  }

  /** TEST RPC: force the embedding backfill-complete flag back to unknown/
   *  false so a test can assert the per-request arm-check re-arms after a
   *  prior test drained a shared-name vault (defensive; tests use unique
   *  vault names so this is rarely needed). */
  __resetEmbeddingBackfillState(): void {
    this.embeddingBackfillDone = undefined;
  }

  /** POST /api/storage/upload · GET /api/storage/<date>/<file> — R2-backed. */
  private async handleStorage(req: Request, subpath: string, vaultName: string, tagScope: TagScopeCtx = NO_TAG_SCOPE): Promise<Response> {
    if (req.method === "POST" && subpath === "/upload") {
      // Refusal bodies carry the same `error_type` (and fields) as the box's (parachute-core routes.ts
      // handleStorage), so a client branches on one vocabulary at every door.
      let form: Awaited<ReturnType<Request["formData"]>>;
      try {
        form = await req.formData();
      } catch {
        return json(
          {
            error: "Request body must be valid multipart/form-data",
            error_type: "invalid_request",
            hint: "expected a multipart/form-data body with a `file` field",
          },
          400,
        );
      }
      const file = form.get("file");
      if (!(file instanceof File)) return json({ error: "file is required", error_type: "missing_required_field", field: "file" }, 400);
      if (file.size > MAX_UPLOAD_BYTES) {
        return json(
          {
            error: `File too large (${Math.round(file.size / 1024 / 1024)}MB). Max: 100MB`,
            error_type: "file_too_large",
            limit: MAX_UPLOAD_BYTES,
            got: file.size,
          },
          413,
        );
      }
      const ext = extLower(file.name);
      if (BLOCKED_EXTENSIONS.has(ext)) {
        return json({ error: `File type ${ext} not allowed (active/executable content)`, error_type: "blocked_upload_extension", extension: ext }, 400);
      }
      // The attachment write gate — shared with the ticket mint/spend paths;
      // see {@link attachmentMintGate}'s doc comment for the exact ladder.
      const gated = this.attachmentMintGate(file.size);
      if (gated) return gated;

      const date = new Date().toISOString().split("T")[0]!;
      const filename = `${Date.now()}-${crypto.randomUUID()}${ext}`;
      const relativePath = `${date}/${filename}`;
      const mimeType = MIME_TYPES[ext] ?? "application/octet-stream";
      const bytes = await file.arrayBuffer();
      const key = r2Key(vaultName, relativePath);
      await this.env.ATTACHMENTS.put(key, bytes, {
        httpMetadata: { contentType: mimeType },
      });
      const late = await this.refuseLateWrite(vaultName, key);
      if (late) return late;
      await this.meterAdd(bytes.byteLength);
      const originalName = sanitizeOriginalName(file.name);
      return json(
        { path: relativePath, size: bytes.byteLength, mimeType, ...(originalName ? { original_name: originalName } : {}) },
        201,
      );
    }

    // GET /<date>/<filename> — accept literal or %2F-encoded slash.
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(subpath);
    } catch {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    const fileMatch = decodedPath.match(/^\/([^/]+)\/(.+)$/);
    if (req.method === "GET" && fileMatch) {
      const reqPath = `${fileMatch[1]}/${fileMatch[2]}`;
      // Traversal guard (R2 keys are flat, but reject `..` segments for parity).
      if (reqPath.split("/").some((seg) => seg === "..")) return json({ error: "Invalid path", error_type: "invalid_path" }, 403);
      // T-641 C3: tag-scope and skills_pin gate on raw byte-serve, matching box routes.ts handleStorage.
      let skillOwnedCheck: (() => Promise<boolean>) | null = null;
      if (tagScope.raw !== null || Boolean(tagScope.skillsPin)) {
        const rows = await this.store.getAttachmentsByPath(reqPath);
        const owningVisible = async (): Promise<boolean> => {
          for (const att of rows) {
            const note = await this.store.getNote(att.noteId);
            if (note && noteVisibleWithSkillsPin(this.store.db as never, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
              return true;
            }
          }
          return false;
        };
        if (!(await owningVisible())) {
          return json({ error: "Not found", error_type: "not_found" }, 404);
        }
        if (tagScope.skillsPin && rows.some((att) => noteIdHiddenBySkillsPin(this.store.db as never, att.noteId, "none"))) {
          skillOwnedCheck = owningVisible;
        }
      }
      const key = r2Key(vaultName, reqPath);
      // A released file (T-700 F2) stays in R2 only for the snapshots that name it: deleted, as far as anyone reading
      // the vault can tell.
      if (this.pendingFiles.has(key) && !this.fileHeld(reqPath)) return json({ error: "Not found", error_type: "not_found" }, 404);
      // A single `Range: bytes=a-b` gets that part (206), as on a box: a client reads the head of a large file, or
      // seeks in audio, without pulling all of it. Anything else (no header, malformed, several ranges, a start
      // past the end) gets the whole file, the box's rule (parachute-core routes.ts parseByteRangeHeader).
      const rangeHeader = req.headers.get("range");
      const head = rangeHeader ? await this.env.ATTACHMENTS.head(key) : null;
      let range = head ? parseByteRangeHeader(rangeHeader, head.size) : null;
      let obj: R2ObjectBody | null = null;
      if (range) {
        // The object can be replaced or removed between the size read and this one. Anything but the same object
        // (its size and its etag) falls back to the whole file rather than answering with lengths, or bytes, that
        // belong to something else.
        obj = await this.env.ATTACHMENTS.get(key, { range: { offset: range.start, length: range.end - range.start + 1 } }).catch(() => null);
        if (!obj || obj.size !== head!.size || obj.etag !== head!.etag) {
          range = null;
          obj = null;
        }
      }
      if (!obj) obj = await this.env.ATTACHMENTS.get(key);
      if (!obj) return json({ error: "Not found", error_type: "not_found" }, 404);
      // TOCTOU barrier (T-641 C3): re-verify skills_pin visibility after reading from R2 for skill-owned files.
      if (skillOwnedCheck && !(await skillOwnedCheck())) {
        try { await obj.body?.cancel(); } catch {}
        return json({ error: "Not found", error_type: "not_found" }, 404);
      }
      const ext = extLower(reqPath);
      // Extension ONLY, never R2 httpMetadata — the same rule as the ticket
      // download spend and bun's GET /storage/ (vault#617). Pre-#255 ticket
      // uploads stamped httpMetadata with the caller's `mime_type`, and the
      // mint refuses only the blocked extensions, so an uncurated `x.dat`
      // stamped `text/html` exists in that window's history (cloud#257 fixed
      // curated extensions only). This door answers on my.parachute.computer,
      // the SPA's own origin: an active type here is script that can read
      // the owner's tokens. Every current writer stamps exactly this value,
      // so honest objects serve unchanged.
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
      if (range) {
        return new Response(obj.body, {
          status: 206,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(range.end - range.start + 1),
            "Content-Range": `bytes ${range.start}-${range.end}/${obj.size}`,
            "Accept-Ranges": "bytes",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      return new Response(obj.body, {
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(obj.size),
          "Accept-Ranges": "bytes",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    return json({ error: "Not found", error_type: "not_found" }, 404);
  }

  // -------------------------------------------------------------------------
  // Portable-markdown export (design §3.3)
  // -------------------------------------------------------------------------

  /** Engine opts shared by the HTTP handler, the nightly snapshot + the test RPC, so all drive the
   *  SAME core export code path (the byte-identity guarantee).
   *
   *  Every export (download, `?since=` pull, nightly snapshot) is the format the engine writes by default, the one
   *  a box exports: `EXPORT_FORMAT_VERSION` (4 at this pin, T-700 C-2): fields flat in the frontmatter, `types:` and
   *  `tags:` apart, Parachute's own under `parachute:`, a record's own links as a `parachute.links` map. Nested lists
   *  (signed applet approvals) and link facts come back exact, and a `?since=` pull no longer flattens them (format 1
   *  did; format 2 refused `since`). The import engine reads formats 1 to 4. */
  private exportOpts(vaultName: string, opts: { since?: string; exportedAt?: string }): ExportEngineOptions {
    return {
      vaultName,
      format: EXPORT_FORMAT_VERSION,
      ...(this.config?.description ? { vaultDescription: this.config.description } : {}),
      ...(opts.since ? { since: opts.since } : {}),
      ...(opts.exportedAt ? { exportedAt: opts.exportedAt } : {}),
    };
  }

  /** GET /api/export — stream the shared export engine into a tar (attachment
   *  binaries included, streamed straight out of R2 — never whole-buffered;
   *  the DO has a 128 MB ceiling and voice attachments run tens of MB), store
   *  it to R2 (the backup artifact, §3.3), and return it as a download. */
  private async handleExport(request: Request, vaultName: string, skillsPin: string | null = null): Promise<Response> {
    const url = new URL(request.url);
    const since = url.searchParams.get("since") ?? undefined;
    const exportedAt = url.searchParams.get("exported_at") ?? undefined;
    // One R2 list pass builds the attachment size index (tar headers + the
    // fixed-length R2 write both need every size before any byte flows).
    const attachments = await buildAttachmentIndex(this.env.ATTACHMENTS, vaultName);
    const excludeSkills = (n: import("@openparachute/core/src/types.js").Note) =>
      isSkillTags(n.tags, skillTypeNames(this.store.db));
    const baseOpts = this.exportOpts(vaultName, { since, exportedAt });
    let skillsWithheld = Boolean(skillsPin && skillsHiddenForPin(this.store.db as never, skillsPin));
    let { entries } = await collectExportEntries(
      this.store,
      skillsWithheld ? { ...baseOpts, excludeNote: excludeSkills } : baseOpts,
      attachments,
    );
    // TOCTOU barrier (T-641 C3): if a skill edit landed while assembling a pinned export, re-assemble without skills.
    if (!skillsWithheld && skillsPin && skillsHiddenForPin(this.store.db as never, skillsPin)) {
      skillsWithheld = true;
      ({ entries } = await collectExportEntries(
        this.store,
        { ...baseOpts, excludeNote: excludeSkills },
        attachments,
      ));
    }
    const total = tarSize(entries);
    // The R2 key is ALWAYS server-time-derived (fixed-width ISO with `:`/`.`
    // mapped to `-`, so lexicographic key order is chronological). The
    // caller-controlled `exported_at` param flows ONLY into the tarball
    // CONTENT metadata (its documented purpose — deterministic re-exports);
    // it must never touch the key, or a caller could mint a key that always
    // sorts newest (e.g. "zzzz-…") and pin itself past the retention prune
    // below. Two exports inside the same millisecond overwrite one key —
    // benign: last-write-wins between equivalent backup artifacts.
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    // A skills-withheld export must never overwrite the owner's backup tarballs in R2 `exports/`: stream directly.
    if (skillsWithheld) {
      const fixed = new FixedLengthStream(total);
      const streamPromise = streamTar(entries, fixed.writable, (k) => this.env.ATTACHMENTS.get(k));
      // Keep the promise observed so any mid-stream error aborts cleanly without an unhandled rejection.
      streamPromise.catch((e) => console.error(`[export ${vaultName}] withheld stream failed: ${errText(e)}`));
      return new Response(fixed.readable, {
        status: 200,
        headers: {
          "Content-Type": "application/x-tar",
          "Content-Disposition": `attachment; filename="vault-${vaultName}-${ts}.tar"`,
          "Content-Length": String(total),
          "Cache-Control": "no-store",
          "X-Parachute-Skills-Withheld": "true",
        },
      });
    }
    const key = `${exportPrefix(vaultName)}${ts}.tar`;
    // Export tarballs are operational backup artifacts, NOT user content: they
    // are deliberately EXCLUDED from the r2_bytes cap meter (no meterAdd here),
    // so exports never eat the tenant's storage quota. The prune below matches
    // (no meterSub) — see pruneExportTarballs.
    //
    // Memory-safe by construction: the tar is assembled INTO the R2 write
    // through a FixedLengthStream (R2 needs a known length for stream puts —
    // tarSize gives it exactly), with each attachment pumped R2→R2 chunk-wise
    // by streamTar. The response is then served from the stored object's
    // stream, so the full tarball never exists in DO memory. put() consumes
    // the readable CONCURRENTLY with streamTar's writes — start it first,
    // await both after.
    const fixed = new FixedLengthStream(total);
    const putPromise = this.env.ATTACHMENTS.put(key, fixed.readable);
    try {
      await streamTar(entries, fixed.writable, (k) => this.env.ATTACHMENTS.get(k));
      await putPromise;
    } catch (e) {
      // Settle the put (it rejects when the writable aborted) so nothing leaks
      // as an unhandled rejection, then fail honestly — a clean error beats a
      // silently corrupt archive.
      await putPromise.catch(() => {});
      console.error(`[export ${vaultName}] failed: ${errText(e)}`);
      return json({ error: "export_failed", message: "Export could not be assembled. Please retry." }, 500);
    }
    // A destroy that ran while the tarball streamed must not leave it behind.
    const late = await this.refuseLateWrite(vaultName);
    if (late) return late;
    // Retention: keep only the newest EXPORT_KEEP tarballs. Best-effort — a
    // prune failure is logged and never fails the export response (the caller
    // gets their bytes either way; a leaked tarball is caught by the next
    // export's prune).
    try {
      const pruned = await pruneExportTarballs(this.env.ATTACHMENTS, vaultName);
      if (pruned.length > 0) console.log(`[export-prune ${vaultName}] deleted ${pruned.length} stale tarball(s)`);
    } catch (e) {
      console.warn(`[export-prune ${vaultName}] non-fatal: ${errText(e)}`);
    }
    // The snapshot system (Wave 4e, snapshots.ts) manages `vault-<name>/
    // snapshots/` with its own GFS retention manifest. That prefix is
    // intentionally OUTSIDE this prune (which touches only `exports/`), so
    // the two retention regimes can't interfere.
    //
    // Serve the download from the just-stored object's stream (chunk-wise,
    // same memory posture as the write above).
    const stored = await this.env.ATTACHMENTS.get(key);
    if (!stored) {
      // Only reachable if a concurrent prune raced us out — retrying re-writes.
      console.error(`[export ${vaultName}] stored tarball vanished before serving (${key})`);
      return json({ error: "export_failed", message: "Export could not be assembled. Please retry." }, 500);
    }
    return new Response(stored.body, {
      status: 200,
      headers: {
        "Content-Type": "application/x-tar",
        "Content-Disposition": `attachment; filename="vault-${vaultName}-${ts}.tar"`,
        "Content-Length": String(total),
      },
    });
  }

  /**
   * Test RPC: the export engine's TEXT entries as `{name,text}`, WITHOUT tar
   * framing (markdown-only — no attachment index wired, exactly a bun export
   * with no assetsDir). The conformance suite asserts the HTTP tarball's text
   * entries unpack to exactly this, pinning that the portable-md serializer
   * runs through the same core seam on both paths (so the tar packaging can't
   * silently drift); the binary sidecar entries are pinned separately against
   * the R2 objects themselves. Same `exportOpts` as the HTTP handler.
   */
  async exportEntries(
    vaultName: string,
    opts: { since?: string; exportedAt?: string } = {},
  ): Promise<{ name: string; text: string }[]> {
    await this.ensureState(vaultName, true);
    const { entries } = await collectExportEntries(this.store, this.exportOpts(vaultName, opts));
    const dec = new TextDecoder();
    return entries.map((e) => ({ name: e.name, text: dec.decode(e.bytes) }));
  }

  /**
   * Test RPC: the current r2_bytes cap-meter value. The conformance suite uses
   * it to pin metering consistency — attachment uploads/deletes move it, export
   * tarball writes/prunes must NOT (exports are excluded from the tenant cap).
   */
  async debugR2MeterBytes(vaultName: string): Promise<number> {
    await this.ensureState(vaultName, true);
    return this.r2Bytes;
  }

  /**
   * Diagnostic tripwire: how many raw `BEGIN/COMMIT` statements the shim has
   * had to intercept. The `Store.transaction` path routes through
   * `ctx.storage.transactionSync` (DoSqliteStore) and emits ZERO here — a
   * nonzero delta around an `upsertTagRecord`-class op means a raw `BEGIN`
   * regressed into core's transaction seam. (Boot migrations + core's remaining
   * FREE `transaction(db,fn)` sites still increment this; the conformance
   * tripwire measures the delta around a Store.transaction op, not the total.)
   */
  async debugTxnInterceptCount(): Promise<number> {
    return this.shim.txnIntercepts.length;
  }

  // -------------------------------------------------------------------------
  // Phase-0 spike measurement RPC (retained so test/spike.test.ts stays green)
  // -------------------------------------------------------------------------

  /** Spike RPCs read the engine's tables raw: build the engine first, as a vault's first real request would (T-576). */
  private bootForTest(): void {
    if (!this._store && !this.bootError) this.bootStore();
  }

  async sqlProbe() {
    const sql = this.raw();
    const out: Record<string, string> = {};
    const tryExec = (label: string, q: string) => {
      try {
        sql.exec(q);
        out[label] = "ok";
      } catch (e) {
        out[label] = errText(e);
      }
    };
    tryExec("single", "CREATE TABLE p_single (x)");
    tryExec("single_trailing_semicolon", "CREATE TABLE p_semi (x);");
    tryExec("multi_two", "CREATE TABLE p_a (x); CREATE TABLE p_b (y)");
    tryExec("leading_comment", "-- lead\nCREATE TABLE p_d (x)");
    tryExec("trailing_comment", "CREATE TABLE p_e (x);\n-- trail\n");
    tryExec("comment_only", "-- just a comment\n");
    tryExec(
      "trigger_then_stmt",
      "CREATE TABLE p_f (x);\n" +
        "CREATE TRIGGER p_trg AFTER INSERT ON p_f BEGIN\n" +
        "  UPDATE p_f SET x = new.x;\n" +
        "END;\n" +
        "CREATE INDEX p_idx ON p_f(x);",
    );
    return out;
  }

  async boot() {
    this.bootForTest();
    return {
      ok: this.bootError === null,
      error: this.bootError,
      schemaVersion: SCHEMA_VERSION,
      recordedSchemaVersion: this.bootError
        ? null
        : (this.raw().exec("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1").toArray()[0] ?? null),
      txnIntercepts: this.shim.txnIntercepts,
      txnInterceptCount: this.shim.txnIntercepts.length,
      pragmaNoops: this.shim.pragmaNoops.map((p) => p.stmt),
      tableCount: this.bootError
        ? null
        : this.raw().exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").one().n,
    };
  }

  async introspect(): Promise<IntrospectResult> {
    this.bootForTest();
    const out: IntrospectResult = {};
    try {
      const tableInfo = this.raw().exec("PRAGMA table_info(notes)").toArray();
      out.table_info_rows = tableInfo.length;
      out.table_info_columns = tableInfo.map((r) => (r as { name: string }).name);
      out.table_info_ok = tableInfo.length > 0;
    } catch (e) {
      out.table_info_ok = false;
      out.table_info_error = errText(e);
    }
    try {
      const xinfo = this.raw().exec("PRAGMA table_xinfo(notes)").toArray();
      out.table_xinfo_rows = xinfo.length;
      out.table_xinfo_ok = xinfo.length > 0;
    } catch (e) {
      out.table_xinfo_ok = false;
      out.table_xinfo_error = errText(e);
    }
    try {
      const fk = this.raw().exec("PRAGMA foreign_keys").toArray();
      out.foreign_keys_read = fk[0] ?? null;
    } catch (e) {
      out.foreign_keys_read_error = errText(e);
    }
    try {
      this.raw().exec("PRAGMA foreign_keys = ON");
      out.foreign_keys_set_ok = true;
    } catch (e) {
      out.foreign_keys_set_ok = false;
      out.foreign_keys_set_error = errText(e);
    }
    return out;
  }

  async crud() {
    const steps: StepResult[] = [];
    try {
      const created = await this.store.createNote("hello [[world]] #greeting", {
        path: "greetings/hello",
        tags: ["greeting"],
        metadata: { mood: "warm" },
        skillAuthority: "caller-may-not",
      });
      steps.push({ step: "create", ok: !!created.id, detail: { id: created.id, tags: created.tags } });

      const read = await this.store.getNote(created.id);
      steps.push({ step: "read", ok: read?.content === "hello [[world]] #greeting", detail: { tags: read?.tags } });

      const updated = await this.store.updateNote(created.id, { content: "goodbye", metadata: { mood: "cool" }, skillAuthority: "caller-may-not" });
      steps.push({ step: "update", ok: updated.content === "goodbye" && (updated.metadata as { mood?: string })?.mood === "cool" });

      const tagRowsBefore = this.raw().exec("SELECT COUNT(*) AS n FROM note_tags WHERE note_id = ?", created.id).one().n;
      await this.store.deleteNote(created.id, { skillAuthority: "caller-may-not" });
      const gone = (await this.store.getNote(created.id)) === null;
      const tagRowsAfter = this.raw().exec("SELECT COUNT(*) AS n FROM note_tags WHERE note_id = ?", created.id).one().n;
      steps.push({
        step: "delete+cascade",
        ok: gone,
        detail: { gone, tagRowsBefore, tagRowsAfter, fkCascadeEnforced: tagRowsAfter === 0 },
      });
    } catch (e) {
      steps.push({ step: "threw", ok: false, error: errText(e) });
    }
    return { ok: steps.every((s) => s.ok), steps };
  }

  async indexedField() {
    const steps: StepResult[] = [];
    const colPresent = () =>
      (this.raw().exec("PRAGMA table_xinfo(notes)").toArray() as { name: string }[]).some((r) => r.name === "meta_priority");
    try {
      await this.store.upsertTagRecord("meeting", { fields: { priority: { type: "integer", indexed: true } } });
      steps.push({ step: "declare-indexed-field", ok: colPresent(), detail: { generatedColumnCreated: colPresent() } });

      const n = await this.store.createNote("standup", { tags: ["meeting"], metadata: { priority: 5 }, skillAuthority: "caller-may-not" });
      await this.store.createNote("retro", { tags: ["meeting"], metadata: { priority: 1 }, skillAuthority: "caller-may-not" });

      const hi = await this.store.queryNotes({ tags: ["meeting"], metadata: { priority: { gte: 3 } } });
      steps.push({
        step: "operator-query-via-generated-column",
        ok: hi.length === 1 && hi[0]?.id === n.id,
        detail: { matched: hi.length },
      });

      const rawVal = this.raw().exec("SELECT meta_priority FROM notes WHERE id = ?", n.id).one();
      steps.push({ step: "generated-column-computes", ok: (rawVal as { meta_priority: number }).meta_priority === 5, detail: rawVal });

      await this.store.upsertTagRecord("meeting", { fields: {} });
      steps.push({ step: "drop-column-on-release", ok: !colPresent(), detail: { columnStillPresent: colPresent() } });
    } catch (e) {
      steps.push({ step: "threw", ok: false, error: errText(e) });
    }
    return { ok: steps.every((s) => s.ok), steps };
  }

  async returningOC() {
    const steps: StepResult[] = [];
    try {
      const n = await this.store.createNote("v1", { skillAuthority: "caller-may-not" });
      const stamp = n.updatedAt ?? n.createdAt;

      await this.store.updateNote(n.id, { skipUpdatedAt: true, if_updated_at: stamp, skillAuthority: "caller-may-not" });
      steps.push({ step: "noop-oc-probe(RETURNING id)", ok: true });

      const okUpd = await this.store.updateNote(n.id, { content: "v2", if_updated_at: stamp, skillAuthority: "caller-may-not" });
      steps.push({ step: "conditional-update-matched(RETURNING id)", ok: okUpd.content === "v2" });

      let conflict = false;
      let conflictText = "";
      try {
        await this.store.updateNote(n.id, { content: "v3", if_updated_at: "2000-01-01T00:00:00.000Z", skillAuthority: "caller-may-not" });
      } catch (e) {
        conflict = true;
        conflictText = errText(e);
      }
      steps.push({ step: "stale-oc-conflict-detected", ok: conflict, detail: conflictText });
    } catch (e) {
      steps.push({ step: "threw", ok: false, error: errText(e) });
    }
    return { ok: steps.every((s) => s.ok), steps };
  }

  async renameTagReturning() {
    const steps: StepResult[] = [];
    try {
      const n = await this.store.createNote("tagged", { tags: ["projectx"], skillAuthority: "caller-may-not" });
      const result = await this.store.renameTag("projectx", "projecty");
      steps.push({ step: "renameTag(RETURNING note_id)", ok: "renamed" in result, detail: result });

      const asY = await this.store.queryNotes({ tags: ["projecty"] });
      const asX = await this.store.queryNotes({ tags: ["projectx"] });
      steps.push({
        step: "repointed-note-tags",
        ok: asY.length === 1 && asY[0]?.id === n.id && asX.length === 0,
        detail: { asY: asY.length, asX: asX.length },
      });
    } catch (e) {
      steps.push({ step: "threw", ok: false, error: errText(e) });
    }
    return { ok: steps.every((s) => s.ok), steps };
  }

  async fts(count: number) {
    this.bootForTest();
    const sql = this.raw();
    const vocab = [
      "vault", "note", "parachute", "durable", "object", "sqlite", "cloud",
      "query", "search", "index", "token", "graph", "tag", "link", "meeting", "project",
    ];
    const now = new Date().toISOString();
    const sizeBefore = sql.databaseSize;

    const stmt = this.shim.prepare(
      "INSERT INTO notes (id, content, path, metadata, created_at, updated_at, extension) VALUES (?,?,?,?,?,?, 'md')",
    );
    const insertStart = Date.now();
    for (let i = 0; i < count; i++) {
      const words: string[] = [];
      for (let w = 0; w < 8; w++) words.push(vocab[(i * 7 + w) % vocab.length]!);
      stmt.run(`fts-${i}`, `synthetic entry ${i} ${words.join(" ")}`, null, "{}", now, now);
    }
    const insertMs = Date.now() - insertStart;
    const sizeAfter = sql.databaseSize;

    const time = async (q: string) => {
      const t = Date.now();
      const rows = await this.store.searchNotes(q, { limit: 20 });
      return { q, ms: Date.now() - t, hits: rows.length };
    };

    await this.store.searchNotes("parachute", { limit: 20 });
    const searches = [await time("parachute"), await time("meeting"), await time("parachute cloud"), await time("nonexistentzzz")];

    const total = sql.exec("SELECT COUNT(*) AS n FROM notes").one().n as number;
    const ftsTotal = sql.exec("SELECT COUNT(*) AS n FROM notes_fts").one().n as number;

    return {
      count,
      inserted: total,
      ftsRows: ftsTotal,
      insertMs,
      insertPerNoteMicros: Math.round((insertMs / count) * 1000),
      searches,
      databaseSize: { before: sizeBefore, after: sizeAfter, delta: sizeAfter - sizeBefore, bytesPerNote: Math.round((sizeAfter - sizeBefore) / count) },
      txnInterceptCount: this.shim.txnIntercepts.length,
    };
  }
}

/**
 * A request answered before its body was read (a refusal: 401, 403, 404, a cap) still has the router piping that
 * body in. Once the answer is out the pipe fails with "Can't read from request stream after response has been
 * sent", uncaught: under local workerd that restarts the worker and the next requests get 503, and a client sees
 * its connection drop instead of the refusal. So a small unread body is read to its end and thrown away first.
 *
 * Bounded on purpose, because this runs for requests that were never signed in: only a body that says how long it
 * is and is at most {@link DRAIN_LIMIT_BYTES}, and for at most {@link DRAIN_LIMIT_MS}. Anything else (no
 * Content-Length, a large upload, a sender that trickles) is cancelled, so a refusal is never held open by whoever
 * is being refused. What this changes in production: a refusal for a small body now waits for that body to arrive
 * (at most two seconds) where it used to go out at once.
 */
export const DRAIN_LIMIT_BYTES = 1024 * 1024;
export const DRAIN_LIMIT_MS = 2000;
export async function dropUnreadBody(request: Request, limits: { bytes?: number; ms?: number } = {}): Promise<"none" | "drained" | "cancelled"> {
  if (!request.body || request.bodyUsed) return "none";
  const maxBytes = limits.bytes ?? DRAIN_LIMIT_BYTES;
  const declared = Number(request.headers.get("content-length") ?? "");
  // Only the two calls used here; the platform's own reader type differs between the runtime and the test pool.
  let reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> };
  try {
    reader = request.body.getReader() as unknown as typeof reader;
  } catch {
    return "none"; // already locked: someone else is reading it
  }
  const cancel = async (): Promise<"cancelled"> => {
    await reader.cancel().catch(() => {});
    return "cancelled";
  };
  if (!Number.isFinite(declared) || declared <= 0 || declared > maxBytes) return cancel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), limits.ms ?? DRAIN_LIMIT_MS);
  });
  try {
    let seen = 0;
    for (;;) {
      const step = await Promise.race([reader.read(), late]);
      if (step === "late") return cancel();
      if (step.done) return "drained";
      seen += step.value?.byteLength ?? 0;
      if (seen > declared) return cancel(); // more than it said it would send
    }
  } catch {
    return "cancelled";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * One `Range: bytes=a-b` header as inclusive offsets, or null for "send the whole file": no header, a malformed
 * value, another unit, several ranges, or a start past the end. The box's rule, kept exact (parachute-core
 * `packages/vault/src/routes.ts` parseByteRangeHeader); the door contracts read the first eight bytes of a file at
 * every door.
 */
export function parseByteRangeHeader(header: string | null, total: number): { start: number; end: number } | null {
  if (!header || total <= 0) return null;
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (startRaw === "" && endRaw === "") return null;
  if (startRaw === "") {
    const suffixLength = Number(endRaw);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    return { start: Math.max(0, total - suffixLength), end: total - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= total) return null;
  const end = endRaw === "" ? total - 1 : Math.min(Number(endRaw), total - 1);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

/**
 * The engine's attachment-bytes seam over R2 (`read-attachment`, parachute-core `core/src/attachment/
 * bytes-provider.ts`): a size from `head`, and one ranged `get` per read, so a text window or a capped image never
 * pulls a whole large object into the Durable Object. No transcript hook: on this door a transcript lives in the
 * owning note's body, so the engine points at the note.
 */
export function r2AttachmentBytes(bucket: R2Bucket, vaultName: string): AttachmentBytesProvider {
  return {
    async stat(attachment) {
      const head = await bucket.head(r2Key(vaultName, attachment.path));
      return head ? { size: head.size } : null;
    },
    async readRange(attachment, start, end) {
      if (end <= start) return new Uint8Array(0);
      const obj = await bucket.get(r2Key(vaultName, attachment.path), { range: { offset: start, length: end - start } });
      return obj ? new Uint8Array(await obj.arrayBuffer()) : new Uint8Array(0);
    },
  };
}
