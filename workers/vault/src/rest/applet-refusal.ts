/**
 * An applet write by a caller without admin (core #317, T-685), in the engine's words (core rest/notes.ts attach and
 * transcript): a tag-scoped key gets the generic `builtin_class_forbidden`, so the refusal never names the record's
 * type; any other key gets `applet_needs_admin` with the engine's message and hint (core skills.ts AppletWriteError).
 *
 * The scoped `error_type` is lower case, as core's MCP, its store test and its applet recipe say. Core's REST mapper
 * (rest/helpers.ts conflictResponse) writes a BuiltinRecordError's upper-case `code` there instead; that is core's to
 * fix, and test/staged-and-stream-uploads.test.ts compares the rest of this answer with the engine's route.
 */
import { BuiltinRecordError } from "@openparachute/core/src/builtin-types.js";
import { json } from "@openparachute/core/src/rest/json.js";
import { AppletWriteError } from "@openparachute/core/src/skills.js";

export function appletWriteRefusal(what: string, tagScoped: boolean): Response {
  if (tagScoped) {
    const e = new BuiltinRecordError(
      "A tag-scoped key cannot write this record: it is a Parachute app record, and those need an unscoped key.",
      { error_type: "builtin_class_forbidden", status: 403 },
    );
    return json({ error: "Forbidden", error_type: e.error_type, message: e.message }, 403);
  }
  const e = new AppletWriteError(what);
  return json({ error: "Forbidden", error_type: e.error_type, message: e.message, hint: e.hint }, 403);
}
