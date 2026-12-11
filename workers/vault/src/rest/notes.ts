/**
 * Notes REST surface — GET/POST/PATCH/DELETE /api/notes[/:idOrPath].
 *
 * Ported from parachute-vault/src/routes.ts (handleNotes/handleNotesInner). The
 * query grammar, cursor/content-range handling, optimistic-concurrency +
 * error-shape discriminators, and batch semantics are the shared wire contract
 * (the conformance suite pins them against the bun vault). Two bounded
 * divergences from the bun handler, both isolated here:
 *   - attachment bytes: fs unlink → R2 delete (design ledger: fs ↔ R2).
 *   - transcription: cloud uses explicit `transcribe: true` opt-in (cloud#56),
 *     stamping pending + arming the DO alarm when an engine is configured, or
 *     marking unavailable immediately when no engine is bound (T-701 W1).
 */
import type { Store, Note, Attachment } from "@openparachute/core/src/types.js";
import { isSkillTags, skillAuthorityFromMay, skillTypeNames, type SkillAuthority } from "@openparachute/core/src/skills.js";
import {
  computeSkillsRev,
  isValidIfSkillsRev,
  queryAsksForSkills,
  SkillsConflictError,
  skillTypeNamesInUse,
  skillsHiddenForPin,
  withSerializedAsyncTxn,
  withSkillsPrecondition,
} from "@openparachute/core/src/skills-rev.js";
import { isNoteIdShape } from "@openparachute/core/src/ulid.js";
import { getImportedVersion, importStorageIndex, parseHistorySelector, projectHistoryRow, ImportedHistoryUnrecoverableError } from "@openparachute/core/src/history-import.js";
import { latestTombstone } from "@openparachute/core/src/history.js";
import { historyBody } from "./history.js";
import {
  HINT_CONFLICT,
  HINT_BODY_CONFLICT,
  HINT_HISTORY_OVERFLOW,
  HINT_PATH_CONFLICT,
  HINT_PATH_CONFLICT_ON_CREATE,
  HINT_PRECONDITION,
  HINT_SCHEMA_VALIDATION,
  HINT_TRANSITION_CONFLICT,
  hintHistoryUnrecoverable,
} from "./refusal-hints.js";
import { projectHistoryProvenance } from "@openparachute/core/src/history-visibility.js";
import {
  getNotes,
  getNoteByPath,
  getNoteTags,
  toNoteIndex,
  filterMetadata,
  mergeMetadata,
  MAX_BATCH_SIZE,
  validateExtension,
  PathConflictError,
  BodyConflictError,
  isValidIfUpdatedAt,
  IF_UPDATED_AT_HINT,
} from "@openparachute/core/src/notes.js";
import { applyContentRange } from "@openparachute/core/src/content-range.js";
import { addedBlocks, applyEdits, asKept, bodyRevision, countLines, findInLines, IF_BODY_REV_HINT, isLineEdit, isValidIfBodyRev, parseLineRange, readLines, usesLineNumbers, type ChangedBlock, type LineRange } from "@openparachute/core/src/line-edit.js";
// applySchemaDefaults is the engine's (vault#553): only a field's declared `default` backfills; a field without one
// stays absent. This door had its own pre-0.7 copy that filled the first enum value or "" (T-437), which also made
// every later edit of a note with an indexed date 422. The box's REST and every door's MCP use this same function.
import { applySchemaDefaults, attachValidationStatus, enforceStrictWrite, resolveNoteExact } from "@openparachute/core/src/mcp.js";
import { expandContent } from "@openparachute/core/src/expand.js";
import { transactionAsync } from "@openparachute/core/src/txn.js";
import { normalizePath } from "@openparachute/core/src/paths.js";
import * as linkOps from "@openparachute/core/src/links.js";
import { getUnresolvedLinksForNote, getUnresolvedLinksForNotes, getAmbiguousLinksForNote, getAmbiguousLinksForNotes, resolveOrQueueLink, resolveStructuredLinkNote, unresolvedLinkWarning, ambiguousLinkWarning, getContentWikilinkWarnings } from "@openparachute/core/src/wikilinks.js";
import * as tagSchemaOps from "@openparachute/core/src/tag-schemas.js";
import { foldTypeFilter, holdTypes, markTypes, prepareCallTypes, refreshTypes, refuseTypesInTags } from "@openparachute/core/src/tag-kind.js";
import { RECORDS_REFUSALS, RECORDS_REQUESTS } from "./records.js";
import type { ValidationWarning } from "@openparachute/core/src/schema-defaults.js";
import { anyWordFallbackQuery } from "@openparachute/core/src/hybrid.js";
import { embeddingsPendingWarning, ignoredParamWarning, collectUnknownTagWarnings, computeSearchDidYouMean, searchDidYouMeanWarning, searchAnyWordWarning, truncatedResultsWarning, type QueryWarning } from "@openparachute/core/src/query-warnings.js";
import {
  json,
  jsonWithWarnings,
  collectRemovedParamWarnings,
  cursorJson,
  parseBool,
  parseQuery,
  parseQueryList,
  parseInt10,
  parseIncludeMetadata,
  parseContentRangeQuery,
  parseExpandParams,
  parseNotesQueryOpts,
  parseExpandParam,
  parseAggregateParam,
  parseLinkCountDirection,
  resolveNote,
  NotFoundError,
  ambiguousPathResponse,
  type WriteCtx,
  NO_WRITE_CTX,
  type TagScopeCtx,
  NO_TAG_SCOPE,
} from "./parse.js";
import {
  buildNoteVisibility,
  noteVisibleWithSkillsPin,
  filterNotesByVisibility,
  filterHydratedLinksByVisibility,
  tagsWithinScope,
  tagScopeForbidden,
  projectTagUpdate,
  tagVisibleInScope,
} from "./tag-scope.js";
import { logStrictBypass } from "./shims.js";
import type { ProviderAvailability } from "@openparachute/core/src/transcription/provider.js";
import { bodyWithFailureMarker, bodyWithPendingRestored, segmentPart, unavailableMarker } from "../transcription/pipeline.js";

/**
 * By note id, is a record visible under this scope (T-476: a typed key)? For the engine's link counts and ambiguous
 * candidates, which count a link only when its other end is visible. Undefined when unscoped (the vault-wide path).
 */
function idVisibleFor(db: unknown, tagScope: TagScopeCtx): ((noteId: string) => boolean) | undefined {
  if (tagScope.raw === null && !tagScope.skillsPin) return undefined;
  return (noteId: string) =>
    noteVisibleWithSkillsPin(
      db as never,
      { tags: getNoteTags(db as Parameters<typeof getNoteTags>[0], noteId) },
      tagScope.allowed,
      tagScope.raw,
      tagScope.skillsPin,
    );
}

function skillsAreHidden(db: unknown, tagScope: TagScopeCtx): boolean {
  return Boolean(tagScope.skillsPin && skillsHiddenForPin(db as never, tagScope.skillsPin));
}

function invalidIfSkillsRevResponse(): Response {
  return json(
    {
      error: "if_skills_rev must be a non-empty string",
      error_type: "invalid_request",
      field: "if_skills_rev",
      hint: "pass the rev returned by GET /api/skills",
    },
    400,
  );
}

function skillsChangedResponse(e: { message: string; current_skills_rev?: string; expected_skills_rev?: string; hint?: string }): Response {
  return json(
    {
      error: "Conflict",
      error_type: "skills_changed",
      message: e.message,
      ...(e.current_skills_rev !== undefined ? { current_skills_rev: e.current_skills_rev } : {}),
      ...(e.expected_skills_rev !== undefined ? { expected_skills_rev: e.expected_skills_rev } : {}),
      ...(e.hint ? { hint: e.hint } : {}),
    },
    409,
  );
}

/** The engine's link-visibility option for a write (T-476): a typed key never links into, nor learns of, a hidden record. */
function linkOptFor(db: unknown, tagScope: TagScopeCtx): { linkVisible?: (noteId: string) => boolean } {
  const linkVisible = idVisibleFor(db, tagScope);
  return linkVisible ? { linkVisible } : {};
}

/**
 * Runtime deps a handler needs beyond the store. An attachment's file is not
 * this handler's to delete: the store hands every file no row holds any more to
 * the DO's one release path (T-700 F2, file-release.ts).
 *
 * `scheduleTranscription` arms the DO's transcription alarm when a
 * `transcribe:true` attachment link lands (cloud#56) — the alarm drains the
 * work off the request path.
 */
export type RestDeps = {
  vaultName: string;
  scheduleTranscription: () => Promise<void>;
  /** Cheap check of whether a transcription engine is bound on this Worker (T-701 W1). */
  transcriptionAvailable?: () => Promise<ProviderAvailability>;
  /** Retention hook when `transcribe: true` is immediately marked unavailable (e.g. `audio_retention: "never"`). */
  onTranscriptionUnavailable?: (attachment: Attachment) => Promise<void>;
};

/**
 * vault#739 — mirrors routes.ts:invalidIfUpdatedAtResponse. A non-ISO
 * `if_updated_at` would reach core's updateNote and throw in its Date parse
 * (a 500); both doors answer 400 before any write.
 */
function invalidIfUpdatedAtResponse(): Response {
  return json(
    {
      error: "if_updated_at must be an ISO-8601 timestamp string",
      error_type: "invalid_request",
      field: "if_updated_at",
      hint: IF_UPDATED_AT_HINT,
    },
    400,
  );
}

function invalidIfBodyRevResponse(): Response {
  return json(
    {
      error: "if_body_rev must be a non-empty string",
      error_type: "invalid_request",
      field: "if_body_rev",
      hint: IF_BODY_REV_HINT,
    },
    400,
  );
}

/** Strict-schema gate — mirrors routes.ts:gateStrictWrite (bun#299). */
function gateStrictWrite(
  store: Store,
  writeCtx: WriteCtx,
  shape: { path?: string | null; tags?: string[]; metadata?: Record<string, unknown>; wasPublished?: boolean; defaultTags?: string[]; wasTags?: string[] },
  tagScope: TagScopeCtx,
): void {
  enforceStrictWrite(store, shape, {
    // T-476: a typed key that can't see the publish tag can't change metadata.published, counting what the type's
    // schema defaults will fill in (the engine's rule; the box passes it the same way, routes.ts gateStrictWrite).
    ...(tagScope.raw !== null ? { mayChangePublished: tagVisibleInScope("publish", tagScope.allowed, tagScope.raw) } : {}),
    bypass: writeCtx.bypassStrict === true,
    // T-476: a skill is instructions every connected AI may follow; only an admin key adds or changes one.
    maySkills: writeCtx.maySkills === true,
    onBypass: (violations: ValidationWarning[]) => {
      logStrictBypass({
        actor: writeCtx.actor,
        via: writeCtx.via,
        path: shape.path ?? null,
        tags: shape.tags,
        violations,
      });
    },
  });
}

