/**
 * Where the account door's docs are, and which version they're for (T-476, core docs-tool.ts): its `docs` tool (T-573)
 * reads its pages there, and every refusal it makes carries `docs`, the address of the page with the fix. The same
 * version as the vault worker's (workers/vault/src/docs.ts); test-bun/core-version.test.ts holds both equal to the pinned
 * core's. A vault's refusal through the account door keeps the vault's own `docs`.
 */
import { docsOrigin, type DocsContext } from "@openparachute/core/src/docs-tool.js";

import { PARACHUTE_VERSION } from "./parachute-version.js";

export { PARACHUTE_VERSION };

/** parachute.computer's docs for this version: the default when the worker's env names none. */
export const ACCOUNT_DOCS: DocsContext = { origin: "https://parachute.computer", version: PARACHUTE_VERSION };

/** This door's docs, from the worker's env (`PARACHUTE_DOCS_URL`, as the vault worker reads it; unset: parachute.computer;
 *  `off`: none, so no `docs` tool and no `docs` on a refusal). */
export function accountDocs(env: { PARACHUTE_DOCS_URL?: string } | undefined): DocsContext {
  return { origin: docsOrigin(env?.PARACHUTE_DOCS_URL ?? "", null), version: PARACHUTE_VERSION };
}
