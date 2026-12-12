/**
 * A personal door's one-way schema upgrade (T-700 C-2): deploy/personal/deploy.sh runs schema-guard.sh before it
 * changes anything. The engine moves the vaults' SQLite schema forward, and an older vault worker can't read a vault
 * that has opened on the new one, so deploying the old version again doesn't undo it. The guard asks for
 * --confirm-schema-upgrade, exports every vault first, and refuses a pre-format-2 export without
 * --allow-format-1-export. A fresh install is never asked.
 *
 * The real deploy.sh, schema-guard.sh, render.sh, wr and nip98.ts run in a copy of deploy/personal inside a throwaway
 * git checkout; wrangler (REAL_BUNX) and curl are fakes that play the door, so nothing reaches the network or Cloudflare.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "personal-schema-guard-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const PREFIX = "rehearse-door";
const SUB = "sub";
const ACCT_TOKEN = "acct-secret-0123456789";

type Door = {
  /** A vault worker answers on workers.dev (false: a fresh install). */
  deployed: boolean;
  vaults: string[];
  /** schema_version the vault worker reports; null: an older worker that reports none. */
  schema: number | null;
  /** export_format_version in the export's vault.yaml; null: none named (format 1, before C-1). */
  format: number | null;
  failExport?: string;
};

function door(name: string, d: Door, engineSchema = 35) {
  const root = join(tmp, name);
  const cloud = join(root, "work/cloud");
  const core = join(root, "work/parachute-core/packages/vault/core/src");
  const bin = join(root, "bin");
  const prof = join(root, "prof");
  const state = join(root, "state.json");
  const events = join(root, "events.log");
  for (const dir of [join(cloud, "deploy/personal"), join(cloud, "scripts"), join(cloud, "workers/vault"), join(cloud, "workers/identity"), core, bin, prof, join(root, "home")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(core, "schema.ts"), `export const SCHEMA_VERSION = ${engineSchema};\n`);
  for (const f of ["deploy.sh", "schema-guard.sh", "render.sh", "wr", "nip98.ts", "vault.toml.tmpl", "identity.toml.tmpl"]) {
    cpSync(join(ROOT, "deploy/personal", f), join(cloud, "deploy/personal", f));
  }
  writeFileSync(
    join(cloud, "scripts/core-source.env"),
    `PARACHUTE_CORE_REF="0000000"\nPARACHUTE_CORE_VERSION="0.9.1-pre.1"\nCORE_ENGINE_DIR="packages/vault/core"\n`,
  );
  for (const s of ["follow-pins.sh", "materialize-vault-core.sh", "materialize-door-contract.sh"]) {
    writeFileSync(join(cloud, "scripts", s), "#!/usr/bin/env bash\nexit 0\n");
  }
  // nip98.ts signs with the identity worker's own Schnorr package.
  symlinkSync(join(ROOT, "workers/identity/node_modules"), join(cloud, "workers/identity/node_modules"));
  writeFileSync(join(cloud, ".gitignore"), "node_modules\n*.gen.toml\n");
  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", cloud, ...args], { env: { ...process.env, ...GIT_ENV }, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  git(["init", "-q"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "door"]);

  writeFileSync(state, JSON.stringify(d));
  writeFileSync(events, "");
  const profile = join(prof, "profile.env");
  writeFileSync(profile, `ACCOUNT_ID=0123456789abcdef0123456789abcdef\nPREFIX=${PREFIX}\nWORKERS_SUBDOMAIN=${SUB}\nOWNER_PUBKEY=rehearsal\n`);

  // bun: `bun install` is a no-op here; everything else (nip98.ts, bun -e) is the real bun.
  writeFileSync(join(bin, "bun"), `#!/usr/bin/env bash\n[ "\${1:-}" = install ] && exit 0\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
  // wrangler, as `wr` calls it without a sealed job: $REAL_BUNX wrangler ...
  writeFileSync(
    join(bin, "real-bunx"),
    `#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
assert a[0] == "wrangler", a
sub = a[1:]
def log(s):
    open(${JSON.stringify(events)}, "a").write(s + "\\n")
if sub[:3] == ["r2", "bucket", "create"]: print("Created bucket"); sys.exit(0)
if sub[:2] == ["d1", "list"]: print(json.dumps([{"name": "${PREFIX}-identity", "uuid": "11111111-2222-4333-8444-555555555555"}])); sys.exit(0)
if sub[:2] == ["d1", "migrations"]: log("WRANGLER:d1-migrations"); print("No migrations to apply!"); sys.exit(0)
if sub[:1] == ["deploy"]:
    w = os.path.basename(os.getcwd())
    log("WRANGLER:deploy:" + w)
    if w == "vault":
        st = json.load(open(${JSON.stringify(state)})); st["deployed"] = True; json.dump(st, open(${JSON.stringify(state)}, "w"))
    print("Current Version ID: v-new"); sys.exit(0)
if sub[:2] == ["secret", "put"]: sys.stdin.read(); print("Success"); sys.exit(0)
sys.stderr.write("unexpected wrangler call: %s\\n" % sub); sys.exit(1)
`,
  );
  // curl: the door. Logs each request; writes -o; prints -w's %{http_code}.
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env python3
import io, json, sys, tarfile
argv = sys.argv[1:]
method, out, wfmt, conf, data, url = "GET", None, None, None, None, None
i = 0
while i < len(argv):
    x = argv[i]
    if x == "-X": method = argv[i + 1]; i += 2
    elif x == "-o": out = argv[i + 1]; i += 2
    elif x == "-w": wfmt = argv[i + 1]; i += 2
    elif x == "-K": conf = open(argv[i + 1]).read(); i += 2
    elif x in ("-d", "--data"): data = argv[i + 1]; method = "POST" if method == "GET" else method; i += 2
    elif x in ("-m", "--max-time", "-H", "-D"): i += 2
    elif x.startswith("-"): i += 1
    else: url = x; i += 1
st = json.load(open(${JSON.stringify(state)}))
ID = "https://${PREFIX}-identity.${SUB}.workers.dev"
V = "https://${PREFIX}-vault.${SUB}.workers.dev"
path = url.split(".workers.dev", 1)[1]
open(${JSON.stringify(events)}, "a").write("CURL:%s:%s\\n" % (method, path))
auth = conf or ""
def answer(code, body=b""):
    if isinstance(body, (dict, list)): body = json.dumps(body).encode()
    if out and out != "/dev/null": open(out, "wb").write(body)
    elif not out: sys.stdout.buffer.write(body)
    if wfmt: sys.stdout.write(wfmt.replace("%{http_code}", str(code)))
    sys.exit(0)
if not st["deployed"]: answer(404, b"There is nothing here yet")
if url in (V + "/health", ID + "/health"): answer(200, {"status": "ok"})
if url == ID + "/account/token" and method == "POST":
    answer(200, {"token": "${ACCT_TOKEN}"}) if "Authorization: Nostr " in auth else answer(401, {"error": "unauthorized"})
if url.startswith(ID + "/account/vaults"):
    if "Bearer ${ACCT_TOKEN}" not in auth: answer(401, {"error": "unauthorized"})
    if url == ID + "/account/vaults": answer(200, {"vaults": [{"name": n} for n in st["vaults"]]})
    n = url[len(ID + "/account/vaults/"):].split("/")[0]
    answer(200, {"vault_token": "vt-secret-" + n})
if url.startswith(V + "/vault/"):
    n, rest = url[len(V + "/vault/"):].split("/", 1)
    if "Bearer vt-secret-" + n not in auth: answer(401, {"error": "unauthorized"})
    if rest == "api/vault":
        b = {"name": n, "description": None}
        if st["schema"] is not None: b["schema_version"] = st["schema"]
        answer(200, b)
    if rest == "api/export":
        if st.get("failExport") == n: answer(500, {"error": "internal"})
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as t:
            meta = ("name: %s\\n" % n) + ("export_format_version: %d\\n" % st["format"] if st["format"] is not None else "")
            for name, text in (("./.parachute/vault.yaml", meta), ("Notes/hello.md", "hello\\n")):
                b = text.encode(); ti = tarfile.TarInfo(name); ti.size = len(b); t.addfile(ti, io.BytesIO(b))
        answer(200, buf.getvalue())
answer(404, {"error": "not_found"})
`,
  );
  for (const f of ["bun", "real-bunx", "curl"]) chmodSync(join(bin, f), 0o755);

  const env = {
    HOME: join(root, "home"),
    PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
    REAL_BUNX: join(bin, "real-bunx"),
    WR_TRIES: "1",
    WR_RETRY_S: "0",
    TMPDIR: tmp,
    ...GIT_ENV,
  };
  const run = (...flags: string[]) => {
    const r = Bun.spawnSync(["bash", join(cloud, "deploy/personal/deploy.sh"), profile, join(root, "evidence"), ...flags], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = r.stdout.toString(), err = r.stderr.toString();
    return { code: r.exitCode, out, err, all: `stdout:\n${out}\nstderr:\n${err}` };
  };
  const exportsDir = join(prof, "private/pre-upgrade-exports");
  return {
    run,
    events: () => readFileSync(events, "utf8").trim().split("\n").filter(Boolean),
    tars: () => (existsSync(exportsDir) ? readdirSync(exportsDir).flatMap((d) => readdirSync(join(exportsDir, d))) : []),
  };
}

const deployedVault = (ev: string[]) => ev.indexOf("WRANGLER:deploy:vault");
const exportsOf = (ev: string[]) => ev.filter((e) => e.endsWith("/api/export"));

describe("deploy/personal/deploy.sh: a one-way schema upgrade", () => {
  it("a fresh install is never asked: no sign-in, no export, deploys", () => {
    const fx = door("fresh", { deployed: false, vaults: [], schema: null, format: null });
    const r = fx.run();
    expect(r.code, r.all).toBe(0);
    expect(r.out).toContain("fresh install");
    expect(r.err).not.toContain("ONE-WAY");
    const ev = fx.events();
    expect(ev.some((e) => e.includes("/account/"))).toBe(false);
    expect(deployedVault(ev)).toBeGreaterThan(-1);
  }, 60_000);

  it("an older worker (no schema_version) without --confirm-schema-upgrade: warns and refuses before any change", () => {
    const fx = door("older-no-flag", { deployed: true, vaults: ["notes", "podcast"], schema: null, format: 2 });
    const r = fx.run();
    expect(r.code, r.all).toBe(2);
    expect(r.err).toContain("ONE-WAY UPGRADE");
    expect(r.err).toContain("--confirm-schema-upgrade");
    const ev = fx.events();
    expect(deployedVault(ev)).toBe(-1);
    expect(ev.some((e) => e.startsWith("WRANGLER:"))).toBe(false);
    expect(exportsOf(ev)).toEqual([]);
  }, 60_000);

  it("an older schema with --confirm-schema-upgrade: exports every vault first, then deploys", () => {
    const fx = door("older-confirmed", { deployed: true, vaults: ["notes", "podcast"], schema: 32, format: 2 });
    const r = fx.run("--confirm-schema-upgrade");
    expect(r.code, r.all).toBe(0);
    const ev = fx.events();
    const ex = exportsOf(ev).map((e) => ev.indexOf(e));
    expect(ex).toHaveLength(2);
    expect(deployedVault(ev)).toBeGreaterThan(Math.max(...ex));
    expect(fx.tars().sort()).toEqual(["notes.tar", "podcast.tar"]);
    // tokens never reach the output
    expect(r.all).not.toContain(ACCT_TOKEN);
    expect(r.all).not.toContain("vt-secret-");
  }, 60_000);

  it("an export that fails refuses the upgrade: nothing deployed", () => {
    const fx = door("export-fails", { deployed: true, vaults: ["notes", "podcast"], schema: 32, format: 2, failExport: "podcast" });
    const r = fx.run("--confirm-schema-upgrade");
    expect(r.code, r.all).toBe(2);
    expect(r.err).toContain("exporting vault podcast answered 500");
    expect(fx.events().some((e) => e.startsWith("WRANGLER:"))).toBe(false);
  }, 60_000);

  it("a worker from before format 2 exports (C-1) refuses unless --allow-format-1-export", () => {
    const fx = door("pre-c1", { deployed: true, vaults: ["notes"], schema: null, format: null });
    const r = fx.run("--confirm-schema-upgrade");
    expect(r.code, r.all).toBe(2);
    expect(r.err).toContain("predates format 2 exports");
    expect(r.err).toContain("--allow-format-1-export");
    expect(fx.events().some((e) => e.startsWith("WRANGLER:"))).toBe(false);
    expect(fx.tars()).toEqual(["notes.tar"]); // the format 1 export is kept either way

    const r2 = fx.run("--confirm-schema-upgrade", "--allow-format-1-export");
    expect(r2.code, r2.all).toBe(0);
    expect(deployedVault(fx.events())).toBeGreaterThan(-1);
  }, 60_000);

  it("the same schema: no question, no export, deploys", () => {
    const fx = door("same", { deployed: true, vaults: ["notes"], schema: 35, format: 4 });
    const r = fx.run();
    expect(r.code, r.all).toBe(0);
    expect(r.err).not.toContain("ONE-WAY");
    expect(exportsOf(fx.events())).toEqual([]);
    expect(deployedVault(fx.events())).toBeGreaterThan(-1);
  }, 60_000);

  it("a deployed schema newer than this checkout's engine refuses (an older worker over migrated vaults)", () => {
    const fx = door("newer-deployed", { deployed: true, vaults: ["notes"], schema: 35, format: 4 }, 32);
    const r = fx.run("--confirm-schema-upgrade");
    expect(r.code, r.all).toBe(2);
    expect(r.err).toContain("newer than this checkout's engine");
    expect(fx.events().some((e) => e.startsWith("WRANGLER:"))).toBe(false);
  }, 60_000);

  it("an unknown flag is refused", () => {
    const fx = door("bad-flag", { deployed: false, vaults: [], schema: null, format: null });
    const r = fx.run("--confirm-schema");
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown flag");
  });
});
