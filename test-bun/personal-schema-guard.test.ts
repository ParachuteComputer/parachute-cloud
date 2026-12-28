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
  for (const f of ["deploy.sh", "schema-guard.sh", "render.sh", "profile.sh", "wr", "nip98.ts", "vault.toml.tmpl", "identity.toml.tmpl"]) {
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

/**
 * Pure-stdlib offline harness for WS-2 hardening checks: needs zero node_modules.
 * Exercises the real deploy.sh, schema-guard.sh, render.sh, vault-limit.sh, and wr scripts.
 */
function makeSandbox(name: string) {
  const root = join(tmp, name);
  const cloud = join(root, "work/cloud");
  const core = join(root, "work/parachute-core/packages/vault/core/src");
  const bin = join(root, "bin");
  const prof = join(root, "prof");
  const home = join(root, "home");
  for (const d of [join(cloud, "deploy/personal"), join(cloud, "scripts"), join(cloud, "workers/vault"), join(cloud, "workers/identity"), core, bin, prof, home]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(core, "schema.ts"), `export const SCHEMA_VERSION = 35;\n`);
  for (const f of ["deploy.sh", "schema-guard.sh", "render.sh", "profile.sh", "vault-limit.sh", "wr", "nip98.ts", "vault.toml.tmpl", "identity.toml.tmpl"]) {
    cpSync(join(ROOT, "deploy/personal", f), join(cloud, "deploy/personal", f));
  }
  writeFileSync(
    join(cloud, "scripts/core-source.env"),
    `PARACHUTE_CORE_REF="0000000"\nPARACHUTE_CORE_VERSION="0.9.1-pre.2"\nCORE_ENGINE_DIR="packages/vault/core"\n`,
  );
  for (const s of ["follow-pins.sh", "materialize-vault-core.sh", "materialize-door-contract.sh"]) {
    writeFileSync(join(cloud, "scripts", s), "#!/usr/bin/env bash\nexit 0\n");
  }
  writeFileSync(join(cloud, ".gitignore"), "*.gen.toml\n");
  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", cloud, ...args], { env: { ...process.env, ...GIT_ENV }, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  git(["init", "-q"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "door"]);
  return { root, cloud, bin, prof, home };
}

describe("WS-2 hardening: schema-guard.sh offline (zero node_modules)", () => {
  function runGuard(name: string, opts: { schemaVal: unknown; format: number | null; target?: number; confirm?: boolean }) {
    const sb = makeSandbox(name);
    const priv = join(sb.prof, "private");
    mkdirSync(priv, { recursive: true });
    writeFileSync(join(priv, "owner.key"), "1".repeat(64) + "\n", { mode: 0o600 });
    writeFileSync(
      join(sb.bin, "bun"),
      `#!/usr/bin/env python3
import os, sys
if len(sys.argv) >= 3 and sys.argv[1].endswith("nip98.ts") and sys.argv[2] == "header":
    out = sys.argv[6]
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, b'header = "Authorization: Nostr fake"\\n')
    os.close(fd)
    sys.exit(0)
os.execv(${JSON.stringify(process.execPath)}, [${JSON.stringify(process.execPath)}] + sys.argv[1:])
`,
    );
    writeFileSync(
      join(sb.bin, "curl"),
      `#!/usr/bin/env python3
import io, json, sys, tarfile
argv = sys.argv[1:]
out = wfmt = None
url = ""
i = 0
while i < len(argv):
    x = argv[i]
    if x == "-o": out = argv[i + 1]; i += 2
    elif x == "-w": wfmt = argv[i + 1]; i += 2
    elif x in ("-X", "-K", "-d", "--data", "-m", "--max-time", "-H", "-D"): i += 2
    elif x.startswith("-"): i += 1
    else: url = x; i += 1
def answer(code, body=b""):
    if isinstance(body, (dict, list)): body = json.dumps(body).encode()
    if out and out != "/dev/null": open(out, "wb").write(body)
    elif not out: sys.stdout.buffer.write(body)
    if wfmt: sys.stdout.write(wfmt.replace("%{http_code}", str(code)))
    sys.exit(0)
if url.endswith("/health"): answer(200, {"status": "ok"})
if url.endswith("/account/token"): answer(200, {"token": "tok"})
if url.endswith("/account/vaults"): answer(200, {"vaults": [{"name": "notes"}]})
if url.endswith("/token"): answer(200, {"vault_token": "vt"})
if url.endswith("/api/vault"): answer(200, {"name": "notes", "schema_version": json.loads(${JSON.stringify(JSON.stringify(opts.schemaVal))})})
if url.endswith("/api/export"):
    fmt = json.loads(${JSON.stringify(JSON.stringify(opts.format))})
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as t:
        meta = "name: notes\\n" + (f"export_format_version: {fmt}\\n" if fmt is not None else "")
        for nm, txt in (("./.parachute/vault.yaml", meta), ("Notes/a.md", "hi\\n")):
            b = txt.encode(); ti = tarfile.TarInfo(nm); ti.size = len(b); t.addfile(ti, io.BytesIO(b))
    answer(200, buf.getvalue())
answer(404, {})
`,
    );
    chmodSync(join(sb.bin, "bun"), 0o755);
    chmodSync(join(sb.bin, "curl"), 0o755);
    const r = Bun.spawnSync(
      ["bash", join(sb.cloud, "deploy/personal/schema-guard.sh"), "https://id.sub.workers.dev", "https://v.sub.workers.dev", String(opts.target ?? 35), priv],
      {
        env: {
          HOME: sb.home,
          PATH: `${sb.bin}:/usr/local/bin:/usr/bin:/bin`,
          CONFIRM_SCHEMA_UPGRADE: opts.confirm ? "1" : "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  }

  it("recognizes format-4 exports cleanly on a confirmed one-way upgrade", () => {
    const r = runGuard("ws2-fmt4", { schemaVal: 32, format: 4, target: 35, confirm: true });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("format 4 (current)");
    expect(r.out).toContain("going on with the one-way upgrade to schema 35");
  });

  it("keeps format-2 compatibility for older doors", () => {
    const r = runGuard("ws2-fmt2", { schemaVal: 32, format: 2, target: 35, confirm: true });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("format 2)");
  });

  it("treats boolean schema_version as invalid (not integer 1) and warns cleanly instead of crashing", () => {
    const rTrue = runGuard("ws2-bool-true", { schemaVal: true, format: 4, target: 35, confirm: false });
    expect(rTrue.code, rTrue.err).toBe(2);
    expect(rTrue.err).toContain("ONE-WAY UPGRADE");
    expect(rTrue.err).toContain("an older schema (it reports none)");
    expect(rTrue.err).not.toContain("integer expression expected");
    expect(rTrue.err).not.toContain("newer than this checkout");

    const rFalse = runGuard("ws2-bool-false", { schemaVal: false, format: 4, target: 35, confirm: true });
    expect(rFalse.code, rFalse.err).toBe(0);
    expect(rFalse.err).toContain("an older schema (it reports none)");
    expect(rFalse.err).not.toContain("integer expression expected");
  });
});

describe("WS-2 hardening: deploy.sh --dry-run and diagnostics (zero node_modules)", () => {
  const OWNER = "a".repeat(64);
  const ACCT = "0123456789abcdef0123456789abcdef";

  it("dry-run succeeds for Profile A (PUBLIC_DOMAIN) with zero wrangler calls and clear DNS warning", () => {
    const sb = makeSandbox("ws2-dry-a");
    const wrLog = join(sb.root, "wr.log");
    writeFileSync(wrLog, "");
    writeFileSync(join(sb.bin, "real-bunx"), `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(wrLog)}\nexit 99\n`);
    chmodSync(join(sb.bin, "real-bunx"), 0o755);
    const profile = join(sb.prof, "a.env");
    writeFileSync(profile, `ACCOUNT_ID=${ACCT}\nPREFIX=my-door-a\nWORKERS_SUBDOMAIN=example\nOWNER_PUBKEY=${OWNER}\nOWNER_PLAN=power\nPUBLIC_DOMAIN=PARACHUTE.UNFORCED.DEV\n`);
    const r = Bun.spawnSync(["bash", join(sb.cloud, "deploy/personal/deploy.sh"), profile, "--dry-run"], {
      env: { HOME: sb.home, PATH: `${sb.bin}:${process.env.PATH}`, REAL_BUNX: join(sb.bin, "real-bunx"), TMPDIR: sb.root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    const out = r.stdout.toString();
    expect(out).toContain("dry-run");
    expect(out).toContain("parachute.unforced.dev");
    expect(out).toContain("replaces any existing DNS record");
    expect(out).toContain("DELETE /accounts/");
    expect(readFileSync(wrLog, "utf8")).toBe("");
    expect(existsSync(join(sb.cloud, "workers/identity/wrangler.personal.gen.toml"))).toBe(false);
    expect(existsSync(join(sb.cloud, "workers/vault/wrangler.personal.gen.toml"))).toBe(false);
  });

  it("takes the README's quoted admin list (ADMIN_PUBKEYS=\"a, b\") through deploy.sh to render (T-1137)", () => {
    const sb = makeSandbox("ws2-dry-list");
    const profile = join(sb.prof, "list.env");
    writeFileSync(profile, `ACCOUNT_ID=${ACCT}\nPREFIX=my-door-l\nWORKERS_SUBDOMAIN=example\nOWNER_PUBKEY=${OWNER}\nADMIN_PUBKEYS="${"b".repeat(64)}, ${"c".repeat(64)}"\nOWNER_PLAN=power\n`);
    const r = Bun.spawnSync(["bash", join(sb.cloud, "deploy/personal/deploy.sh"), profile, "--dry-run"], {
      env: { HOME: sb.home, PATH: `${sb.bin}:${process.env.PATH}`, TMPDIR: sb.root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(r.stdout.toString()).toContain("dry-run complete");
  });

  it("dry-run succeeds for Profile B (workers.dev-only, omitted ADMIN_PUBKEYS, rehearsal) with zero wrangler calls", () => {
    const sb = makeSandbox("ws2-dry-b");
    const wrLog = join(sb.root, "wr.log");
    writeFileSync(wrLog, "");
    writeFileSync(join(sb.bin, "real-bunx"), `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(wrLog)}\nexit 99\n`);
    chmodSync(join(sb.bin, "real-bunx"), 0o755);
    const profile = join(sb.prof, "b.env");
    writeFileSync(profile, `ACCOUNT_ID=${ACCT}\nPREFIX=third-party-door\nOWNER_PUBKEY=rehearsal\nOWNER_PLAN=standard\n`);
    const r = Bun.spawnSync(["bash", join(sb.cloud, "deploy/personal/deploy.sh"), profile, "--dry-run"], {
      env: { HOME: sb.home, PATH: `${sb.bin}:${process.env.PATH}`, REAL_BUNX: join(sb.bin, "real-bunx"), TMPDIR: sb.root },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    const out = r.stdout.toString();
    expect(out).toContain("dry-run");
    expect(out).toContain("third-party-door");
    expect(out).not.toContain("replaces any existing DNS record");
    expect(readFileSync(wrLog, "utf8")).toBe("");
    expect(existsSync(join(sb.prof, "private"))).toBe(false);
    expect(existsSync(join(sb.cloud, "workers/identity/wrangler.personal.gen.toml"))).toBe(false);
  });

  it("refuses upfront when python3 is missing", () => {
    const sb = makeSandbox("ws2-no-py");
    const bare = join(sb.root, "bare-bin");
    mkdirSync(bare, { recursive: true });
    for (const tool of ["bash", "tr", "dirname", "basename", "date", "mkdir", "chmod", "cat", "rm", "mktemp", "git", "curl"]) {
      const p = Bun.which(tool);
      if (p) symlinkSync(p, join(bare, tool));
    }
    const profile = join(sb.prof, "p.env");
    writeFileSync(profile, `ACCOUNT_ID=${ACCT}\nPREFIX=no-py-door\nWORKERS_SUBDOMAIN=sub\nOWNER_PUBKEY=${OWNER}\n`);
    const r = Bun.spawnSync(["bash", join(sb.cloud, "deploy/personal/deploy.sh"), profile, "--dry-run"], {
      env: { HOME: sb.home, PATH: bare },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("python3");
  });

  it("fails immediately with stderr tail when nip98.ts keygen fails (does not fall through to render.sh)", () => {
    const sb = makeSandbox("ws2-keygen-fail");
    writeFileSync(join(sb.bin, "bun"), `#!/usr/bin/env bash\nif [ "\${1:-}" = install ]; then exit 0; fi\nif [ "\${2:-}" = keygen ]; then echo "boom-keygen-detail" >&2; exit 1; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(join(sb.bin, "bun"), 0o755);
    const profile = join(sb.prof, "p.env");
    writeFileSync(profile, `ACCOUNT_ID=${ACCT}\nPREFIX=kg-fail-door\nWORKERS_SUBDOMAIN=sub\nOWNER_PUBKEY=rehearsal\n`);
    const r = Bun.spawnSync(["bash", join(sb.cloud, "deploy/personal/deploy.sh"), profile, join(sb.root, "ev")], {
      env: { HOME: sb.home, PATH: `${sb.bin}:/usr/local/bin:/usr/bin:/bin`, TMPDIR: sb.root, ...GIT_ENV },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(1);
    const err = r.stderr.toString();
    expect(err).toContain("boom-keygen-detail");
    expect(err).toContain("failed: nip98.ts keygen");
    expect(err).not.toContain("render.sh");
  });

  it("creates temporary rendered profile with mode 0600 (umask 077) and surfaces bun install stderr tail", () => {
    const sb = makeSandbox("ws2-install-err");
    writeFileSync(join(sb.bin, "bun"), `#!/usr/bin/env bash\nif [ "\${1:-}" = install ]; then echo "install-err-tail-xyz" >&2; exit 1; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(join(sb.bin, "bun"), 0o755);
    const profile = join(sb.prof, "p.env");
    writeFileSync(profile, `ACCOUNT_ID=${ACCT}\nPREFIX=inst-fail-door\nWORKERS_SUBDOMAIN=sub\nOWNER_PUBKEY=${OWNER}\n`);
    const r = Bun.spawnSync(["bash", join(sb.cloud, "deploy/personal/deploy.sh"), profile, join(sb.root, "ev")], {
      env: { HOME: sb.home, PATH: `${sb.bin}:/usr/local/bin:/usr/bin:/bin`, TMPDIR: sb.root, ...GIT_ENV },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("install-err-tail-xyz");
    expect(r.stderr.toString()).toContain("failed: bun install");

    // Verify rendered profile mode is 0600 when render.sh inspects it
    const sb2 = makeSandbox("ws2-umask");
    const modeFile = join(sb2.root, "profile-mode");
    writeFileSync(
      join(sb2.cloud, "deploy/personal/render.sh"),
      `#!/usr/bin/env bash\nstat -c '%a' "$3" > ${JSON.stringify(modeFile)}\n`,
    );
    chmodSync(join(sb2.cloud, "deploy/personal/render.sh"), 0o755);
    const p2 = join(sb2.prof, "p2.env");
    writeFileSync(p2, `ACCOUNT_ID=${ACCT}\nPREFIX=umask-door\nWORKERS_SUBDOMAIN=sub\nOWNER_PUBKEY=${OWNER}\n`);
    const r2 = Bun.spawnSync(["bash", join(sb2.cloud, "deploy/personal/deploy.sh"), p2, "--dry-run"], {
      env: { HOME: sb2.home, PATH: `${sb.bin}:/usr/local/bin:/usr/bin:/bin`, TMPDIR: sb2.root, ...GIT_ENV },
      stdout: "pipe",
      stderr: "pipe",
    });
    // Note: deploy.sh passes --out-dir DIR PROFILE D1 SUB, so $3 is the rendered profile path
    expect(existsSync(modeFile), r2.stderr.toString()).toBe(true);
    expect(readFileSync(modeFile, "utf8").trim()).toBe("600");
  });

  it("refuses a bad profile before it calls the door or Cloudflare, so no bucket or database is left behind", () => {
    const sb = makeSandbox("ws2-bad-profile");
    const calls = join(sb.root, "calls.log");
    writeFileSync(join(sb.bin, "bun"), `#!/usr/bin/env bash\n[ "\${1:-}" = install ] && exit 0\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    for (const f of ["curl", "real-bunx"]) writeFileSync(join(sb.bin, f), `#!/usr/bin/env bash\necho "${f} $*" >> ${JSON.stringify(calls)}\nexit 1\n`);
    for (const f of ["bun", "curl", "real-bunx"]) chmodSync(join(sb.bin, f), 0o755);
    const good = { PREFIX: "bad-profile-door", WORKERS_SUBDOMAIN: "sub", OWNER_PUBKEY: OWNER };
    const run = (over: Record<string, string>) => {
      rmSync(calls, { force: true });
      const profile = join(sb.prof, "p.env");
      writeFileSync(profile, Object.entries({ ACCOUNT_ID: ACCT, ...good, ...over }).map(([k, v]) => `${k}=${v}\n`).join(""));
      const r = Bun.spawnSync(["bash", join(sb.cloud, "deploy/personal/deploy.sh"), profile, join(sb.root, "ev")], {
        env: { HOME: sb.home, PATH: `${sb.bin}:/usr/local/bin:/usr/bin:/bin`, REAL_BUNX: join(sb.bin, "real-bunx"), WR_TRIES: "1", WR_RETRY_S: "0", TMPDIR: sb.root, ...GIT_ENV },
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: r.exitCode, err: r.stderr.toString(), calls: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
    };
    for (const [over, says] of [
      [{ PREFIX: "parachute-x" }, "could name a Parachute Cloud"],
      [{ PUBLIC_DOMAIN: "https://x.example.dev" }, "without a scheme"],
      [{ OWNER_PUBKEY: "nothex" }, "OWNER_PUBKEY is not"],
      [{ OWNER_PLAN: "gold" }, "OWNER_PLAN"],
      [{ VOICE: "loud" }, "VOICE must be"],
      [{ TRUSTED_ISSUERS: "http://cloud.example" }, "TRUSTED_ISSUERS"],
      [{ TRUSTED_ISSUERS: "https://bad-profile-door-identity.sub.workers.dev" }, "this door's own origin"],
      [{ WORKERS_SUBDOMAIN: "Bad_Sub" }, "bad workers.dev subdomain"],
    ] as const) {
      const r = run(over as Record<string, string>);
      expect(r.err).toContain(says);
      expect(r.code, r.err).toBe(2);
      expect(r.calls).toBe("");
    }
    // the same profile without the mistake does go on to call out (so the empty list above means something)
    expect(run({}).calls).not.toBe("");
    expect(existsSync(join(sb.cloud, "workers/identity/wrangler.personal.gen.toml"))).toBe(false);
  });

  it("surfaces stderr tail when wr deploy fails without matching ERROR/✘", () => {
    const sb = makeSandbox("ws2-wr-err");
    writeFileSync(join(sb.bin, "bun"), `#!/usr/bin/env bash\n[ "\${1:-}" = install ] && exit 0\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    writeFileSync(join(sb.bin, "curl"), `#!/usr/bin/env bash\nprintf '404'\n`);
    writeFileSync(
      join(sb.bin, "real-bunx"),
      `#!/usr/bin/env python3
import json, sys
sub = sys.argv[2:]
if sub[:3] == ["r2", "bucket", "create"]: print("Created bucket"); sys.exit(0)
if sub[:2] == ["d1", "list"]: print(json.dumps([{"name": "wr-err-door-identity", "uuid": "11111111-2222-4333-8444-555555555555"}])); sys.exit(0)
if sub[:1] == ["deploy"]: sys.stderr.write("unexpected socket hangup during upload\\n"); sys.exit(1)
sys.exit(1)
`,
    );
    for (const f of ["bun", "curl", "real-bunx"]) chmodSync(join(sb.bin, f), 0o755);
    const profile = join(sb.prof, "p.env");
    writeFileSync(profile, `ACCOUNT_ID=${ACCT}\nPREFIX=wr-err-door\nWORKERS_SUBDOMAIN=sub\nOWNER_PUBKEY=${OWNER}\n`);
    const r = Bun.spawnSync(["bash", join(sb.cloud, "deploy/personal/deploy.sh"), profile, join(sb.root, "ev")], {
      env: { HOME: sb.home, PATH: `${sb.bin}:/usr/local/bin:/usr/bin:/bin`, REAL_BUNX: join(sb.bin, "real-bunx"), WR_TRIES: "1", TMPDIR: sb.root, ...GIT_ENV },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("unexpected socket hangup during upload");
    expect(r.stderr.toString()).toContain("failed: vault deploy");
  });
});

describe("WS-2 hardening: vault-limit.sh checks config match and parses JSON properly", () => {
  const OWNER = "a".repeat(64);
  const ACCT = "0123456789abcdef0123456789abcdef";
  const D1 = "11111111-2222-4333-8444-555555555555";
  const OTHER_D1 = "99999999-2222-4333-8444-555555555555";

  function setup(name: string, cfgPrefix: string, cfgD1: string, profileExtra: string, wrStdout: string) {
    const sb = makeSandbox(name);
    const wrLog = join(sb.root, "wr.log");
    writeFileSync(wrLog, "");
    writeFileSync(
      join(sb.cloud, "workers/identity/wrangler.personal.gen.toml"),
      `name = "${cfgPrefix}-identity"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "${cfgPrefix}-identity"\ndatabase_id = "${cfgD1}"\n`,
    );
    writeFileSync(
      join(sb.bin, "bun"),
      `#!/usr/bin/env python3
import os, sys
if len(sys.argv) >= 3 and sys.argv[1].endswith("nip98.ts") and sys.argv[2] == "hex":
    print(sys.argv[3].lower())
    sys.exit(0)
os.execv(${JSON.stringify(process.execPath)}, [${JSON.stringify(process.execPath)}] + sys.argv[1:])
`,
    );
    writeFileSync(
      join(sb.bin, "real-bunx"),
      `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(wrLog)}\nprintf '%s' ${JSON.stringify(wrStdout)}\n`,
    );
    chmodSync(join(sb.bin, "bun"), 0o755);
    chmodSync(join(sb.bin, "real-bunx"), 0o755);
    const profile = join(sb.prof, "p.env");
    writeFileSync(profile, `ACCOUNT_ID=${ACCT}\nPREFIX=limit-door\nOWNER_PUBKEY=${OWNER}\n${profileExtra}\n`);
    const r = Bun.spawnSync(["bash", join(sb.cloud, "deploy/personal/vault-limit.sh"), profile, "25"], {
      env: { HOME: sb.home, PATH: `${sb.bin}:/usr/local/bin:/usr/bin:/bin`, REAL_BUNX: join(sb.bin, "real-bunx"), TMPDIR: sb.root },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), wrCalls: readFileSync(wrLog, "utf8") };
  }

  it("refuses before calling wr when database_name does not match profile PREFIX", () => {
    const r = setup("ws2-vl-name", "wrong-door", D1, "", '[{"success":true,"meta":{"changes":1}}]');
    expect(r.code).toBe(2);
    expect(r.err).toContain("refused");
    expect(r.wrCalls).toBe("");
  });

  it("refuses before calling wr when database_id does not match profile D1_ID", () => {
    const r = setup("ws2-vl-id", "limit-door", OTHER_D1, `D1_ID=${D1}`, '[{"success":true,"meta":{"changes":1}}]');
    expect(r.code).toBe(2);
    expect(r.err).toContain("database_id");
    expect(r.wrCalls).toBe("");
  });

  it("parses real D1 JSON with bun and rejects success=false even if text contains changes: 1", () => {
    const ok = setup("ws2-vl-ok", "limit-door", D1, `D1_ID=${D1}`, '[{"results":[],"success":true,"meta":{"changes":1}}]');
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain("vault limit: 25");

    const spoof = setup(
      "ws2-vl-spoof",
      "limit-door",
      D1,
      `D1_ID=${D1}`,
      '[{"results":[{"changes": 1}],"success":false,"meta":{"changes":0}}]',
    );
    expect(spoof.code).toBe(1);
    expect(spoof.err).toContain("failed");
  });
});
