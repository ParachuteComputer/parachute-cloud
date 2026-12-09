/**
 * Tags + find-path REST surface. Ported from parachute-vault/src/routes.ts
 * (handleTags / handleFindPath). Read-only tag-scope checks collapse to
 * passthrough (cloud v1 is unscoped); the local-token-reference guards become
 * no-ops (cloud tokens live in the Identity Worker, not the vault DB — see
 * ./shims.ts). Everything else is the shared wire contract.
 */
import {
  MEMBER_HINT,
  stampTypeCreator,
  typeIsUndefined,
  writeDeleteProblem,
  writeMergeProblem,
  writeMigrateProblem,
  writeRenameProblem,
  writeTypeProblem,
  type TypeChange,
  type TypeRefusal,
} from "@openparachute/core/src/type-write.js";
import { MigrateRequestError, runMigrateRequest } from "@openparachute/core/src/migrate-tag-field.js";
import type { Store } from "@openparachute/core/src/types.js";
import { stripTagHash, suggestSimilarTag } from "@openparachute/core/src/tag-hierarchy.js";
import * as tagSchemaOps from "@openparachute/core/src/tag-schemas.js";
import { skillRelabel } from "@openparachute/core/src/skills.js";
import { IndexedFieldError } from "@openparachute/core/src/indexed-fields.js";
import { buildVaultProjection, resolveTagInheritance } from "@openparachute/core/src/vault-projection.js";
import { loadSchemaConfig } from "@openparachute/core/src/schema-defaults.js";
import * as linkOps from "@openparachute/core/src/links.js";
import {
  json,
  parseBool,
  parseQuery,
  parseInt10,
  resolveNote,
  NotFoundError,
  ambiguousPathResponse,
  type TagScopeCtx,
  NO_TAG_SCOPE,
} from "./parse.js";
import { buildNoteVisibility, noteVisibleWithSkillsPin, scrubTagCountsForHiddenSkills, tagScopeForbidden } from "./tag-scope.js";
import { findTokensReferencingTag, logStrictBypass } from "./shims.js";
import { HINT_SCHEMA_VALIDATION } from "./refusal-hints.js";
import { cloudTagChangeGuard, forceFlag, parentsChange, type TagChange } from "../tag-change-guard.js";

function typeWriteRefusal(problem: TypeRefusal): Response {
  if (problem.member) {
    return json({ error: "Forbidden", error_type: "insufficient_scope", message: problem.message, hint: MEMBER_HINT }, 403);
  }
  return problem.needsAdmin
    ? json({ error: "Forbidden", error_type: "insufficient_scope", message: problem.message, required_scope: "vault:admin" }, 403)
    : json({ error: problem.message, error_type: "invalid_type_change", message: problem.message }, 400);
}

