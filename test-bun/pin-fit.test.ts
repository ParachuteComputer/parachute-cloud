// Pin fit (T-668): the app this door embeds (scripts/spa-source.env) and the engine it runs (scripts/core-source.env)
// move separately, and nothing else checks that they still speak the same shapes. Release B was built at engine
// 6a29923d (schema 35: grouped `{out, in}` links; an applet write needs the vault's admin, core #317) with app cd6d8ef0,
// which read links only as a list and never asked for admin: every link vanished and Make it mine 403'd. This test
// reads both pinned checkouts (the siblings CI fetches: ../parachute-core and ../parachute) at their pinned commits and
// fails when the engine does something the app can't follow, or when the app asks to be hosted at an address this
// door's identity worker keeps for itself, or under a policy the build would refuse.
//
// Each check is proved twice: the real pins pass, and the pinned app with the matching code taken out fails. Where the
// app checkout holds the old commit (a local full clone; CI fetches only the pin), the real cd6d8ef0 must fail too.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { runsWorkerFirst } from "../workers/identity/src/route-manifest.ts";
import { HOSTED_APP_CSP, hostedCspAsked, sameCsp } from "../workers/identity/src/spa-csp.ts";

const root = resolve(import.meta.dir, "..");
const env = (file: string) => readFileSync(resolve(root, "scripts", file), "utf8");
const field = (text: string, key: string) => {
  const value = text.match(new RegExp(`^${key}="([^"]*)"`, "m"))?.[1];
  if (!value) throw new Error(`scripts: no ${key}`);
  return value;
};
const coreRef = field(env("core-source.env"), "PARACHUTE_CORE_REF");
const coreDir = field(env("core-source.env"), "CORE_ENGINE_DIR");
const appRef = field(env("spa-source.env"), "SPA_APP_REF");
const appRepo = resolve(root, "..", field(env("spa-source.env"), "SPA_APP_REPO").split("/")[1] as string);
const coreRepo = resolve(root, "../parachute-core");
/** The app Release B was built with (grouped links unread, no admin for applets). */
const OLD_APP_REF = "cd6d8ef0e8d6c64a5a8f48b88fc57ce6233c5872";

