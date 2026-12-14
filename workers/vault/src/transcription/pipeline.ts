/**
 * Cloud voice-transcription pipeline — the pure body-transform helpers +
 * shared markers (cloud#56; per-segment slots added voice W2).
 *
 * These mirror the self-host transcription worker's "never destroy content"
 * body policy (parachute-vault src/transcription-worker.ts) so a voice memo
 * captured against a cloud vault resolves EXACTLY like one captured against a
 * bun vault: the `_Transcript pending._` placeholder Notes seeds
 * (parachute-surface memoNoteContent) is surgically replaced with the
 * transcript on success, or a terminal marker on failure — never an eternal
 * spinner.
 *
 * ## Per-segment slots (voice W2 — a BYTE-EXACT cross-door contract)
 *
 * A long recording can be split into several audio segments that all attach to
 * ONE note. When an attachment carries `metadata.segment_index` (an integer
 * ≥ 0, client-set at link time), its markers gain a `(part N)` suffix — where
 * **N = segment_index + 1, decimal** — so each segment resolves into its OWN
 * slot in the shared note body instead of fighting over a single bare marker:
 *
 *   - pending:      `_Transcript pending (part N)._`
 *   - unavailable:  `_Transcription unavailable (part N)._`
 *
 * Attachments WITHOUT a segment_index keep the BARE markers byte-identically
 * (zero change to every existing single-memo flow). The monthly-limit marker
 * is UN-PARTED by design (a shared string) — a segment that hits the cap has
 * its part-N pending marker replaced IN PLACE by the bare limit marker, which
 * leaves the other parts' slots untouched. The exact marker strings are the
 * contract the bun vault ships identically and the notes-ui status chip keys
 * off — never reword them without a coordinated cross-door + surface change.
 *
 * The orchestration (list pending, read R2 audio, call the provider, meter the
 * minutes, honor retention, re-arm the alarm) lives in the DO (vault-do.ts);
 * only the pure string transforms + the marker vocabulary live here, so they
 * unit-test without a DO/R2/AI binding.
 */

import type { TranscriptSegment } from "@openparachute/core/src/transcription/provider.js";

/** Per-request or per-vault diarization hint (T-701 §4.1). */
export type DiarizeHint = boolean | "auto";

/** Parse an untrusted `diarize` JSON field (`boolean | "auto" | undefined`). */
export function parseDiarizeHint(raw: unknown): { ok: true; value: DiarizeHint | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === true || raw === false || raw === "auto") return { ok: true, value: raw };
  return { ok: false };
}

/** Parse an optional `transcription` request body object (`{ diarize?: boolean | "auto" }`). */
export function parseTranscriptionHint(
  raw: unknown,
): { ok: true; diarize: DiarizeHint | undefined } | { ok: false; field: string; message: string } {
  if (raw === undefined) return { ok: true, diarize: undefined };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      field: "transcription",
      message: 'transcription must be an object (e.g. { "diarize": true | false | "auto" })',
    };
  }
  const obj = raw as Record<string, unknown>;
  const parsed = parseDiarizeHint(obj.diarize);
  if (!parsed.ok) {
    return {
      ok: false,
      field: "transcription.diarize",
      message: 'transcription.diarize must be a boolean or "auto"',
    };
  }
  return { ok: true, diarize: parsed.value };
}

/** Parse the `X-Parachute-Transcribe-Diarize` stream upload header. */
export function parseDiarizeHeader(raw: string | null): { ok: true; value: DiarizeHint | undefined } | { ok: false } {
  if (raw === null) return { ok: true, value: undefined };
  const norm = raw.trim().toLowerCase();
  if (norm === "") return { ok: true, value: undefined };
  if (norm === "true") return { ok: true, value: true };
  if (norm === "false") return { ok: true, value: false };
  if (norm === "auto") return { ok: true, value: "auto" };
  return { ok: false };
}

/**
 * Whether an upload is stamped `transcribe_diarize: "wanted"` (T-701 §4.1), beside the engine's own stamp of the
 * request hint (`"wanted"`, `"off"`, `"auto"`; core rest/notes.ts):
 *   - explicit `true`  → true
 *   - explicit `false` → false (stamped `"off"`)
 *   - `"auto"`         → false (stamped `"auto"`: the worker diarizes when the engine can, whatever the vault says)
 *   - omitted          → `true` iff the vault setting is `true` (default false; a vault `"auto"` is resolved by the
 *                        worker, see {@link resolveWorkerDiarize})
 */
