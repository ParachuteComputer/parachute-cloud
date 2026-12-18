/**
 * Cloud's `POST /notes/:idOrPath/retry-transcription` (and `/records/:idOrPath/retry-transcription`,
 * voice W2 + T-701 C7 / B21). The engine's REST handler (`@openparachute/core/src/rest/notes.ts`)
 * resolves the note, checks tag-scope and skills-pin visibility, parses and validates the optional
 * JSON body `{ attachment_id?, diarize?, transcription?: { diarize? } }`, then hands it here
 * through `DoorHost.retryTranscription` (cloud-door-host.ts).
 */
import { json } from "@openparachute/core/src/rest/json.js";
import type { RetryTranscriptionOptions } from "@openparachute/core/src/rest/host.js";
import type { Attachment, Note, Store } from "@openparachute/core/src/types.js";
import { hasAppletType, isSkillTags, skillTypeNames, type SkillAuthority } from "@openparachute/core/src/skills.js";
import type { DiarizeHint, ProviderAvailability } from "@openparachute/core/src/transcription/provider.js";
import { isDerivedAttachment } from "@openparachute/core/src/transcription/segments.js";
import {
  bodyWithPendingRestored,
  diarizeStampFor,
  hasTranscriptionMarker,
  segmentPart,
} from "./pipeline.js";

/**
 * Failure classes a note-level blind retry can never fix on the same engine — the
 * SAME bytes will always fail (too large / too long / undecodable). Note-level
 * retries (without `attachment_id`) leave these terminal; every other failed
 * attachment (transient upstream, a since-fixed config, an over-budget cap that
 * may have since reset) resets to pending. An explicit `{ attachment_id }` call
 * still lets the caller re-queue a targeted recording (e.g. after switching to an
 * `http` engine without Workers AI's 25 MB / codec limits).
 */
const NON_RETRIABLE_ERROR_CODES = new Set(["audio_too_large", "audio_too_long", "audio_decode_failed"]);

export interface RetryTranscriptionDeps {
  store: Store;
  /** Whether the attachment's audio object still exists in R2 (confined to this vault). */
  audioExists: (relPath: string) => Promise<boolean>;
  /** Arm the DO alarm that drains pending transcriptions. */
  scheduleTranscription: () => Promise<void>;
  /**
   * Transcription readiness for this vault/door (engine availability + plan voice entitlement for
   * metered engines). Absent fails closed (`409 missing_provider`).
   */
  transcriptionReady?: ProviderAvailability;
}

function attMeta(a: Attachment): Record<string, unknown> {
  return (a.metadata as Record<string, unknown> | undefined) ?? {};
}

/**
 * A recording a retry may queue: an audio/video file, or any file already sent for transcription (an explicit
 * `transcribe: true` attach queues any MIME type on Cloud, so a failed `application/ogg` memo must stay retriable).
 * Derived rows (segments) never are.
 */
