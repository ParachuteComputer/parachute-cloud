import type { Store } from "@openparachute/core/src/types.js";
import { skillsHiddenForPin } from "@openparachute/core/src/skills-rev.js";
import { BodyTooLargeError, readCappedBody } from "../restore.js";
import { json } from "@openparachute/core/src/rest/json.js";
import { NO_TAG_SCOPE, type TagScopeCtx } from "@openparachute/core/src/rest/host.js";

const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;

/** Bounded history request parsing, including chunked requests without a length. */
export async function historyBody(req: Request, allowEmpty = false): Promise<Record<string, unknown> | Response> {
  try {
    if (Number(req.headers.get("content-length")) > MAX_JSON_BODY_BYTES) throw new BodyTooLargeError();
    const raw = new TextDecoder().decode(await readCappedBody(req, MAX_JSON_BODY_BYTES));
    const parsed = allowEmpty && !raw.trim() ? {} : JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("object required");
    return parsed;
  } catch (error) {
    if (error instanceof BodyTooLargeError) return json({ error: "Request body too large", error_type: "payload_too_large", limit: MAX_JSON_BODY_BYTES }, 413);
    return json({ error: "Invalid JSON body", error_type: "invalid_request" }, 400);
  }
}

/** Shared compaction engine; authentication remains at the DO dispatch boundary. */
export async function handleHistoryCompact(req: Request, store: Store): Promise<Response> {
  const body = await historyBody(req, true);
  if (body instanceof Response) return body;
  if ((body.note_id !== undefined && (typeof body.note_id !== "string" || !body.note_id)) ||
    [body.budget_ms, body.max_notes].some(v => v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 1))) {
    return json({ error: "Invalid compaction request", error_type: "invalid_request" }, 400);
  }
  try {
    // A request cannot monopolize the hosted isolate. Unlike the operator's
    // self-hosted batch endpoint, omitted bounds retain bounded defaults here.
    return json(store.compactHistory({ noteId: body.note_id as string | undefined,
      budgetMs: Math.min(body.budget_ms as number | undefined ?? 250, 250),
      maxNotes: Math.min(body.max_notes as number | undefined ?? 50, 50) }));
  } catch (error) {
    return json({ error: "Compaction failed", error_type: "compaction_failed", message: error instanceof Error ? error.message : String(error) }, 500);
  }
}

/**
 * GET /api/history/deleted — deleted notes that still have history, newest deletion first (T-412). Write (T-476), gated at
 * the DO dispatch boundary. A typed key's pass, or a pinned pass while skills are withheld (T-641), gets a 404: a
 * deleted record's path could name a skill it never read. Same shape, bounds and refusals as the bun door
 * (packages/vault/src/routes.ts handleDeletedNotes).
 */
export async function handleDeletedNotes(req: Request, store: Store, tagScope: TagScopeCtx = NO_TAG_SCOPE): Promise<Response> {
  if (tagScope.raw !== null || Boolean(tagScope.skillsPin && skillsHiddenForPin(store.db as never, tagScope.skillsPin))) {
    return json({ error: "Not found", error_type: "not_found" }, 404);
  }
  const url = new URL(req.url);
  const num = (name: string, dflt: number) => {
    const raw = url.searchParams.get(name);
    if (raw === null) return dflt;
    return /^\d+$/.test(raw) ? Number(raw) : NaN;
  };
  const limit = num("limit", 100);
  const offset = num("offset", 0);
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) || limit > 1000) {
    return json({ error: "limit (0-1000) and offset must be whole numbers", error_type: "invalid_request" }, 400);
  }
  return json(await store.listDeletedNotes({ limit, offset }));
}

/**
 * GET /api/writers — who wrote, in words (T-476 picks; core key-names.ts): each key this vault has a plain name or kind
 * for, `{writers: [{via, name, kind, seen_at}]}`, the most recent writer first. Read, gated at the DO dispatch boundary.
 * A typed key gets an empty list, as the box gives a tag-scoped pass (packages/vault/src/routes.ts handleWriters):
 * vault-do.ts grantedRestGate answers it first.
 */
export async function handleWriters(store: Store, scope: { raw: readonly string[] | null }): Promise<Response> {
  // Held here too (the box's rule), so no other path to this handler can list writers to a typed key.
  if (scope.raw !== null) return json({ writers: [] });
  return json({ writers: await store.listKeyNames() });
}
