// The version both workers say (MCP serverInfo.version; T-476: the brief's Docs line, the docs tool's pages, every
// refusal's `docs` address) is the engine's own PARACHUTE_VERSION (core version.ts, core #232), imported from the pinned
// checkout; this holds it to scripts/core-source.env's PARACHUTE_CORE_VERSION, so a pin whose checkout says otherwise fails.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PARACHUTE_VERSION as vaultVersion } from "../workers/vault/src/parachute-version.ts";
import { PARACHUTE_VERSION as identityVersion } from "../workers/identity/src/parachute-version.ts";

test("both workers' PARACHUTE_VERSION is the engine's, at scripts/core-source.env's PARACHUTE_CORE_VERSION", () => {
  const pinned = readFileSync(resolve(import.meta.dir, "../scripts/core-source.env"), "utf8").match(/^PARACHUTE_CORE_VERSION="([^"]+)"/m)?.[1];
  expect(pinned).toBeString();
  expect({ vault: vaultVersion, identity: identityVersion }).toEqual({ vault: pinned!, identity: pinned! });
});
