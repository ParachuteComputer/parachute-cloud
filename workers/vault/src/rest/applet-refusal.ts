/**
 * Skill and applet writes by a caller without admin (core #160, core #317, T-685), in the engine's words (core
 * rest/notes.ts attach and transcript):
 * - A skill write gets `skill_needs_admin` with the engine's message and hint (core skills.ts SkillWriteError).
 * - An applet write by a tag-scoped key gets the generic `builtin_class_forbidden`, so the refusal never names the
 *   record's type; any other key gets `applet_needs_admin` with the engine's message and hint (core skills.ts AppletWriteError).
 *
 * The scoped `error_type` is lower case, as core's MCP, its store test and its applet recipe say. Core's REST mapper
 * (rest/helpers.ts conflictResponse) writes a BuiltinRecordError's upper-case `code` there instead; that is core's to
 * fix, and test/staged-and-stream-uploads.test.ts compares the rest of this answer with the engine's route.
 */
import { json } from "@openparachute/core/src/rest/json.js";
import { AppletWriteError, SkillWriteError } from "@openparachute/core/src/skills.js";

/** `what` builds the engine's error for a check Cloud makes itself; for one the engine threw (matched by its `code`), its
 *  message and hint are kept and the error_type is always `skill_needs_admin`, as core's REST mapper writes it. */
export function skillWriteRefusal(what: string | { message: string; hint?: string }): Response {
  const e = typeof what === "string" ? new SkillWriteError(what) : what;
  return json({ error: "Forbidden", error_type: "skill_needs_admin", message: e.message, ...(e.hint ? { hint: e.hint } : {}) }, 403);
}

export function appletWriteRefusal(what: string, tagScoped: boolean): Response {
  if (tagScoped) {
    return json(
      {
        error: "Forbidden",
        error_type: "builtin_class_forbidden",
        message: "A tag-scoped key cannot write this record: it is a Parachute app record, and those need an unscoped key.",
      },
      403,
    );
  }
  const e = new AppletWriteError(what);
  return json({ error: "Forbidden", error_type: e.error_type, message: e.message, hint: e.hint }, 403);
}
