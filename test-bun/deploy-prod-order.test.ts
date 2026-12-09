// deploy-prod.sh runs D1 migrations, then deploys the vault worker before the identity worker (T-641): the new identity
// mints `permissions.skills_pin` on a hop to a vault shared with you, which an old vault refuses 401, while a new vault
// takes the old identity's tokens and the new one's (deploy-staging.sh's order). The migrations go first so a failed
// one changes no worker.
// Run on a copy, with every tool it calls faked to log where it ran and what it was asked.
import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

function run(failOn = ""): { code: number | null; out: string; calls: string[] } {
  const t = mkdtempSync(join(tmpdir(), "deploy-prod-order-"));
  for (const d of ["scripts", "bin", "workers/vault", "workers/identity"]) mkdirSync(join(t, d), { recursive: true });
  cpSync(join(ROOT, "scripts/deploy-prod.sh"), join(t, "scripts/deploy-prod.sh"));
  cpSync(join(ROOT, "scripts/core-source.env"), join(t, "scripts/core-source.env"));
  const log = join(t, "calls.log");
  for (const s of ["materialize-vault-core.sh", "materialize-door-contract.sh", "build-spa.sh"]) {
    writeFileSync(join(t, "scripts", s), `echo "${s}" >> "${log}"\n`);
  }
  // Each call logs "<the folder it ran in> <tool> <args>"; the one named by failOn exits 1.
  const tool = (name: string, extra = "") =>
    `#!/usr/bin/env bash\nline="$(basename "$PWD") ${name} $*"\necho "$line" >> "${log}"\n` +
    `[ -n "${failOn}" ] && [[ "$line" == *"${failOn}"* ]] && exit 1\n${extra}exit 0\n`;
  // curl: the identity edge's /health, the old version on the first read (the baseline), the new one after.
  const n = join(t, "curl.n");
  const curl = `c=$(cat "${n}" 2>/dev/null || echo 0); echo $((c+1)) > "${n}"\n` +
    `if [ "$c" = 0 ]; then echo '{"version":"old"}'; else echo '{"version":"new"}'; fi\n`;
  for (const [name, extra] of [["bun", ""], ["bunx", ""], ["curl", curl], ["sleep", ""]] as const) {
    writeFileSync(join(t, "bin", name), tool(name, extra));
    chmodSync(join(t, "bin", name), 0o755);
  }
  const p = Bun.spawnSync(["bash", join(t, "scripts/deploy-prod.sh")], { env: { PATH: `${join(t, "bin")}:/usr/bin:/bin`, HOME: t }, cwd: t });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  rmSync(t, { recursive: true, force: true });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString(), calls };
}

const VAULT_DEPLOY = 'vault bunx wrangler deploy --env=';
const MIGRATE = "identity bunx wrangler d1 migrations apply parachute-identity --remote --env=";
const ID_DEPLOY = 'identity bunx wrangler deploy --env=';
const at = (calls: string[], line: string) => calls.findIndex((c) => c.trim() === line.trim());

describe("deploy-prod.sh order", () => {
  test("SPA build and health gate, then D1 migrations, then vault, then the edge baseline and identity, then the edge wait", () => {
    const r = run();
    expect(r.code, r.out).toBe(0);
    const spa = r.calls.indexOf("build-spa.sh");
    const gate = r.calls.findIndex((c) => c.includes("bun scripts/health-report.ts"));
    const vault = at(r.calls, VAULT_DEPLOY);
    const migrate = at(r.calls, MIGRATE);
    const baseline = r.calls.findIndex((c) => c.includes("curl"));
    const identity = at(r.calls, ID_DEPLOY);
    for (const i of [spa, gate, vault, migrate, baseline, identity]) expect(i, r.calls.join("\n")).toBeGreaterThan(-1);
    expect(spa).toBeLessThan(gate);
    expect(gate).toBeLessThan(migrate);
    expect(migrate).toBeLessThan(vault);
    expect(vault).toBeLessThan(baseline);
    expect(baseline).toBeLessThan(identity);
    expect(r.calls.slice(identity + 1).some((c) => c.includes("curl"))).toBe(true); // the propagation poll
    expect(r.calls.filter((c) => c.includes("wrangler deploy")).length).toBe(2);
    expect(r.out).toContain("Production deployed.");
  });

  test("a failed vault deploy stops it before identity", () => {
    const r = run(VAULT_DEPLOY);
    expect(r.code).not.toBe(0);
    expect(at(r.calls, VAULT_DEPLOY)).toBeGreaterThan(-1);
    expect(at(r.calls, ID_DEPLOY)).toBe(-1);
  });

  test("a failed D1 migration stops it before either worker deploys", () => {
    const r = run(MIGRATE);
    expect(r.code).not.toBe(0);
    expect(at(r.calls, MIGRATE)).toBeGreaterThan(-1);
    expect(r.calls.some((c) => c.includes("wrangler deploy"))).toBe(false);
  });
});
