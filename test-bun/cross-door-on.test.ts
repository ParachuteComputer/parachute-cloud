// Cross-door sharing is on in production and on staging (T-476; Aaron's go of 12-01). A named env inherits no vars,
// so each scope says it itself: dropping either line turns the feature off there with no error anywhere.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const toml = readFileSync(join(import.meta.dir, "..", "workers", "identity", "wrangler.toml"), "utf8");
/** The lines of one table, up to the next table header. */
function table(name: string): string {
  const lines = toml.split("\n");
  const at = lines.indexOf(`[${name}]`);
  if (at < 0) return "";
  const end = lines.findIndex((l, i) => i > at && /^\[/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : end).join("\n");
}

describe("CROSS_DOOR", () => {
  test("production's top-level [vars] turn it on", () => expect(table("vars")).toMatch(/^CROSS_DOOR = "on"$/m));
  test("staging's own vars turn it on too", () => expect(table("env.staging.vars")).toMatch(/^CROSS_DOOR = "on"$/m));
});