function removeWikilinkBrackets(content: string, targetPath: string): string {
  const escaped = targetPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  content = content.replace(new RegExp(`\\[\\[${escaped}\\|([^\\]]+)\\]\\]`, "gi"), "$1");
  content = content.replace(new RegExp(`\\[\\[${escaped}(#[^\\]]+)?\\]\\]`, "gi"), `${targetPath}$1`);
  return content;
}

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
async function handleRetryTranscription(store: Store, note: Note, deps: RestDeps, skillAuthority: SkillAuthority): Promise<Response> {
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
    await store.setAttachmentMetadata(att.id, m, { skillAuthority });
  }

  // Restore each retried part's pending marker in the note body (replacing the
  // terminal marker it shows) and RE-STAMP `transcribe_stub` — the terminal
  // write cleared it, and the pipeline's success path gates on it. One read +
  // all restorations + one write, OC-guarded with a single conflict-retry;
  // best-effort (the attachments are already reset, so a lost body write only
  // costs the restored spinner, never the re-transcription itself).
  // T-641: a skill's body never takes a transcript (the alarm skips it; the transcript stays on the attachment),
  // so its stub is not re-armed.
  const isSkill = isSkillTags(note.tags, skillTypeNames(store.db));
  const parts = retriable.map((a) => segmentPart(attMeta(a)));
  if (!isSkill) for (let attempt = 0; attempt < 2; attempt++) {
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

  await deps.scheduleTranscription();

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

export async function handleNotes(
  req: Request,
  store: Store,
  subpath: string,
  deps: RestDeps,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
  writeCtx: WriteCtx = NO_WRITE_CTX,
): Promise<Response> {
  // A records body the translator refused: answered here, after auth, before anything is written (rest/records.ts).
  const refused = RECORDS_REFUSALS.get(req);
  if (refused) return refused;
  // The record door's `tags` hold plain labels (SPEC §2.4): a type's name there is refused with the fix, 422, as a box
  // answers (core tag-kind.ts refuseTypesInTags). Read-only, before anything is written. /api/notes keeps 0.8's way.
  const mode = !RECORDS_REQUESTS.has(req) ? null : req.method === "POST" && (subpath === "" || subpath === "/") ? "create" : req.method === "PATCH" && /^\/[^/]+$/.test(subpath) ? "update" : null;
  if (mode) {
    let call: unknown = null;
    try {
      call = await req.clone().json();
    } catch {} // not JSON: the handler answers it as it would
    if (call && typeof call === "object" && !Array.isArray(call)) {
      try {
        // A typed key (T-476) is told about a type only when it can see it: a hidden one reads as a plain label (the
        // scope then refuses it), never as "that is a type" (the box passes the same check, records-rest.ts).
        const typeVisible = tagScope.raw === null ? undefined : (name: string) => tagVisibleInScope(name, tagScope.allowed, tagScope.raw);
        refuseTypesInTags(store.db as any, call as Record<string, unknown>, mode, typeVisible);
      } catch (err) {
        const e = err as { message?: string; error_type?: string; field?: string; hint?: string };
        // Any other refusal (a malformed call) is the handler's to answer, in its own words.
        if (e?.error_type === "tag_kind") return json({ error: e.message, error_type: "tag_kind", ...(e.field ? { field: e.field } : {}), ...(e.hint ? { hint: e.hint } : {}) }, 422);
      }
    }
  }
  try {
    // door/0.9: `?type=` on /api/records is query-records' `type`, folded by the engine (subtypes, and with ?tag all of
    // them; a plain tag refused). /api/notes gains nothing new (SPEC §5.1).
    // An empty ?type= is no type filter at all (as an absent one), never "every record".
    if (req.method === "GET" && RECORDS_REQUESTS.has(req) && (parseQueryList(new URL(req.url), "type") ?? []).some((t) => t.trim() !== "")) {
      const url = new URL(req.url);
      const params: Record<string, unknown> = { type: (parseQueryList(url, "type") ?? []).map((t) => t.trim()).filter(Boolean) };
      const tag = parseQueryList(url, "tag");
      if (tag) params.tag = tag;
      if (url.searchParams.has("tag_match")) params.tag_match = url.searchParams.get("tag_match");
      if (url.searchParams.has("expand")) params.expand = url.searchParams.get("expand");
      const f = foldTypeFilter(store.db as any, params) as { tag: string[]; tag_match: string };
      // Full-text search filters tags as "any of them": a type with a tag and a search would quietly widen.
      if ((url.searchParams.get("search") ?? "") !== "" && f.tag_match === "all" && f.tag.length > 1) {
        return json({ error: "type with tag and search isn't one query yet: drop the tag, or search inside the type and filter", error_type: "invalid_query", field: "type" }, 422);
      }
      for (const k of ["type", "tag", "tag_match", "expand"]) url.searchParams.delete(k);
      url.searchParams.set("tag", f.tag.join(","));
      url.searchParams.set("tag_match", f.tag_match);
      req = new Request(url.toString(), req);
    }
    // door/0.9 (T-318 §8a, "writes accept both"): a body's `types` land in the one membership store with its tags.
    const folded = await foldRestTypes(req, store, subpath, writeCtx.member === true);
    if (folded instanceof Response) return folded;
    if (!folded) return await handleNotesInner(req, store, subpath, deps, tagScope, writeCtx);
    let res: Response;
    try {
      res = await handleNotesInner(folded.req, store, subpath, deps, tagScope, writeCtx);
    } finally {
      folded.release();
    }
    if (res.status >= 300 || !folded.types.length) return res;
    markTypes(store.db as any, folded.types);
    // T-476 call 4 (core type-declare.ts): a new type takes the fields its records carry; not for a typed key.
    // Nor for a member (T-476, core type-write.ts): the fields a type declares are its owner's.
    if (tagScope.raw === null && writeCtx.member !== true) await store.declareFieldsOfNewTypes(folded.types, { by: writeCtx.actor ?? null, via: writeCtx.via ?? null });
    // The body was built before the marking: read its notes' types again.
    if (!(res.headers.get("content-type") ?? "").includes("application/json")) return res;
    const body = refreshTypes(store.db as any, await res.json());
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(body), { status: res.status, headers });
  } catch (e: any) {
    if (e?.error_type === "tag_kind") return json({ error: e.message, error_type: "tag_kind", field: e.field ?? "types", hint: e.hint }, 422);
    if (e?.code === "HISTORY_NOT_FOUND") return json({ error: e.message, error_type: "not_found" }, 404);
    if (e?.code === "HISTORY_OVERFLOW") return json({
      error_type: "history_overflow", note_id: e.note_id, byte_size: e.byte_size, limit: e.limit, message: e.message,
      hint: HINT_HISTORY_OVERFLOW,
    }, 413);
    if (e?.code === "HISTORY_UNRECOVERABLE") return json({
      error_type: "history_unrecoverable", note_id: e.note_id,
      ...(e.origin === "git-import" ? { origin: e.origin, import_ix: e.import_ix } : { version_ix: e.version_ix }),
      message: e.message,
      hint: hintHistoryUnrecoverable(e.reason),
    }, 409);
    if (e?.code === "PRECONDITION_REQUIRED") return json({ error_type: "precondition_required", note_id: e.note_id, message: e.message }, 428);
    if (e?.code === "CONFLICT") return json({
      error_type: "conflict", error: "conflict", current_updated_at: e.current_updated_at ?? null,
      your_updated_at: e.expected_updated_at, expected_updated_at: e.expected_updated_at,
      path: e.note_path ?? null, note_id: e.note_id, message: e.message, hint: HINT_CONFLICT,
    }, 409);
    if (e?.code === "PUBLISH_OUT_OF_SCOPE") return json({ error: "Forbidden", error_type: "tag_scope_violation", message: e.message }, 403);
    // T-476: a write key making or changing a skill (core skills.ts): the box's 403 (routes.ts conflictResponse).
    if (e?.code === "SKILL_NEEDS_ADMIN") return json({ error: "Forbidden", error_type: "skill_needs_admin", message: e.message, hint: e.hint }, 403);
    if (e?.code === "SKILLS_CHANGED") return skillsChangedResponse(e);
    if (e?.code === "SCHEMA_VALIDATION") return json({ error_type: "schema_validation", error: "schema_validation", violations: e.violations ?? [], message: e.message, hint: HINT_SCHEMA_VALIDATION }, 422);
    if (e?.code === "PATH_CONFLICT") return json({ error_type: "path_conflict", error: "path_conflict", path: e.path, message: e.message, hint: HINT_PATH_CONFLICT }, 409);
    const ambig = ambiguousPathResponse(e);
    if (ambig) return ambig;
    throw e;
  }
}

/**
 * The REST half of "writes accept both" (box: packages/vault/src/routes.ts foldRestTypes): a POST or PATCH body's
 * `types` (and each batch item's) folded into its tags, validated now and held so a refused write makes nothing;
 * marked as types once the write succeeds. `null`: nothing to fold (no JSON body, or no `types` anywhere).
 */
async function foldRestTypes(
  req: Request,
  store: Store,
  subpath: string,
  /** The caller is a member (T-476): its records name only types the vault has (core tag-kind.ts validateTypes). */
  member = false,
): Promise<{ req: Request; types: string[]; release: () => void } | Response | null> {
  const mode = req.method === "POST" && (subpath === "" || subpath === "/") ? "create" : req.method === "PATCH" && /^\/[^/]+$/.test(subpath) ? "update" : null;
  // Read as JSON whatever the content-type says, as the handler below does (curl -d sends a form type).
  if (!mode || /^(multipart\/|application\/octet-stream)/i.test(req.headers.get("content-type") ?? "")) return null;
  const text = await req.clone().text();
  if (!text.includes('"types"')) return null;
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return null; // the handler answers the bad JSON as it always has
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  // A tags array on PATCH is ignored on an existing note, so types go with tags: {add, remove}, or alone.
  if (mode === "update" && body.types !== undefined && Array.isArray(body.tags)) {
    return json({ error: "send types with tags: {add, remove}, or alone", error_type: "tag_kind", field: "types", hint: "tags: {add: [...]}, types: {add: [...]}" }, 400);
  }
  const hasTypes = body.types !== undefined || (Array.isArray(body.notes) && body.notes.some((n: any) => n && typeof n === "object" && n.types !== undefined));
  if (!hasTypes) return null;
  const db = store.db as any;
  let prepared: { params: Record<string, unknown>; types: string[] };
  try {
    prepared = prepareCallTypes(db, body, mode, { named: mode === "update", member });
  } catch (err: any) {
    if (err?.error_type !== "tag_kind") throw err;
    return json({ error: err.message, error_type: "tag_kind", field: "types", hint: err.hint }, 422);
  }
  const release = prepared.types.length ? holdTypes(db, prepared.types) : () => {};
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return { req: new Request(req.url, { method: req.method, headers, body: JSON.stringify(prepared.params) }), types: prepared.types, release };
}