function isTranscribableAttachment(att: Attachment): boolean {
  if (isDerivedAttachment(att)) return false;
  if (/^(audio|video)\//i.test(att.mimeType)) return true;
  return typeof attMeta(att).transcribe_status === "string";
}

/**
 * A queued row the worker may be running now. A `pending` row waiting out a transient failure's
 * backoff (`transcribe_backoff_until` in the future) is not in flight: a targeted retry re-arms it
 * at once and clears the backoff, matching Core PR #293.
 */
function isAttachmentInFlight(meta: Record<string, unknown> | undefined): boolean {
  const status = meta?.transcribe_status;
  if (status === "processing") return true;
  if (status !== "pending") return false;
  const until = Date.parse(String(meta?.transcribe_backoff_until ?? ""));
  return !(Number.isFinite(until) && until > Date.now());
}

function engineRefusal(ready: ProviderAvailability | undefined): Response | null {
  if (ready?.ok) return null;
  const code = ready?.code ?? "missing_provider";
  const reason = ready?.reason ?? "Transcription provider unavailable.";
  const hint =
    code === "voice_not_enabled"
      ? "enable voice transcription for this vault, then retry"
      : "configure a transcription engine, then retry";
  return json(
    {
      error: code,
      error_type: code,
      code,
      message: `${reason.replace(/\.$/, "")}. Fix or configure transcription, then retry.`,
      hint,
    },
    409,
  );
}

function buildQueuedAttachmentMeta(
  currentMeta: Record<string, unknown>,
  origin: "auto" | "legacy",
  skillAuthority: SkillAuthority,
  diarizeHint?: DiarizeHint,
): Record<string, unknown> {
  const m: Record<string, unknown> = { ...currentMeta };
  m.transcribe_status = "pending";
  m.transcribe_requested_at = new Date().toISOString();
  m.transcribe_origin = origin;
  // Preserve stored `transcribe_diarize` unless explicitly overridden on this request (T-701 C6/C7).
  const diarizeStamp = diarizeStampFor(diarizeHint);
  if (diarizeStamp !== undefined) m.transcribe_diarize = diarizeStamp;
  // T-641: the run this retry starts carries the retrying caller's standing, never an earlier uploader's.
  if (skillAuthority === "caller-may") m.transcribe_skill_authority = "caller-may";
  else delete m.transcribe_skill_authority;
  delete m.transcribe_attempts;
  delete m.transcribe_backoff_until;
  delete m.transcribe_error;
  delete m.transcribe_error_code;
  delete m.transcribe_progress;
  // The words so far and who made them (`transcript`, `transcribe_engine`/`_model`/`_done_at`) stay until the run
  // succeeds, as on a box: a failed run keeps them, and a write-back meanwhile still names the engine it corrects.
  return m;
}

/**
 * Restore each retried legacy part's pending marker in the note body (replacing the
 * terminal marker it shows) and RE-STAMP `transcribe_stub` — the terminal write
 * cleared it, and the pipeline's success path gates on it. Runs BEFORE queuing rows
 * (matching Core PR #293) with a single optimistic-concurrency conflict retry.
 */
async function rearmLegacyStub(
  store: Store,
  note: Note,
  parts: Array<number | undefined>,
  skillAuthority: SkillAuthority,
): Promise<Response | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const fresh = await store.getNote(note.id);
    if (!fresh) {
      return json(
        { error: "note_missing", error_type: "not_found", message: "Target note disappeared during retry." },
        404,
      );
    }
    const meta = (fresh.metadata as Record<string, unknown> | undefined) ?? {};
    let content = fresh.content;
    for (const part of parts) content = bodyWithPendingRestored(content, part);
    try {
      await store.updateNote(fresh.id, {
        content,
        metadata: { ...meta, transcribe_stub: true },
        skipUpdatedAt: true,
        if_updated_at: fresh.updatedAt,
        skillAuthority,
      });
      return null;
    } catch (err: any) {
      if (!err || err.code !== "CONFLICT") throw err;
      if (attempt === 1) {
        return json(
          {
            error_type: "conflict",
            error: "conflict",
            note_id: note.id,
            current_updated_at: err.current_updated_at ?? null,
            your_updated_at: err.expected_updated_at,
            expected_updated_at: err.expected_updated_at,
            message: "Note was modified concurrently while arming the retry; re-fetch and try again.",
            hint: "re-fetch the note and retry the retry-transcription call",
          },
          409,
        );
      }
    }
  }
  return null;
}

/**
 * Where a queued run's transcript lands (T-701 C7). Only a row whose own marker the body still shows is `legacy` and
 * re-arms the note's stub, so its words replace that marker (as a box re-arms on a marker). Every other row runs as
 * `auto`: a recording never sent before, a finished one asked again, or one whose marker the person edited away gets
 * its words on the attachment, and the body is never appended to. A skill keeps its origin and never re-arms (T-641:
 * its body never takes a transcript). An un-parted marker is this row's only when no other un-parted legacy row on the
 * note, outside this retry, could have written it.
 */
function planRow(
  note: Note,
  att: Attachment,
  isSkill: boolean,
  noteAtts: Attachment[],
  batchIds: ReadonlySet<string>,
): { origin: "auto" | "legacy"; rearm: boolean } {
  const m = attMeta(att);
  if (m.transcribe_origin === "auto") return { origin: "auto", rearm: false };
  if (isSkill) return { origin: "legacy", rearm: false };
  const part = segmentPart(m);
  const errCode = typeof m.transcribe_error_code === "string" ? m.transcribe_error_code : undefined;
  let own = hasTranscriptionMarker(note.content, part, errCode);
  if (own && part === undefined) {
    // Another row outside this retry that may still show a bare marker: an un-parted legacy row not yet done, or any
    // row (parted too) stopped by the monthly limit, whose marker is always bare.
    own = !noteAtts.some((o) => {
      if (o.id === att.id || batchIds.has(o.id) || isDerivedAttachment(o)) return false;
      const om = attMeta(o);
      if (om.transcribe_origin === "auto") return false;
      if (om.transcribe_error_code === "monthly_limit_reached") return true;
      const st = om.transcribe_status;
      return segmentPart(om) === undefined && (st === "pending" || st === "processing" || st === "failed");
    });
  }
  return own ? { origin: "legacy", rearm: true } : { origin: "auto", rearm: false };
}

