/**
 * The Parachute version this door runs, as the engine says it (core `version.ts` `PARACHUTE_VERSION`, core #232): MCP
 * `serverInfo.version`, the brief's Docs line, the docs tool's pages and every refusal's `docs` address read it.
 *
 * Core's module reads `packages/vault/package.json`, which sits outside the engine package the `file:` dependency
 * copies into node_modules, so it is imported here from the pinned checkout itself: the sibling `../parachute-core` the
 * `file:` dependency is built from, which scripts/materialize-vault-core.sh holds at `scripts/core-source.env`'s commit
 * with that package.json unmodified. (When core's engine package can say its version on its own, import
 * `@openparachute/core` instead.)
 */
export { PARACHUTE_VERSION } from "../../../../parachute-core/packages/vault/core/src/version.ts";
