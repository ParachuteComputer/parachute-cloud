/**
 * Upgrading a personal door: "pull door/0.9 and run deploy.sh again" (deploy/personal/README.md, T-476).
 *
 * The first deploy fetches parachute-core and parachute-hub beside the clone at the pinned commits. A later version
 * pins later commits, and the materialize scripts never switch a checkout that exists, so the second deploy refused
 * with "parachute-core checkout is not the pinned engine source". scripts/follow-pins.sh moves those two checkouts
 * when nothing can be lost (detached, unchanged), and deploy.sh runs it before the pin check.
 *
 * Real git throughout: a made-up "origin" with an old and a new commit stands in for GitHub.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "personal-pins-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
function sh(cwd: string, cmd: string, env: Record<string, string | undefined> = GIT_ENV): { code: number; out: string; err: string } {
  const r = Bun.spawnSync(["bash", "-c", cmd], { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString().trim(), err: r.stderr.toString() };
}
function must(cwd: string, cmd: string): string {
  const r = sh(cwd, cmd);
  if (r.code !== 0) throw new Error(`${cmd}: ${r.err}`);
  return r.out;
}

/** A made-up engine origin with two commits (an old pin and a new one), and source files that name each. */
function world(name: string) {
  const base = join(dir, name);
  const origin = join(base, "origin");
  mkdirSync(join(origin, "packages/vault/core"), { recursive: true });
  must(origin, "git init -q -b main . && git config uploadpack.allowAnySHA1InWant true");
  const commit = (rootVersion: string) => {
    writeFileSync(join(origin, "package.json"), JSON.stringify({ name: "@openparachute/core", version: rootVersion }));
    writeFileSync(join(origin, "packages/vault/core/package.json"), JSON.stringify({ name: "@openparachute/core", version: "0.1.0" }));
    must(origin, `git add -A && git commit -q -m ${rootVersion}`);
    return must(origin, "git rev-parse HEAD");
  };
  const oldPin = commit("0.9.0-pre.1");
  const newPin = commit("0.9.0-pre.2");
  const coreSource = (ref: string, version: string) => {
    const f = join(base, `core-${ref.slice(0, 7)}.env`);
    writeFileSync(f, `PARACHUTE_CORE_REPO_URL="${origin}"\nPARACHUTE_CORE_REF="${ref}"\nPARACHUTE_CORE_VERSION="${version}"\nCORE_ENGINE_DIR="packages/vault/core"\nCORE_ENGINE_VERSION="0.1.0"\n`);
    return f;
  };
  const core = join(base, "parachute-core");
  const env = (source: string) => ({ ...GIT_ENV, CORE_SOURCE_FILE: source, PARACHUTE_CORE_REPO: core, PARACHUTE_HUB_REPO: join(base, "no-hub-yet") });
  // The first deploy: materialize fetches the engine at the old pin (detached).
  const first = sh(ROOT, "bash scripts/materialize-vault-core.sh", env(coreSource(oldPin, "0.9.0-pre.1")));
  if (first.code !== 0) throw new Error(first.err);
  return { core, oldPin, newPin, upgraded: env(coreSource(newPin, "0.9.0-pre.2")) };
}
const head = (repo: string) => must(repo, "git rev-parse HEAD");