function pendingRefusal(attachmentId: string, message: string): Response {
  return json(
    { error: "transcription_pending", error_type: "transcription_pending", attachment_id: attachmentId, message },
    409,
  );
}

async function handleRetrySpecificAttachment(
  deps: RetryTranscriptionDeps,
  note: Note,
  skillAuthority: SkillAuthority,
  attachmentId: string,
  diarizeHint?: DiarizeHint,
): Promise<Response> {
  const { store } = deps;
  const attachment = await store.getAttachment(attachmentId);
  if (!attachment || attachment.noteId !== note.id) {
    return json(
      {
        error: "Attachment not found on this note",
        error_type: "not_found",
        attachment_id: attachmentId,
      },
      404,
    );
  }
  if (!isTranscribableAttachment(attachment)) {
    return json(
      {
        error: "Attachment is not transcribable audio or video media",
        error_type: "invalid_query",
        field: "attachment_id",
        attachment_id: attachment.id,
      },
      400,
    );
  }
  if (isAttachmentInFlight(attMeta(attachment))) {
    return pendingRefusal(attachment.id, "Attachment is already queued or being transcribed.");
  }
  if (!(await deps.audioExists(attachment.path))) {
    return json(
      {
        error: "audio_missing",
        error_type: "audio_missing",
        attachment_id: attachment.id,
        message: `Original audio file at "${attachment.path}" no longer exists in storage.`,
      },
      404,
    );
  }
  const readinessErr = engineRefusal(deps.transcriptionReady);
  if (readinessErr) return readinessErr;

  // The awaits above let another request (or the alarm) run: plan and write from the row and note as they are now.
  const fresh = await store.getAttachment(attachment.id);
  if (!fresh || fresh.noteId !== note.id) {
    return json({ error: "Attachment not found on this note", error_type: "not_found", attachment_id: attachmentId }, 404);
  }
  const freshMeta = attMeta(fresh);
  if (isAttachmentInFlight(freshMeta)) return pendingRefusal(fresh.id, "Attachment is already queued or being transcribed.");
  const current = (await store.getNote(note.id)) ?? note;
  const isProtectedBody = isSkillTags(current.tags, skillTypeNames(store.db)) || hasAppletType(current.tags);
  const plan = planRow(current, fresh, isProtectedBody, await store.getAttachments(note.id), new Set([fresh.id]));

  // Re-arm before queuing: on a double conflict the row is still not pending, so the caller's retry can succeed.
  if (plan.rearm) {
    const stubErr = await rearmLegacyStub(store, current, [segmentPart(freshMeta)], skillAuthority);
    if (stubErr) return stubErr;
  }

  const nextMeta = buildQueuedAttachmentMeta(freshMeta, plan.origin, skillAuthority, diarizeHint);
  await store.setAttachmentMetadata(attachment.id, nextMeta, { skillAuthority });
  await deps.scheduleTranscription();

  return json(
    {
      status: "queued",
      attachment_id: attachment.id,
      attachment_path: attachment.path,
      attachment_ids: [attachment.id],
      queued: 1,
      retried: 1,
      transcript_note_id: note.id,
      worker: "alarm-armed",
    },
    202,
  );
}

/**
 * POST /notes/:idOrPath/retry-transcription (voice W2 + T-701 C7 / B21):
 *   - With `options.attachmentId`: queue that specific audio/video attachment on `note`
 *     whether it previously failed, was never requested for transcription, or is being
 *     re-requested. A recording never sent before gets `transcribe_origin: "auto"`: the
 *     note body stays untouched and the transcript lands on the attachment + segments.
 *   - Without `options.attachmentId`: reset every retriable FAILED transcribable
 *     attachment on `note` whose audio still exists in R2 back to pending, restore
 *     in-body markers when present, and re-arm the DO alarm. Failed rows whose audio
 *     is missing from R2 are listed in `skipped` (or `404 audio_missing` if none remain).
 */
