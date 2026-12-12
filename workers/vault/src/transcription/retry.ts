/**
 * Cloud's `POST /notes/:idOrPath/retry-transcription` (voice W2). The engine's REST handler finds the note and checks
 * the caller's scope, then hands it here through `DoorHost.retryTranscription` (cloud-door-host.ts): the route stays
 * the door's until Phase 3, as on a box.
 */
import { json } from "@openparachute/core/src/rest/json.js";
import type { Attachment, Note, Store } from "@openparachute/core/src/types.js";
import { isSkillTags, skillTypeNames, type SkillAuthority } from "@openparachute/core/src/skills.js";
import { bodyWithPendingRestored, segmentPart } from "./pipeline.js";

/**
 * Failure classes a retry can never fix — the SAME bytes will always fail
 * (too large / too long / undecodable). These stay terminal on retry; every
 * other failed attachment (transient upstream, a since-fixed config, an
 * over-budget cap that may have since reset) resets to pending.
 */
const NON_RETRIABLE_ERROR_CODES = new Set(["audio_too_large", "audio_too_long", "audio_decode_failed"]);

/**
 * POST /notes/:idOrPath/retry-transcription (voice W2) — reset the note's
 * FAILED audio attachments back to pending, restore their pending markers, and
 * re-arm the DO alarm so the pipeline re-runs off the request path. The wire
 * shape mirrors self-host's `handleRetryTranscription` legacy in-body path
 * (the only shape cloud has — cloud never materializes sibling transcript
 * notes): 202 `{ status: "queued", attachment_id, attachment_path,
 * transcript_note_id, worker }`, plus an additive `retried` count for the
 * multi-segment case. A note with nothing retriable answers the honest 400
 * `no_failed_attachment`.
 *
 * The pipeline re-applies ALL its gates naturally on the next wake (entitlement,
 * monthly minutes, size ceiling) — a retry never bypasses them; a still-over-
 * budget memo just re-terminals with the limit marker.
 */
export async function handleRetryTranscription(store: Store, note: Note, scheduleTranscription: () => Promise<void>, skillAuthority: SkillAuthority): Promise<Response> {
  const atts = await store.getAttachments(note.id);
  const attMeta = (a: Attachment) => (a.metadata as Record<string, unknown> | undefined) ?? {};
  const failed = atts.filter((a) => attMeta(a).transcribe_status === "failed");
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

  // Reset each retriable attachment to pending — preserve `transcribe_origin`
  // and `segment_index`, clear the failure bookkeeping so the pipeline treats
  // it as fresh (attempts/backoff/error/error_code gone).
  for (const att of retriable) {
    const m = { ...attMeta(att) };
    m.transcribe_status = "pending";
    m.transcribe_requested_at = new Date().toISOString();
    m.transcribe_origin = typeof m.transcribe_origin === "string" ? m.transcribe_origin : "legacy";
    // T-641: the run this retry starts carries the retrying caller's standing, never an earlier uploader's.
    if (skillAuthority === "caller-may") m.transcribe_skill_authority = "caller-may";
    else delete m.transcribe_skill_authority;
    delete m.transcribe_attempts;
    delete m.transcribe_backoff_until;
    delete m.transcribe_error;
    delete m.transcribe_error_code;
    delete m.transcribe_done_at;
    delete m.transcribe_duration_ms;
    delete m.transcribe_engine;
    delete m.transcribe_model;
    await store.setAttachmentMetadata(att.id, m, { skillAuthority });
  }

  // Restore each retried legacy part's pending marker in the note body (replacing the
  // terminal marker it shows) and RE-STAMP `transcribe_stub` — the terminal
  // write cleared it, and the pipeline's success path gates on it. One read +
  // all restorations + one write, OC-guarded with a single conflict-retry;
  // best-effort (the attachments are already reset, so a lost body write only
  // costs the restored spinner, never the re-transcription itself).
  // Auto-origin attachments never patch the note body, so retrying them leaves
  // the note untouched; skills never take transcripts in their body either (T-641).
  const isSkill = isSkillTags(note.tags, skillTypeNames(store.db));
  const legacyRetriable = retriable.filter((a) => attMeta(a).transcribe_origin !== "auto");
  const parts = legacyRetriable.map((a) => segmentPart(attMeta(a)));
  if (!isSkill && legacyRetriable.length > 0) for (let attempt = 0; attempt < 2; attempt++) {
    const fresh = await store.getNote(note.id);
    if (!fresh) break;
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
      break;
    } catch (err: any) {
      if (!err || err.code !== "CONFLICT" || attempt === 1) break; // give up quietly — attachments already reset
    }
  }

  await scheduleTranscription();

  const first = retriable[0]!;
  return json(
    {
      status: "queued",
      attachment_id: first.id,
      attachment_path: first.path,
      transcript_note_id: note.id,
      worker: "alarm-armed",
      retried: retriable.length,
    },
    202,
  );
}
