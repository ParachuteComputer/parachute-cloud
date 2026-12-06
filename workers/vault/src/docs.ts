/**
 * Where this door's docs are, and which version they're for (T-476, core docs-tool.ts): the engine's `docs` tool, the
 * brief's Docs line and every refusal's `docs` address read it. The origin is parachute.computer unless the worker's
 * `PARACHUTE_DOCS_URL` says otherwise (a personal door's own copy of the site, a test's closed port; `off` for none).
 */
import { docsOrigin, type DocsContext } from "@openparachute/core/src/docs-tool.js";

import { PARACHUTE_VERSION } from "./parachute-version.js";

export { PARACHUTE_VERSION };

/** This door's docs, from the worker's env (empty: parachute.computer). */
export function cloudDocs(env: { PARACHUTE_DOCS_URL?: string } | undefined): DocsContext {
  return { origin: docsOrigin(env?.PARACHUTE_DOCS_URL ?? "", null), version: PARACHUTE_VERSION };
}