async function handleNotesInner(
  req: Request,
  store: Store,
  subpath: string,
  deps: RestDeps,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
  writeCtx: WriteCtx = NO_WRITE_CTX,
): Promise<Response> {
  const url = new URL(req.url);
  const method = req.method;
  const db = store.db;
  const callerSkillAuthority = skillAuthorityFromMay(writeCtx.maySkills);
  const scopeVisible = buildNoteVisibility(db as never, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
  const noteVisible = (n: { tags?: readonly string[] }) =>
    noteVisibleWithSkillsPin(db as never, n, tagScope.allowed, tagScope.raw, tagScope.skillsPin);

  // ---- Collection routes (no ID in path) ----
  if (subpath === "") {
    if (method === "GET") {
      const id = parseQuery(url, "id");
      const search = parseQuery(url, "search");

      // Single note by id/path
      if (id) {
        const note = await resolveNote(store, id, scopeVisible);
        if (!note || !noteVisible(note)) {
          return json({ error: "Note not found", error_type: "not_found", id }, 404);
        }
        const includeContent = parseBool(parseQuery(url, "include_content"), true);
        const contentRange = parseContentRangeQuery(url, includeContent);
        if (contentRange.error) return contentRange.error;
        let result: any = includeContent ? { ...note } : toNoteIndex(note);
        const expand = parseExpandParams(url, db, tagScope);
        if (expand && includeContent && typeof result.content === "string") {
          expand.ctx.expanded.add(note.id);
          result.content = expandContent(result.content, expand.ctx, expand.depth);
        }
        if (contentRange.range && includeContent) applyContentRange(result, contentRange.range);
        result = filterMetadata(result, parseIncludeMetadata(url));
        if (parseBool(parseQuery(url, "include_links"), false)) {
          result.links = filterHydratedLinksByVisibility(
            db as never,
            linkOps.getLinksHydrated(db, note.id),
            tagScope.allowed,
            tagScope.raw,
            tagScope.skillsPin,
          );
        }
        if (parseBool(parseQuery(url, "include_broken_links"), false)) {
          // No tag-scope filtering needed (unlike include_links above): a
          // broken-link `target` never resolved to a note, so there's no
          // neighbor identity/content to leak — just the string this note's
          // own [[wikilink]]/structured link already named. The predicate is
          // not a filter but an ADDITION (vault#239): it makes a reference
          // whose only candidates are invisible read as broken here, instead
          // of only once the last of them is deleted.
          result.broken_links = getUnresolvedLinksForNote(db, note.id, idVisibleFor(db, tagScope));
        }
        if (parseBool(parseQuery(url, "include_ambiguous_links"), false)) {
          // Same no-tag-scope-needed reasoning as broken_links above: an
          // ambiguous `target` never became a link, so no neighbor identity
          // is exposed — only the string this note's own reference named.
          result.ambiguous_links = getAmbiguousLinksForNote(db, note.id, idVisibleFor(db, tagScope));
        }
        if (parseBool(parseQuery(url, "include_attachments"), false)) {
          result.attachments = await store.getAttachments(note.id);
        }
        if (parseBool(parseQuery(url, "include_link_count"), false)) {
          result.linkCount = linkOps.getLinkCounts(db, [note.id], parseLinkCountDirection(url), idVisibleFor(db, tagScope)).get(note.id) ?? 0;
        }
        return json(result);
      }

      // Semantic search (EXPERIMENTAL — semantic search MVP, C2). Ported
      // verbatim from parachute-vault/src/routes.ts (the wire contract lives
      // in this branch, so it is transcribed rather than reinvented — the
      // conformance suite pins any drift). Checked BEFORE the search/cursor
      // exclusivity check below so `semantic=true` combined with `search=`
      // or `cursor=` gets its OWN error naming `semantic`, not silently
      // routed into the search branch.
      const nearText = parseQuery(url, "near_text");
      const semantic = parseBool(parseQuery(url, "semantic"), false);
      if (semantic) {
        if (search) {
          return json(
            {
              error: "semantic is incompatible with full-text search — pick one (semantic ranks by meaning via near_text; search ranks by keyword).",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "semantic",
              hint: "drop `search` when using `semantic`, or drop `semantic`/`near_text` to use keyword search",
            },
            400,
          );
        }
        const semanticAggregate = parseAggregateParam(url);
        if (semanticAggregate.error) return semanticAggregate.error;
        if (semanticAggregate.aggregate) {
          return json(
            {
              error: "aggregate is incompatible with semantic search — a rollup returns groups, not ranked notes.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "aggregate",
              hint: "drop `semantic`/`near_text` when using `aggregate`",
            },
            400,
          );
        }
        if (parseQuery(url, "cursor") !== null) {
          return json(
            {
              error: "cursor is incompatible with semantic search — ranking is by similarity, not a stable row order to page through.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "semantic",
              hint: "drop `cursor` when using `semantic`",
            },
            400,
          );
        }
        if (!nearText || !nearText.trim()) {
          return json(
            {
              error: "semantic=true requires `near_text` — the free text to rank notes by meaning.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "near_text",
              hint: "pass ?near_text=...&semantic=true",
            },
            400,
          );
        }
        const parsedSemantic = parseNotesQueryOpts(url);
        if (parsedSemantic.error) return parsedSemantic.error;
        try {
          const semanticResult = await store.semanticSearch(nearText, { ...parsedSemantic.queryOpts, cursor: undefined });
          const semanticWarnings: QueryWarning[] = [];
          if (semanticResult.pendingCount > 0) {
            semanticWarnings.push(
              embeddingsPendingWarning(semanticResult.pendingCount, semanticResult.totalCandidates),
            );
          }
          const filtered = filterNotesByVisibility(db as never, semanticResult.notes, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
          const includeContent = parseBool(parseQuery(url, "include_content"), false);
          const contentRange = parseContentRangeQuery(url, includeContent);
          if (contentRange.error) return contentRange.error;
          const inclMeta = parseIncludeMetadata(url);
          let output: any[] = includeContent ? filtered.map((n) => ({ ...n })) : filtered.map(toNoteIndex);
          const expand = parseExpandParams(url, db, tagScope);
          if (expand && includeContent) {
            for (const n of output) expand.ctx.expanded.add(n.id);
            for (const n of output) {
              if (typeof n.content === "string") {
                n.content = expandContent(n.content, expand.ctx, expand.depth);
              }
            }
          }
          if (contentRange.range && includeContent) {
            for (const n of output) applyContentRange(n, contentRange.range);
          }
          if (inclMeta !== undefined && inclMeta !== true) {
            output = output.map((n: any) => filterMetadata(n, inclMeta));
          }
          if (parseBool(parseQuery(url, "include_link_count"), false)) {
            const counts = linkOps.getLinkCounts(db, output.map((n: any) => n.id), parseLinkCountDirection(url), idVisibleFor(db, tagScope));
            for (const n of output) n.linkCount = counts.get(n.id) ?? 0;
          }
          return jsonWithWarnings(output, semanticWarnings);
        } catch (e: any) {
          if (e && e.name === "QueryError") {
            // `semantic_unavailable` (no/not-ready provider) is a capability
            // gap, not a malformed request — 503, distinct from every other
            // QueryError's 400. Never a silent fallback to keyword search.
            const status = e.error_type === "semantic_unavailable" ? 503 : 400;
            return json(
              {
                error: e.message,
                code: e.code ?? "INVALID_QUERY",
                error_type: e.error_type ?? "invalid_query",
                ...(e.field !== undefined ? { field: e.field } : {}),
                ...(e.got !== undefined ? { got: e.got } : {}),
                ...(e.hint !== undefined ? { hint: e.hint } : {}),
              },
              status,
            );
          }
          throw e;
        }
      }

      // `near_text` without `semantic: true` is inert — ported from
      // routes.ts:1330-1332 (byte-shape parity: same code/message/param).
      // Rather than a whole extra branch, this warning rides whichever
      // normal path (search or structured query) actually runs below.
      const nearTextIgnored: QueryWarning[] = nearText !== null
        ? [ignoredParamWarning("near_text", "`semantic=true` is required to activate near_text — pass both together")]
        : [];

      if (search && url.searchParams.has("cursor")) {
        return json(
          {
            error: "cursor is incompatible with full-text search — FTS has its own ordering. Use date_filter on updated_at for since-last-checked search.",
            code: "INVALID_QUERY",
            error_type: "invalid_query",
            field: "cursor",
            hint: "drop `cursor` when using `search`, or drop `search` and use `meta[updated_at][gte]=…` for since-last-checked polling",
          },
          400,
        );
      }

      // vault#626 — `search=` used to silently ignore `aggregate[...]` and
      // return note rows. MCP already rejects the combo; REST must too.
      if (search) {
        const searchAggregate = parseAggregateParam(url);
        if (searchAggregate.error) return searchAggregate.error;
        if (searchAggregate.aggregate) {
          return json(
            {
              error: "aggregate is incompatible with full-text search — pick one.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "aggregate",
              hint: "drop `search` when using `aggregate`",
            },
            400,
          );
        }
      }

      // Full-text search
      if (search) {
        const searchTags = parseQueryList(url, "tag");
        const limit = parseInt10(parseQuery(url, "limit")) ?? 50;
        const tagExpand = parseExpandParam(url);
        if (tagExpand.error) return tagExpand.error;
        // `offset` under full-text search (contracts-brief V1.2/C1.3): search
        // has no stable row order to offset into — results are always page 1,
        // ranked by relevance. Warn rather than silently ignore (the
        // structured-query path below has real offset support, unaffected).
        const searchWarnings: QueryWarning[] = [...nearTextIgnored];
        if (parseQuery(url, "offset") !== null) {
          searchWarnings.push({
            code: "ignored_param",
            message: "`offset` has no effect: full-text search has no stable row order to offset into — results are always page 1, ranked by relevance",
            param: "offset",
          });
        }
        // `search_mode` + `sort`-under-search (contracts-brief item 2/C1.5):
        // cloud v1 has no `search_mode` (advanced FTS5 syntax) or `sort`
        // (relevance vs created_at) support under full-text search — bun
        // honors both (vault#551). Rather than silently ignore (wrong
        // results with no signal), name them loudly; a full port rides the
        // shared-core merge.
        if (parseQuery(url, "search_mode") !== null) {
          searchWarnings.push({
            code: "unsupported_param",
            message: "`search_mode` is not supported on cloud v1 — search always runs in literal mode. No effect on results.",
            param: "search_mode",
          });
        }
        if (parseQuery(url, "sort") !== null) {
          searchWarnings.push({
            code: "unsupported_param",
            message: "`sort` is not supported under full-text search on cloud v1 — results are always ranked by relevance. No effect on results.",
            param: "sort",
          });
        }
        let rawResults: Note[];
        try {
          // A typed key's search runs as any search, and its results are filtered to its types below. Not the engine's
          // `visible` option: that ranks inside a temporary FTS table, which a Durable Object's SQLite refuses
          // (SQLITE_AUTH), so every search with a visible match failed (T-476 review r3). So here, unlike the box
          // (which ranks under `visible`), the limit counts before the scope.
          rawResults = await store.searchNotes(search, { tags: searchTags, limit, expand: tagExpand.expand });
          // The box's any-word fallback (core #227, routes.ts): a search of 2+ words no record holds all of answers with
          // the records holding some, and says so. Search here is always literal and ranked by relevance (sort is
          // warned above). Both steps are decided on what a typed key can see, as the box's `visible` does: it falls
          // back when no record it can see holds every word, and hears so only when one it can see holds some. Not
          // after a typed key's full page: hidden records may have crowded out a visible one holding every word (the
          // limit counts before the scope here), and then "no record holds every word" would be false; the key gets
          // what it got before the fallback existed. Ranking under the scope needs core (searchVisibleOnly's temporary
          // FTS table, which a DO refuses).
          const pageFull = (tagScope.raw !== null || skillsAreHidden(db, tagScope)) && limit >= 0 && rawResults.length >= limit;
          const anyWord = !pageFull && filterNotesByVisibility(db as never, rawResults, tagScope.allowed, tagScope.raw, tagScope.skillsPin).length === 0 ? anyWordFallbackQuery(search) : "";
          if (anyWord) {
            const partial = await store.searchNotes(anyWord, { tags: searchTags, limit, expand: tagExpand.expand, mode: "advanced" });
            if (filterNotesByVisibility(db as never, partial, tagScope.allowed, tagScope.raw, tagScope.skillsPin).length > 0) {
              rawResults = partial;
              searchWarnings.push(searchAnyWordWarning(search, false));
            }
          }
        } catch (e: any) {
          if (e && e.name === "QueryError") {
            return json(
              {
                error: e.message,
                code: e.code ?? "INVALID_QUERY",
                error_type: e.error_type ?? "invalid_query",
                ...(e.field !== undefined ? { field: e.field } : {}),
                ...(e.got !== undefined ? { got: e.got } : {}),
                ...(e.hint !== undefined ? { hint: e.hint } : {}),
              },
              400,
            );
          }
          throw e;
        }
        // Zero-result `did_you_mean` (vault#551 WS2B) — cheap (a bounded
        // FTS5-vocabulary scan) and ONLY computed on the already-rare
        // empty-result path, mirroring `unknown_tag`'s did_you_mean.
        // Not for a typed key or withheld skills_pin: the suggestion reads the whole vault's words.
        if (rawResults.length === 0 && tagScope.raw === null && !skillsAreHidden(db, tagScope)) {
          const suggestion = computeSearchDidYouMean(db, search);
          if (suggestion) {
            searchWarnings.push(searchDidYouMeanWarning(search, suggestion));
          }
        }
        const results = filterNotesByVisibility(db as never, rawResults, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
        const includeContent = parseBool(parseQuery(url, "include_content"), false);
        const contentRange = parseContentRangeQuery(url, includeContent);
        if (contentRange.error) return contentRange.error;
        const inclMeta = parseIncludeMetadata(url);
        let output: any[] = includeContent ? results.map((n) => ({ ...n })) : results.map(toNoteIndex);
        const expand = parseExpandParams(url, db, tagScope);
        if (expand && includeContent) {
          for (const n of output) expand.ctx.expanded.add(n.id);
          for (const n of output) {
            if (typeof n.content === "string") n.content = expandContent(n.content, expand.ctx, expand.depth);
          }
        }
        if (contentRange.range && includeContent) {
          for (const n of output) applyContentRange(n, contentRange.range);
        }
        if (inclMeta !== undefined && inclMeta !== true) {
          output = output.map((n: any) => filterMetadata(n, inclMeta));
        }
        if (parseBool(parseQuery(url, "include_link_count"), false)) {
          const counts = linkOps.getLinkCounts(db, output.map((n: any) => n.id), parseLinkCountDirection(url), idVisibleFor(db, tagScope));
          for (const n of output) n.linkCount = counts.get(n.id) ?? 0;
        }
        return jsonWithWarnings(output, searchWarnings);
      }

      // Structured query.
      //
      // Cursor mode is PRESENCE-based (`?cursor=` set at all, even empty) so an
      // agent loop can bootstrap over HTTP: a bare first call with no cursor
      // yields a flat array (no watermark), but `?cursor=` (empty) returns the
      // `{notes, next_cursor}` envelope + first watermark — matching
      // HTTP_API.md's documented cycle ("wrapped envelope when ?cursor= is
      // set").
      //
      // The empty string is carried THROUGH to core, not folded to undefined
      // (cloud#112, porting vault#559). Core keys cursor mode on
      // `opts.cursor !== undefined` — `""` is the bootstrap value that engages
      // the keyset `ORDER BY (updated_at_ms, id)` with no boundary predicate;
      // `undefined` means "no cursor at all" and leaves the default
      // `created_at` order in place. Folding `""` → `undefined` here made
      // page 1 of a bootstrap walk run UNORDERED relative to the watermark it
      // then minted, so every note excluded from that page whose `updated_at`
      // fell below the watermark was silently skipped for the rest of the
      // walk. Only an absent param (`null`) may become `undefined`.
      const parsed = parseNotesQueryOpts(url);
      if (parsed.error) return parsed.error;
      const queryOpts = parsed.queryOpts!;
      const hasCursorParam = url.searchParams.has("cursor");
      const cursorParam = parseQuery(url, "cursor");
      queryOpts.cursor = cursorParam ?? undefined;
      const nearNoteIdEarly = parseQuery(url, "near[note_id]");
      if (hasCursorParam && nearNoteIdEarly) {
        return json(
          {
            error: "cursor is incompatible with near (graph neighborhood). Resolve the neighborhood first, then iterate with cursor over the resulting note set.",
            code: "INVALID_QUERY",
            error_type: "invalid_query",
            field: "cursor",
            hint: "resolve the `near` neighborhood first, then paginate the resulting note set with `cursor`",
          },
          400,
        );
      }
      // Aggregation / rollup mode (top new-feature ask from a UX round).
      // Mutually exclusive with cursor/near — a rollup returns one row per
      // group, not a paginated/graph-scoped note list — so reject those
      // combos loudly before touching the DB, then short-circuit: none of
      // the normal-query output machinery below (expand, include_links,
      // metadata filtering, ...) applies to rollup rows.
      const aggregateParsed = parseAggregateParam(url);
      if (aggregateParsed.error) return aggregateParsed.error;
      if (aggregateParsed.aggregate) {
        if (hasCursorParam) {
          return json(
            {
              error: "aggregate is incompatible with cursor pagination — a rollup has no watermark to page through.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "aggregate",
              hint: "drop `cursor` when using `aggregate`",
            },
            400,
          );
        }
        if (nearNoteIdEarly) {
          return json(
            {
              error: "aggregate is incompatible with near (graph neighborhood).",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "aggregate",
              hint: "drop `near` when using `aggregate`",
            },
            400,
          );
        }
        try {
          let rows;
          if (tagScope.raw === null && !skillsAreHidden(db, tagScope)) {
            rows = await store.aggregateNotes({ ...queryOpts, aggregate: aggregateParsed.aggregate });
          } else if (tagScope.raw === null) {
            // A pinned pass with skills withheld and no tag scope (T-641): the same one query with every skill type
            // left out, never a list of every match in this DO's memory.
            const skillTypes = skillTypeNamesInUse(db as never);
            rows = await store.aggregateNotes({ ...queryOpts, excludeTags: [...(queryOpts.excludeTags ?? []), ...skillTypes], aggregate: aggregateParsed.aggregate });
          } else {
            const matching = await store.queryNotes({ ...queryOpts, limit: 1_000_000, offset: undefined });
            const visibleIds = filterNotesByVisibility(db as never, matching, tagScope.allowed, tagScope.raw, tagScope.skillsPin).map((n) => n.id);
            rows = await store.aggregateNotes({ ...queryOpts, ids: visibleIds, aggregate: aggregateParsed.aggregate });
            if (tagScope.raw !== null && aggregateParsed.aggregate.group_by === "tag") {
              rows = rows.filter((r: any) => typeof r.group === "string" && tagVisibleInScope(r.group, tagScope.allowed, tagScope.raw));
            }
          }
          return json(rows);
        } catch (e: any) {
          if (e && e.name === "QueryError") {
            return json(
              {
                error: e.message,
                code: e.code ?? "INVALID_QUERY",
                error_type: e.error_type ?? "invalid_query",
                ...(e.field !== undefined ? { field: e.field } : {}),
                ...(e.got !== undefined ? { got: e.got } : {}),
                ...(e.hint !== undefined ? { hint: e.hint } : {}),
              },
              400,
            );
          }
          throw e;
        }
      }

      // Warnings channel (vault#550). `unknown_tag` stays structured-query
      // only. `removed_param` warnings carry no tag information and fire
      // regardless of scope. `search_mode` without `search` (vault#551) also
      // carries no tag information — this IS the structured-query path
      // precisely because `search` was absent or empty, so a `search_mode`
      // param here is always a no-op.
      const queryWarnings: QueryWarning[] = [
        ...nearTextIgnored,
        ...collectRemovedParamWarnings(url),
        ...(parseQuery(url, "search_mode")
          ? [
              ignoredParamWarning(
                "search_mode",
                "no `search` was provided — search_mode only affects full-text search query parsing",
              ),
            ]
          : []),
        // Not for a typed key or withheld skills_pin: a suggestion for an unknown tag reads the whole vault's names.
        ...(tagScope.raw === null && !skillsAreHidden(db, tagScope) ? collectUnknownTagWarnings(db, queryOpts.tags, queryOpts.expand, store.getTagHierarchy()) : []),
      ];
      let results: Note[];
      let nextCursor: string | null = null;
      try {
        if (hasCursorParam) {
          // A typed key or skills_pin pages through visible records only: a cursor never names a hidden one.
          const page = await store.queryNotesPaged(queryOpts, scopeVisible);
          results = page.notes;
          nextCursor = page.next_cursor;
        } else {
          results = await store.queryNotes(queryOpts);
        }
      } catch (e: any) {
        if (e && e.name === "QueryError") {
          return json(
            {
              error: e.message,
              code: e.code ?? "INVALID_QUERY",
              error_type: e.error_type ?? "invalid_query",
              ...(e.field !== undefined ? { field: e.field } : {}),
              ...(e.got !== undefined ? { got: e.got } : {}),
              ...(e.hint !== undefined ? { hint: e.hint } : {}),
            },
            400,
          );
        }
        if (e && e.name === "CursorError") {
          return json({ error: e.message, code: e.code ?? "cursor_invalid", error_type: e.code ?? "cursor_invalid" }, 400);
        }
        throw e;
      }

      // Truncation-honesty (vault contracts-brief V1.3): captured BEFORE
      // near/tag-scope filtering, which can only shrink the set further —
      // this reflects whether the underlying store query actually hit its
      // `limit` (i.e. there may be more rows the caller never saw). Cursor
      // mode is exempt — it already carries `next_cursor` as the honest
      // "more may follow" signal, so a second warning would be redundant.
      // Explicit offset is also exempt (vault#601): the caller is already
      // paging, not hitting an accidental full default page.
      // A typed key (T-476) is told only about the records it can see: counted after its scope, never before (a
      // hidden record filling the page would otherwise show it exists).
      const shownCount =
        tagScope.raw === null && !tagScope.skillsPin
          ? results.length
          : filterNotesByVisibility(db as never, results, tagScope.allowed, tagScope.raw, tagScope.skillsPin).length;
      if (!hasCursorParam && queryOpts.offset === undefined && shownCount === queryOpts.limit) {
        queryWarnings.push(truncatedResultsWarning(queryOpts.limit));
      }

      const nearNoteId = parseQuery(url, "near[note_id]");
      if (nearNoteId) {
        const anchor = await resolveNote(store, nearNoteId, scopeVisible);
        if (!anchor || !noteVisible(anchor)) {
          return json({ error: "Anchor note not found", error_type: "not_found", note_id: nearNoteId }, 404);
        }
        const depth = Math.min(parseInt10(parseQuery(url, "near[depth]")) ?? 2, 5);
        const relationship = parseQuery(url, "near[relationship]") ?? undefined;
        const isTraversable = idVisibleFor(db, tagScope);
        const traversed = linkOps.traverseLinks(db, anchor.id, { max_depth: depth, relationship, isTraversable });
        const nearScope = new Set([anchor.id, ...traversed.map((t) => t.noteId)]);
        results = results.filter((n) => nearScope.has(n.id));
      }

      results = filterNotesByVisibility(db as never, results, tagScope.allowed, tagScope.raw, tagScope.skillsPin);

      const includeContent = parseBool(parseQuery(url, "include_content"), false);
      const contentRange = parseContentRangeQuery(url, includeContent);
      if (contentRange.error) return contentRange.error;
      const includeLinks = parseBool(parseQuery(url, "include_links"), false);
      const includeBrokenLinks = parseBool(parseQuery(url, "include_broken_links"), false);
      const includeAmbiguousLinks = parseBool(parseQuery(url, "include_ambiguous_links"), false);
      const includeAttachments = parseBool(parseQuery(url, "include_attachments"), false);
      const includeLinkCount = parseBool(parseQuery(url, "include_link_count"), false);
      const inclMeta = parseIncludeMetadata(url);
      let output: any[] = includeContent ? results.map((n) => ({ ...n })) : results.map(toNoteIndex);
      const expand = parseExpandParams(url, db, tagScope);
      if (expand && includeContent) {
        for (const n of output) expand.ctx.expanded.add(n.id);
        for (const n of output) {
          if (typeof n.content === "string") n.content = expandContent(n.content, expand.ctx, expand.depth);
        }
      }
      if (contentRange.range && includeContent) {
        for (const n of output) applyContentRange(n, contentRange.range);
      }
      if (inclMeta !== undefined && inclMeta !== true) {
        output = output.map((n: any) => filterMetadata(n, inclMeta));
      }
      if (includeLinkCount) {
        const counts = linkOps.getLinkCounts(db, output.map((n: any) => n.id), parseLinkCountDirection(url), idVisibleFor(db, tagScope));
        for (const n of output) n.linkCount = counts.get(n.id) ?? 0;
      }

      if (parseQuery(url, "format") === "graph") {
        const resultIds = new Set(results.map((n) => n.id));
        const nodes = output.map((n: any) => ({ id: n.id, path: n.path ?? null, tags: n.tags ?? [] }));
        const edges: { source: string; target: string; relationship: string }[] = [];
        if (includeLinks) {
          const linksByNote = linkOps.getLinksHydratedForNotes(db, results.map((n) => n.id));
          for (const n of results) {
            for (const link of linksByNote.get(n.id) ?? []) {
              if (link.sourceId === n.id && resultIds.has(link.targetId)) {
                edges.push({ source: link.sourceId, target: link.targetId, relationship: link.relationship });
              }
            }
          }
        }
        return jsonWithWarnings({ nodes, edges, ...(queryWarnings.length > 0 ? { warnings: queryWarnings } : {}) }, queryWarnings);
      }

      const withheldHeader = skillsAreHidden(db, tagScope) && queryAsksForSkills(db as never, queryOpts.tags);
      const maybeWithheld = (res: Response): Response => {
        if (!withheldHeader) return res;
        const h = new Headers(res.headers);
        h.set("X-Parachute-Skills-Withheld", "true");
        return new Response(res.body, { status: res.status, headers: h });
      };

      if (includeLinks || includeBrokenLinks || includeAmbiguousLinks || includeAttachments) {
        const linksByNote = includeLinks
          ? linkOps.getLinksHydratedForNotes(db, output.map((n: any) => n.id))
          : null;
        // Same batched-per-page shape as links (vault#555). No tag-scope
        // filtering needed — a broken-link `target` never resolved to a
        // note, so there's no neighbor identity to leak.
        const brokenLinksByNote = includeBrokenLinks
          ? getUnresolvedLinksForNotes(db, output.map((n: any) => n.id), idVisibleFor(db, tagScope))
          : null;
        // Same again for the ambiguity twin (vault#581), same non-leak logic.
        const ambiguousLinksByNote = includeAmbiguousLinks
          ? getAmbiguousLinksForNotes(db, output.map((n: any) => n.id), idVisibleFor(db, tagScope))
          : null;
        const enrichedOut: any[] = [];
        for (const n of output) {
          const enriched: any = { ...n };
          if (linksByNote) {
            enriched.links = filterHydratedLinksByVisibility(
              db as never,
              linksByNote.get(n.id) ?? [],
              tagScope.allowed,
              tagScope.raw,
              tagScope.skillsPin,
            );
          }
          if (brokenLinksByNote) enriched.broken_links = brokenLinksByNote.get(n.id) ?? [];
          if (ambiguousLinksByNote) enriched.ambiguous_links = ambiguousLinksByNote.get(n.id) ?? [];
          if (includeAttachments) enriched.attachments = await store.getAttachments(n.id);
          enrichedOut.push(enriched);
        }
        if (hasCursorParam) return maybeWithheld(cursorJson(enrichedOut, nextCursor, queryWarnings));
        return maybeWithheld(jsonWithWarnings(enrichedOut, queryWarnings));
      }

      if (hasCursorParam) return maybeWithheld(cursorJson(output, nextCursor, queryWarnings));
      return maybeWithheld(jsonWithWarnings(output, queryWarnings));
    }

    // POST /notes — create (single or batch)
    if (method === "POST") {
      const body = await req.json() as any;
      const items: any[] = body.notes ?? [body];

      if (items.length > MAX_BATCH_SIZE) {
        return json(
          {
            error_type: "batch_too_large",
            error: "BatchTooLarge",
            message: `max ${MAX_BATCH_SIZE} notes per request, got ${items.length}`,
            limit: MAX_BATCH_SIZE,
          },
          413,
        );
      }

      if (tagScope.allowed) {
        for (let i = 0; i < items.length; i++) {
          if (!tagsWithinScope(items[i]?.tags, tagScope.allowed, tagScope.raw)) {
            return tagScopeForbidden(tagScope.raw ?? []);
          }
        }
      }

      const created: Note[] = [];
      // Structured `links` are resolved in a second pass, after every note
      // in this batch has been created (vault#555) — resolving inline (the
      // old behavior) meant a link from item 0 to item 1's path silently
      // dropped, since item 1 didn't exist yet at the moment item 0's links
      // were processed. Mirrors the MCP create-note fix exactly (both
      // layers share `resolveOrQueueLink` from core/wikilinks.ts).
      const pendingLinks: { sourceId: string; links: { target: string; relationship: string }[] }[] = [];
      const linkWarningsByNote = new Map<string, QueryWarning[]>();
      const pushLinkWarning = (noteId: string, warning: QueryWarning): void => {
        const list = linkWarningsByNote.get(noteId) ?? [];
        list.push(warning);
        linkWarningsByNote.set(noteId, list);
      };
      // Content wikilinks whose note+content pair needs an `unresolved_link`/
      // `ambiguous_link` warning check (vault#570) — deferred to the same
      // second pass as `pendingLinks` for the same forward-ref-within-batch
      // reason (a content `[[wikilink]]` to a batch sibling created later
      // resolves via the pending-wikilink backfill by the time this runs).
      const contentWikilinkNotes: { noteId: string; content: string }[] = [];
      // `if_exists` bookkeeping (vault#555) — mirrors core/src/mcp.ts's
      // create-note tool exactly (same contract, independent REST-layer
      // reimplementation sharing the same core primitives). See that file's
      // doc comments for the full rationale.
      const existedMap = new Map<string, boolean>();
      const noMutateIds = new Set<string>();
      const recordExistedBranch = (resultNote: Note, noMutate: boolean): void => {
        existedMap.set(resultNote.id, true);
        if (noMutate) noMutateIds.add(resultNote.id);
        created.push(resultNote);
      };
      const applyExistingNote = async (
        item: any,
        existingNote: Note,
        mode: "ignore" | "update" | "replace",
      ): Promise<{ note: Note; noMutate: boolean }> => {
        // CRITICAL scope guard (vault#555 auth-review must-fix): `existingNote`
        // was resolved VAULT-WIDE by path (store.getNoteByPath) at BOTH call
        // sites below (proactive + race-backstop). The batch's incoming-tag
        // pre-validation guards only each item's OWN tags — NOT this resolved
        // note — so without this a token scoped to `public` could READ (ignore)
        // or OVERWRITE (update/replace) a note carrying only an out-of-scope
        // tag `secret` just by naming its path. When the note is outside the
        // caller's tag scope, treat it as a path conflict — the path is taken,
        // but invisible to this caller — throwing BEFORE any read/mutation so
        // we never expose content or write. `noteWithinTagScope` is a no-op for
        // unscoped tokens (tagScope.raw === null → always true). The throw
        // propagates to runBatch's PATH_CONFLICT catch → 409 path_conflict,
        // byte-identical to a genuine conflict (leaks nothing about WHY).
        if (!noteVisible(existingNote)) {
          throw new PathConflictError(existingNote.path ?? "");
        }
        if (mode === "ignore") {
          return { note: existingNote, noMutate: true };
        }
        const updates: { content?: string; metadata?: Record<string, unknown> } = {};
        if (mode === "update") {
          if (item.content !== undefined) updates.content = item.content;
          if (item.metadata !== undefined) {
            updates.metadata = mergeMetadata(
              existingNote.metadata as Record<string, unknown> | null | undefined,
              item.metadata,
            );
          }
        } else {
          // "replace" — PUT semantics: content/metadata become exactly this
          // payload (empty default when omitted), never merged.
          updates.content = item.content ?? "";
          updates.metadata = item.metadata ?? {};
        }

        const incomingTags: string[] = item.tags ?? [];
        const projectedTags = new Set<string>([...(existingNote.tags ?? []), ...incomingTags]);
        const projectedMetadata = updates.metadata ?? ((existingNote.metadata as Record<string, unknown>) ?? {});
        gateStrictWrite(store, writeCtx, { path: existingNote.path, tags: [...projectedTags], metadata: projectedMetadata, defaultTags: incomingTags, wasTags: existingNote.tags ?? [], wasPublished: (existingNote.metadata as Record<string, unknown> | undefined)?.published === true }, tagScope);

        // vault#555 fix 2 (W8 fix-2 bug class, generalist must-fix): gate the
        // core UPDATE on the tag/link mutation too, not just `updates` — a
        // tags-only/links-only "update" leaves `updates` empty, and skipping
        // store.updateNote would freeze `updated_at` even though store.tagNote
        // genuinely mutates the note (breaking cursor polling + updated_at
        // sync). Mirrors the update-note/PATCH hasTagMutation||hasLinkMutation
        // gate. "replace" always sets content+metadata, so it was unaffected.
        const hasLinkMutation = item.links !== undefined;
        let result: Note = existingNote;
        if (Object.keys(updates).length > 0 || incomingTags.length > 0 || hasLinkMutation) {
          result = await store.updateNote(existingNote.id, {
            ...updates,
            ...linkOptFor(db, tagScope),
            actor: writeCtx.actor,
            via: writeCtx.via,
            skillAuthority: callerSkillAuthority,
          });
        }

        // Content-wikilink warnings (vault#570) — this branch's content
        // update (if any) already ran `syncWikilinks` inside
        // `store.updateNote` above; queue for the shared second-pass
        // classification below.
        if (updates.content !== undefined) {
          contentWikilinkNotes.push({ noteId: result.id, content: updates.content });
        }

        if (incomingTags.length > 0) {
          await store.tagNote(result.id, incomingTags, { skillAuthority: callerSkillAuthority });
          // Redundant with the outer batch loop's applySchemaDefaults (this
          // note isn't in `noMutateIds` — only "ignore" hits are), but harmless
          // (idempotent) — kept so the update/replace branch is self-contained.
          await applySchemaDefaults(store, db, [result.id], incomingTags, callerSkillAuthority);
        }

        if (item.links) {
          pendingLinks.push({ sourceId: result.id, links: item.links as { target: string; relationship: string }[] });
        }

        return { note: (await store.getNote(result.id)) ?? result, noMutate: false };
      };

      const batched = items.length > 1;
      const runBatch = async (): Promise<void> => {
        for (const item of items) {
          const extension = item.extension !== undefined ? validateExtension(item.extension) : undefined;
          const effectiveExtension = extension ?? "md";
          const ifExists: string = item.if_exists ?? "error";
          const upsertMode = ifExists === "ignore" || ifExists === "update" || ifExists === "replace";

          // Proactive existence check (vault#555) — only possible with a
          // path. Handles the common, non-racing case cleanly: skips the
          // raw-item strict gate below (it would validate the wrong shape —
          // see `applyExistingNote`) and goes straight to the collision
          // branch. The catch below is the backstop for a true race.
          let existingNote: Note | null = null;
          if (upsertMode && item.path) {
            const normalized = normalizePath(item.path);
            existingNote = normalized ? await store.getNoteByPath(normalized, effectiveExtension) : null;
          }
          if (existingNote) {
            const { note: resultNote, noMutate } = await applyExistingNote(item, existingNote, ifExists as "ignore" | "update" | "replace");
            recordExistedBranch(resultNote, noMutate);
            continue;
          }

          gateStrictWrite(store, writeCtx, { path: item.path, tags: item.tags, metadata: item.metadata, defaultTags: item.tags }, tagScope);
          let note: Note;
          try {
            note = await store.createNote(item.content ?? "", {
              ...linkOptFor(db, tagScope),
              id: item.id,
              path: item.path,
              tags: item.tags,
              metadata: item.metadata,
              created_at: item.createdAt ?? item.created_at,
              ...(extension !== undefined ? { extension } : {}),
              // Write-attribution (vault#298) — REST batch create.
              actor: writeCtx.actor,
              via: writeCtx.via,
              skillAuthority: callerSkillAuthority,
            });
          } catch (err: any) {
            // Race backstop (vault#555): a concurrent writer's INSERT
            // committed between our proactive check and this one.
            // Re-resolve the now-existing row and fall through to the SAME
            // branch a proactive hit would have taken.
            if (upsertMode && err?.code === "PATH_CONFLICT") {
              const winner = await store.getNoteByPath(err.path, effectiveExtension);
              if (winner) {
                const { note: resultNote, noMutate } = await applyExistingNote(item, winner, ifExists as "ignore" | "update" | "replace");
                recordExistedBranch(resultNote, noMutate);
                continue;
              }
            }
            throw err;
          }

          if (upsertMode) existedMap.set(note.id, false);

          if (item.links) {
            pendingLinks.push({ sourceId: note.id, links: item.links as { target: string; relationship: string }[] });
          }

          // Content-wikilink warnings (vault#570) — `store.createNote` above
          // already ran `syncWikilinks` (gated on `content` truthy, same
          // condition here); queue for the shared second-pass classification.
          if (item.content) {
            contentWikilinkNotes.push({ noteId: note.id, content: item.content });
          }

          created.push((await store.getNote(note.id)) ?? note);
        }
        // --- Resolve structured links (vault#555) ---
        // Same semantics as [[wikilinks]]: ID or path/title match, tried now
        // that every sibling note in this batch exists. A target that still
        // doesn't resolve is queued for lazy resolution (backfills
        // automatically when a matching note is created later) and surfaces
        // an `unresolved_link` warning naming the target. A target that
        // matched ≥2 notes (vault#570) is neither linked nor queued —
        // surfaces a distinct `ambiguous_link` warning instead. Never silent.
        for (const { sourceId, links } of pendingLinks) {
          for (const link of links) {
            const outcome = resolveOrQueueLink(db, sourceId, link.target, link.relationship, idVisibleFor(db, tagScope));
            if (outcome.status === "resolved") {
              await store.createLink(sourceId, outcome.note_id, link.relationship);
            } else if (outcome.status === "ambiguous") {
              pushLinkWarning(sourceId, ambiguousLinkWarning(link.target, link.relationship, outcome.candidates.length));
            } else {
              pushLinkWarning(sourceId, unresolvedLinkWarning(link.target, link.relationship));
            }
          }
        }

        // --- Content-wikilink warnings (vault#570) ---
        // Same forward-ref-aware timing as the structured-links pass above.
        for (const { noteId, content } of contentWikilinkNotes) {
          for (const warning of getContentWikilinkWarnings(db, noteId, content, idVisibleFor(db, tagScope))) {
            pushLinkWarning(noteId, warning);
          }
        }
      };
      const rawIfSkillsRev = body.if_skills_rev ?? url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawIfSkillsRev !== undefined && !isValidIfSkillsRev(rawIfSkillsRev)) return invalidIfSkillsRevResponse();
      const ifSkillsRev = rawIfSkillsRev as string | undefined;
      const hideSkills = skillsAreHidden(db, tagScope);
      if (ifSkillsRev !== undefined && hideSkills) {
        return skillsChangedResponse(new SkillsConflictError(ifSkillsRev));
      }
      const skillTypesBeforeCreate = skillTypeNames(db);
      const overwritesSkill = (it: any): boolean => {
        if ((it?.if_exists !== "update" && it?.if_exists !== "replace") || typeof it?.path !== "string") return false;
        const normalized = normalizePath(it.path);
        const existing = normalized ? getNoteByPath(db, normalized, (it.extension as string | undefined) ?? "md") : null;
        return existing !== null && isSkillTags(existing.tags, skillTypesBeforeCreate);
      };
      const mayTouchSkillCreate =
        ifSkillsRev !== undefined || items.some((it: any) => isSkillTags(it?.tags, skillTypesBeforeCreate) || overwritesSkill(it));
      let skillsRevBeforeCreate: string | null = null;
      let skillsRevAfterCreate: string | null = null;
      const mutatedIds = new Set<string>();
      const runCreateAll = async () => {
        if (ifSkillsRev !== undefined) {
          const cur = computeSkillsRev(db);
          skillsRevBeforeCreate = cur;
          if (cur !== ifSkillsRev) throw new SkillsConflictError(ifSkillsRev, cur);
        } else if (mayTouchSkillCreate && !hideSkills) {
          skillsRevBeforeCreate = computeSkillsRev(db);
        }
        await runBatch();
        for (const note of created) {
          // "ignore" hits (vault#555) promise ZERO mutation, including
          // schema-default backfill of a since-added default the existing
          // note predates — skip them entirely.
          if (noMutateIds.has(note.id)) continue;
          if (note.tags?.length) {
            for (const id of await applySchemaDefaults(store, db, [note.id], note.tags, callerSkillAuthority)) mutatedIds.add(id);
          }
        }
        if (ifSkillsRev !== undefined || (mayTouchSkillCreate && !hideSkills)) {
          skillsRevAfterCreate = computeSkillsRev(db);
        }
      };
      try {
        await (mayTouchSkillCreate ? withSerializedAsyncTxn(db, runCreateAll) : batched ? transactionAsync(db, runCreateAll) : runCreateAll());
      } catch (e: any) {
        if (e && e.code === "SKILLS_CHANGED") return skillsChangedResponse(e);
        // T-476: a write key making a skill (core skills.ts): the same 403 as an update's, as the box's batch answers.
        if (e && e.code === "SKILL_NEEDS_ADMIN") {
          return json({ error: "Forbidden", error_type: "skill_needs_admin", message: e.message, hint: e.hint }, 403);
        }
        if (e && e.code === "PATH_CONFLICT") {
          return json({ error_type: "path_conflict", error: "path_conflict", path: e.path, message: e.message, hint: HINT_PATH_CONFLICT_ON_CREATE }, 409);
        }
        if (e && e.code === "SCHEMA_VALIDATION") {
          return json({ error_type: "schema_validation", error: "schema_validation", violations: e.violations ?? [], message: e.message, hint: HINT_SCHEMA_VALIDATION }, 422);
        }
        if (e && e.code === "INVALID_EXTENSION") {
          return json({ error_type: "invalid_extension", error: "invalid_extension", extension: e.extension, reason: e.reason, message: e.message }, 400);
        }
        throw e;
      }

      const refreshed =
        mutatedIds.size === 0
          ? created
          : (() => {
              const byId = new Map(getNotes(db, [...mutatedIds]).map((n) => [n.id, n]));
              return created.map((n) => byId.get(n.id) ?? n);
            })();

      const final = refreshed.map((n) => {
        let out: any = attachValidationStatus(store, db, n);
        const warnings = linkWarningsByNote.get(n.id) ?? [];
        if (warnings.length > 0) out = { ...out, warnings };
        const existed = existedMap.get(n.id);
        if (existed !== undefined) out = { ...out, existed };
        return out;
      });
      const includeSkillsRevAfter =
        !hideSkills &&
        skillsRevAfterCreate !== null &&
        (ifSkillsRev !== undefined ||
          skillsRevAfterCreate !== skillsRevBeforeCreate ||
          refreshed.some((n) => isSkillTags(n.tags, skillTypeNames(db))));
      const skillsHeaders = includeSkillsRevAfter ? { "X-Parachute-Skills-Rev-After": skillsRevAfterCreate! } : undefined;
      // Batch summary (vault#555) — compact shape instead of N full note
      // objects. Batch-only (a `notes` array); `summary` is ignored on a
      // single-note POST. Mirrors the MCP create-note tool exactly.
      if (body.notes && body.summary === true) {
        return Response.json(
          {
            created: final.filter((n: any) => n.existed !== true).length,
            ids: final.map((n: any) => n.id),
            // Reserved for future partial-batch-failure reporting — a batch
            // create is all-or-nothing today, so this is always empty.
            failed: [] as unknown[],
            ...(includeSkillsRevAfter ? { skills_rev_after: skillsRevAfterCreate } : {}),
          },
          { status: 201, headers: skillsHeaders },
        );
      }

      const payload = body.notes
        ? final
        : includeSkillsRevAfter && final[0]
          ? { ...final[0], skills_rev_after: skillsRevAfterCreate }
          : final[0];
      return Response.json(payload, { status: 201, headers: skillsHeaders });
    }

    return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
  }

  // ---- Note-level routes (/notes/:idOrPath[/attachments]) ----
  const idMatch = subpath.match(/^\/([^/]+)(\/.*)?$/);
  if (!idMatch) return json({ error: "Not found", error_type: "not_found" }, 404);

  const idOrPath = decodeURIComponent(idMatch[1]!);
  const sub = idMatch[2] ?? "";

  // Attachments sub-routes
  if (sub === "/attachments") {
    if (method === "POST") {
      const note = await resolveNote(store, idOrPath, scopeVisible);
      if (!note || !noteVisible(note)) return json({ error: "Not found", error_type: "not_found" }, 404);
      const body = await req.json() as { path: string; mimeType: string; transcribe?: boolean; segment_index?: unknown; if_skills_rev?: unknown };
      if (!body.path || !body.mimeType) {
        return json(
          { error: "path and mimeType are required", error_type: "missing_required_field", hint: "pass both `path` and `mimeType`" },
          400,
        );
      }
      // Voice transcription (cloud#56, T-701 W1): on `transcribe:true`:
      //   - When a transcription engine is configured (`transcriptionAvailable`
      //     reports ok), stamp the attachment `pending`, mark the owning note as
      //     a transcribe stub, and arm the DO alarm to drain off the request path
      //     (enforcing plan entitlement + monthly minutes cap).
      //   - When NO transcription engine is bound on this Worker (e.g. personal
      //     deploy with `VOICE=off`), mark the attachment cleanly `failed`
      //     (`missing_provider`) and replace the note's pending marker at once
      //     so it never sticks pending or burns alarm retries.
      // Without the flag it's a plain data attachment (Daily / non-voice callers).
      //
      // Per-segment slots (voice W2): an optional `segment_index` (integer ≥ 0)
      // lets one recording split across several attachments on ONE note, each
      // resolving into its own `(part N)` marker (N = segment_index + 1). Stored
      // on the attachment metadata so the pipeline reads it at completion time;
      // a malformed value is ignored (falls back to the bare, un-segmented
      // markers). Only meaningful alongside `transcribe:true`.
      const optIn = body.transcribe === true;
      const segIdx = body.segment_index;
      const validSegIdx = typeof segIdx === "number" && Number.isInteger(segIdx) && segIdx >= 0 ? segIdx : undefined;
      const providerAvail: ProviderAvailability =
        optIn && deps.transcriptionAvailable ? await deps.transcriptionAvailable() : { ok: true };
      const missingEngineReason =
        optIn && !providerAvail.ok ? (providerAvail.reason ?? "transcription provider unavailable") : null;
      const missingEngine = missingEngineReason !== null;
      const attMeta = optIn
        ? missingEngineReason !== null
          ? {
              transcribe_status: "failed" as const,
              transcribe_requested_at: new Date().toISOString(),
              transcribe_origin: "legacy" as const,
              transcribe_error: missingEngineReason,
              transcribe_error_code: "missing_provider" as const,
              ...(validSegIdx !== undefined ? { segment_index: validSegIdx } : {}),
            }
          : {
              transcribe_status: "pending" as const,
              transcribe_requested_at: new Date().toISOString(),
              transcribe_origin: "legacy" as const,
              ...(callerSkillAuthority === "caller-may" ? { transcribe_skill_authority: "caller-may" as const } : {}),
              ...(validSegIdx !== undefined ? { segment_index: validSegIdx } : {}),
            }
        : undefined;
      const rawAttIfSkillsRev = body.if_skills_rev ?? url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawAttIfSkillsRev !== undefined && !isValidIfSkillsRev(rawAttIfSkillsRev)) return invalidIfSkillsRevResponse();
      const attIfSkillsRev = rawAttIfSkillsRev as string | undefined;
      const attHideSkills = skillsAreHidden(db, tagScope);
      if (attIfSkillsRev !== undefined && attHideSkills) return skillsChangedResponse(new SkillsConflictError(attIfSkillsRev));
      const noteIsSkill = isSkillTags(note.tags, skillTypeNames(db));
      const { result: attachment, skills_rev_after: attRevAfter } = await withSkillsPrecondition(db, attIfSkillsRev, noteIsSkill, async () => {
        const att = await store.addAttachment(note.id, body.path, body.mimeType, attMeta, { skillAuthority: callerSkillAuthority });
        // T-641: a skill's body never takes a transcript (the alarm skips it; the transcript stays on the attachment),
        // so never stamp `transcribe_stub` or write a failure marker on a skill record.
        if (optIn && !noteIsSkill) {
          if (missingEngine) {
            const part = validSegIdx !== undefined ? validSegIdx + 1 : undefined;
            const nextContent = bodyWithFailureMarker(note.content, unavailableMarker(part), part);
            if (nextContent !== note.content) {
              await store.updateNote(note.id, {
                content: nextContent,
                skipUpdatedAt: true,
                skillAuthority: callerSkillAuthority,
              });
            }
          } else {
            const noteMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};
            if (noteMeta.transcribe_stub !== true) {
              await store.updateNote(note.id, {
                metadata: { ...noteMeta, transcribe_stub: true },
                skipUpdatedAt: true,
                skillAuthority: callerSkillAuthority,
              });
            }
          }
        }
        return att;
      });
      if (optIn && !missingEngine) await deps.scheduleTranscription();
      else if (missingEngine && deps.onTranscriptionUnavailable) await deps.onTranscriptionUnavailable(attachment);
      const includeAttRev = !attHideSkills && attRevAfter !== undefined;
      return Response.json(
        includeAttRev ? { ...attachment, skills_rev_after: attRevAfter } : attachment,
        { status: 201, headers: includeAttRev ? { "X-Parachute-Skills-Rev-After": attRevAfter! } : undefined },
      );
    }
    if (method === "GET") {
      const note = await resolveNote(store, idOrPath, scopeVisible);
      if (!note || !noteVisible(note)) return json({ error: "Not found", error_type: "not_found" }, 404);
      return json(await store.getAttachments(note.id));
    }
    return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
  }

  // Retry transcription — POST /notes/:idOrPath/retry-transcription (voice W2,
  // door parity with self-host's own route). Write-scoped (the DO's verb gate
  // already 403s a read token before this handler runs). Re-runs transcription
  // for the note's FAILED audio attachments; a non-retriable failure class
  // (audio_too_large/…) stays terminal.
  if (sub === "/retry-transcription") {
    if (method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const note = await resolveNote(store, idOrPath, scopeVisible);
    if (!note || !noteVisible(note)) return json({ error: "Not found", error_type: "not_found" }, 404);
    return handleRetryTranscription(store, note, deps, callerSkillAuthority);
  }

  const attMatch = sub.match(/^\/attachments\/([^/]+)$/);
  if (attMatch) {
    const attId = decodeURIComponent(attMatch[1]!);
    if (method === "DELETE") {
      const note = await resolveNote(store, idOrPath, scopeVisible);
      if (!note || !noteVisible(note)) return json({ error: "Not found", error_type: "not_found" }, 404);
      const rawDelAttIfSkillsRev = url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawDelAttIfSkillsRev !== undefined && !isValidIfSkillsRev(rawDelAttIfSkillsRev)) return invalidIfSkillsRevResponse();
      const delAttIfSkillsRev = rawDelAttIfSkillsRev as string | undefined;
      const delAttHideSkills = skillsAreHidden(db, tagScope);
      if (delAttIfSkillsRev !== undefined && delAttHideSkills) return skillsChangedResponse(new SkillsConflictError(delAttIfSkillsRev));
      const delAttIsSkill = isSkillTags(note.tags, skillTypeNames(db));
      const { result, skills_rev_after: delAttRevAfter } = await withSkillsPrecondition(db, delAttIfSkillsRev, delAttIsSkill, async () =>
        store.deleteAttachment(note.id, attId, { skillAuthority: callerSkillAuthority }),
      );
      if (!result.deleted) return json({ error: "Not found", error_type: "not_found" }, 404);
      // The file is the store's to release (DoSqliteStore.deleteAttachment → the DO's release path, T-700 F2).
      const headers = !delAttHideSkills && delAttRevAfter !== undefined ? { "X-Parachute-Skills-Rev-After": delAttRevAfter } : undefined;
      return new Response(null, { status: 204, headers });
    }
    return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
  }

  const verMatch = sub.match(/^\/versions\/([^/]+)$/);
  const importMatch = sub.match(/^\/imports\/([^/]+)$/);
  if (sub === "/versions" || verMatch || importMatch || sub === "/restore") {
    // Erasing a live note's history takes only an exact id or path (T-412); reading and restoring keep the usual lookup.
    let note: Note | null;
    if (sub === "/versions" && method === "DELETE") {
      const found = resolveForErase(store, idOrPath);
      if (found instanceof Response) return found;
      note = found.note;
    } else {
      note = await resolveNote(store, idOrPath, scopeVisible);
    }
    if (note && !noteVisible(note)) return json({ error: "Not found", error_type: "not_found" }, 404);
    // Fail closed for a deleted note under a skills pin: with no live tags, nothing shows it wasn't a skill.
    if (!note && (tagScope.raw !== null || Boolean(tagScope.skillsPin) || !isNoteIdShape(idOrPath) ||
      !(await store.listNoteVersions(idOrPath, { limit: 1 })).length)) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    const id = note?.id ?? idOrPath;
    if (tagScope.noHistory) {
      if (sub === "/versions" && method === "GET") return json({ versions: [], total: 0 });
      if (method === "GET" || (sub === "/restore" && method === "POST")) return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    if (sub === "/versions") {
      if (method === "GET") {
        const parsedLimit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
        const limit = Number.isNaN(parsedLimit) ? 50 : Math.min(200, Math.max(0, parsedLimit));
        const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
        const versions = await store.listNoteVersions(id, { limit, offset });
        return json({ versions: versions.map(row => projectHistoryProvenance(projectHistoryRow(row), tagScope.allowed !== null)), total: await store.countNoteVersions(id) });
      }
      if (method === "DELETE") {
        const result = await store.eraseNoteHistory(id, { skillAuthority: callerSkillAuthority });
        return json({ erased: true, id, versions_deleted: result.versionsDeleted, blobs_deleted: result.blobsDeleted });
      }
    } else if (importMatch && method === "GET") {
      const index = Number(importMatch[1]);
      if (!/^\d+$/.test(importMatch[1]!) || !Number.isSafeInteger(index) || index < 0) return json({ error: "Invalid import_ix", error_type: "invalid_request" }, 400);
      const version = getImportedVersion(db, id, index);
      return version ? json(projectHistoryProvenance(projectHistoryRow(version), tagScope.allowed !== null)) : json({ error: "Not found", error_type: "not_found", origin: "git-import", import_ix: index }, 404);
    } else if (verMatch && method === "GET") {
      const ix = Number(verMatch[1]);
      if (!/^\d+$/.test(verMatch[1]!) || !Number.isInteger(ix) || ix < 0) return json({ error: "Invalid version_ix", error_type: "invalid_request" }, 400);
      const version = await store.getNoteVersion(id, ix);
      return version ? json(projectHistoryProvenance(version, tagScope.allowed !== null)) : json({ error: "Not found", error_type: "not_found" }, 404);
    } else if (sub === "/restore" && method === "POST") {
      const body = await historyBody(req);
      if (body instanceof Response) return body;
      if (body.if_updated_at !== undefined && !isValidIfUpdatedAt(body.if_updated_at)) return invalidIfUpdatedAtResponse();
      const rawRestoreIfSkillsRev = body.if_skills_rev ?? url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawRestoreIfSkillsRev !== undefined && !isValidIfSkillsRev(rawRestoreIfSkillsRev)) return invalidIfSkillsRevResponse();
      const restoreIfSkillsRev = rawRestoreIfSkillsRev as string | undefined;
      const restoreHideSkills = skillsAreHidden(db, tagScope);
      if (restoreIfSkillsRev !== undefined && restoreHideSkills) return skillsChangedResponse(new SkillsConflictError(restoreIfSkillsRev));
      let selector: ReturnType<typeof parseHistorySelector>;
      try { selector = parseHistorySelector(body); }
      catch { return json({ error: "Invalid history selector", error_type: "invalid_request" }, 400); }
      if (!selector) return json({ error: "History selector is required", error_type: "missing_required_field" }, 400);
      const storageIndex = "import_ix" in selector ? importStorageIndex(selector.import_ix) : selector.version_ix;
      try {
        const version = "import_ix" in selector ? getImportedVersion(db, id, selector.import_ix) : await store.getNoteVersion(id, storageIndex);
        if (!version) return json({ error: "Not found", error_type: "not_found", ...("import_ix" in selector ? selector : {}) }, 404);
        gateStrictWrite(store, writeCtx, { path: note ? note.path : latestTombstone(db, id)?.path, tags: note?.tags ?? [], metadata: version.metadata, ...(note ? { wasTags: note.tags ?? [] } : {}), wasPublished: (note?.metadata as Record<string, unknown> | undefined)?.published === true }, tagScope);
        const restoreWasSkill = note ? isSkillTags(note.tags, skillTypeNames(db)) : false;
        const { result: restored, skills_rev_after: restoreRevAfter } = await withSkillsPrecondition(db, restoreIfSkillsRev, restoreWasSkill, async () =>
          store.restoreNoteVersion(id, storageIndex, {
            actor: writeCtx.actor, via: writeCtx.via,
            ...(body.if_updated_at !== undefined ? { if_updated_at: body.if_updated_at as string } : {}),
            skillAuthority: callerSkillAuthority,
          }),
        );
        const includeRestoreRev = !restoreHideSkills && restoreRevAfter !== undefined;
        return Response.json(
          {
            ...attachValidationStatus(store, db, restored),
            restored_from: "import_ix" in selector ? selector : selector.version_ix,
            recreated: !note,
            ...(includeRestoreRev ? { skills_rev_after: restoreRevAfter } : {}),
          },
          { status: 200, headers: includeRestoreRev ? { "X-Parachute-Skills-Rev-After": restoreRevAfter! } : undefined },
        );
      } catch (e: any) {
        if ("import_ix" in selector && e?.code === "HISTORY_UNRECOVERABLE" && e.origin !== "git-import") throw new ImportedHistoryUnrecoverableError(id, selector.import_ix, e.reason);
        throw e;
      }
    }
    return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
  }

  if (sub !== "") return json({ error: "Not found", error_type: "not_found" }, 404);

  // GET /notes/:idOrPath — single note
  if (method === "GET") {
    const note = await resolveNote(store, idOrPath, scopeVisible);
    if (!note || !noteVisible(note)) return json({ error: "Not found", error_type: "not_found" }, 404);
    const includeContent = parseBool(parseQuery(url, "include_content"), true);
    const contentRange = parseContentRangeQuery(url, includeContent);
    if (contentRange.error) return contentRange.error;
    // T-476: `?lines=120-160` reads those lines numbered; `?find=text` (with `&context=1`) the lines holding it. The
    // box's twin is parachute-core src/routes.ts; the logic is the engine's (core/src/line-edit.ts).
    const findQ = parseQuery(url, "find");
    let lineRange: LineRange | null;
    try {
      lineRange = parseLineRange(parseQuery(url, "lines") ?? undefined);
    } catch (e: any) {
      return json({ error: "bad_request", error_type: e.error_type, field: e.field, message: e.message, hint: e.hint }, 400);
    }
    if ((lineRange || findQ !== null) && (contentRange.range || !includeContent || parseBool(parseQuery(url, "expand_links"), false))) {
      // expand_links too: its line numbers would be the expanded text's, not the note's, and an edit by them would
      // land on the wrong lines.
      const field = lineRange ? "lines" : "find";
      return json({ error: "bad_request", error_type: "invalid_query", field, message: `\`${field}\` reads the note's own text: it can't be combined with content_offset/content_length, include_content=false or expand_links.`, hint: `pass \`${field}\` alone` }, 400);
    }
    let result: any = includeContent ? { ...note } : toNoteIndex(note);
    const expand = parseExpandParams(url, db, tagScope);
    if (expand && includeContent && typeof result.content === "string") {
      expand.ctx.expanded.add(note.id);
      result.content = expandContent(result.content, expand.ctx, expand.depth);
    }
    if (contentRange.range && includeContent) applyContentRange(result, contentRange.range);
    if ((lineRange || findQ !== null) && typeof result.content === "string") {
      const text = result.content as string;
      delete result.content;
      result.body_rev = bodyRevision(text);
      try {
        if (findQ !== null) result.found = findInLines(text, findQ, parseQuery(url, "context") ?? undefined, lineRange);
        else result.lines = readLines(text, lineRange!);
      } catch (e: any) {
        return json({ error: "bad_request", error_type: e.error_type, field: e.field, message: e.message, hint: e.hint }, 400);
      }
    }
    result = filterMetadata(result, parseIncludeMetadata(url));
    if (parseBool(parseQuery(url, "include_links"), false)) {
      result.links = filterHydratedLinksByVisibility(
        db as never,
        linkOps.getLinksHydrated(db, note.id),
        tagScope.allowed,
        tagScope.raw,
        tagScope.skillsPin,
      );
    }
    if (parseBool(parseQuery(url, "include_attachments"), false)) {
      result.attachments = await store.getAttachments(note.id);
    }
    if (parseBool(parseQuery(url, "include_link_count"), false)) {
      result.linkCount = linkOps.getLinkCounts(db, [note.id], parseLinkCountDirection(url), idVisibleFor(db, tagScope)).get(note.id) ?? 0;
    }
    return json(result);
  }

  // PATCH /notes/:idOrPath — update
  if (method === "PATCH") {
    try {
      const body = await req.json() as any;
      if (body?.if_updated_at !== undefined && !isValidIfUpdatedAt(body.if_updated_at)) return invalidIfUpdatedAtResponse();
      if (body?.if_body_rev !== undefined && !isValidIfBodyRev(body.if_body_rev)) return invalidIfBodyRevResponse();
      const rawPatchIfSkillsRev = body?.if_skills_rev ?? url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawPatchIfSkillsRev !== undefined && !isValidIfSkillsRev(rawPatchIfSkillsRev)) return invalidIfSkillsRevResponse();
      const patchIfSkillsRev = rawPatchIfSkillsRev as string | undefined;
      const patchHideSkills = skillsAreHidden(db, tagScope);
      if (patchIfSkillsRev !== undefined && patchHideSkills) {
        return skillsChangedResponse(new SkillsConflictError(patchIfSkillsRev));
      }
      const note = await resolveNote(store, idOrPath, scopeVisible);
      if (!note) {
        if (body.if_missing === "create") {
          const idOrPathStr = idOrPath;
          const tagsArr = Array.isArray(body.tags)
            ? body.tags as string[]
            : Array.isArray(body.tags?.add) ? body.tags.add as string[] : [];
          if (tagScope.allowed && !tagsWithinScope(tagsArr, tagScope.allowed, tagScope.raw)) {
            return tagScopeForbidden(tagScope.raw ?? []);
          }
          const idLooksLikePath = idOrPathStr.includes("/") || !/^[A-Za-z0-9_-]+$/.test(idOrPathStr);
          const explicitPath = typeof body.path === "string" ? body.path as string : undefined;
          const createExt = body.extension !== undefined ? validateExtension(body.extension) : undefined;
          const createOpts: Parameters<Store["createNote"]>[1] = {
            ...(idLooksLikePath ? { path: explicitPath ?? idOrPathStr } : { id: idOrPathStr, ...(explicitPath !== undefined ? { path: explicitPath } : {}) }),
            ...(tagsArr.length > 0 ? { tags: tagsArr } : {}),
            ...(body.metadata !== undefined ? { metadata: body.metadata as Record<string, unknown> } : {}),
            ...(body.created_at !== undefined ? { created_at: body.created_at as string } : {}),
            ...(body.createdAt !== undefined ? { created_at: body.createdAt as string } : {}),
            ...(createExt !== undefined ? { extension: createExt } : {}),
            actor: writeCtx.actor,
            via: writeCtx.via,
            skillAuthority: callerSkillAuthority,
          };
          const content = (body.content as string | undefined) ?? "";
          gateStrictWrite(store, writeCtx, {
            path: createOpts.path ?? undefined,
            tags: createOpts.tags,
            metadata: createOpts.metadata,
            defaultTags: createOpts.tags,
          }, tagScope);
          const createTouchesSkill = isSkillTags(tagsArr, skillTypeNames(db));
          const createWarnings: QueryWarning[] = [];
          const { result: createdNote, skills_rev_after: createRevAfter } = await withSkillsPrecondition(
            db,
            patchIfSkillsRev,
            createTouchesSkill,
            async () => {
              const cn = await store.createNote(content, { ...createOpts, ...linkOptFor(db, tagScope) });
              if (tagsArr.length > 0) await applySchemaDefaults(store, db, [cn.id], tagsArr, callerSkillAuthority);
              const linksAdd = (body.links as any)?.add as { target: string; relationship: string; metadata?: Record<string, unknown> }[] | undefined;
              // `unresolved_link` / `ambiguous_link` warnings (vault#555, vault#570)
              // — a target that doesn't resolve is queued for lazy resolution
              // (backfills automatically when a matching note is created later),
              // and a target matching ≥2 notes is neither linked nor queued.
              // Never silently dropped.
              if (linksAdd) {
                for (const link of linksAdd) {
                  const outcome = resolveOrQueueLink(db, cn.id, link.target, link.relationship, idVisibleFor(db, tagScope));
                  if (outcome.status === "resolved") {
                    await store.createLink(cn.id, outcome.note_id, link.relationship, link.metadata);
                  } else if (outcome.status === "ambiguous") {
                    createWarnings.push(ambiguousLinkWarning(link.target, link.relationship, outcome.candidates.length));
                  } else {
                    createWarnings.push(unresolvedLinkWarning(link.target, link.relationship));
                  }
                }
              }
              return cn;
            },
          );
          // Content-wikilink warnings (vault#570) — `store.createNote` above
          // already ran `syncWikilinks`; this is the single-note (non-batch)
          // create path, so there's no batch-sibling forward-ref to wait for
          // — compute right away against the committed content.
          if (content) {
            createWarnings.push(...getContentWikilinkWarnings(db, createdNote.id, content, idVisibleFor(db, tagScope)));
          }
          const finalNote = await store.getNote(createdNote.id);
          if (!finalNote) return json({ error: "Note disappeared", error_type: "internal_error" }, 500);
          const validated = attachValidationStatus(store, db, finalNote);
          if (createWarnings.length > 0) (validated as any).warnings = createWarnings;
          const includeCreateRev = !patchHideSkills && createRevAfter !== undefined;
          const createHeaders = includeCreateRev ? { "X-Parachute-Skills-Rev-After": createRevAfter! } : undefined;
          const includeContentResp = body.include_content !== false;
          if (includeContentResp) {
            return Response.json(
              { ...validated, created: true, ...(includeCreateRev ? { skills_rev_after: createRevAfter } : {}) },
              { status: 200, headers: createHeaders },
            );
          }
          const lean: any = toNoteIndex(validated);
          const vs = (validated as any).validation_status;
          if (vs !== undefined) lean.validation_status = vs;
          if (createWarnings.length > 0) lean.warnings = createWarnings;
          lean.created = true;
          if (includeCreateRev) lean.skills_rev_after = createRevAfter;
          return Response.json(lean, { status: 200, headers: createHeaders });
        }
        throw new NotFoundError(`Note not found: "${idOrPath}"`);
      }
      if (!noteVisible(note)) {
        throw new NotFoundError(`Note not found: "${idOrPath}"`);
      }
      if (tagScope.allowed) {
        // The box's rule (routes.ts): the record must keep a tag in scope, and every tag this write attaches or
        // detaches must be in scope. A hidden tag the record already carries is neither checked nor touched, so an
        // edit can't tell whether one is there, nor strip it (T-476 review).
        const { projected, added, removed } = projectTagUpdate(note.tags, body.tags?.add, body.tags?.remove);
        if (!tagsWithinScope(projected, tagScope.allowed, tagScope.raw, added, removed)) {
          return tagScopeForbidden(tagScope.raw ?? []);
        }
      }

      const hasContent = body.content !== undefined;
      const hasAppendPrepend = body.append !== undefined || body.prepend !== undefined;
      const hasContentEdit = body.content_edit !== undefined;
      const contentModes = (hasContent ? 1 : 0) + (hasAppendPrepend ? 1 : 0) + (hasContentEdit ? 1 : 0);
      if (contentModes > 1) {
        return json(
          {
            error: "mutually_exclusive",
            error_type: "mutually_exclusive",
            message: "`content`, `append`/`prepend`, and `content_edit` are mutually exclusive — pick one mode of content update.",
          },
          400,
        );
      }

      const isAppendOnly = hasAppendPrepend
        && !hasContent && !hasContentEdit
        && body.path === undefined && body.metadata === undefined
        && body.created_at === undefined && body.createdAt === undefined
        && body.tags === undefined && body.links === undefined;
      // An edit by line number (T-476, core #200) needs the read's own `if_body_rev`: neither `force` nor
      // `if_updated_at` alone (which skipUpdatedAt machine writes leave untouched) can stand in for a line number.
      // Checked before the general rule, which would offer `force` and then see it refused.
      if (hasContentEdit && isLineEdit(body.content_edit) && usesLineNumbers(body.content_edit) && body.if_body_rev === undefined) {
        return json(
          {
            error: "precondition_required",
            error_type: "precondition_required",
            field: "if_body_rev",
            message: "content_edit: an edit by line number needs `if_body_rev` (the `body_rev` that came with the lines you read), so a body change — even one that didn't move `updatedAt` — never lands your edit on moved lines. `force` and `if_updated_at` alone don't cover it.",
            hint: "read lines and pass body_rev as if_body_rev, or edit by old_text/new_text",
          },
          428,
        );
      }
      const isTransitionOnly = body.state_transition !== undefined
        && !hasContent && !hasAppendPrepend && !hasContentEdit
        && body.path === undefined && body.metadata === undefined
        && body.created_at === undefined && body.createdAt === undefined
        && body.tags === undefined && body.links === undefined;
      const isBodyOnlyWithRev = body.if_body_rev !== undefined
        && (hasContent || hasContentEdit || hasAppendPrepend)
        && body.path === undefined && body.extension === undefined
        && body.metadata === undefined
        && body.created_at === undefined && body.createdAt === undefined
        && body.tags === undefined && body.links === undefined
        && body.state_transition === undefined;
      if (!isAppendOnly && !isTransitionOnly && !isBodyOnlyWithRev && body.if_updated_at === undefined && body.force !== true) {
        return json(
          {
            error_type: "precondition_required",
            error: "precondition_required",
            message: "update requires `if_updated_at` (the note's `updatedAt` as you read it) or `force: true`.",
            note_id: note.id,
            path: note.path ?? null,
            hint: HINT_PRECONDITION,
          },
          428,
        );
      }
      if (body.if_body_rev !== undefined) {
        const currentRev = bodyRevision(note.content);
        if (currentRev !== body.if_body_rev) {
          throw new BodyConflictError(note.id, note.path ?? null, currentRev, body.if_body_rev as string);
        }
      }

      let contentOverride = body.content as string | undefined;
      // The lines an edit, append or prepend left, for the reply's `changed` (T-476, core line-edit.ts).
      let changedLines: ChangedBlock[] | undefined;
      let editCount: { replaced: number; changed_more?: true; lines_shifted?: number } | undefined;
      if (hasContentEdit && isLineEdit(body.content_edit)) {
        // A list of edits, a line range or replace_all: all or none.
        try {
          const { content: editedContent, changed, total_lines: _n, ...counts } = applyEdits(note.content, body.content_edit);
          contentOverride = editedContent;
          changedLines = changed;
          editCount = counts;
        } catch (e: any) {
          if (typeof e?.error_type !== "string") throw e;
          const status = e.error_type === "invalid_content_edit" ? 400 : e.error_type === "content_edit_not_found" ? 422 : 409;
          const word = status === 400 ? "bad_request" : status === 422 ? "unprocessable_content" : e.error_type === "content_edit_overlap" ? "overlap" : "ambiguous";
          return json({ error: word, error_type: e.error_type, field: e.field, message: e.message, hint: e.hint }, status);
        }
      } else if (hasContentEdit) {
        const ce = body.content_edit as { old_text?: unknown; new_text?: unknown };
        if (typeof ce?.old_text !== "string" || typeof ce?.new_text !== "string") {
          return json(
            {
              error: "bad_request",
              error_type: "invalid_content_edit",
              field: "content_edit",
              message: "`content_edit` requires { old_text: string, new_text: string }.",
              hint: "pass { old_text: string, new_text: string }",
            },
            400,
          );
        }
        // A note kept with "\r\n" is shown without the "\r": words copied from its lines still find it.
        Object.assign(ce, asKept(note.content, ce.old_text, ce.new_text));
        const idx = note.content.indexOf(ce.old_text);
        if (idx < 0) {
          // 422, not 404: the note exists and the request is syntactically
          // valid — only the search string can't be applied to the current
          // content. A 404 here implied "note doesn't exist" (vault#202).
          return json(
            {
              error: "unprocessable_content",
              error_type: "content_edit_not_found",
              field: "content_edit.old_text",
              message: `content_edit: \`old_text\` not found in note "${note.id}". Re-read and retry.`,
              hint: "re-read the note's current content and retry with an old_text that occurs exactly once",
            },
            422,
          );
        }
        const second = note.content.indexOf(ce.old_text, idx + 1);
        if (second >= 0) {
          return json(
            {
              error: "ambiguous",
              error_type: "content_edit_ambiguous",
              field: "content_edit.old_text",
              message: `content_edit: \`old_text\` matches multiple times in note "${note.id}" — must match exactly once. Add surrounding context, or pass replace_all: true to change every one.`,
              hint: "add surrounding context to old_text so it matches exactly once, or pass replace_all: true",
            },
            409,
          );
        }
        contentOverride = note.content.slice(0, idx) + ce.new_text + note.content.slice(idx + ce.old_text.length);
        if (ce.old_text.length > 0) {
          const { content: _c, changed, total_lines: _n, ...counts } = applyEdits(note.content, ce);
          changedLines = changed;
          editCount = counts;
        }
      }

      const linksRemove = body.links?.remove as { target: string; relationship: string }[] | undefined;
      const resolvedLinksToRemove: { targetId: string; relationship: string }[] = [];
      if (linksRemove) {
        for (const link of linksRemove) {
          const target = resolveStructuredLinkNote(db, link.target);
          if (!target) continue;
          resolvedLinksToRemove.push({ targetId: target.id, relationship: link.relationship });
          if (link.relationship === "wikilink" && target.path) {
            const current = contentOverride
              ?? (hasAppendPrepend
                ? (body.prepend as string ?? "") + note.content + (body.append as string ?? "")
                : note.content);
            const cleaned = removeWikilinkBrackets(current, target.path);
            if (cleaned !== current) contentOverride = cleaned;
          }
        }
      }

      const updates: any = {};
      if (contentOverride !== undefined) {
        updates.content = contentOverride;
      } else if (hasAppendPrepend) {
        if (body.append !== undefined) updates.append = body.append;
        if (body.prepend !== undefined) updates.prepend = body.prepend;
      }
      if (body.path !== undefined) updates.path = body.path;
      if (body.extension !== undefined) updates.extension = validateExtension(body.extension);
      if (body.metadata !== undefined) {
        updates.metadata = mergeMetadata(
          note.metadata as Record<string, unknown> | null | undefined,
          body.metadata as Record<string, unknown>,
        );
      }
      if (body.created_at !== undefined || body.createdAt !== undefined) {
        updates.created_at = body.created_at ?? body.createdAt;
      }
      if (body.if_updated_at !== undefined) updates.if_updated_at = body.if_updated_at;
      if (body.if_body_rev !== undefined) updates.if_body_rev = body.if_body_rev;
      const stBody = body.state_transition as { field?: unknown; from?: unknown; to?: unknown } | undefined;
      if (stBody !== undefined) {
        if (typeof stBody.field !== "string" || stBody.field.length === 0) {
          return json(
            {
              error: "bad_request",
              error_type: "invalid_state_transition",
              field: "state_transition.field",
              message: "`state_transition.field` must be a non-empty string.",
              hint: "pass a non-empty string naming the metadata field to transition",
            },
            400,
          );
        }
        updates.state_transition = { field: stBody.field, from: stBody.from, to: stBody.to };
      }

      {
        const removeSet = new Set<string>((body.tags?.remove as string[] | undefined) ?? []);
        const projectedTags = new Set<string>((note.tags ?? []).filter((t) => !removeSet.has(t)));
        for (const t of (body.tags?.add as string[] | undefined) ?? []) projectedTags.add(t);
        const baseMeta = updates.metadata ?? ((note.metadata as Record<string, unknown>) ?? {});
        const projectedMeta = stBody !== undefined ? { ...baseMeta, [stBody.field as string]: stBody.to } : baseMeta;
        gateStrictWrite(store, writeCtx, { path: note.path, tags: [...projectedTags], metadata: projectedMeta, defaultTags: (body.tags?.add as string[] | undefined) ?? [], wasTags: note.tags ?? [], wasPublished: (note.metadata as Record<string, unknown> | undefined)?.published === true }, tagScope);
      }

      const patchSkillTypes = skillTypeNames(db);
      const patchTouchesSkill =
        isSkillTags(note.tags, patchSkillTypes) ||
        isSkillTags(body.tags?.add, patchSkillTypes) ||
        isSkillTags(body.tags?.remove, patchSkillTypes);
      // Content-wikilink warnings (vault#570) gate on the SAME condition
      // `store.updateNote`/`syncWikilinks` use to decide whether to re-sync
      // content wikilinks at all — a tags/links-only PATCH must not
      // spuriously re-warn about pre-existing broken links this call never
      // touched.
      const contentChanged = updates.content !== undefined
        || updates.append !== undefined
        || updates.prepend !== undefined;
      // A tags-only or links-only PATCH is a write too: it bumps updated_at and carries the write stamp, as on the box
      // (routes.ts hasTagMutation || hasLinkMutation); otherwise a Parachute-On-Behalf-Of on it would be dropped.
      const hasTagMutation = (body.tags?.add?.length ?? 0) > 0 || (body.tags?.remove?.length ?? 0) > 0;
      const hasLinkMutation = body.links?.add !== undefined || body.links?.remove !== undefined;
      const linkWarnings: QueryWarning[] = [];
      const { skills_rev_after: patchRevAfter } = await withSkillsPrecondition(
        db,
        patchIfSkillsRev,
        patchTouchesSkill,
        async () => {
          if (Object.keys(updates).length > 0 || hasTagMutation || hasLinkMutation) {
            updates.actor = writeCtx.actor;
            updates.via = writeCtx.via;
            await store.updateNote(note.id, { ...updates, ...linkOptFor(db, tagScope), skillAuthority: callerSkillAuthority });
          }
          for (const { targetId, relationship } of resolvedLinksToRemove) {
            await store.deleteLink(note.id, targetId, relationship);
          }
          if (body.tags?.add?.length) {
            await store.tagNote(note.id, body.tags.add, { skillAuthority: callerSkillAuthority });
            await applySchemaDefaults(store, db, [note.id], body.tags.add, callerSkillAuthority);
          }
          if (body.tags?.remove?.length) {
            await store.untagNote(note.id, body.tags.remove, { skillAuthority: callerSkillAuthority });
          }
          // Add links. `unresolved_link` / `ambiguous_link` warnings (vault#555,
          // vault#570) — a target that doesn't resolve is queued for lazy
          // resolution (backfills automatically when a matching note is created
          // later); a target matching ≥2 notes is neither linked nor queued.
          // Never silently dropped.
          if (body.links?.add) {
            for (const link of body.links.add as { target: string; relationship: string; metadata?: Record<string, unknown> }[]) {
              const outcome = resolveOrQueueLink(db, note.id, link.target, link.relationship, idVisibleFor(db, tagScope));
              if (outcome.status === "resolved") {
                await store.createLink(note.id, outcome.note_id, link.relationship, link.metadata);
              } else if (outcome.status === "ambiguous") {
                linkWarnings.push(ambiguousLinkWarning(link.target, link.relationship, outcome.candidates.length));
              } else {
                linkWarnings.push(unresolvedLinkWarning(link.target, link.relationship));
              }
            }
          }
        },
      );

      // Response shape: full Note (back-compat default) or lean NoteIndex
      // (vault#285 friction point 2.response — opt-out for callers making
      // frequent small edits to large notes). Mirror the MCP `update-note`
      // `include_content` knob exactly, *and* `validation_status` attachment
      // (vault#287) so HTTP and MCP consumers see the same schema-validation
      // signal. Recipe matches `core/src/mcp.ts:751` — attach to the full
      // Note first, then carry the field across the lean conversion (since
      // `toNoteIndex` drops unknown fields).
      const updatedNote = await store.getNote(note.id);
      if (updatedNote === null) return json({ error: "Note disappeared", error_type: "not_found" }, 404);
      // Content-wikilink warnings (vault#570) — `store.updateNote` above
      // already ran `syncWikilinks` when `contentChanged`; this PATCH
      // handles a single note (no batch-sibling forward-ref to wait for),
      // so compute right away against the committed content.
      if (contentChanged) {
        linkWarnings.push(...getContentWikilinkWarnings(db, note.id, updatedNote.content, idVisibleFor(db, tagScope)));
      }
      const validated: any = attachValidationStatus(store, db, updatedNote);
      const linkMutated = body.links?.add !== undefined || body.links?.remove !== undefined;
      const includeLinksResp = linkMutated || parseBool(parseQuery(url, "include_links"), false);
      if (includeLinksResp) {
        validated.links = filterHydratedLinksByVisibility(
          db as never,
          linkOps.getLinksHydrated(db, updatedNote.id),
          tagScope.allowed,
          tagScope.raw,
          tagScope.skillsPin,
        );
      }
      if (linkWarnings.length > 0) validated.warnings = linkWarnings;
      const includeContentResp = body.include_content !== false;
      // T-476: an edit, append or prepend answers with the lines it left, so the caller needn't read again.
      if (changedLines === undefined && contentOverride === undefined && hasAppendPrepend) {
        changedLines = addedBlocks(updatedNote.content, typeof body.prepend === "string" ? body.prepend : undefined, typeof body.append === "string" ? body.append : undefined);
      }
      const edited = changedLines !== undefined ? { changed: changedLines, total_lines: countLines(updatedNote.content), body_rev: bodyRevision(updatedNote.content), ...editCount } : {};
      const includePatchRev = !patchHideSkills && patchRevAfter !== undefined;
      const patchHeaders = includePatchRev ? { "X-Parachute-Skills-Rev-After": patchRevAfter! } : undefined;
      if (includeContentResp) {
        return Response.json(
          { ...validated, created: false, ...edited, ...(includePatchRev ? { skills_rev_after: patchRevAfter } : {}) },
          { status: 200, headers: patchHeaders },
        );
      }
      const lean: any = toNoteIndex(validated);
      const vs = (validated as any).validation_status;
      if (vs !== undefined) lean.validation_status = vs;
      if (validated.links !== undefined) lean.links = validated.links;
      if (linkWarnings.length > 0) lean.warnings = linkWarnings;
      lean.created = false;
      Object.assign(lean, edited);
      if (includePatchRev) lean.skills_rev_after = patchRevAfter;
      return Response.json(lean, { status: 200, headers: patchHeaders });
    } catch (e: any) {
      if (e instanceof NotFoundError) return json({ error: e.message, error_type: "not_found" }, 404);
      if (e && e.code === "SKILLS_CHANGED") return skillsChangedResponse(e);
      if (e && e.code === "CONFLICT") {
        return json(
          {
            error_type: "conflict",
            current_updated_at: e.current_updated_at ?? null,
            your_updated_at: e.expected_updated_at,
            path: e.note_path ?? null,
            note_id: e.note_id,
            message: e.message,
            hint: HINT_CONFLICT,
            error: "conflict",
            expected_updated_at: e.expected_updated_at,
          },
          409,
        );
      }
      if (e && e.code === "BODY_CONFLICT") {
        return json(
          {
            error_type: "conflict",
            error: "conflict",
            current_body_rev: e.current_body_rev,
            your_body_rev: e.expected_body_rev,
            path: e.note_path ?? null,
            note_id: e.note_id,
            message: e.message,
            hint: HINT_BODY_CONFLICT,
          },
          409,
        );
      }
      if (e && e.code === "TRANSITION_CONFLICT") {
        return json(
          {
            error_type: "transition_conflict",
            error: "transition_conflict",
            note_id: e.note_id,
            path: e.note_path ?? null,
            field: e.field,
            expected_from: e.expected_from,
            to: e.to,
            current: e.current ?? null,
            message: e.message,
            hint: HINT_TRANSITION_CONFLICT,
          },
          409,
        );
      }
      if (e && e.code === "SKILL_NEEDS_ADMIN") {
        return json({ error: "Forbidden", error_type: "skill_needs_admin", message: e.message, hint: e.hint }, 403);
      }
      if (e && e.code === "SCHEMA_VALIDATION") {
        return json({ error_type: "schema_validation", error: "schema_validation", violations: e.violations ?? [], message: e.message, hint: HINT_SCHEMA_VALIDATION }, 422);
      }
      if (e && e.code === "PATH_CONFLICT") {
        return json({ error_type: "path_conflict", error: "path_conflict", path: e.path, message: e.message, hint: HINT_PATH_CONFLICT }, 409);
      }
      if (e && e.code === "INVALID_EXTENSION") {
        return json({ error_type: "invalid_extension", error: "invalid_extension", extension: e.extension, reason: e.reason, message: e.message }, 400);
      }
      throw e;
    }
  }

  // DELETE /notes/:idOrPath
  if (method === "DELETE") {
    // T-412: `?erase_history=true` also erases every version (no tombstone); the DO gate already required admin for
    // any value but false. Erasing can't be undone, so it takes only an exact id or path (core's resolveNoteExact:
    // no case folding, no H1 title). Same shape as the bun door.
    const erase = new URL(req.url).searchParams.get("erase_history");
    if (erase !== null && erase !== "true" && erase !== "false") {
      return json({ error: "erase_history must be true or false", error_type: "invalid_request", field: "erase_history" }, 400);
    }
    const rawDelIfSkillsRev = url.searchParams.get("if_skills_rev") ?? undefined;
    if (rawDelIfSkillsRev !== undefined && !isValidIfSkillsRev(rawDelIfSkillsRev)) return invalidIfSkillsRevResponse();
    const delIfSkillsRev = rawDelIfSkillsRev as string | undefined;
    const delHideSkills = skillsAreHidden(db, tagScope);
    if (delIfSkillsRev !== undefined && delHideSkills) return skillsChangedResponse(new SkillsConflictError(delIfSkillsRev));
    let note: Note | null;
    if (erase === "true") {
      const found = resolveForErase(store, idOrPath);
      if (found instanceof Response) return found;
      note = found.note;
    } else {
      try {
        note = await resolveNote(store, idOrPath, scopeVisible);
      } catch (e) {
        const r = ambiguousPathResponse(e);
        if (r) return r;
        throw e;
      }
    }
    if (!note || !noteVisible(note)) return json({ error: "Not found", error_type: "not_found" }, 404);
    const delIsSkill = isSkillTags(note.tags, skillTypeNames(db));
    if (erase === "true") {
      const { result: r, skills_rev_after: delRevAfter } = await withSkillsPrecondition(db, delIfSkillsRev, delIsSkill, async () =>
        store.forgetNote(note!.id, { actor: writeCtx.actor, via: writeCtx.via, skillAuthority: callerSkillAuthority }),
      );
      const includeDelRev = !delHideSkills && delRevAfter !== undefined;
      return Response.json(
        {
          deleted: true,
          id: note.id,
          history_erased: { versions_deleted: r.versionsDeleted, blobs_deleted: r.blobsDeleted },
          ...(includeDelRev ? { skills_rev_after: delRevAfter } : {}),
        },
        { status: 200, headers: includeDelRev ? { "X-Parachute-Skills-Rev-After": delRevAfter! } : undefined },
      );
    }
    // The delete revision carries the write stamp, as on the box (routes.ts).
    const { skills_rev_after: delRevAfter } = await withSkillsPrecondition(db, delIfSkillsRev, delIsSkill, async () => {
      await store.deleteNote(note!.id, { actor: writeCtx.actor, via: writeCtx.via, skillAuthority: callerSkillAuthority });
    });
    const includeDelRev = !delHideSkills && delRevAfter !== undefined;
    return Response.json(
      { deleted: true, id: note.id, ...(includeDelRev ? { skills_rev_after: delRevAfter } : {}) },
      { status: 200, headers: includeDelRev ? { "X-Parachute-Skills-Rev-After": delRevAfter! } : undefined },
    );
  }

  return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
}

/**
 * The note an erase names (T-412), exactly: core's resolveNoteExact (id, or case-sensitive path). A name that fits two
 * notes is a 409 that says how to name one. Same as the bun door's resolveForErase.
 */
function resolveForErase(store: Store, idOrPath: string): { note: Note | null } | Response {
  try {
    return { note: resolveNoteExact(store.db, idOrPath) };
  } catch (e: any) {
    if (e?.code === "AMBIGUOUS_PATH") {
      return json({
        error: "ambiguous_path",
        error_type: "ambiguous_path",
        message: `"${idOrPath}" names more than one note; name the one to erase by its id, or add its .extension`,
        path: idOrPath,
        candidates: e.candidates,
      }, 409);
    }
    throw e;
  }
}

/** R2 object key for an attachment's vault-relative path (`<date>/<file>`). */
export function r2Key(vaultName: string, relativePath: string): string {
  return `vault-${vaultName}/attachments/${relativePath}`;
}