export function resolveEffectiveDiarize(
  requestHint: DiarizeHint | undefined,
  vaultDefault: DiarizeHint | undefined,
): boolean {
  if (requestHint === true) return true;
  if (requestHint === false || requestHint === "auto") return false;
  return vaultDefault === true;
}

/** The `transcribe_diarize` stamp for an upload's request hint (core rest/notes.ts and attachment-tickets.ts, alike). */
export function diarizeStampFor(requestHint: DiarizeHint | undefined): "wanted" | "off" | "auto" | undefined {
  return requestHint === true ? "wanted" : requestHint === false ? "off" : requestHint === "auto" ? "auto" : undefined;
}

/**
 * Whether the worker asks the engine for speakers, as a box's transcription worker decides (core
 * packages/vault/src/transcription-worker.ts, T-701 C6 §4.1, R3-P2-06):
 *   - stamp `"off"`    → never
 *   - stamp `"wanted"` → wanted (explicitly: an engine that can't leaves `"wanted"` for an enricher)
 *   - stamp `"auto"`   → iff the engine can, whatever the vault setting
 *   - vault `true`     → wanted (explicitly)
 *   - stamp `"done"`   → a retry asks a capable engine again, unless the vault setting is `false`
 *   - vault `"auto"`   → iff the engine can
 *   - otherwise        → no
 * `pass` is what goes to the engine (`wanted && canDiarize`).
 */
export function resolveWorkerDiarize(
  stamp: unknown,
  vaultDefault: DiarizeHint | undefined,
  canDiarize: boolean,
): { wanted: boolean; explicit: boolean; pass: boolean } {
  let wanted = false;
  let explicit = false;
  if (stamp === "off") wanted = false;
  else if (stamp === "wanted" || stamp === true) wanted = explicit = true;
  else if (stamp === "auto") wanted = canDiarize;
  else if (vaultDefault === true) wanted = explicit = true;
  else if (stamp === "done" && vaultDefault !== false) wanted = canDiarize;
  else if (vaultDefault === "auto") wanted = canDiarize;
  return { wanted, explicit, pass: wanted && canDiarize };
}

/**
 * The `transcribe_diarize` a finished transcription records (a box's worker, alike): `"off"` stays; `"done"` once
 * speakers came back; `"wanted"` when they were asked for explicitly and none came; `"auto"` stays; otherwise none.
 */
export function diarizeDoneState(stamp: unknown, hasSpeakers: boolean, explicit: boolean): "off" | "done" | "wanted" | "auto" | undefined {
  if (stamp === "off") return "off";
  if (hasSpeakers) return "done";
  if (explicit) return "wanted";
  if (stamp === "auto") return "auto";
  return undefined;
}

/** Canonical storage path for the derived segments attachment beside an audio attachment (T-701 §4.2). */
export function transcriptSegmentsPath(audioPath: string): string {
  return `${audioPath}.transcript.json`;
}

/** Payload stored in `<audio path>.transcript.json` (T-701 §4.2). */
export interface TranscriptSegmentsDocument {
  version: 1;
  engine: string | null;
  model: string | null;
  text: string;
  duration: number | null;
  language: string | null;
  segments: TranscriptSegment[];
  speakers: string[];
}

/** Compact pointer stored on the audio attachment's metadata (`metadata.transcript_segments`). */
export interface TranscriptSegmentsPointer {
  path: string;
  count: number;
  speakers: string[];
}

/** Normalize an untrusted array of segments (tolerant parser for provider responses). */
export function normalizeTranscriptSegments(raw: unknown): TranscriptSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: TranscriptSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const seg = item as { start?: unknown; end?: unknown; text?: unknown; speaker?: unknown };
    if (
      typeof seg.start !== "number" ||
      !Number.isFinite(seg.start) ||
      typeof seg.end !== "number" ||
      !Number.isFinite(seg.end) ||
      typeof seg.text !== "string"
    ) {
      continue;
    }
    const entry: TranscriptSegment = { start: seg.start, end: seg.end, text: seg.text };
    if (typeof seg.speaker === "string" && seg.speaker.trim().length > 0) {
      entry.speaker = seg.speaker.trim();
    }
    out.push(entry);
  }
  return out;
}

