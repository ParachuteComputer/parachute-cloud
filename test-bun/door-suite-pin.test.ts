// One door runs one core (T-700 C-2, One Door Parity §4.1): the door contracts CI holds this door to
// (scripts/door-suite-source.env) are the ones at the exact parachute-core commit whose engine it runs
// (scripts/core-source.env). A suite ahead of the engine tests a door that doesn't exist; one behind lets a change
// through unchecked. Move both pins together.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (f: string) => readFileSync(resolve(import.meta.dir, "../scripts", f), "utf8");
const field = (text: string, key: string) => text.match(new RegExp(`^${key}="([^"]*)"`, "m"))?.[1];

test("the door suite is pinned to the engine's exact parachute-core commit", () => {
  const core = read("core-source.env");
  const suite = read("door-suite-source.env");
  const coreRef = field(core, "PARACHUTE_CORE_REF");
  expect(coreRef).toMatch(/^[0-9a-f]{40}$/);
  expect(field(suite, "DOOR_SUITE_REF")).toBe(coreRef!);
  expect(field(suite, "DOOR_SUITE_REPO_URL")).toBe(field(core, "PARACHUTE_CORE_REPO_URL")!);
});
