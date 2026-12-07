/**
 * The Parachute version this door runs: MCP `serverInfo.version`, the brief's Docs line, the docs tool's pages and every
 * refusal's `docs` address read it. It is the engine's own `PARACHUTE_VERSION` (core `version.ts`, core #232):
 * test-bun/core-version.test.ts imports that from the pinned checkout and holds this equal to it, so a pin that moves the
 * version fails until this moves too.
 *
 * Why a copy and not an import: core's `version.ts` reads `packages/vault/package.json`, outside the engine package the
 * `file:` dependency copies into node_modules, and a worker bundle may read nothing outside this repository (the door
 * contracts build it in a sandbox that holds only the repository). When the engine package can say its version on its
 * own, import `@openparachute/core` here instead.
 */
export const PARACHUTE_VERSION = "0.9.1-pre.1";
