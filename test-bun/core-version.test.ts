// The version both workers say (MCP serverInfo.version; T-476: the brief's Docs line, the docs tool's pages, every
// refusal's `docs` address) is the engine's own PARACHUTE_VERSION (core version.ts, core #232), read here from the pinned
// checkout beside this repository (scripts/materialize-vault-core.sh). Both workers' src/parachute-version.ts re-export it
// (core #305); a pin that moves the version fails here until PARACHUTE_CORE_VERSION in scripts/core-source.env moves too.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PARACHUTE_VERSION as core } from "../../parachute-core/packages/vault/core/src/version.ts";
import { PARACHUTE_VERSION as vault } from "../workers/vault/src/parachute-version.ts";
import { PARACHUTE_VERSION as identity } from "../workers/identity/src/parachute-version.ts";

test("both workers' PARACHUTE_VERSION is the pinned engine's PARACHUTE_VERSION", () => {
  const pinned = readFileSync(resolve(import.meta.dir, "../scripts/core-source.env"), "utf8").match(/^PARACHUTE_CORE_VERSION="([^"]+)"/m)?.[1];
  expect(core).toBe(pinned!);
  expect({ vault, identity }).toEqual({ vault: core, identity: core });
});