describe("a personal door's upgrade follows the engine pins", () => {
  it("the checkout the first deploy fetched moves to the new pin, and the pin check then passes", () => {
    const w = world("moves");
    expect(head(w.core)).toBe(w.oldPin);
    expect(sh(ROOT, "bash scripts/materialize-vault-core.sh", w.upgraded).err).toContain("not the pinned engine source"); // the refusal an upgrade met
    const f = sh(ROOT, "bash scripts/follow-pins.sh", w.upgraded);
    expect(f.code).toBe(0);
    expect(f.out).toContain("moving parachute-core");
    expect(head(w.core)).toBe(w.newPin);
    expect(sh(ROOT, "bash scripts/materialize-vault-core.sh", w.upgraded).code).toBe(0);
    expect(sh(ROOT, "bash scripts/follow-pins.sh", w.upgraded).out).toBe(""); // at the pin: nothing to do, nothing said
  });

  it("a checkout on a branch is someone's work: left alone, and the pin check still refuses it", () => {
    const w = world("branch");
    must(w.core, "git checkout -q -b my-work");
    expect(sh(ROOT, "bash scripts/follow-pins.sh", w.upgraded).code).toBe(0);
    expect(head(w.core)).toBe(w.oldPin);
    expect(must(w.core, "git symbolic-ref --short HEAD")).toBe("my-work");
    expect(sh(ROOT, "bash scripts/materialize-vault-core.sh", w.upgraded).code).not.toBe(0);
  });

  it("a clone someone made themselves (full history), parked on the old pin, is not moved or cut short", () => {
    const w = world("own-clone");
    const origin = join(dir, "own-clone", "origin");
    must(dir, `rm -rf ${w.core} && git clone -q file://${origin} ${w.core} && git -C ${w.core} checkout -q --detach ${w.oldPin}`);
    expect(sh(ROOT, "bash scripts/follow-pins.sh", w.upgraded).code).toBe(0);
    expect(head(w.core)).toBe(w.oldPin);
    expect(must(w.core, "git rev-parse --is-shallow-repository")).toBe("false");
  });

  it("a commit of their own on top of what was fetched stays where it is", () => {
    const w = world("own-commit");
    writeFileSync(join(w.core, "notes.txt"), "mine");
    must(w.core, "git add -A && git commit -q -m mine");
    const mine = head(w.core);
    expect(sh(ROOT, "bash scripts/follow-pins.sh", w.upgraded).code).toBe(0);
    expect(head(w.core)).toBe(mine);
  });

  it("an ignored file of theirs that the new pin tracks is not overwritten", () => {
    const base = join(dir, "ignored");
    const origin = join(base, "origin");
    mkdirSync(join(origin, "packages/vault/core"), { recursive: true });
    must(origin, "git init -q -b main . && git config uploadpack.allowAnySHA1InWant true");
    writeFileSync(join(origin, ".gitignore"), "local.env\n");
    must(origin, "git add -A && git commit -q -m old");
    const oldPin = must(origin, "git rev-parse HEAD");
    writeFileSync(join(origin, ".gitignore"), "");
    writeFileSync(join(origin, "local.env"), "tracked now");
    must(origin, "git add -A && git commit -q -m new");
    const newPin = must(origin, "git rev-parse HEAD");
    const core = join(base, "parachute-core");
    must(base, `git init -q ${core} && git -C ${core} remote add origin ${origin} && git -C ${core} fetch -q --depth 1 origin ${oldPin} && git -C ${core} checkout -q --detach FETCH_HEAD`);
    writeFileSync(join(core, "local.env"), "mine");
    const source = join(base, "core.env");
    writeFileSync(source, `PARACHUTE_CORE_REPO_URL="${origin}"\nPARACHUTE_CORE_REF="${newPin}"\nPARACHUTE_CORE_VERSION="0"\nCORE_ENGINE_DIR="packages/vault/core"\nCORE_ENGINE_VERSION="0"\n`);
    const r = sh(ROOT, "bash scripts/follow-pins.sh", { ...GIT_ENV, CORE_SOURCE_FILE: source, PARACHUTE_CORE_REPO: core, PARACHUTE_HUB_REPO: join(base, "no-hub") });
    expect(r.code).toBe(0);
    expect(head(core)).toBe(oldPin);
    expect(must(core, "cat local.env")).toBe("mine");
  });

  it("a checkout with changes is left alone, changes kept", () => {
    const w = world("changed");
    writeFileSync(join(w.core, "notes.txt"), "mine");
    expect(sh(ROOT, "bash scripts/follow-pins.sh", w.upgraded).code).toBe(0);
    expect(head(w.core)).toBe(w.oldPin);
    expect(must(w.core, "cat notes.txt")).toBe("mine");
  });

  // deploy.sh refuses a checkout of this repo with uncommitted changes, so this case runs on a clean tree (CI's).
  const dirty = must(ROOT, "git status --porcelain --untracked-files=no") !== "";
  it.skipIf(dirty)("deploy.sh follows the pins before it checks them", () => {
    const w = world("deploy");
    const profile = join(dir, "deploy", "me.env");
    writeFileSync(profile, `ACCOUNT_ID=${"0".repeat(32)}\nPREFIX=test-door\nWORKERS_SUBDOMAIN=example\nOWNER_PUBKEY=${"a".repeat(64)}\nOWNER_PLAN=power\n`);
    // No hub checkout and nowhere to fetch one: the run stops at the hub's pin, after the engine's.
    const r = sh(ROOT, `bash deploy/personal/deploy.sh ${profile} ${join(dir, "deploy", "evidence")}`, { ...w.upgraded, PARACHUTE_HUB_REMOTE: join(dir, "deploy", "nowhere"), UNI_SEALED_ACCOUNT_ID: undefined });
    expect(r.err).not.toContain("the checkout has local changes");
    expect(r.err).not.toContain("not the pinned engine source");
    expect(head(w.core)).toBe(w.newPin);
    expect(r.code).not.toBe(0); // it never reaches Cloudflare: there is no hub to fetch
  });
});
