// scripts/engine-version-file.ts (root postinstall): the engine's version.ts reads ../../package.json outside the package
// bun copies; this script writes it from ../parachute-core. Run against a scratch root, never this checkout.
import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../scripts/engine-version-file.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A scratch layout: <tmp>/repo with an installed engine copy, and <tmp>/parachute-core only when `version` is given. */
function scratch(version: string | null, stale: string | null) {
  const tmp = mkdtempSync(resolve(tmpdir(), "engine-version-file-"));
  dirs.push(tmp);
  const repo = resolve(tmp, "repo");
  const scope = resolve(repo, "node_modules/.bun/core-copy/node_modules/@openparachute");
  mkdirSync(resolve(scope, "core/src"), { recursive: true });
  mkdirSync(resolve(repo, "node_modules/@openparachute"), { recursive: true });
  symlinkSync("../.bun/core-copy/node_modules/@openparachute/core", resolve(repo, "node_modules/@openparachute/core"));
  mkdirSync(resolve(repo, "scripts"));
  cpSync(SCRIPT, resolve(repo, "scripts/engine-version-file.ts"));
  if (stale !== null) writeFileSync(resolve(scope, "package.json"), JSON.stringify({ version: stale }));
  if (version !== null) {
    mkdirSync(resolve(tmp, "parachute-core/packages/vault"), { recursive: true });
    writeFileSync(resolve(tmp, "parachute-core/packages/vault/package.json"), JSON.stringify({ version }));
  }
  const run = () => Bun.spawnSync(["bun", resolve(repo, "scripts/engine-version-file.ts")], { stdout: "pipe", stderr: "pipe", env: { ...process.env, PARACHUTE_CORE_REPO: "" } });
  return { target: resolve(scope, "package.json"), run };
}

test("writes ../parachute-core's version where the copied engine's version.ts looks", () => {
  const s = scratch("9.9.9-test", "0.0.1-stale");
  expect(s.run().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(s.target, "utf8"))).toEqual({ version: "9.9.9-test" });
});

test("without ../parachute-core it removes a stale version, so the build can't name a wrong one", () => {
  const s = scratch(null, "0.0.1-stale");
  const r = s.run();
  expect(r.exitCode).toBe(0);
  expect(r.stderr.toString()).toContain("../parachute-core");
  expect(existsSync(s.target)).toBe(false);
});

test("a checkout with no readable version fails the install and removes the stale version", () => {
  const s = scratch("", "0.0.1-stale");
  expect(s.run().exitCode).toBe(1);
  expect(existsSync(s.target)).toBe(false);
});
