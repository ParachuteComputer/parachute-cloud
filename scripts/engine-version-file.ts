// Runs after every `bun install` (package.json postinstall). The engine's version.ts reads
// `../../package.json` (packages/vault/package.json in a parachute-core checkout). bun COPIES the engine package
// (packages/vault/core) into node_modules, so in the copy that path points one level above it, where nothing is: the
// worker bundle, the vitest pool and tsc all fail to resolve it. Since core #303 (854ab8b1) every REST answer reaches
// version.ts (rest/json.ts), so this file must exist.
//
// This writes it: the pinned checkout's packages/vault/package.json version, at the place the copy's version.ts looks.
// Only `version` is read. The file lives inside this repository's node_modules, so the door contracts' sandbox (which
// holds only the repository) sees it too.
//
// Retire this when the engine package can say its version on its own (a core change: version.ts reading inside
// packages/vault/core); then workers/*/src/parachute-version.ts can import it too.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const engineLink = resolve(root, "node_modules/@openparachute/core");
if (!existsSync(engineLink)) {
  // The engine dep didn't install (no checkout beside the repository: bun install already said so). Nothing to place.
  console.warn("engine-version-file: no node_modules/@openparachute/core; run scripts/materialize-vault-core.sh, then bun install");
  process.exit(0);
}
// The checkout bun copied the engine from: the `file:` dependency's own fixed path, whatever PARACHUTE_CORE_REPO says.
const source = resolve(root, "../parachute-core/packages/vault/package.json");
if (!existsSync(source)) {
  console.warn(`engine-version-file: no ${source}; run scripts/materialize-vault-core.sh, then bun install`);
  process.exit(0);
}
const version = (JSON.parse(readFileSync(source, "utf8")) as { version?: unknown }).version;
if (typeof version !== "string" || version === "") {
  console.error(`engine-version-file: no version in ${source}`);
  process.exit(1);
}
// version.ts is <engine>/src/version.ts; its ../../package.json is the directory holding <engine>.
const target = resolve(dirname(realpathSync(engineLink)), "package.json");
writeFileSync(target, `${JSON.stringify({ version })}\n`);
