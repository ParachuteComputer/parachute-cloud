/**
 * T-573 route-cutover helper (`scripts/release/cutover-mcp-routes.sh`) and `prod-job.sh`
 * `CUTOVER_DROP_MCP_ROUTES=1` mode: verifies exact trigger-diff gating, zero-downtime cutover order
 * (identity deploy -> delete exact 2 my./mcp* routes -> vault deploy -> EXPECT_MY_MCP=account smoke-prod),
 * sealed child-key hygiene (token on stdin, never in curl argv), and routes-first rollback.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CUTOVER = join(ROOT, "scripts", "release", "cutover-mcp-routes.sh");
const PROD_JOB = join(ROOT, "scripts", "release", "prod-job.sh");

const tmp = mkdtempSync(join(tmpdir(), "cutover-mcp-routes-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const ACCOUNT_ID = "d5d7c8646c3b69ce9f16bfd12ecbe98a";
const ZONE_ID = "zone-parachute-1234567890abcdef";
const OLD_VAULT = "7a62e925-0b2c-4b6c-9d5c-0fb0eab55b35";
const OLD_ID = "2037efa6-7066-417e-83f0-19ce9e52198f";
const NEW_ID = "11111111-2222-4333-8444-555555555555";
const NEW_VAULT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ROUTE_1 = "my.parachute.computer/mcp*";
const ROUTE_2 = "my.parachute.computer/.well-known/oauth-protected-resource/mcp*";
const KEEP_ROUTE = "my.parachute.computer/vault/*";

function runGit(cwd: string, args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  }
  return r.stdout.toString().trim();
}

const VAULT_TOML_LIVE = `
name = "parachute-vault-do"
[[routes]]
pattern = "u.parachute.computer"
custom_domain = true
[[routes]]
pattern = "${KEEP_ROUTE}"
zone_name = "parachute.computer"
[[routes]]
pattern = "${ROUTE_1}"
zone_name = "parachute.computer"
[[routes]]
pattern = "${ROUTE_2}"
zone_name = "parachute.computer"
`;

const VAULT_TOML_CUTOVER = `
name = "parachute-vault-do"
[[routes]]
pattern = "u.parachute.computer"
custom_domain = true
[[routes]]
pattern = "${KEEP_ROUTE}"
zone_name = "parachute.computer"
`;

const IDENTITY_TOML = `
name = "parachute-identity"
[[routes]]
pattern = "cloud.parachute.computer"
custom_domain = true
[[routes]]
pattern = "my.parachute.computer"
custom_domain = true
[triggers]
crons = ["30 3 * * *"]
`;

/** Build a minimal synthetic git repo with `live` and `new` commits for verify-diff tests. */
function makeTriggerRepo(name: string, liveVault: string, newVault: string, liveId = IDENTITY_TOML, newId = IDENTITY_TOML) {
  const dir = join(tmp, `repo-${name}`);
  mkdirSync(join(dir, "workers/vault"), { recursive: true });
  mkdirSync(join(dir, "workers/identity"), { recursive: true });
  runGit(dir, ["init", "-q"]);
  writeFileSync(join(dir, "workers/vault/wrangler.toml"), liveVault);
  writeFileSync(join(dir, "workers/identity/wrangler.toml"), liveId);
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-q", "-m", "live"]);
  const liveRef = runGit(dir, ["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "workers/vault/wrangler.toml"), newVault);
  writeFileSync(join(dir, "workers/identity/wrangler.toml"), newId);
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-q", "--allow-empty", "-m", "new"]);
  const newRef = runGit(dir, ["rev-parse", "HEAD"]);
  return { dir, liveRef, newRef };
}

/**
 * Create a self-contained rehearsal environment for `cutover-mcp-routes.sh` and `prod-job.sh` with mocked
 * Cloudflare API (`curl`), mocked `wrangler` (`REAL_BUNX`), mocked `bun` (for `health-report.ts` and
 * `smoke-prod.ts`), and mocked `sealed/cli.py`. Every significant action appends a chronological line to
 * `events.log`.
 */
function makeRehearsal(name: string, opts: {
  failDeletePattern?: string;
  /** Cloudflare deletes this route but the answer never arrives (curl times out): the delete is committed. */
  lostDeletePattern?: string;
  failVaultDeploy?: boolean;
  /** The identity upload fails (after the vault deployed, on the normal path). */
  failIdentityDeploy?: boolean;
  failSmokeProd?: boolean;
  /** The normal release (no route cutover): the new commit changes no trigger, and the real deploy-prod.sh runs. */
  normal?: boolean;
  /** Override the lines written to staging SUMMARY.txt (default: all required suites PASS for wantSha). */
  stagingSummary?: (wantSha: string) => string[];
  routes?: Array<{ id: string; pattern: string; script: string }>;
  /** The pinned engine's SCHEMA_VERSION (core schema.ts); default 32, the schema production's vault runs. */
  schema?: number;
} = {}) {
  const root = join(tmp, `rehearsal-${name}`);
  const home = join(root, "home");
  const bin = join(root, "bin");
  const state = join(root, "state");
  const evid = join(root, "evid");
  const stg = join(root, "stg");
  const work = join(root, "work");
  const cloud = join(work, "cloud");
  const originBare = join(root, "origin.git");
  const core = join(work, "parachute-core");
  const hub = join(work, "parachute-hub");
  const app = join(work, "parachute");
  for (const d of [
    join(home, "Code/uni-ops/sealed"),
    bin,
    state,
    evid,
    stg,
    join(cloud, "scripts/release"),
    join(cloud, "workers/identity"),
    join(cloud, "workers/vault"),
    core,
    hub,
    app,
  ]) {
    mkdirSync(d, { recursive: true });
  }

  const eventsFile = join(state, "events.log");
  const routesFile = join(state, "routes.json");
  const liveVersionsFile = join(state, "live-versions.json");
  const curlArgvFile = join(state, "curl-argv.log");
  const curlStdinFile = join(state, "curl-stdin.log");
  const secretToken = "sealed-secret-routes-key-999999";

  writeFileSync(eventsFile, "");
  writeFileSync(
    routesFile,
    JSON.stringify(
      opts.routes ?? [
        { id: "rt-vault", pattern: KEEP_ROUTE, script: "parachute-vault-do" },
        { id: "rt-mcp-1", pattern: ROUTE_1, script: "parachute-vault-do" },
        { id: "rt-mcp-2", pattern: ROUTE_2, script: "parachute-vault-do" },
      ],
    ),
  );
  writeFileSync(
    liveVersionsFile,
    JSON.stringify({ "parachute-vault-do": OLD_VAULT, "parachute-identity": OLD_ID, edge: OLD_ID }),
  );

  // Build pinned sibling git repos (core, hub, app) and cloud checkout + bare origin.
  const initPin = (dir: string, label: string) => {
    runGit(dir, ["init", "-q"]);
    writeFileSync(join(dir, "README.md"), `${label}\n`);
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-q", "-m", label]);
    return runGit(dir, ["rev-parse", "HEAD"]);
  };
  mkdirSync(join(core, "packages/vault/core/src"), { recursive: true });
  writeFileSync(join(core, "packages/vault/core/src/schema.ts"), `export const SCHEMA_VERSION = ${opts.schema ?? 32};\n`);
  const coreSha = initPin(core, "core");
  const hubSha = initPin(hub, "hub");
  const appSha = initPin(app, "app");

  // Copy real release scripts into the test cloud checkout.
  for (const f of ["prod-job.sh", "bunx", "check-triggers.sh", "cutover-mcp-routes.sh", "version-at-100.py"]) {
    const dst = join(cloud, "scripts/release", f);
    writeFileSync(dst, readFileSync(join(ROOT, "scripts/release", f), "utf8"));
    chmodSync(dst, f.endsWith(".py") ? 0o644 : 0o755);
  }
  if (opts.normal) {
    const dst = join(cloud, "scripts/deploy-prod.sh");
    writeFileSync(dst, readFileSync(join(ROOT, "scripts/deploy-prod.sh"), "utf8"));
    chmodSync(dst, 0o755);
  }
  // Minimal no-op materialize/build scripts inside the test cloud checkout.
  for (const s of ["materialize-vault-core.sh", "materialize-door-contract.sh", "build-spa.sh"]) {
    const p = join(cloud, "scripts", s);
    writeFileSync(p, `#!/usr/bin/env bash\necho "EVENT prep:${s}" >> ${JSON.stringify(eventsFile)}\n`);
    chmodSync(p, 0o755);
  }
  writeFileSync(join(cloud, "scripts/core-source.env"), `PARACHUTE_CORE_REF="${coreSha}"\nPARACHUTE_CORE_VERSION="0.9.0"\nCORE_ENGINE_DIR="packages/vault/core"\n`);
  writeFileSync(join(cloud, "scripts/door-contract-source.env"), `DOOR_CONTRACT_HUB_REF="${hubSha}"\n`);
  writeFileSync(
    join(cloud, "scripts/spa-source.env"),
    `SPA_APP_REPO="ParachuteComputer/parachute"\nSPA_APP_NAME="parachute"\nSPA_APP_VERSION="0.1.0"\nSPA_APP_REF="${appSha}"\n`,
  );
  writeFileSync(join(cloud, "scripts/staging-account.env"), `STAGING_ACCOUNT_ID="staging-other-account"\n`);
  writeFileSync(join(cloud, "package.json"), JSON.stringify({ name: "@openparachute/cloud", version: "0.0.8-rc.265" }) + "\n");
  writeFileSync(join(cloud, "workers/vault/wrangler.toml"), VAULT_TOML_LIVE);
  writeFileSync(join(cloud, "workers/identity/wrangler.toml"), IDENTITY_TOML);

  runGit(cloud, ["init", "-q"]);
  runGit(cloud, ["add", "."]);
  runGit(cloud, ["commit", "-q", "-m", "prod-live"]);
  const prodLive = runGit(cloud, ["rev-parse", "HEAD"]);

  if (opts.normal) writeFileSync(join(cloud, "README.md"), "a release that changes no trigger\n");
  else writeFileSync(join(cloud, "workers/vault/wrangler.toml"), VAULT_TOML_CUTOVER);
  runGit(cloud, ["add", "."]);
  runGit(cloud, ["commit", "-q", "-m", opts.normal ? "release" : "t573-cutover"]);
  const wantSha = runGit(cloud, ["rev-parse", "HEAD"]);

  // Bare origin remote so `git fetch origin` and `git branch -r --contains $WANT` pass.
  mkdirSync(originBare, { recursive: true });
  runGit(originBare, ["init", "--bare", "-q"]);
  runGit(cloud, ["remote", "add", "origin", originBare]);
  runGit(cloud, ["push", "-q", "origin", "HEAD:refs/heads/door/0.9"]);
  runGit(cloud, ["fetch", "-q", "origin"]);

  // Staging SUMMARY.txt matching prod-job.sh's requirements.
  const defaultSummary = [
    `cloud ${wantSha} on staging: ok`,
    "PASS deploy-staging ok",
    "PASS health-proof ok",
    "PASS health-report-d1 ok",
    "PASS t412-rows ok",
    "PASS smoke-staging ok",
    "PASS opimport ok",
    "PASS one-deploy ok",
    "PASS door-contracts ok",
  ];
  writeFileSync(
    join(stg, "SUMMARY.txt"),
    (opts.stagingSummary ? opts.stagingSummary(wantSha) : defaultSummary).join("\n") + "\n",
  );

  // Operator email file (non-example.com).
  const opFile = join(root, "operator.env");
  writeFileSync(opFile, "DEV_USER_EMAIL=ops@parachute.computer\n");

  // Fake sealed CLI: passes secret key on UNI_SEALED_FD and logs template name.
  const sealedCli = join(home, "Code/uni-ops/sealed/cli.py");
  writeFileSync(
    sealedCli,
    `#!/usr/bin/env python3
import os, sys, tempfile
# argv: cli.py job-child <template> -- <cmd...>
assert sys.argv[1] == "job-child", f"unexpected sealed args: {sys.argv}"
tpl = sys.argv[2]
dash = sys.argv.index("--")
cmd = sys.argv[dash + 1:]
with open(${JSON.stringify(eventsFile)}, "a") as f:
    f.write(f"SEALED:{tpl}\\n")
fd, path = tempfile.mkstemp()
os.write(fd, ${JSON.stringify(secretToken)}.encode())
os.lseek(fd, 0, os.SEEK_SET)
os.unlink(path)
os.set_inheritable(fd, True)
env = os.environ.copy()
env["UNI_SEALED_FD"] = str(fd)
os.execvpe(cmd[0], cmd, env)
`,
  );
  chmodSync(sealedCli, 0o755);

  // Fake REAL_BUNX (handles `wrangler` invocations from scripts/release/bunx and prod-job.sh).
  const realBunx = join(bin, "real-bunx");
  writeFileSync(
    realBunx,
    `#!/usr/bin/env python3
import json, os, sys

args = sys.argv[1:]
assert args and args[0] == "wrangler", f"unexpected bunx args: {args}"
sub = args[1:]
events_path = ${JSON.stringify(eventsFile)}
live_path = ${JSON.stringify(liveVersionsFile)}
fail_vault = ${opts.failVaultDeploy ? "True" : "False"}
fail_identity = ${opts.failIdentityDeploy ? "True" : "False"}

def log(line):
    with open(events_path, "a") as f:
        f.write(line + "\\n")

def read_live():
    with open(live_path) as f:
        return json.load(f)

def write_live(d):
    with open(live_path, "w") as f:
        json.dump(d, f)

def worker_from_cwd():
    toml = os.path.join(os.getcwd(), "wrangler.toml")
    if os.path.exists(toml):
        for line in open(toml):
            if line.strip().startswith("name"):
                return line.split('"')[1]
    return "unknown"

if sub[:2] == ["deployments", "status"]:
    name = sub[sub.index("--name") + 1]
    v = read_live()[name]
    print(json.dumps({"versions": [{"version_id": v, "percentage": 100}]}))
    sys.exit(0)

if sub[:2] == ["d1", "migrations"]:
    log("WRANGLER:d1-migrations")
    print("No migrations to apply!")
    sys.exit(0)

if sub[:2] == ["versions", "upload"]:
    w = worker_from_cwd()
    log(f"WRANGLER:versions-upload:{w}")
    if fail_vault and w == "parachute-vault-do":
        sys.stderr.write("ERROR simulated vault upload failure\\n")
        sys.exit(1)
    if fail_identity and w == "parachute-identity":
        sys.stderr.write("ERROR simulated identity upload failure\\n")
        sys.exit(1)
    vid = ${JSON.stringify(NEW_ID)} if w == "parachute-identity" else ${JSON.stringify(NEW_VAULT)}
    print(f"Version ID: {vid}")
    sys.exit(0)

if sub[:2] == ["versions", "deploy"]:
    spec = sub[2]
    vid = spec.split("@")[0]
    name = sub[sub.index("--name") + 1]
    log(f"WRANGLER:versions-deploy:{name}:{vid}")
    d = read_live()
    d[name] = vid
    if name == "parachute-identity":
        d["edge"] = vid
    write_live(d)
    print(f"Current Version ID: {vid}")
    sys.exit(0)

if sub[:1] == ["rollback"]:
    vid = sub[1]
    name = sub[sub.index("--name") + 1]
    log(f"WRANGLER:rollback:{name}:{vid}")
    d = read_live()
    d[name] = vid
    if name == "parachute-identity":
        d["edge"] = vid
    write_live(d)
    print(f"Rolled back {name} to {vid}")
    sys.exit(0)

sys.stderr.write(f"unexpected wrangler call: {sub}\\n")
sys.exit(1)
`,
  );
  chmodSync(realBunx, 0o755);

  // Fake `bun` (handles `bun install`, `bun scripts/health-report.ts`, `bun scripts/smoke-prod.ts`).
  const fakeBun = join(bin, "bun");
  writeFileSync(
    fakeBun,
    `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  install)
    echo "BUN:install" >> ${JSON.stringify(eventsFile)}
    exit 0
    ;;
  scripts/health-report.ts)
    echo "BUN:health-report" >> ${JSON.stringify(eventsFile)}
    echo "health: ok"
    exit 0
    ;;
  scripts/smoke-prod.ts)
    echo "BUN:smoke-prod:EXPECT_MY_MCP=\${EXPECT_MY_MCP:-}" >> ${JSON.stringify(eventsFile)}
    if [ ${opts.failSmokeProd ? "1" : "0"} = "1" ]; then
      echo "FAIL simulated smoke-prod failure"
      exit 1
    fi
    echo "PASS smoke-prod (EXPECT_MY_MCP=\${EXPECT_MY_MCP:-})"
    exit 0
    ;;
  *)
    echo "unexpected bun call: $*" >&2
    exit 1
    ;;
esac
`,
  );
  chmodSync(fakeBun, 0o755);

  // Fake `curl` (handles Cloudflare API routes endpoints AND prod-job.sh's HTTP checks).
  const fakeCurl = join(bin, "curl");
  writeFileSync(
    fakeCurl,
    `#!/usr/bin/env python3
import json, os, sys

argv = sys.argv[1:]
stdin_text = "" if sys.stdin.isatty() else sys.stdin.read()

with open(${JSON.stringify(curlArgvFile)}, "a") as f:
    f.write(" ".join(argv) + "\\n")
if stdin_text:
    with open(${JSON.stringify(curlStdinFile)}, "a") as f:
        f.write(stdin_text + "---\\n")

events_path = ${JSON.stringify(eventsFile)}
routes_path = ${JSON.stringify(routesFile)}
live_path = ${JSON.stringify(liveVersionsFile)}
fail_del_pattern = ${JSON.stringify(opts.failDeletePattern ?? "")}
lost_del_pattern = ${JSON.stringify(opts.lostDeletePattern ?? "")}

def log(line):
    with open(events_path, "a") as f:
        f.write(line + "\\n")

method = "GET"
data = None
write_out = None
headers = []
url = None
i = 0
while i < len(argv):
    a = argv[i]
    if a == "-X":
        method = argv[i + 1]; i += 2
    elif a in ("--data", "-d"):
        data = argv[i + 1]; i += 2
    elif a == "-w":
        write_out = argv[i + 1]; i += 2
    elif a == "-H":
        headers.append(argv[i + 1]); i += 2
    elif a in ("--max-time", "-o"):
        i += 2
    elif a.startswith("-"):
        i += 1
    else:
        url = a; i += 1

assert url is not None, f"no URL in curl argv: {argv}"

# Cloudflare API endpoints
if "api.cloudflare.com" in url:
    assert "@-" in headers, f"expected -H @- for CF API auth, got {headers}"
    assert "Authorization: Bearer " + ${JSON.stringify(secretToken)} in stdin_text, "missing bearer token on stdin"
    if "/zones?name=" in url:
        log("CF:GET:zones")
        print(json.dumps({"success": True, "result": [{"id": ${JSON.stringify(ZONE_ID)}, "name": "parachute.computer"}]}))
        sys.exit(0)
    if url.endswith("/workers/routes") and method == "GET":
        routes = json.load(open(routes_path))
        log("CF:GET:routes")
        print(json.dumps({"success": True, "result": routes}))
        sys.exit(0)
    if "/workers/routes/" in url and method == "DELETE":
        rid = url.rsplit("/", 1)[-1]
        routes = json.load(open(routes_path))
        target = next((r for r in routes if r["id"] == rid), None)
        if target is None:
            log(f"CF:DELETE-404:{rid}")
            sys.exit(22)
        if fail_del_pattern and target["pattern"] == fail_del_pattern:
            log(f"CF:DELETE-FAIL:{target['pattern']}")
            sys.exit(22)
        routes = [r for r in routes if r["id"] != rid]
        json.dump(routes, open(routes_path, "w"))
        if lost_del_pattern and target["pattern"] == lost_del_pattern:
            log(f"CF:DELETE-LOST:{target['pattern']}")
            sys.exit(28)
        log(f"CF:DELETE:{target['pattern']}:{rid}")
        print(json.dumps({"success": True, "result": {"id": rid}}))
        sys.exit(0)
    if url.endswith("/workers/routes") and method == "POST":
        body = json.loads(data)
        routes = json.load(open(routes_path))
        new_id = f"rt-restored-{len(routes) + 1}"
        routes.append({"id": new_id, "pattern": body["pattern"], "script": body["script"]})
        json.dump(routes, open(routes_path, "w"))
        log(f"CF:POST:{body['pattern']}:{body['script']}")
        print(json.dumps({"success": True, "result": {"id": new_id, "pattern": body["pattern"], "script": body["script"]}}))
        sys.exit(0)
    sys.stderr.write(f"unexpected CF API call: {method} {url}\\n")
    sys.exit(1)

# Production HTTP checks from prod-job.sh
live = json.load(open(live_path))
if url == "https://cloud.parachute.computer/health":
    print(json.dumps({"version": live["edge"]}, separators=(",", ":")))  # compact, as the worker answers (deploy-prod.sh greps it)
    sys.exit(0)
if url == "https://my.parachute.computer/.well-known/parachute-account":
    print(json.dumps({"billing_mode": "open_beta", "capabilities": ["account_delete", "connections"]}))
    sys.exit(0)
if url == "https://my.parachute.computer/.parachute/info":
    print(json.dumps({"version": "0.1.0"}))
    sys.exit(0)

# Status / redirect checks using -w
if write_out is not None:
    if "/ops/snapshot-run" in url or "/ops/vault-import" in url or "/ops/history-import" in url or "/ops/health" in url or "/api/internal/import-status" in url:
        code, redir = "401", ""
    elif "/__test/health-collect" in url:
        code, redir = "404", ""
    elif "u.parachute.computer/health" in url:
        code, redir = "200", ""
    elif "/oauth/authorize" in url:
        code, redir = "302", "https://my.parachute.computer/oauth/authorize?foo=bar"
    elif "u.parachute.computer/vault/" in url:
        if any("text/html" in h for h in headers):
            code, redir = "302", "https://my.parachute.computer/v/t413-probe-none"
        else:
            code, redir = "401", ""
    else:
        code, redir = "200", ""
    out = write_out.replace("%{http_code}", code).replace("%{redirect_url}", redir)
    sys.stdout.write(out)
    sys.exit(0)

sys.stderr.write(f"unexpected curl call: {method} {url}\\n")
sys.exit(1)
`,
  );
  chmodSync(fakeCurl, 0o755);

  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    HOME: home,
    PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
    PY: "python3",
    SEALED: sealedCli,
    SEALED_WORKDIR: join(home, "Code/uni-ops"),
    REAL_BUNX: realBunx,
    UNI_SEALED_ACCOUNT_ID: ACCOUNT_ID,
    CF_ZONE_ID: ZONE_ID,
    OPERATOR_EMAIL_FILE: opFile,
    PROD_LIVE: prodLive,
    EXPECT_LIVE_VAULT: OLD_VAULT,
    EXPECT_LIVE_IDENTITY: OLD_ID,
    SHIM_TRIES: "1",
    SHIM_RETRY_S: "0",
    CUTOVER_TRIES: "1",
    CUTOVER_RETRY_S: "0",
    TMPDIR: join(root, "tmp"),
  };
  mkdirSync(join(root, "tmp"), { recursive: true });

  return {
    root,
    cloud,
    evid,
    stg,
    prodLive,
    wantSha,
    env,
    secretToken,
    events: () => readFileSync(eventsFile, "utf8").trim().split("\n").filter(Boolean),
    routes: () => JSON.parse(readFileSync(routesFile, "utf8")) as Array<{ id: string; pattern: string; script: string }>,
    curlArgv: () => readFileSync(curlArgvFile, "utf8"),
    curlStdin: () => (existsSync(curlStdinFile) ? readFileSync(curlStdinFile, "utf8") : ""),
  };
}

describe("cutover-mcp-routes.sh verify-diff", () => {
  it("accepts the exact two T-573 removed routes on vault and rejects any other trigger diff", () => {
    const ok = makeTriggerRepo("exact", VAULT_TOML_LIVE, VAULT_TOML_CUTOVER);
    const rOk = Bun.spawnSync(["bash", CUTOVER, "verify-diff", ok.dir, ok.liveRef, ok.newRef], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rOk.exitCode, rOk.stderr.toString()).toBe(0);
    expect(rOk.stdout.toString()).toContain("only the two T-573 routes removed");

    // No diff (already cut over): refused
    const rSame = Bun.spawnSync(["bash", CUTOVER, "verify-diff", ok.dir, ok.newRef, ok.newRef], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rSame.exitCode).toBe(2);

    // Extra cron change on vault: refused
    const extraVault = makeTriggerRepo(
      "extra-vault",
      VAULT_TOML_LIVE,
      `${VAULT_TOML_CUTOVER}\n[triggers]\ncrons = ["0 * * * *"]\n`,
    );
    const rExtraV = Bun.spawnSync(["bash", CUTOVER, "verify-diff", extraVault.dir, extraVault.liveRef, extraVault.newRef], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rExtraV.exitCode).toBe(2);

    // Identity cron changed: refused
    const extraId = makeTriggerRepo(
      "extra-id",
      VAULT_TOML_LIVE,
      VAULT_TOML_CUTOVER,
      IDENTITY_TOML,
      IDENTITY_TOML.replace("30 3 * * *", "0 4 * * *"),
    );
    const rExtraI = Bun.spawnSync(["bash", CUTOVER, "verify-diff", extraId.dir, extraId.liveRef, extraId.newRef], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rExtraI.exitCode).toBe(2);

    // Only one of the two routes removed: refused
    const onlyOne = makeTriggerRepo(
      "only-one",
      VAULT_TOML_LIVE,
      `${VAULT_TOML_CUTOVER}\n[[routes]]\npattern = "${ROUTE_2}"\nzone_name = "parachute.computer"\n`,
    );
    const rOne = Bun.spawnSync(["bash", CUTOVER, "verify-diff", onlyOne.dir, onlyOne.liveRef, onlyOne.newRef], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(rOne.exitCode).toBe(2);
  });

  // Fixed refs (PR #496 and its parent), not HEAD: a later trigger change must not break this. CI checks out one
  // commit deep, where PR #496 isn't there; the synthetic fixture above covers the logic then.
  const hasPr496 = Bun.spawnSync(["git", "-C", ROOT, "cat-file", "-e", "4278a32^{commit}"]).exitCode === 0
    && Bun.spawnSync(["git", "-C", ROOT, "cat-file", "-e", "4278a32^^{commit}"]).exitCode === 0;
  it.skipIf(!hasPr496)("verifies against the real PR #496 commit diff in this repository (4278a32^ -> 4278a32)", () => {
    const r = Bun.spawnSync(["bash", CUTOVER, "verify-diff", ROOT, "4278a32^", "4278a32"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(r.stdout.toString()).toContain(ROUTE_1);
    expect(r.stdout.toString()).toContain(ROUTE_2);
  });
});

describe("cutover-mcp-routes.sh delete/restore hygiene and safety", () => {
  it("refuses without deleting anything if a target route points to an unexpected script", () => {
    const fx = makeRehearsal("wrong-script", {
      routes: [
        { id: "rt-vault", pattern: KEEP_ROUTE, script: "parachute-vault-do" },
        { id: "rt-mcp-1", pattern: ROUTE_1, script: "someone-else" },
        { id: "rt-mcp-2", pattern: ROUTE_2, script: "parachute-vault-do" },
      ],
    });
    const stateFile = join(fx.evid, "deleted.json");
    const r = Bun.spawnSync(["bash", CUTOVER, "delete", stateFile], { env: fx.env, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(2);
    expect(existsSync(stateFile)).toBe(false);
    expect(fx.routes()).toHaveLength(3);
  });

  it("records a partial delete and idempotently restores only the missing route without leaking token in argv", () => {
    const fx = makeRehearsal("partial-del", { failDeletePattern: ROUTE_2 });
    const stateFile = join(fx.evid, "deleted.json");
    const rDel = Bun.spawnSync(["bash", CUTOVER, "delete", stateFile], { env: fx.env, stdout: "pipe", stderr: "pipe" });
    expect(rDel.exitCode).not.toBe(0);
    // Route 1 was deleted; Route 2 stayed intact. Both were recorded (each before its DELETE).
    expect(fx.routes().map((r) => r.pattern)).toEqual([KEEP_ROUTE, ROUTE_2]);
    const recorded = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(recorded.map((r: { pattern: string }) => r.pattern)).toEqual([ROUTE_1, ROUTE_2]);
    expect(recorded[0]).toMatchObject({ zone_id: ZONE_ID, pattern: ROUTE_1, script: "parachute-vault-do" });

    // Restore puts Route 1 back and leaves Route 2 / vault route untouched.
    const rRest = Bun.spawnSync(["bash", CUTOVER, "restore", stateFile], { env: fx.env, stdout: "pipe", stderr: "pipe" });
    expect(rRest.exitCode, rRest.stderr.toString()).toBe(0);
    expect(fx.routes().map((r) => r.pattern).sort()).toEqual([KEEP_ROUTE, ROUTE_1, ROUTE_2].sort());

    // Token must never appear in curl argv or command output.
    expect(fx.curlArgv()).not.toContain(fx.secretToken);
    expect(rDel.stdout.toString() + rDel.stderr.toString() + rRest.stdout.toString() + rRest.stderr.toString()).not.toContain(
      fx.secretToken,
    );
  });
});

describe("cutover-mcp-routes.sh delete whose answer is lost", () => {
  it("a delete Cloudflare committed but never answered counts as done, is recorded, and restore brings the route back", () => {
    const fx = makeRehearsal("lost-del", { lostDeletePattern: ROUTE_1 });
    const stateFile = join(fx.evid, "deleted.json");
    const rDel = Bun.spawnSync(["bash", CUTOVER, "delete", stateFile], { env: fx.env, stdout: "pipe", stderr: "pipe" });
    expect(rDel.exitCode, rDel.stderr.toString()).toBe(0);
    expect(fx.routes().map((r) => r.pattern)).not.toContain(ROUTE_1);
    expect(fx.routes().map((r) => r.pattern)).not.toContain(ROUTE_2);
    const recorded = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(recorded.map((r: { pattern: string }) => r.pattern)).toEqual([ROUTE_1, ROUTE_2]);
    const rRest = Bun.spawnSync(["bash", CUTOVER, "restore", stateFile], { env: fx.env, stdout: "pipe", stderr: "pipe" });
    expect(rRest.exitCode, rRest.stderr.toString()).toBe(0);
    expect(fx.routes().map((r) => r.pattern)).toContain(ROUTE_1);
  });
});

describe("T-573 full cutover rehearsal through prod-job.sh", () => {
  it("normal prod-job.sh (without CUTOVER_DROP_MCP_ROUTES=1) still refuses the T-573 route diff", () => {
    const fx = makeRehearsal("normal-refuses");
    const r = Bun.spawnSync(["bash", PROD_JOB, fx.cloud, fx.wantSha, fx.evid, fx.stg], {
      env: fx.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(2);
    expect(fx.routes()).toHaveLength(3);
  }, 60_000);

  it("executes exact zero-downtime order: identity deploy -> delete 2 /mcp* routes -> vault deploy -> EXPECT_MY_MCP=account smoke-prod", () => {
    const fx = makeRehearsal("happy-path");
    const r = Bun.spawnSync(["bash", join(fx.cloud, "scripts/release/cutover-mcp-routes.sh"), "run", fx.cloud, fx.wantSha, fx.evid, fx.stg], {
      env: fx.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode, `stdout:\n${r.stdout.toString()}\nstderr:\n${r.stderr.toString()}`).toBe(0);

    const ev = fx.events();
    const idxIdDeploy = ev.indexOf(`WRANGLER:versions-deploy:parachute-identity:${NEW_ID}`);
    const idxDel1 = ev.indexOf(`CF:DELETE:${ROUTE_1}:rt-mcp-1`);
    const idxDel2 = ev.indexOf(`CF:DELETE:${ROUTE_2}:rt-mcp-2`);
    const idxVaultUpload = ev.indexOf("WRANGLER:versions-upload:parachute-vault-do");
    const idxVaultDeploy = ev.indexOf(`WRANGLER:versions-deploy:parachute-vault-do:${NEW_VAULT}`);
    const idxSmoke = ev.indexOf("BUN:smoke-prod:EXPECT_MY_MCP=account");

    expect(idxIdDeploy).toBeGreaterThan(-1);
    expect(idxDel1).toBeGreaterThan(idxIdDeploy);
    expect(idxDel2).toBeGreaterThan(idxDel1);
    expect(idxVaultUpload).toBeGreaterThan(idxDel2);
    expect(idxVaultDeploy).toBeGreaterThan(idxVaultUpload);
    expect(idxSmoke).toBeGreaterThan(idxVaultDeploy);

    // Only the two /mcp* routes were deleted; my./vault/* remains intact.
    expect(fx.routes()).toEqual([{ id: "rt-vault", pattern: KEEP_ROUTE, script: "parachute-vault-do" }]);
    // Sealed workers-routes-write child key was used, and secret never appeared in argv.
    expect(ev).toContain("SEALED:workers-routes-write");
    expect(fx.curlArgv()).not.toContain(fx.secretToken);
  }, 60_000);

  it("on vault deploy failure after route deletion, restores both deleted routes FIRST before rolling back workers", () => {
    const fx = makeRehearsal("rollback-vault-fail", { failVaultDeploy: true });
    const r = Bun.spawnSync(["bash", join(fx.cloud, "scripts/release/cutover-mcp-routes.sh"), "run", fx.cloud, fx.wantSha, fx.evid, fx.stg], {
      env: fx.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode, `stdout:\n${r.stdout.toString()}\nstderr:\n${r.stderr.toString()}`).toBe(1);

    const ev = fx.events();
    const idxDel2 = ev.indexOf(`CF:DELETE:${ROUTE_2}:rt-mcp-2`);
    const idxPost1 = ev.indexOf(`CF:POST:${ROUTE_1}:parachute-vault-do`);
    const idxPost2 = ev.indexOf(`CF:POST:${ROUTE_2}:parachute-vault-do`);
    const idxRbVault = ev.indexOf(`WRANGLER:rollback:parachute-vault-do:${OLD_VAULT}`);
    const idxRbId = ev.indexOf(`WRANGLER:rollback:parachute-identity:${OLD_ID}`);

    expect(idxDel2).toBeGreaterThan(-1);
    expect(idxPost1).toBeGreaterThan(idxDel2);
    expect(idxPost2).toBeGreaterThan(idxPost1);
    // Routes MUST be restored STRICTLY BEFORE either worker rolls back; then identity, then vault (T-641: an old vault
    // never meets the new identity's skills_pin tokens).
    expect(idxRbId).toBeGreaterThan(idxPost2);
    expect(idxRbVault).toBeGreaterThan(idxRbId);

    // Final zone routes contain all 3 original patterns pointing to parachute-vault-do.
    expect(fx.routes().map((x) => [x.pattern, x.script]).sort()).toEqual([
      [ROUTE_2, "parachute-vault-do"],
      [ROUTE_1, "parachute-vault-do"],
      [KEEP_ROUTE, "parachute-vault-do"],
    ]);
  }, 60_000);

  it("on smoke-prod failure after full deploy, restores both deleted routes FIRST before rolling back workers", () => {
    const fx = makeRehearsal("rollback-smoke-fail", { failSmokeProd: true });
    const r = Bun.spawnSync(["bash", join(fx.cloud, "scripts/release/cutover-mcp-routes.sh"), "run", fx.cloud, fx.wantSha, fx.evid, fx.stg], {
      env: fx.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode, `stdout:\n${r.stdout.toString()}\nstderr:\n${r.stderr.toString()}`).toBe(1);

    const ev = fx.events();
    const idxSmoke = ev.indexOf("BUN:smoke-prod:EXPECT_MY_MCP=account");
    const idxPost1 = ev.indexOf(`CF:POST:${ROUTE_1}:parachute-vault-do`);
    const idxPost2 = ev.indexOf(`CF:POST:${ROUTE_2}:parachute-vault-do`);
    const idxRbVault = ev.indexOf(`WRANGLER:rollback:parachute-vault-do:${OLD_VAULT}`);
    const idxRbId = ev.indexOf(`WRANGLER:rollback:parachute-identity:${OLD_ID}`);

    expect(idxSmoke).toBeGreaterThan(-1);
    expect(idxPost1).toBeGreaterThan(idxSmoke);
    expect(idxPost2).toBeGreaterThan(idxPost1);
    expect(idxRbId).toBeGreaterThan(idxPost2);
    expect(idxRbVault).toBeGreaterThan(idxRbId);
    expect(fx.routes().map((x) => [x.pattern, x.script]).sort()).toEqual([
      [ROUTE_2, "parachute-vault-do"],
      [ROUTE_1, "parachute-vault-do"],
      [KEEP_ROUTE, "parachute-vault-do"],
    ]);
  }, 60_000);
});

// The normal release (no route cutover): prod-job.sh runs the real deploy-prod.sh, which runs D1 migrations, then
// deploys the vault worker before the identity worker (T-641: the new identity mints skills_pin tokens an old vault
// refuses 401). A rollback goes the other way: identity, then vault.
describe("prod-job.sh normal release through the real deploy-prod.sh", () => {
  const runJob = (fx: ReturnType<typeof makeRehearsal>) =>
    Bun.spawnSync(["bash", join(fx.cloud, "scripts/release/prod-job.sh"), fx.cloud, fx.wantSha, fx.evid, fx.stg], {
      env: fx.env,
      stdout: "pipe",
      stderr: "pipe",
    });
  const out = (r: ReturnType<typeof runJob>) => `stdout:\n${r.stdout.toString()}\nstderr:\n${r.stderr.toString()}`;

  it("ships: D1 migrations, then vault upload+deploy, then identity upload+deploy, then smoke-prod", () => {
    const fx = makeRehearsal("normal-happy", { normal: true });
    const r = runJob(fx);
    expect(r.exitCode, out(r)).toBe(0);
    const ev = fx.events();
    const vUp = ev.indexOf("WRANGLER:versions-upload:parachute-vault-do");
    const vDep = ev.indexOf(`WRANGLER:versions-deploy:parachute-vault-do:${NEW_VAULT}`);
    const mig = ev.indexOf("WRANGLER:d1-migrations");
    const iUp = ev.indexOf("WRANGLER:versions-upload:parachute-identity");
    const iDep = ev.indexOf(`WRANGLER:versions-deploy:parachute-identity:${NEW_ID}`);
    const smoke = ev.indexOf("BUN:smoke-prod:EXPECT_MY_MCP=");
    expect(ev.indexOf("BUN:health-report")).toBeGreaterThan(-1);
    expect(mig).toBeGreaterThan(ev.indexOf("BUN:health-report"));
    expect(vUp).toBeGreaterThan(mig);
    expect(vDep).toBeGreaterThan(vUp);
    expect(iUp).toBeGreaterThan(vDep);
    expect(iDep).toBeGreaterThan(iUp);
    expect(smoke).toBeGreaterThan(iDep);
    expect(ev.some((e) => e.startsWith("WRANGLER:rollback"))).toBe(false);
    expect(ev.some((e) => e.startsWith("CF:"))).toBe(false); // no route is touched outside the cutover
  }, 60_000);

  it("identity fails after the vault deployed: rolls back both, identity first, and proves it (exit 1)", () => {
    const fx = makeRehearsal("normal-identity-fail", { normal: true, failIdentityDeploy: true });
    const r = runJob(fx);
    expect(r.exitCode, out(r)).toBe(1);
    const ev = fx.events();
    const vDep = ev.indexOf(`WRANGLER:versions-deploy:parachute-vault-do:${NEW_VAULT}`);
    const rbId = ev.indexOf(`WRANGLER:rollback:parachute-identity:${OLD_ID}`);
    const rbVault = ev.indexOf(`WRANGLER:rollback:parachute-vault-do:${OLD_VAULT}`);
    expect(vDep).toBeGreaterThan(-1);
    expect(ev.indexOf(`WRANGLER:versions-deploy:parachute-identity:${NEW_ID}`)).toBe(-1);
    expect(rbId).toBeGreaterThan(vDep);
    expect(rbVault).toBeGreaterThan(rbId);
    expect(readFileSync(join(fx.evid, "log.txt"), "utf8")).toContain("rolled back: production is on");
  }, 60_000);

  it("the vault upload fails: nothing reaches identity, and nothing needs rolling back (exit 1)", () => {
    const fx = makeRehearsal("normal-vault-fail", { normal: true, failVaultDeploy: true });
    const r = runJob(fx);
    expect(r.exitCode, out(r)).toBe(1);
    const ev = fx.events();
    expect(ev).toContain("WRANGLER:versions-upload:parachute-vault-do");
    expect(ev.some((e) => e.includes("parachute-identity") && e.startsWith("WRANGLER:versions"))).toBe(false);
    expect(ev.some((e) => e.startsWith("WRANGLER:rollback"))).toBe(false);
    expect(readFileSync(join(fx.evid, "log.txt"), "utf8")).toContain("failed before any worker changed");
  }, 60_000);
});

describe("prod-job.sh staging evidence gate (door-contracts)", () => {
  const baseSuites = (sha: string) => [
    `cloud ${sha} on staging: ok`,
    "PASS deploy-staging ok",
    "PASS health-proof ok",
    "PASS health-report-d1 ok",
    "PASS t412-rows ok",
    "PASS smoke-staging ok",
    "PASS opimport ok",
    "PASS one-deploy ok",
  ];
  const runJob = (fx: ReturnType<typeof makeRehearsal>) =>
    Bun.spawnSync(["bash", join(fx.cloud, "scripts/release/prod-job.sh"), fx.cloud, fx.wantSha, fx.evid, fx.stg], {
      env: fx.env,
      stdout: "pipe",
      stderr: "pipe",
    });

  it("refuses (exit 2) before any Cloudflare call when door-contracts PASS line is absent", () => {
    const fx = makeRehearsal("door-contracts-missing", {
      normal: true,
      stagingSummary: (sha) => baseSuites(sha),
    });
    const r = runJob(fx);
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("staging has no PASS for door-contracts");
    expect(readFileSync(join(fx.evid, "exit-code.txt"), "utf8").trim()).toBe("2");
    expect(fx.events()).toEqual([]);
  }, 60_000);

  for (const failLine of ["FAIL door-contracts diff on cloud", "FAILED door-contracts diff on cloud"]) {
    it(`refuses (exit 2) before any Cloudflare call on "${failLine}"`, () => {
      const tag = failLine.startsWith("FAILED") ? "failed" : "fail";
      const fx = makeRehearsal(`door-contracts-${tag}`, {
        normal: true,
        stagingSummary: (sha) => [...baseSuites(sha), failLine],
      });
      const r = runJob(fx);
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain("staging has a FAIL:");
      expect(readFileSync(join(fx.evid, "exit-code.txt"), "utf8").trim()).toBe("2");
      expect(fx.events()).toEqual([]);
    }, 60_000);
  }

  it("refuses (exit 2) before any Cloudflare call when a FAIL line accompanies PASS door-contracts", () => {
    const fx = makeRehearsal("door-contracts-mixed", {
      normal: true,
      stagingSummary: (sha) => [...baseSuites(sha), "PASS door-contracts ok", "FAIL door-contracts retry"],
    });
    const r = runJob(fx);
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("staging has a FAIL:");
    expect(fx.events()).toEqual([]);
  }, 60_000);

  it("refuses (exit 2) when only a prefix-matching suite name is present", () => {
    const fx = makeRehearsal("door-contracts-prefix", {
      normal: true,
      stagingSummary: (sha) => [...baseSuites(sha), "PASS door-contracts-extra ok"],
    });
    const r = runJob(fx);
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("staging has no PASS for door-contracts");
    expect(fx.events()).toEqual([]);
  }, 60_000);

  it("accepts PASS door-contracts and ships cleanly (exit 0)", () => {
    const fx = makeRehearsal("door-contracts-pass", {
      normal: true,
      stagingSummary: (sha) => [...baseSuites(sha), "PASS door-contracts (cloud, personal)"],
    });
    const r = runJob(fx);
    expect(r.exitCode, `stdout:\n${r.stdout.toString()}\nstderr:\n${r.stderr.toString()}`).toBe(0);
    expect(fx.events()).toContain(`WRANGLER:versions-deploy:parachute-vault-do:${NEW_VAULT}`);
    expect(fx.events()).toContain(`WRANGLER:versions-deploy:parachute-identity:${NEW_ID}`);
  }, 60_000);
});

// T-700 C-2: the engine moves the vault's SQLite schema forward (32 -> 35), one way. A vault DO that booted the new
// engine can't be read by an older vault worker, so with FORWARD_ONLY_VAULT=1 the vault worker is never rolled back:
// a failure rolls back identity alone, and the job stops with exit 5 and the fix-forward step. Without the mode, a
// release that crosses the schema refuses; one that doesn't behaves as before (the normal-release tests above).
describe("prod-job.sh forward-only vault mode (FORWARD_ONLY_VAULT=1)", () => {
  const runJob = (fx: ReturnType<typeof makeRehearsal>, env: Record<string, string> = {}) =>
    Bun.spawnSync(["bash", join(fx.cloud, "scripts/release/prod-job.sh"), fx.cloud, fx.wantSha, fx.evid, fx.stg], {
      env: { ...fx.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
  const out = (r: ReturnType<typeof runJob>) => `stdout:\n${r.stdout.toString()}\nstderr:\n${r.stderr.toString()}`;
  const FWD = { FORWARD_ONLY_VAULT: "1" };

  it("refuses (exit 2) before any Cloudflare call when the engine schema moves forward without the mode", () => {
    const fx = makeRehearsal("fwd-required", { normal: true, schema: 35 });
    const r = runJob(fx);
    expect(r.exitCode, out(r)).toBe(2);
    expect(r.stderr.toString()).toContain("schema goes 32 -> 35, one way");
    expect(r.stderr.toString()).toContain("FORWARD_ONLY_VAULT=1");
    expect(fx.events()).toEqual([]);
  }, 60_000);

  it("ships across the schema with the mode, and says the vault is forward-only from here", () => {
    const fx = makeRehearsal("fwd-happy", { normal: true, schema: 35 });
    const r = runJob(fx, FWD);
    expect(r.exitCode, out(r)).toBe(0);
    expect(fx.events()).toContain(`WRANGLER:versions-deploy:parachute-vault-do:${NEW_VAULT}`);
    expect(fx.events()).toContain(`WRANGLER:versions-deploy:parachute-identity:${NEW_ID}`);
    expect(readFileSync(join(fx.evid, "checks.txt"), "utf8")).toContain("the vault is forward-only from here");
  }, 60_000);

  it("identity fails after the vault deployed: rolls back identity ONLY, the vault stays new, exit 5 with the next step", () => {
    const fx = makeRehearsal("fwd-identity-fail", { normal: true, schema: 35, failIdentityDeploy: true });
    const r = runJob(fx, FWD);
    expect(r.exitCode, out(r)).toBe(5);
    const ev = fx.events();
    const vDep = ev.indexOf(`WRANGLER:versions-deploy:parachute-vault-do:${NEW_VAULT}`);
    expect(vDep).toBeGreaterThan(-1);
    expect(ev.indexOf(`WRANGLER:rollback:parachute-identity:${OLD_ID}`)).toBeGreaterThan(vDep);
    expect(ev.some((e) => e.startsWith("WRANGLER:rollback:parachute-vault-do"))).toBe(false);
    const log = readFileSync(join(fx.evid, "log.txt"), "utf8");
    expect(log).toContain("NEVER rolled back");
    expect(log).toContain(`next: fix the vault forward`);
    expect(log).toContain(`EXPECT_LIVE_VAULT=<the vault's version now, ${NEW_VAULT}>`);
    expect(log).not.toContain("wrangler rollback 7a62e925");
    expect(readFileSync(join(fx.evid, "exit-code.txt"), "utf8").trim()).toBe("5");
  }, 60_000);

  it("a vault-side failure after both deployed (smoke-prod): identity rolled back, the vault never, exit 5", () => {
    const fx = makeRehearsal("fwd-smoke-fail", { normal: true, schema: 35, failSmokeProd: true });
    const r = runJob(fx, FWD);
    expect(r.exitCode, out(r)).toBe(5);
    const ev = fx.events();
    expect(ev).toContain(`WRANGLER:rollback:parachute-identity:${OLD_ID}`);
    expect(ev.some((e) => e.startsWith("WRANGLER:rollback:parachute-vault-do"))).toBe(false);
  }, 60_000);

  it("the vault upload fails: nothing moved, nothing rolled back (exit 1), as without the mode", () => {
    const fx = makeRehearsal("fwd-vault-upload-fail", { normal: true, schema: 35, failVaultDeploy: true });
    const r = runJob(fx, FWD);
    expect(r.exitCode, out(r)).toBe(1);
    expect(fx.events().some((e) => e.startsWith("WRANGLER:rollback"))).toBe(false);
  }, 60_000);

  it("without the mode on the same schema, a failure still rolls back both (behavior unchanged)", () => {
    const fx = makeRehearsal("fwd-off-same-schema", { normal: true, schema: 32, failSmokeProd: true });
    const r = runJob(fx);
    expect(r.exitCode, out(r)).toBe(1);
    const ev = fx.events();
    expect(ev).toContain(`WRANGLER:rollback:parachute-identity:${OLD_ID}`);
    expect(ev).toContain(`WRANGLER:rollback:parachute-vault-do:${OLD_VAULT}`);
  }, 60_000);

  it("refuses a pinned engine schema older than production's vaults (a vault rollback by another name)", () => {
    const fx = makeRehearsal("fwd-older-pin", { normal: true, schema: 32 });
    const r = runJob(fx, { PROD_VAULT_SCHEMA: "35" });
    expect(r.exitCode, out(r)).toBe(2);
    expect(r.stderr.toString()).toContain("older than production's vaults");
    expect(fx.events()).toEqual([]);
  }, 60_000);

  it("refuses the mode together with the retired T-573 cutover", () => {
    const fx = makeRehearsal("fwd-cutover", { schema: 35 });
    const r = runJob(fx, { ...FWD, CUTOVER_DROP_MCP_ROUTES: "1" });
    expect(r.exitCode, out(r)).toBe(2);
    expect(r.stderr.toString()).toContain("don't go together");
    // It says what to do instead: the two-release section of the release README (T-592 S7-1), which must exist.
    const heading = "Production from b77fc25 to schema 35: two releases";
    expect(r.stderr.toString()).toContain(`scripts/release/README.md, "${heading}"`);
    expect(readFileSync(join(import.meta.dir, "../scripts/release/README.md"), "utf8")).toContain(`## ${heading}`);
    expect(fx.events()).toEqual([]);
  }, 60_000);
});