export async function handleRetryTranscription(
  deps: RetryTranscriptionDeps,
  note: Note,
  skillAuthority: SkillAuthority,
  options?: RetryTranscriptionOptions,
): Promise<Response> {
  if (options?.attachmentId !== undefined) {
    return handleRetrySpecificAttachment(deps, note, skillAuthority, options.attachmentId, options.diarize);
  }

  const { store } = deps;
  const atts = await store.getAttachments(note.id);
  const failed = atts.filter((a) => isTranscribableAttachment(a) && attMeta(a).transcribe_status === "failed");
  const retriable = failed.filter((a) => {
    const code = attMeta(a).transcribe_error_code;
    return !(typeof code === "string" && NON_RETRIABLE_ERROR_CODES.has(code));
  });
  if (retriable.length === 0) {
    return json(
      {
        error: "no_failed_attachment",
        error_type: "no_failed_attachment",
        message:
          failed.length > 0
            ? "The note's failed transcription(s) are non-retriable (the audio is too large or long, or could not be decoded)."
            : "The note has no audio attachment with a failed transcription to retry.",
      },
      400,
    );
  }

  const runnable: Attachment[] = [];
  const missingAudio: Attachment[] = [];
  for (const att of retriable) {
    if (await deps.audioExists(att.path)) runnable.push(att);
    else missingAudio.push(att);
  }
  if (runnable.length === 0) {
    const missing = missingAudio[0] ?? retriable[0]!;
    return json(
      {
        error: "audio_missing",
        error_type: "audio_missing",
        message: `Original audio file at "${missing.path}" no longer exists in storage.`,
      },
      404,
    );
  }

  const readinessErr = engineRefusal(deps.transcriptionReady);
  if (readinessErr) return readinessErr;

  // The awaits above let another request (or the alarm) run: queue each row as it is now, and only if still failed.
  const queued: Attachment[] = [];
  let inFlight: Attachment | undefined;
  for (const att of runnable) {
    const fresh = await store.getAttachment(att.id);
    if (!fresh || fresh.noteId !== note.id) continue;
    if (attMeta(fresh).transcribe_status === "failed") queued.push(fresh);
    else if (isAttachmentInFlight(attMeta(fresh))) inFlight ??= fresh;
  }
  if (queued.length === 0) {
    if (inFlight) return pendingRefusal(inFlight.id, "Attachment is already queued or being transcribed.");
    return json(
      {
        error: "no_failed_attachment",
        error_type: "no_failed_attachment",
        message: "The note has no audio attachment with a failed transcription to retry.",
      },
      400,
    );
  }

  const current = (await store.getNote(note.id)) ?? note;
  const isProtectedBody = isSkillTags(current.tags, skillTypeNames(store.db)) || hasAppletType(current.tags);
  const noteAtts = await store.getAttachments(note.id);
  const batchIds = new Set(queued.map((a) => a.id));
  const plans = queued.map((att) => ({ att, ...planRow(current, att, isProtectedBody, noteAtts, batchIds) }));

  const legacyParts = plans.filter((p) => p.rearm).map((p) => segmentPart(attMeta(p.att)));
  if (legacyParts.length > 0) {
    const stubErr = await rearmLegacyStub(store, current, legacyParts, skillAuthority);
    if (stubErr) return stubErr;
  }

  for (const { att, origin } of plans) {
    await store.setAttachmentMetadata(
      att.id,
      buildQueuedAttachmentMeta(attMeta(att), origin, skillAuthority, options?.diarize),
      { skillAuthority },
    );
  }

  await deps.scheduleTranscription();

  const first = queued[0]!;
  return json(
    {
      status: "queued",
      attachment_id: first.id,
      attachment_path: first.path,
      attachment_ids: queued.map((a) => a.id),
      queued: queued.length,
      retried: queued.length,
      ...(missingAudio.length > 0
        ? { skipped: missingAudio.map((a) => ({ attachment_id: a.id, reason: "audio_missing" })) }
        : {}),
      transcript_note_id: note.id,
      worker: "alarm-armed",
    },
    202,
  );
}
