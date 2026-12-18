/**
 * An applet write by a caller without admin (core #317, T-685), in the engine's words (core rest/notes.ts attach and
 * transcript): a tag-scoped key gets the generic `builtin_class_forbidden`, so the refusal never names the record's
 * type; any other key gets `applet_needs_admin` with the engine's message and hint (core skills.ts AppletWriteError).
 * The scoped message is core's inline literal (rest/notes.ts, store.ts); the door contracts compare it with a box's.
 */
import { json } from "@openparachute/core/src/rest/json.js";
import { AppletWriteError } from "@openparachute/core/src/skills.js";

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
