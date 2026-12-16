/**
 * The Parachute version this door runs: MCP `serverInfo.version`, the brief's Docs line, the docs tool's pages and every
 * refusal's `docs` address read it. It is the engine's own `PARACHUTE_VERSION` (core `version.ts`, core #232), which
 * since core #305 reads the engine package's own package.json, so the copied `file:` dependency carries it.
 */
export { PARACHUTE_VERSION } from "@openparachute/core/src/version.js";