export async function handleTags(
  req: Request,
  store: Store,
  subpath = "",
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
  /** `typeWriteOnly`: a write credential without admin on `/api/types/*` (vault-do.ts, T-476/T-581). */
  writeCtx: { actor: string | null; via: string | null; typeWriteOnly?: boolean; member?: boolean; vaultName?: string } = { actor: null, via: null },
): Promise<Response> {
  const url = new URL(req.url);
  const typeDb = store.db as unknown as Parameters<typeof typeIsUndefined>[0];
  const typeWriter = { by: writeCtx.actor, via: writeCtx.via, member: writeCtx.member === true };
  // Scope gap 6 (T-576 C2): the engine's one tag-change guard with this vault's grants and published tag. Admin (every
  // caller here but `typeWriteOnly`) passes with `?force=true` and otherwise hears 409 tag_in_use; an owner write key
  // never passes, `force` or not (403), as on a box (routes.ts).
  const guardTagChange = (change: TagChange): Response | null => {
    const refusal = cloudTagChangeGuard(store, change, {
      admin: writeCtx.typeWriteOnly !== true,
      scoped: tagScope.raw !== null,
      force: forceFlag(url.searchParams.get("force")),
      ...(writeCtx.vaultName ? { vaultName: writeCtx.vaultName } : {}),
    });
    return refusal ? json(refusal.body, refusal.status) : null;
  };

  // GET /tags — list all, or single tag detail via ?tag=
  if (req.method === "GET" && subpath === "") {
    const singleTag = parseQuery(url, "tag");
    if (singleTag) {
      if (tagScope.allowed && !tagScope.allowed.has(singleTag)) {
        return json({ error: "Tag not found", error_type: "tag_not_found", tag: singleTag }, 404);
      }
      const allTags = await scrubTagCountsForHiddenSkills(store, await store.listTags(), tagScope.skillsPin);
      const found = allTags.find((t) => t.name === singleTag);
      const record = await store.getTagRecord(singleTag);
      // cloud#113 / cloud#157, porting vault#550 — a name with no identity row
      // AND no notes carrying it isn't a legitimate (if empty) tag; it's a
      // typo, or a tag from a different vault. Answer honestly with a
      // structured 404 instead of synthesizing an all-null 200 that reads as
      // "this tag exists and is empty". Wire-visible: 200 → 404 on a genuinely
      // unknown tag, matching the self-hosted door.
      //
      // `did_you_mean` candidates are restricted to the caller's allowlist
      // when tag-scoped, so a suggestion can never name an out-of-scope tag.
      // (Cloud v1 is unscoped everywhere — see rest/tag-scope.ts — so this is
      // defense in depth for the day scoped tokens land, exactly as it is in
      // bun, where the scope early-return above normally pre-empts it.)
      if (!found && !record) {
        const candidates = tagScope.allowed
          ? allTags.filter((t) => tagScope.allowed!.has(t.name)).map((t) => t.name)
          : allTags.map((t) => t.name);
        const suggestion = suggestSimilarTag(candidates, singleTag);
        return json(
          {
            error: "Tag not found",
            error_type: "tag_not_found",
            tag: singleTag,
            ...(suggestion ? { did_you_mean: suggestion } : {}),
          },
          404,
        );
      }
      return json({
        name: singleTag,
        count: found?.count ?? 0,
        // The subtypes-axis rollup (vault#550) — a parent tag whose notes are
        // all filed under child tags reports count 0 but a truthful
        // expanded_count. The array-shaped list form below spreads the row and
        // picks this up for free; the hand-built single-tag bodies did not.
        expanded_count: found?.expanded_count ?? 0,
        description: record?.description ?? null,
        fields: record?.fields ?? null,
        relationships: record?.relationships ?? null,
        parent_names: record?.parent_names ?? null,
        created_at: record?.created_at ?? null,
        updated_at: record?.updated_at ?? null,
      });
    }

    const tags = await scrubTagCountsForHiddenSkills(store, await store.listTags(), tagScope.skillsPin);
    const filtered = tagScope.allowed ? tags.filter((t) => tagScope.allowed!.has(t.name)) : tags;
    if (parseBool(parseQuery(url, "include_schema"), false)) {
      const records = new Map((await store.listTagRecords()).map((r) => [r.tag, r] as const));
      return json(filtered.map((t) => {
        const r = records.get(t.name);
        return {
          ...t,
          description: r?.description ?? null,
          fields: r?.fields ?? null,
          relationships: r?.relationships ?? null,
          parent_names: r?.parent_names ?? null,
          created_at: r?.created_at ?? null,
          updated_at: r?.updated_at ?? null,
        };
      }));
    }
    return json(filtered);
  }

  // POST /tags/merge
  if (subpath === "/merge") {
    if (req.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const body = (await req.json().catch(() => null)) as { sources?: unknown; target?: unknown } | null;
    if (!body) return json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400);
    const sources = body.sources;
    const target = body.target;
    if (!Array.isArray(sources) || !sources.every((s) => typeof s === "string" && s.length > 0)) {
      return json({ error: "sources must be a non-empty array of strings", error_type: "invalid_request", field: "sources" }, 400);
    }
    if (typeof target !== "string" || target.length === 0) {
      return json({ error: "target must be a non-empty string", error_type: "invalid_request", field: "target" }, 400);
    }
    if (writeCtx.typeWriteOnly) {
      const problem = writeMergeProblem(typeDb, sources, target, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    if (tagScope.allowed) {
      for (const t of [...sources, target]) {
        if (!tagScope.allowed.has(t)) return tagScopeForbidden(tagScope.raw ?? []);
      }
    }
    const referenced: { source: string; tokens: { id: string; label: string }[] }[] = [];
    const db = store.db;
    for (const src of sources) {
      const tokens = findTokensReferencingTag(db, src as string);
      if (tokens.length > 0) referenced.push({ source: src as string, tokens });
    }
    if (referenced.length > 0) {
      return json(
        {
          error: "TagInUseByTokens",
          error_type: "tag_in_use_by_tokens",
          message: `Cannot merge: ${referenced.length} source tag(s) referenced by tag-scoped token(s); revoke or re-mint them first.`,
          referenced_by: referenced,
        },
        409,
      );
    }
    const mergeRefusal = guardTagChange({ kind: "merge", sources: sources as string[], target });
    if (mergeRefusal) return mergeRefusal;
    // T-476: never a type's records into skills (core skills.ts skillRelabel), as on a box (routes.ts).
    const mergeRelabel = skillRelabel.refusal(() => skillRelabel.merge(store.db, sources, target));
    if (mergeRelabel) return json(mergeRelabel, 409);
    const result = await store.mergeTags(sources, target);
    return json(result);
  }

  // POST /tags/:name/rename
  const renameMatch = subpath.match(/^\/([^/]+)\/rename$/);
  if (renameMatch) {
    if (req.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const oldName = decodeURIComponent(renameMatch[1]!);
    const body = (await req.json().catch(() => null)) as { new_name?: unknown } | null;
    if (!body) return json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400);
    const newName = body.new_name;
    if (typeof newName !== "string" || newName.length === 0) {
      return json({ error: "new_name must be a non-empty string", error_type: "invalid_request", field: "new_name" }, 400);
    }
    if (writeCtx.typeWriteOnly) {
      const problem = writeRenameProblem(typeDb, oldName, newName, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    if (tagScope.allowed && (!tagScope.allowed.has(oldName) || !tagScope.allowed.has(newName))) {
      return tagScopeForbidden(tagScope.raw ?? []);
    }
    const renameRefusal = guardTagChange({ kind: "rename", from: oldName, to: newName });
    if (renameRefusal) return renameRefusal;
    // A rename rewrites notes: they carry the write stamp, as on the box (routes.ts).
    const renameRelabel = skillRelabel.refusal(() => skillRelabel.rename(store.db, oldName, newName)); // T-476 (core skills.ts)
    if (renameRelabel) return json(renameRelabel, 409);
    const result = await store.renameTag(oldName, newName, { actor: writeCtx.actor ?? undefined, via: writeCtx.via ?? undefined });
    if ("error" in result) {
      if (result.error === "not_found") return json({ error: "not_found", error_type: "tag_not_found", tag: oldName }, 404);
      if (result.error === "target_exists") {
        return json(
          {
            error: "target_exists",
            error_type: "target_exists",
            target: newName,
            conflicting: result.conflicting,
            message: "Target tag (or one of its sub-tags) already exists; use POST /api/tags/merge to combine them.",
            hint: "use POST /api/tags/merge to combine the tags instead",
          },
          409,
        );
      }
    }
    return json(result);
  }

  // POST /tags/:name/migrate — change a field's values on every record carrying the type (or a subtype):
  // dry run unless `apply: true`. Admin on /api/tags; owner write may run lossless migrations on /api/types (T-581).
  const migrateMatch = subpath.match(/^\/([^/]+)\/migrate$/);
  if (migrateMatch) {
    if (req.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const mTag = decodeURIComponent(migrateMatch[1]!);
    if (tagScope.allowed) return tagScopeForbidden(tagScope.raw ?? []);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400);
    }
    if (writeCtx.typeWriteOnly) {
      const problem = writeMigrateProblem(typeDb, mTag, body, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    try {
      const plan = await runMigrateRequest(store, mTag, body, {
        actor: writeCtx.actor ?? null,
        via: writeCtx.via ?? null,
        onStrictBypass: (info) => logStrictBypass({ ...info, path: info.path ?? null }),
        ...(writeCtx.typeWriteOnly ? { asWrite: true } : {}),
      });
      return json(plan);
    } catch (e: any) {
      if (e instanceof MigrateRequestError) {
        return json({ error: e.message, error_type: "invalid_request", field: e.field }, 400);
      }
      if (e?.code === "SKILL_NEEDS_ADMIN") {
        return json({ error: "Forbidden", error_type: "skill_needs_admin", message: e.message, hint: e.hint }, 403);
      }
      if (e?.code === "SCHEMA_VALIDATION") {
        return json(
          { error_type: "schema_validation", error: "schema_validation", violations: e.violations ?? [], message: e.message, hint: HINT_SCHEMA_VALIDATION },
          422,
        );
      }
      throw e;
    }
  }

  // POST /tags/:name/conformance
  const conformanceMatch = subpath.match(/^\/([^/]+)\/conformance$/);
  if (conformanceMatch) {
    if (req.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const cTag = decodeURIComponent(conformanceMatch[1]!);
    if (tagScope.allowed && !tagScope.allowed.has(cTag)) {
      return json({ error: "Tag not found", error_type: "tag_not_found", tag: cTag }, 404);
    }
    const body = (await req.json().catch(() => null)) as { fields?: Record<string, unknown> | null } | null;
    if (!body) return json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400);
    const proposed: Record<string, tagSchemaOps.TagFieldSchema> = {};
    if (body.fields && typeof body.fields === "object" && !Array.isArray(body.fields)) {
      for (const [k, v] of Object.entries(body.fields)) {
        if (v && typeof v === "object" && !Array.isArray(v)) proposed[k] = v as tagSchemaOps.TagFieldSchema;
      }
    }
    const report = await store.countTagConformance(cTag, proposed);
    return json(report);
  }

  // GET /tags/:name/effective
  const effectiveMatch = subpath.match(/^\/([^/]+)\/effective$/);
  if (effectiveMatch) {
    if (req.method !== "GET") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const eTag = decodeURIComponent(effectiveMatch[1]!);
    if (tagScope.allowed && !tagScope.allowed.has(eTag)) {
      return json({ error: "Tag not found", error_type: "tag_not_found", tag: eTag }, 404);
    }
    const projection = buildVaultProjection(store.db);
    const record = await store.getTagRecord(eTag);
    const resolved = loadSchemaConfig(store.db);
    const { effective_parents, effective_fields } = resolveTagInheritance(resolved, eTag);
    return json({
      name: eTag,
      parents: record?.parent_names ?? [],
      effective_parents,
      fields: record?.fields ?? null,
      effective_fields,
      indexed_fields: projection.indexed_fields,
    });
  }

  const nameMatch = subpath.match(/^\/([^/]+)$/);
  if (!nameMatch) return json({ error: "Not found", error_type: "not_found" }, 404);
  const tagName = decodeURIComponent(nameMatch[1]!);

  // GET /tags/:name
  if (req.method === "GET") {
    if (tagScope.allowed && !tagScope.allowed.has(tagName)) {
      return json({ error: "Tag not found", error_type: "tag_not_found", tag: tagName }, 404);
    }
    const allTags = await scrubTagCountsForHiddenSkills(store, await store.listTags(), tagScope.skillsPin);
    const found = allTags.find((t) => t.name === tagName);
    const record = await store.getTagRecord(tagName);
    // cloud#113 / cloud#157 — see the `?tag=` form above for the rationale
    // (no identity row + no memberships = not a real tag, not an empty one).
    if (!found && !record) {
      const candidates = tagScope.allowed
        ? allTags.filter((t) => tagScope.allowed!.has(t.name)).map((t) => t.name)
        : allTags.map((t) => t.name);
      const suggestion = suggestSimilarTag(candidates, tagName);
      return json(
        {
          error: "Tag not found",
          error_type: "tag_not_found",
          tag: tagName,
          ...(suggestion ? { did_you_mean: suggestion } : {}),
        },
        404,
      );
    }
    return json({
      name: tagName,
      count: found?.count ?? 0,
      expanded_count: found?.expanded_count ?? 0,
      description: record?.description ?? null,
      fields: record?.fields ?? null,
      relationships: record?.relationships ?? null,
      parent_names: record?.parent_names ?? null,
      created_at: record?.created_at ?? null,
      updated_at: record?.updated_at ?? null,
    });
  }

  // PUT /tags/:name
  if (req.method === "PUT") {
    const putTagName = stripTagHash(tagName);
    if (tagScope.allowed && !tagScope.allowed.has(putTagName)) return tagScopeForbidden(tagScope.raw ?? []);
    const body = (await req.json()) as {
      description?: string | null;
      fields?: Record<string, unknown> | null;
      relationships?: Record<string, unknown> | null;
      parent_names?: unknown;
      replace_fields?: unknown;
    };
    const replaceFields = body.replace_fields === true;

    // T-476 / T-581 (docs/contracts/write-defines-types.md): a type defined here records who defined it, and an
    // unscoped owner write credential without admin on `/api/types/:name` may perform lossless schema evolution.
    // The rule is the engine's (type-write.ts), as on a box and on MCP.
    if (writeCtx.typeWriteOnly) {
      const change: TypeChange = {};
      for (const k of ["description", "fields", "relationships", "parent_names", "kind", "replace_fields"] as const) {
        if ((body as Record<string, unknown>)[k] !== undefined) change[k] = (body as Record<string, unknown>)[k];
      }
      const problem = writeTypeProblem(typeDb, putTagName, change, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    const typeWasUndefined = typeIsUndefined(typeDb, putTagName);

    let relationshipsPatch: tagSchemaOps.TagRelationshipMap | null | undefined;
    if (body.relationships === null) {
      relationshipsPatch = null;
    } else if (body.relationships !== undefined) {
      try {
        relationshipsPatch = tagSchemaOps.validateRelationships(body.relationships);
      } catch (err) {
        return json({ error: (err as Error).message, error_type: "invalid_relationships" }, 400);
      }
    }

    let parentNamesPatch: string[] | null | undefined;
    if (body.parent_names === null) {
      parentNamesPatch = null;
    } else if (body.parent_names !== undefined) {
      if (!Array.isArray(body.parent_names)) {
        return json(
          {
            error: "parent_names must be an array of tag names",
            error_type: "invalid_parent_names",
            field: "parent_names",
            hint: "pass an array of tag name strings, or null to clear",
          },
          400,
        );
      }
      const cleaned = (body.parent_names as unknown[]).filter((p): p is string => typeof p === "string" && p.length > 0);
      parentNamesPatch = cleaned.length > 0 ? cleaned : null;
    }
    if (parentNamesPatch !== undefined && parentsChange(store, putTagName, parentNamesPatch)) {
      const reparentRefusal = guardTagChange({ kind: "reparent", tag: putTagName, parents: parentNamesPatch });
      if (reparentRefusal) return reparentRefusal;
    }

    let fieldsPatch: Record<string, tagSchemaOps.TagFieldSchema> | null | undefined;
    if (body.fields === null) {
      fieldsPatch = null;
    } else if (body.fields !== undefined) {
      if (replaceFields) {
        const full = body.fields as Record<string, tagSchemaOps.TagFieldSchema>;
        fieldsPatch = Object.keys(full).length > 0 ? full : null;
      } else {
        const existing = await store.getTagSchema(putTagName);
        const merged: Record<string, tagSchemaOps.TagFieldSchema> = {
          ...(existing?.fields ?? {}),
          ...(body.fields as Record<string, tagSchemaOps.TagFieldSchema>),
        };
        fieldsPatch = Object.keys(merged).length > 0 ? merged : null;
      }
    }

    // Cross-tag field validation (vault#553/#554) — validate the fields THIS
    // call is declaring (`body.fields`, not the merged `fieldsPatch`) against
    // every other tag's schema BEFORE any write. Mirrors the MCP update-tag
    // tool's cross-tag checks so REST and MCP report identically for this
    // class: EVERY conflicting field in one response (not just the first),
    // and the message states explicitly that no changes were applied —
    // nothing is persisted before this check runs. Two case families are
    // deliberately EXCLUDED and keep their pre-existing `IndexedFieldError`
    // → 400 `invalid_indexed_field` path below (unchanged status/error_type):
    // the own-field checks (unsupported type, invalid name — vault#478) AND
    // both-indexed cross-tag type conflicts (already 400 on main via
    // `declareField`'s cross-declarer sqlite-type check; the wire-contract
    // floor forbids flipping that to 422). What this pre-check newly rejects
    // — silent 200s on main — is non-indexed type conflicts and indexed-flag
    // conflicts. See `collectCrossTagFieldViolations`'s doc comment.
    if (body.fields && typeof body.fields === "object" && !Array.isArray(body.fields)) {
      const incomingFields = body.fields as Record<string, tagSchemaOps.TagFieldSchema>;
      // vault#555 fix 5 — fold the own-field `default`/`type` checks into
      // the SAME bundled report as the cross-tag ones. Before this, a bad
      // `default` (and, since fix 4 added the check, an unrecognized
      // `type`) went through `store.upsertTagRecord`'s fail-fast pre-
      // validate below INSTEAD — a single-violation 400 that silently never
      // mentioned any OTHER bad field in the same call. `unsupported_
      // indexed_type`/`invalid_field_name` deliberately stay OUT of this
      // bundle — REST's established single-violation `400
      // invalid_indexed_field` contract for those two is unchanged
      // (vault#478; see `collectCrossTagFieldViolations`'s doc comment).
      const fieldViolations = tagSchemaOps.collectCrossTagFieldViolations(
        store.db,
        putTagName,
        incomingFields,
      ).concat(tagSchemaOps.collectOwnFieldDefaultAndTypeViolations(incomingFields));
      if (fieldViolations.length > 0) {
        const violations = fieldViolations;
        return json(
          {
            error: "tag_field_conflict",
            error_type: "tag_field_conflict",
            tag: putTagName,
            violations,
            message: `${violations.length} field violation(s) for tag "${putTagName}" — no changes were applied.`,
          },
          422,
        );
      }
    }

    // T-476: a parent that is a skill type would turn this type's records into skills (core skills.ts).
    const parentRelabel = skillRelabel.refusal(() => skillRelabel.parents(store.db, putTagName, parentNamesPatch));
    if (parentRelabel) return json(parentRelabel, 409);
    let result;
    try {
      result = await store.upsertTagRecord(putTagName, {
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(fieldsPatch !== undefined ? { fields: fieldsPatch } : {}),
        ...(relationshipsPatch !== undefined ? { relationships: relationshipsPatch } : {}),
        ...(parentNamesPatch !== undefined ? { parent_names: parentNamesPatch } : {}),
        // door/0.9 (T-318 §8a): an explicit kind, `type` or `tag`.
        ...((body as { kind?: "type" | "tag" }).kind !== undefined ? { kind: (body as { kind?: "type" | "tag" }).kind } : {}),
      });
    } catch (err) {
      if ((err as { error_type?: string })?.error_type === "tag_kind") {
        return json({ error: (err as Error).message, error_type: "tag_kind", field: (err as { field?: string }).field }, 422);
      }
      if (err instanceof IndexedFieldError) {
        return json({ error: err.message, error_type: "invalid_indexed_field" }, 400);
      }
      if (err instanceof tagSchemaOps.InvalidFieldDefaultError) {
        // vault#553 Decision B — a declared `default` doesn't conform to its
        // own field's type/enum. Own-field error (no cross-tag data), so no
        // scrub needed. DEFENSE-IN-DEPTH ONLY as of vault#555 fix 5 — the
        // pre-check above (`collectOwnFieldDefaultAndTypeViolations`) now
        // catches every `invalid_default` BEFORE reaching `store.upsertTagRecord`
        // and reports it bundled via `tag_field_conflict` 422 instead; this
        // branch only fires for a caller that somehow bypasses that pre-check.
        return json(
          { error: err.message, error_type: "invalid_field_default", field: err.field },
          400,
        );
      }
      if (err instanceof tagSchemaOps.InvalidFieldTypeError) {
        // vault#555 fix 4 — a declared `type` isn't one of the six
        // recognized values. Same defense-in-depth posture as
        // InvalidFieldDefaultError above — the pre-check catches this in
        // the normal path and reports it bundled instead.
        return json(
          { error: err.message, error_type: "invalid_field_type", field: err.field, type: err.type, valid_types: err.valid_types },
          400,
        );
      }
      if (err instanceof tagSchemaOps.ParentCycleError) {
        // vault#552: parent_names would close a cycle. Nothing was
        // persisted. `error` is a SHORT code and
        // `message` the human sentence — the same split every sibling 409 in
        // this file uses (target_exists, tag_in_use_by_tokens,
        // tag_referenced_as_parent). parachute-surface's shared VaultClient
        // 409 handler reads `body.message` (falling back to a hardcoded
        // "Note was edited elsewhere"), so the message key is load-bearing:
        // without it the Tags parent_names editor would show the wrong
        // conflict text.
        return json(
          {
            error: "ParentCycle",
            error_type: "parent_cycle",
            tag: err.tag,
            cycle: err.cycle,
            message: err.message,
          },
          409,
        );
      }
      throw err;
    }
    stampTypeCreator(typeDb, putTagName, typeWriter, typeWasUndefined);
    return json(result);
  }

  // DELETE /tags/:name
  if (req.method === "DELETE") {
    if (writeCtx.typeWriteOnly) {
      const problem = writeDeleteProblem(typeDb, tagName, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    if (tagScope.allowed && !tagScope.allowed.has(tagName)) return tagScopeForbidden(tagScope.raw ?? []);
    const referenced_by = findTokensReferencingTag(store.db, tagName);
    if (referenced_by.length > 0) {
      return json(
        {
          error: "TagInUseByTokens",
          error_type: "tag_in_use_by_tokens",
          message: `Tag "${tagName}" is referenced by ${referenced_by.length} tag-scoped token(s); revoke or re-mint them before deleting.`,
          tag: tagName,
          referenced_by,
        },
        409,
      );
    }
    const deleteRefusal = guardTagChange({ kind: "delete", tag: tagName });
    if (deleteRefusal) return deleteRefusal;
    // `?cascade=true` / `?detach=true` (synonyms — see DeleteTagOpts):
    // required to delete a tag another tag's parent_names still references
    // (vault#552). Query params, not a DELETE body, so the flag is visible
    // in access logs and works with any HTTP client without body support.
    const cascade = parseBool(parseQuery(url, "cascade"), false);
    const detach = parseBool(parseQuery(url, "detach"), false);
    const result = await store.deleteTag(tagName, { cascade, detach });
    if ("error" in result) {
      const referencing_tags = result.referencing_tags;
      return json(
        {
          error: "TagReferencedAsParent",
          error_type: "tag_referenced_as_parent",
          tag: tagName,
          referencing_tags,
          message: `Tag "${tagName}" is referenced by ${referencing_tags.length} other tag(s)' parent_names; pass ?cascade=true or ?detach=true to also remove the reference, or update the referencing tag(s) first.`,
          hint: "pass ?cascade=true or ?detach=true, or fix the referencing tag(s)' parent_names first",
        },
        409,
      );
    }
    return json(result);
  }

  return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
}

export async function handleFindPath(
  req: Request,
  store: Store,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
): Promise<Response> {
  if (req.method !== "GET") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);

  const url = new URL(req.url);
  const source = parseQuery(url, "source");
  const target = parseQuery(url, "target");
  if (!source || !target) {
    return json(
      { error: "source and target parameters are required", error_type: "invalid_request", hint: "pass both ?source= and ?target=" },
      400,
    );
  }

  const db = store.db;
  const visible = (n: { tags?: readonly string[] }) =>
    noteVisibleWithSkillsPin(db as never, n, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
  const pathVisible = buildNoteVisibility(db as never, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
  try {
    const sourceNote = await resolveNote(store, source, pathVisible);
    if (!sourceNote || !visible(sourceNote)) {
      return json({ error: `Note not found: "${source}"`, error_type: "not_found", note_id: source }, 404);
    }
    const targetNote = await resolveNote(store, target, pathVisible);
    if (!targetNote || !visible(targetNote)) {
      return json({ error: `Note not found: "${target}"`, error_type: "not_found", note_id: target }, 404);
    }
    const maxDepth = Math.min(parseInt10(parseQuery(url, "max_depth")) ?? 5, 10);

    const result = linkOps.findPath(db, sourceNote.id, targetNote.id, { max_depth: maxDepth });
    if (result && (tagScope.allowed || tagScope.skillsPin)) {
      for (const id of result.path) {
        const hop = await store.getNote(id);
        if (!hop || !visible(hop)) return json(null);
      }
    }
    return json(result);
  } catch (e: any) {
    if (e instanceof NotFoundError) return json({ error: e.message, error_type: "not_found" }, 404);
    const ambig = ambiguousPathResponse(e);
    if (ambig) return ambig;
    throw e;
  }
}