/** Collect distinct non-empty speaker labels across `explicitSpeakers` and `segments`, preserving first-seen order. */
export function collectSpeakers(
  segments: readonly TranscriptSegment[],
  explicitSpeakers?: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (label: string | undefined) => {
    const trimmed = label?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (explicitSpeakers) {
    for (const s of explicitSpeakers) add(s);
  }
  for (const seg of segments) add(seg.speaker);
  return out;
}

const GENERIC_SPEAKER_RE = /^speaker[_\s-]*(\d+)$/i;

/**
 * Format diarized transcript segments into one Markdown paragraph per speaker turn
 * (`**Speaker:** text`), merging consecutive segments from the same speaker (T-701 §4.2).
 *
 * Returns `null` when no segment carries a speaker label so callers fall back to plain
 * text / cleanup. Generic 0-indexed diarizer labels (`SPEAKER_00`, `SPEAKER_01`) are
 * rendered as `Speaker 1`, `Speaker 2`, etc.; named speakers (`Alice`) and already
 * 1-indexed labels (`Speaker 1`) keep their name; unnamed segments within a diarized
 * transcript default to `Speaker 1`.
 */
export function formatSpeakerTurns(segments: readonly TranscriptSegment[]): string | null {
  const hasAnySpeaker = segments.some((s) => typeof s.speaker === "string" && s.speaker.trim().length > 0);
  if (!hasAnySpeaker) return null;

  // Detect whether generic `SPEAKER_N` labels are 0-based (e.g. pyannote `SPEAKER_00`).
  let minGenericIndex: number | null = null;
  for (const seg of segments) {
    const raw = seg.speaker?.trim();
    if (!raw) continue;
    const m = GENERIC_SPEAKER_RE.exec(raw);
    if (m) {
      const n = Number(m[1]);
      if (minGenericIndex === null || n < minGenericIndex) minGenericIndex = n;
    }
  }
  const zeroIndexed = minGenericIndex === 0;

  const displaySpeaker = (raw: string | undefined): string => {
    const trimmed = raw?.trim();
    if (!trimmed) return "Speaker 1";
    const m = GENERIC_SPEAKER_RE.exec(trimmed);
    if (m) {
      const n = Number(m[1]);
      return `Speaker ${zeroIndexed ? n + 1 : n}`;
    }
    return trimmed;
  };

  const turns: Array<{ speaker: string; parts: string[] }> = [];
  for (const seg of segments) {
    const text = seg.text.trim();
    if (text.length === 0) continue;
    const speaker = displaySpeaker(seg.speaker);
    const last = turns[turns.length - 1];
    if (last && last.speaker === speaker) {
      last.parts.push(text);
    } else {
      turns.push({ speaker, parts: [text] });
    }
  }
  if (turns.length === 0) return null;
  return turns.map((t) => `**${t.speaker}:** ${t.parts.join(" ")}`).join("\n\n");
}

/** Placeholder Notes seeds at capture time (`_Transcript pending._`). */
export const TRANSCRIPT_PLACEHOLDER = /_Transcript pending\._/;

/**
 * Terminal-failure marker. **Load-bearing copy**: the notes-ui status chip
 * (parachute-surface TranscriptionStatus.tsx) keys off this EXACT string to
 * render "Transcription unavailable — open the audio below…", so it must stay
 * byte-identical to the self-host marker. Don't change without a coordinated
 * surface change.
 */
export const TRANSCRIPT_UNAVAILABLE = "_Transcription unavailable._";

/**
 * Soft-cap marker — the account is out of monthly voice minutes. Distinct from
 * "unavailable" (a failure) so the copy is honest: the audio is fine, the
 * budget isn't. The chip treats it as neither pending nor unavailable (plain
 * body text, no spinner) — the honest resting state until the meter resets.
 * ALWAYS un-parted, even for a segmented attachment (see the file header).
 */
export const TRANSCRIPT_LIMIT_REACHED =
  "_Monthly voice limit reached — transcription resumes next month._";

/**
 * On a successful (re)transcription the transcript replaces whichever marker is
 * currently in the body — the original placeholder on a first-try success, OR a
 * prior terminal/limit marker if we're retrying after a failure or a cap reset.
 * Matching all three lands the transcript exactly where a first-try success
 * would, preserving the surrounding capture body (the `![[memo]]` embed, the
 * `_Recorded …_` line, the header). No `/g` — a canonical capture body holds
 * exactly one marker; first-match is the target. (The bare, un-segmented case.)
 */
export const TRANSCRIPT_SUCCESS_TARGET =
  /_Transcript pending\._|_Transcription unavailable\._|_Monthly voice limit reached[^\n]*\._/;

/** Every terminal/limit marker, for the "already-terminal, don't stack" guard.
 *  (The bare, un-segmented case.) */
const ANY_TERMINAL_MARKER = /_Transcription unavailable\._|_Monthly voice limit reached[^\n]*\._/;

/** Escape a literal string for use inside a `RegExp` (the marker strings carry
 *  `(`, `)`, and `.`, all regex metacharacters). */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The 0-based `segment_index` for an attachment, or `undefined` when it is NOT
 * segmented (missing, negative, fractional, or non-number).
 */
export function segmentIndex(meta: Record<string, unknown> | undefined | null): number | undefined {
  const idx = meta?.["segment_index"];
  return typeof idx === "number" && Number.isInteger(idx) && idx >= 0 ? idx : undefined;
}

/**
 * The 1-based part number (N = segment_index + 1) for an attachment, or
 * `undefined` when it is NOT segmented — in which case every helper below falls
 * back to the byte-identical BARE markers. Only a genuine non-negative integer
 * `segment_index` opts into the parted markers; anything else (missing,
 * negative, fractional, non-number) reads as un-segmented, so a malformed value
 * can never silently corrupt the bare flow.
 */
export function segmentPart(meta: Record<string, unknown> | undefined | null): number | undefined {
  const idx = segmentIndex(meta);
  return idx !== undefined ? idx + 1 : undefined;
}

/**
 * Compute note-level `metadata.raw_transcript` without clobbering earlier parts
 * of a multi-part (`segment_index`) recording (T-701 K7).
 *
 * - For an un-segmented attachment (`current.segmentIndex === undefined`),
 *   returns `current.text` verbatim.
 * - For a segmented attachment, joins the raw transcripts of all completed
 *   segmented attachments on the note (overlaying `current.text` for
 *   `current.id`) in ascending `segment_index` order with `"\n\n"`.
 */
export function joinNoteRawTranscript(
  attachments: ReadonlyArray<{ id: string; createdAt?: string; metadata?: Record<string, unknown> | null }>,
  current: { id: string; text: string; segmentIndex?: number },
): string {
  if (current.segmentIndex === undefined) return current.text;

  const entries: Array<{ segmentIndex: number; createdAt: string; id: string; text: string }> = [];
  let sawCurrent = false;
  for (const att of attachments) {
    if (att.id === current.id) {
      sawCurrent = true;
      entries.push({
        segmentIndex: current.segmentIndex,
        createdAt: att.createdAt ?? "",
        id: att.id,
        text: current.text,
      });
      continue;
    }
    const m = att.metadata ?? undefined;
    const idx = segmentIndex(m);
    // An auto-origin part never writes the note (its transcript stays on the attachment), so it joins nothing here.
    if (idx === undefined || m?.transcribe_status !== "done" || m?.transcribe_origin === "auto") continue;
    const raw =
      typeof m.transcript === "string"
        ? m.transcript
        : typeof m.raw_transcript === "string"
          ? m.raw_transcript
          : null;
    if (raw !== null) {
      entries.push({ segmentIndex: idx, createdAt: att.createdAt ?? "", id: att.id, text: raw });
    }
  }
  if (!sawCurrent) {
    entries.push({
      segmentIndex: current.segmentIndex,
      createdAt: "",
      id: current.id,
      text: current.text,
    });
  }

  entries.sort(
    (a, b) => a.segmentIndex - b.segmentIndex || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  const nonEmpty = entries.map((e) => e.text).filter((t) => t.length > 0);
  return nonEmpty.length > 0 ? nonEmpty.join("\n\n") : current.text;
}

/** The pending marker for a part (bare when `part` is undefined). */
export function pendingMarker(part?: number): string {
  return part === undefined ? "_Transcript pending._" : `_Transcript pending (part ${part})._`;
}

/** The terminal "unavailable" marker for a part (bare when `part` is undefined). */
export function unavailableMarker(part?: number): string {
  return part === undefined ? TRANSCRIPT_UNAVAILABLE : `_Transcription unavailable (part ${part})._`;
}

/** Body pattern matching this part's pending marker (bare when undefined). */
function pendingRe(part?: number): RegExp {
  return part === undefined ? TRANSCRIPT_PLACEHOLDER : new RegExp(escapeRegExp(pendingMarker(part)));
}

/** Body pattern a successful transcript replaces for this part.
 *  - bare: pending | unavailable | limit (one marker per body — unambiguous).
 *  - part N: pending-part-N | unavailable-part-N ONLY. The bare limit marker is
 *    DELIBERATELY excluded: it carries no part identity, so matching it here
 *    could let one part's success clobber a DIFFERENT part's limit slot. */
function successRe(part?: number): RegExp {
  if (part === undefined) return TRANSCRIPT_SUCCESS_TARGET;
  return new RegExp(`${escapeRegExp(pendingMarker(part))}|${escapeRegExp(unavailableMarker(part))}`);
}

/** Body pattern for "this part is already terminal" (the don't-stack guard).
 *  - bare: unavailable | limit.
 *  - part N: unavailable-part-N | limit (a segment that hit the cap left the
 *    shared bare limit marker in its slot). */
function anyTerminalRe(part?: number): RegExp {
  if (part === undefined) return ANY_TERMINAL_MARKER;
  return new RegExp(`${escapeRegExp(unavailableMarker(part))}|_Monthly voice limit reached[^\\n]*\\._`);
}

/**
 * Compute the note body after a successful transcription (finding F — never
 * destroy content), scoped to `part` (undefined = the bare marker):
 *   - a pending/terminal marker for this part present → surgical replace;
 *   - neither present (the user edited while pending, or the slot holds a bare
 *     limit marker that can't be attributed to this part) → APPEND the
 *     transcript (never full-replace — that would destroy the embed + edits).
 *
 * The replacer is a FUNCTION, never a string: speech-to-text is arbitrary user
 * content and `String.replace` treats `$&`/`$1`/etc. as special in a string
 * replacement — `() => transcript` inserts the text verbatim.
 */
export function bodyWithTranscript(content: string, transcript: string, part?: number): string {
  const target = successRe(part);
  if (target.test(content)) {
    return content.replace(target, () => transcript);
  }
  return content.length > 0 ? `${content}\n\n${transcript}` : transcript;
}

/**
 * Compute the note body after a terminal outcome (transcription failed, or the
 * monthly voice cap is hit), scoped to `part`:
 *   - this part's pending marker present → surgical replace with `marker`;
 *   - this part already terminal → no-op (idempotent — never stack markers);
 *   - otherwise (user edited while pending) → APPEND the marker.
 *
 * `marker` is the literal to write: {@link unavailableMarker}(part) for a
 * failure, or the un-parted {@link TRANSCRIPT_LIMIT_REACHED} for the soft cap
 * (parted-pending replaced in place by the bare limit string — see the header).
 */
export function bodyWithFailureMarker(content: string, marker: string, part?: number): string {
  const pending = pendingRe(part);
  if (pending.test(content)) {
    return content.replace(pending, () => marker);
  }
  if (anyTerminalRe(part).test(content)) return content;
  return content.length > 0 ? `${content}\n\n${marker}` : marker;
}

/**
 * Compute the note body when re-arming a retry (voice W2): restore this part's
 * pending marker in place of the terminal marker it currently shows, so the
 * re-run's success/terminal lands back in the same slot.
 *   - bare: replace the unavailable OR limit marker with `_Transcript pending._`.
 *   - part N: replace `_Transcription unavailable (part N)._` with the part-N
 *     pending marker. A bare limit marker is NOT restored for a segmented part
 *     — it carries no part identity, so blindly replacing the body's first one
 *     could hit a DIFFERENT part's slot; the segment keeps its limit marker and
 *     a later re-run appends (non-destructive, documented residual).
 *   - no terminal marker present (the user edited, or it is already pending) →
 *     leave the body untouched (never inject a spurious spinner).
 */
export function bodyWithPendingRestored(content: string, part?: number): string {
  const terminal = part === undefined ? ANY_TERMINAL_MARKER : new RegExp(escapeRegExp(unavailableMarker(part)));
  if (terminal.test(content)) {
    return content.replace(terminal, () => pendingMarker(part));
  }
  return content;
}

/**
 * Whether `content` currently holds a transcription placeholder or terminal/limit marker
 * for `part` (bare when `part` is undefined). Used by retry-transcription (T-701 C7) to
 * decide whether a queued transcription should patch the note body in place (`"legacy"`)
 * or stay on the attachment metadata (`"auto"`) without disturbing a plain or user-edited note.
 *
 * For a segmented part (`part !== undefined`), the un-parted monthly-limit marker counts only
 * when `errorCode === "monthly_limit_reached"`, so retrying a different sibling part never
 * misattributes another part's limit marker.
 */
export function hasTranscriptionMarker(content: string, part?: number, errorCode?: string): boolean {
  if (part === undefined) {
    return TRANSCRIPT_PLACEHOLDER.test(content) || ANY_TERMINAL_MARKER.test(content);
  }
  if (pendingRe(part).test(content) || content.includes(unavailableMarker(part))) {
    return true;
  }
  return errorCode === "monthly_limit_reached" && /_Monthly voice limit reached[^\n]*\._/.test(content);
}