/** A tree at one commit, read through git (the checkout's working files can't drift what is checked). */
interface Tree {
  label: string;
  read(path: string): string | null;
  list(dir: string): string[];
}
function gitTree(repo: string, rev: string, label: string, patch: Record<string, (text: string) => string> = {}): Tree {
  return {
    label,
    read(path) {
      const r = Bun.spawnSync(["git", "-C", repo, "show", `${rev}:${path}`], { stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) return null;
      const text = r.stdout.toString();
      return patch[path] ? patch[path](text) : text;
    },
    list(dir) {
      const r = Bun.spawnSync(["git", "-C", repo, "ls-tree", "-r", "--name-only", rev, "--", dir], { stdout: "pipe", stderr: "pipe" });
      return r.exitCode === 0 ? r.stdout.toString().split("\n").filter(Boolean) : [];
    },
  };
}
const hasCommit = (repo: string, rev: string) =>
  Bun.spawnSync(["git", "-C", repo, "cat-file", "-e", `${rev}^{commit}`], { stdout: "pipe", stderr: "pipe" }).exitCode === 0;

// --- what the engine does ---------------------------------------------------------------------------------------
/** Schema 35 and later answer a record's links grouped, `{out: [group], in: [group]}` (core link-reads.ts). */
function engineGroupsLinks(core: Tree): boolean {
  const schema = Number(core.read(`${coreDir}/src/schema.ts`)?.match(/export const SCHEMA_VERSION = (\d+)/)?.[1] ?? NaN);
  if (!Number.isFinite(schema)) throw new Error(`${core.label}: no SCHEMA_VERSION in ${coreDir}/src/schema.ts`);
  const grouped = /\{ out: \[\], in: \[\] \}/.test(core.read(`${coreDir}/src/link-reads.ts`) ?? "");
  return schema >= 35 || grouped;
}
/** Core #317: a parachute/applet write without the vault's admin is refused `applet_needs_admin`. */
function engineRefusesAppletWithoutAdmin(core: Tree): boolean {
  return /error_type: "applet_needs_admin"/.test(core.read(`${coreDir}/src/rest/helpers.ts`) ?? "");
}

// --- what the app can follow ------------------------------------------------------------------------------------
/** Both readers applets get links through switch on the `links_shape: "v35"` mark the records layer sets. */
function appMissesGroupedLinks(app: Tree): string[] {
  const gaps: string[] = [];
  if (!/links_shape: "v35"/.test(app.read("src/vault/records.ts") ?? "")) gaps.push("src/vault/records.ts never marks a schema-35 answer links_shape: \"v35\"");
  for (const reader of ["src/applet/modules/vault.ts", "src/applet/modules/vaults.ts"]) {
    if (!/links_shape\s*===\s*"v35"/.test(app.read(reader) ?? "")) gaps.push(`${reader} reads links only as a list (no links_shape === "v35" branch)`);
  }
  return gaps;
}
/** Make it mine (and Add to home) take the refusal and ask for `vault:<v>:admin`, then write with it. */
function appMissesAppletAdmin(app: Tree): string[] {
  const gaps: string[] = [];
  if (!/"applet_needs_admin"/.test(app.read("src/vault/appletAdmin.ts") ?? "")) gaps.push("src/vault/appletAdmin.ts doesn't recognise applet_needs_admin");
  const mine = app.read("src/shell/makeMine.ts") ?? "";
  for (const flow of ["src/shell/makeMine.ts", "src/applet/addToHome.ts"]) {
    const code = app.read(flow) ?? "";
    if (!/isAppletNeedsAdmin\(/.test(code) || !/adminClientFor\(/.test(code)) gaps.push(`${flow} never asks for the vault's admin when an applet write is refused`);
  }
  if (!/:admin`/.test(app.read("src/vault/oauth.ts") ?? "")) gaps.push("src/vault/oauth.ts has no vault:<v>:admin scope to ask for");
  return gaps;
}
function fitGaps(core: Tree, app: Tree): string[] {
  return [
    ...(engineGroupsLinks(core) ? appMissesGroupedLinks(app) : []),
    ...(engineRefusesAppletWithoutAdmin(core) ? appMissesAppletAdmin(app) : []),
  ].map((gap) => `${app.label} on ${core.label}: ${gap}`);
}

// --- what the app asks of this door as a host -------------------------------------------------------------------
const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
/** dist/hosted.json as the app's build writes it (vite.config.ts: hostedManifest of tauri.conf.json's policy), made from
 *  the source at the pinned commit so the test needs no build. */
async function hostedManifestOf(app: Tree): Promise<{ contract: number; csp: string; spa: string[] }> {
  const policy = app.read("src/shell/hostedPolicy.ts");
  const tauri = app.read("src-tauri/tauri.conf.json");
  if (!policy || !tauri) throw new Error(`${app.label}: no src/shell/hostedPolicy.ts or src-tauri/tauri.conf.json`);
  const dir = mkdtempSync(resolve(tmpdir(), "cloud-pin-fit-"));
  tempDirs.push(dir);
  const file = resolve(dir, "hostedPolicy.ts");
  writeFileSync(file, policy);
  const { hostedManifest } = (await import(file)) as { hostedManifest(csp: Record<string, string>): { contract: number; csp: string; spa: string[] } };
  return hostedManifest(JSON.parse(tauri).app.security.csp);
}
async function hostGaps(app: Tree): Promise<string[]> {
  const gaps: string[] = [];
  const manifest = await hostedManifestOf(app);
  const asked = hostedCspAsked(JSON.stringify(manifest));
  if (asked === null || !sameCsp(asked, HOSTED_APP_CSP)) gaps.push(`hosted.json asks a policy build-spa.sh refuses: ${asked}`);
  // "/" is the worker's own (the Host branch serves the app's page there); every other app screen must fall to Static Assets.
  for (const route of manifest.spa.filter((r) => r !== "/")) {
    const path = route.replace(/\*/g, "pin-fit");
    if (runsWorkerFirst(path)) gaps.push(`hosted.json route ${route} is kept by the identity worker (run_worker_first), not the app`);
  }
  // Files the app needs at fixed root addresses (sw.js, manifest.webmanifest, icons/…) must be served as files.
  const files = app.list("public");
  for (const need of ["public/sw.js", "public/manifest.webmanifest"]) if (!files.includes(need)) gaps.push(`${need} is gone (the check below would be vacuous)`);
  // Its service worker may keep only the app's own page (never a page this worker renders) and must leave the
  // worker's sign-in and account routes to the network.
  const sw = app.read("public/sw.js") ?? "";
  if (!/if \(!html\.includes\(SHELL_MARKER\)\) return;/.test(sw)) gaps.push("sw.js would keep a page that isn't the app's own");
  for (const route of ['"/oauth/"', '"/account/"', '"/login"', '"/console/"', '"/.well-known/"']) if (!sw.includes(route)) gaps.push(`sw.js no longer leaves ${route} alone`);
  for (const file of files) {
    const path = `/${file.slice("public/".length)}`;
    if (runsWorkerFirst(path)) gaps.push(`${path} (the app's public/) is kept by the identity worker, not served`);
  }
  return gaps;
}

describe("pin fit: the pinned app and the pinned engine (T-668)", () => {
  const core = gitTree(coreRepo, coreRef, `core ${coreRef.slice(0, 8)}`);
  const app = gitTree(appRepo, appRef, `app ${appRef.slice(0, 8)}`);

  test("the sibling checkouts hold both pinned commits", () => {
    expect(hasCommit(coreRepo, coreRef), `${coreRepo} lacks ${coreRef}: run scripts/materialize-vault-core.sh`).toBe(true);
    expect(hasCommit(appRepo, appRef), `${appRepo} lacks ${appRef}: fetch SPA_APP_REF from scripts/spa-source.env`).toBe(true);
  });

  test("the engine pin groups links and needs admin for applets (what the app checks below are for)", () => {
    expect(engineGroupsLinks(core)).toBe(true);
    expect(engineRefusesAppletWithoutAdmin(core)).toBe(true);
  });

  test("the pinned app follows everything the pinned engine does", () => {
    expect(fitGaps(core, app)).toEqual([]);
  });

  test("the pinned app's hosted.json asks only for what this door serves", async () => {
    expect(await hostGaps(app)).toEqual([]);
  });

  for (const reader of ["src/applet/modules/vault.ts", "src/applet/modules/vaults.ts"]) {
    test(`the pinned app with ${reader}'s grouped-links reader taken out fails`, () => {
      const broken = gitTree(appRepo, appRef, "app without v35 links", {
        [reader]: (t) => t.replaceAll(/links_shape\s*===\s*"v35"/g, "false"),
      });
      const gaps = fitGaps(core, broken);
      expect(gaps).toHaveLength(1);
      expect(gaps[0]).toContain(`${reader} reads links only as a list`);
    });
  }

  test("the pinned app that never asks for admin fails", () => {
    const broken = gitTree(appRepo, appRef, "app without applet admin", {
      "src/shell/makeMine.ts": (t) => t.replaceAll("isAppletNeedsAdmin(", "never("),
    });
    expect(fitGaps(core, broken).join("\n")).toContain("makeMine.ts never asks for the vault's admin");
  });

  test("a hosted.json route the identity worker keeps fails", async () => {
    const broken = gitTree(appRepo, appRef, "app hosted at /login", {
      "src/shell/hostedPolicy.ts": (t) => t.replace('spa: ["/", ', 'spa: ["/", "/login", '),
    });
    expect((await hostGaps(broken)).join("\n")).toContain("hosted.json route /login is kept by the identity worker");
  });

  test.skipIf(!hasCommit(appRepo, OLD_APP_REF))("Release B's app (cd6d8ef0) on this engine fails: links unread, no admin asked", () => {
    const gaps = fitGaps(core, gitTree(appRepo, OLD_APP_REF, "app cd6d8ef0"));
    expect(gaps.some((g) => g.includes("src/applet/modules/vault.ts reads links only as a list"))).toBe(true);
    expect(gaps.some((g) => g.includes("src/applet/modules/vaults.ts reads links only as a list"))).toBe(true);
    expect(gaps.some((g) => g.includes("applet_needs_admin"))).toBe(true);
  });
});
