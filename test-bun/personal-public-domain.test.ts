/**
 * The personal door's public name (deploy/personal, PUBLIC_DOMAIN, T-335). Since #428 the identity worker of a
 * single-owner door hands /vault/* and its discovery documents to the vault worker over VAULT_SERVICE (and answers /mcp as the account door, T-573), so one
 * Custom Domain on the identity carries the whole door. This renders real configs from a profile and pins:
 *
 *   - the identity worker takes the name as a Custom Domain, the vault worker no route at all, and the identity keeps
 *     what its hand-over needs (OWNER_PUBKEY and the VAULT_SERVICE binding to this door's vault worker);
 *   - the issuer, APP_ORIGIN and VAULT_ORIGIN stay the workers.dev names (every token, key and connection made
 *     before keeps working), workers.dev stays on, and the name is a bound origin and the advertised vault origin;
 *   - without PUBLIC_DOMAIN: no route, no bound origin, and the door gives out its own origin (#428's one address);
 *   - a parachute.computer or workers.dev name, and the retired VAULT_DOMAIN / IDENTITY_DOMAIN / PUBLIC_ZONE, are
 *     refused;
 *   - ./wr asks the broker for the template the job holds: d1-write, r2-admin, workers-scripts-write by subcommand, or
 *     WR_TEMPLATE for every call (a public name's job holds worker-app alone; a d1-write child there is refused
 *     mid-deploy).
 */
import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Route {
  pattern: string;
  custom_domain?: boolean;
  zone_name?: string;
}
interface Rendered {
  workers_dev?: boolean;
  routes?: Route[];
  vars: Record<string, string>;
  services?: { binding: string; service: string }[];
}

const ROOT = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "personal-domain-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const OWNER = "a".repeat(64);
const ADMIN = "b".repeat(64);
const D1 = "00000000-0000-0000-0000-000000000000";

function render(extra: string, base?: string): { code: number; err: string; out: string; outDir?: string; identity?: Rendered; vault?: Rendered } {
  const profile = join(dir, `p-${Math.random().toString(36).slice(2)}.env`);
  const outDir = join(dir, `out-${Math.random().toString(36).slice(2)}`);
  const body = base ?? `PREFIX=aaron-parachute\nOWNER_PUBKEY=${OWNER}\nADMIN_PUBKEYS=${ADMIN}\nOWNER_PLAN=power\n`;
  writeFileSync(profile, `${body}${extra}\n`);
  const r = Bun.spawnSync(["bash", join(ROOT, "deploy/personal/render.sh"), "--out-dir", outDir, profile, D1, "unforced"], { stderr: "pipe", stdout: "pipe" });
  if (r.exitCode !== 0) return { code: r.exitCode ?? -1, err: r.stderr.toString(), out: r.stdout.toString() };
  const read = (w: string) => Bun.TOML.parse(readFileSync(join(outDir, `workers/${w}/wrangler.personal.gen.toml`), "utf8")) as Rendered;
  return { code: 0, err: "", out: r.stdout.toString(), outDir, identity: read("identity"), vault: read("vault") };
}

const ISSUER = "https://aaron-parachute-identity.unforced.workers.dev";
const VAULT_ORIGIN = "https://aaron-parachute-vault.unforced.workers.dev";

describe("personal door with a public name", () => {
  const r = render("PUBLIC_DOMAIN=parachute.unforced.dev");

  it("renders", () => {
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
  });

  it("puts the name on identity as a Custom Domain and no route on the vault: the identity hands vault paths over", () => {
    expect(r.identity!.routes).toEqual([{ pattern: "parachute.unforced.dev", custom_domain: true }]);
    expect(r.vault!.routes).toEqual([]);
    // the hand-over (#428 forwardsVaults) needs both: a single owner and the binding to this door's vault worker
    expect(r.identity!.vars.OWNER_PUBKEY).toBe(OWNER);
    expect(r.identity!.services).toEqual([{ binding: "VAULT_SERVICE", service: "aaron-parachute-vault" }]);
  });

  it("keeps the issuer and the workers.dev names, and adds the name as a bound and advertised origin", () => {
    const v = r.identity!.vars;
    expect(v.ISSUER).toBe(ISSUER);
    expect(v.APP_ORIGIN).toBe(ISSUER);
    expect(v.VAULT_ORIGIN).toBe(VAULT_ORIGIN);
    expect(v.BOUND_ORIGINS).toBe("https://parachute.unforced.dev");
    expect(v.VAULT_PUBLIC_ORIGIN).toBe("https://parachute.unforced.dev");
    expect(r.vault!.vars.ISSUER_ORIGIN).toBe(ISSUER);
    expect(r.vault!.vars.ALLOWED_ISSUERS).toBeUndefined();
    expect(r.identity!.workers_dev).toBe(true);
    expect(r.vault!.workers_dev).toBe(true);
  });

  it("turns billing off, sends nobody to Cloud's front door, and runs the hourly upkeep beside the nightly snapshots (T-1137)", () => {
    const v = r.identity!.vars;
    expect(v.BILLING_MODE).toBe("off");
    // CONSOLE_REDIRECT_HOST would bounce /console on the public name to another host; no app is served from assets.
    expect("CONSOLE_REDIRECT_HOST" in v).toBe(false);
    expect("CROSS_DOOR" in v).toBe(false);
    expect((r.identity as unknown as { assets?: unknown }).assets).toBeUndefined();
    // workers/identity/src/ops.ts DRIP_CRON (the hourly upkeep; drip and billing sweep skip a personal door) and SNAPSHOT_CRON
    expect((r.identity as unknown as { triggers: { crons: string[] } }).triggers.crons).toEqual(["15 * * * *", "0 4 * * *"]);
  });
});

describe("personal door without a public name", () => {
  const r = render("");

  it("has no routes and no bound origin, and gives out its own origin (one address)", () => {
    expect(r.code).toBe(0);
    expect(r.identity!.routes).toEqual([]);
    expect(r.vault!.routes).toEqual([]);
    expect("BOUND_ORIGINS" in r.identity!.vars).toBe(false);
    expect(r.identity!.vars.VAULT_PUBLIC_ORIGIN).toBe(ISSUER);
    expect(r.identity!.vars.ISSUER).toBe(ISSUER);
  });
});

describe("refusals", () => {
  it.each([
    ["a parachute.computer name", "PUBLIC_DOMAIN=me.parachute.computer"],
    ["a workers.dev name", "PUBLIC_DOMAIN=x.unforced.workers.dev"],
    ["a name that isn't a plain host", "PUBLIC_DOMAIN=https://parachute.unforced.dev"],
    ["the retired PUBLIC_ZONE", "PUBLIC_DOMAIN=parachute.unforced.dev\nPUBLIC_ZONE=unforced.dev"],
    ["the retired VAULT_DOMAIN", "VAULT_DOMAIN=vault.unforced.dev"],
    ["the retired IDENTITY_DOMAIN", "IDENTITY_DOMAIN=id.unforced.dev"],
  ])("refuses %s", (_why, extra) => {
    const r = render(extra);
    expect(r.code).toBe(2);
    expect(r.err).toContain("refused");
  });
});

describe("wr's child key template", () => {
  // A stand-in for the broker's CLI: records the template wr asks a child for, and succeeds.
  const log = join(dir, "templates.log");
  const stub = join(dir, "sealed-stub.sh");
  writeFileSync(stub, `#!/usr/bin/env bash\necho "$4" >> ${JSON.stringify(log)}\n`);
  chmodSync(stub, 0o755);
  // wr runs the broker's CLI from $HOME/Code/uni-ops: a home of the test's own, so it runs where that folder doesn't exist
  const home = join(dir, "home");
  mkdirSync(join(home, "Code/uni-ops"), { recursive: true });
  const ask = (args: string[], extra: Record<string, string> = {}) => {
    writeFileSync(log, "");
    const r = Bun.spawnSync(["bash", join(ROOT, "deploy/personal/wr"), ...args], {
      env: { ...process.env, HOME: home, UNI_SEALED_ACCOUNT_ID: "f".repeat(32), PY: stub, WR_TRIES: "1", ...extra },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(0);
    return readFileSync(log, "utf8").trim();
  };

  it("picks by subcommand without WR_TEMPLATE", () => {
    expect(ask(["d1", "list"])).toBe("d1-write");
    expect(ask(["r2", "bucket", "create", "x"])).toBe("r2-admin");
    expect(ask(["deploy"])).toBe("workers-scripts-write");
    expect(ask(["--api", "workers/subdomain"])).toBe("workers-scripts-write");
  });

  it("keeps the child key out of curl's argv for --api (header on stdin)", () => {
    // The broker stand-in hands the command a made-up key on a file descriptor, as job-child does; a stand-in curl
    // records its argv and stdin.
    const key = "made-up-key-" + "k".repeat(20);
    const keyFile = join(dir, "child.key");
    writeFileSync(keyFile, key);
    const seen = join(dir, "curl-seen");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash\n{ printf 'ARGV %s\\n' "$*"; printf 'STDIN '; cat; } > ${JSON.stringify(seen)}\necho '{}'\n`);
    chmodSync(join(bin, "curl"), 0o755);
    const child = join(dir, "sealed-child.sh");
    writeFileSync(child, `#!/usr/bin/env bash\nshift 5\nexec 9< ${JSON.stringify(keyFile)}\nUNI_SEALED_FD=9 exec "$@"\n`);
    chmodSync(child, 0o755);
    const r = Bun.spawnSync(["bash", join(ROOT, "deploy/personal/wr"), "--api", "workers/subdomain"], {
      env: { ...process.env, HOME: home, UNI_SEALED_ACCOUNT_ID: "f".repeat(32), PY: child, WR_TRIES: "1", PATH: `${bin}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(0);
    const got = readFileSync(seen, "utf8");
    expect(got).toContain("ARGV -fsS -H @- https://api.cloudflare.com/client/v4/accounts/" + "f".repeat(32) + "/workers/subdomain");
    expect(got.split("STDIN")[0]).not.toContain(key);
    expect(got).toContain("STDIN Authorization: Bearer " + key);
  });

  it("uses WR_TEMPLATE for every call", () => {
    for (const args of [["d1", "list"], ["r2", "bucket", "create", "x"], ["deploy"], ["--api", "workers/subdomain"]]) {
      expect(ask(args, { WR_TEMPLATE: "worker-app" })).toBe("worker-app");
    }
  });
});

describe("let people sign in with Parachute Cloud (TRUSTED_ISSUERS, T-476)", () => {
  it("is off unless the profile asks: the rendered door takes no other door's word", () => {
    const r = render("");
    expect(r.err).toBe("");
    expect(r.identity!.vars.TRUSTED_ISSUERS).toBeUndefined();
  });

  it("renders the issuers the profile names", () => {
    const r = render("TRUSTED_ISSUERS=https://cloud.parachute.computer");
    expect(r.err).toBe("");
    expect(r.identity!.vars.TRUSTED_ISSUERS).toBe("https://cloud.parachute.computer");
    expect(r.identity!.vars.OWNER_PUBKEY).toBe(OWNER);
  });

  it("refuses anything but a plain https origin", () => {
    for (const bad of ["http://cloud.parachute.computer", "https://cloud.parachute.computer/x", "cloud.parachute.computer", "https://10.0.0.1:8443", 'https://a.example"\\nOWNER_PUBKEY = "x']) {
      expect(render(`TRUSTED_ISSUERS='${bad}'`).code, bad).not.toBe(0);
    }
  });
});

describe("WS-2 hardening for render.sh", () => {
  it("renders cleanly when ADMIN_PUBKEYS is omitted", () => {
    const r = render("", `PREFIX=aaron-parachute\nOWNER_PUBKEY=${OWNER}\nOWNER_PLAN=power\n`);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.identity!.vars.ADMIN_PUBKEYS).toBe("");
  });

  it("handles quoted comma+space ADMIN_PUBKEYS and refuses unquoted whitespace clearly (not exit 127)", () => {
    const ok = render(`ADMIN_PUBKEYS="${ADMIN}, ${OWNER}"`, `PREFIX=aaron-parachute\nOWNER_PUBKEY=${OWNER}\nOWNER_PLAN=power\n`);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.identity!.vars.ADMIN_PUBKEYS).toBe(`${ADMIN}, ${OWNER}`);

    const bad = render(`ADMIN_PUBKEYS=${ADMIN}, ${OWNER}`, `PREFIX=aaron-parachute\nOWNER_PUBKEY=${OWNER}\nOWNER_PLAN=power\n`);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("refused");
    expect(bad.err).toContain("ADMIN_PUBKEYS");
    expect(bad.err).toContain("unquoted whitespace");

    const badTrusted = render(`TRUSTED_ISSUERS=https://cloud.parachute.computer, https://other.example`);
    expect(badTrusted.code).toBe(2);
    expect(badTrusted.err).toContain("refused");
    expect(badTrusted.err).toContain("TRUSTED_ISSUERS");
    expect(badTrusted.err).toContain("unquoted whitespace");
  });

  it("normalizes uppercase PUBLIC_DOMAIN to lowercase and rejects reserved domains even in uppercase", () => {
    const r = render("PUBLIC_DOMAIN=PARACHUTE.UNFORCED.DEV");
    expect(r.code, r.err).toBe(0);
    expect(r.identity!.routes).toEqual([{ pattern: "parachute.unforced.dev", custom_domain: true }]);
    expect(r.identity!.vars.BOUND_ORIGINS).toBe("https://parachute.unforced.dev");
    expect(r.identity!.vars.VAULT_PUBLIC_ORIGIN).toBe("https://parachute.unforced.dev");

    const reserved = render("PUBLIC_DOMAIN=ME.PARACHUTE.COMPUTER");
    expect(reserved.code).toBe(2);
    expect(reserved.err).toContain("refused");
  });

  it("gives clear errors for invalid PUBLIC_DOMAIN schemes, paths, ports, and characters", () => {
    const scheme = render("PUBLIC_DOMAIN=https://parachute.unforced.dev");
    expect(scheme.code).toBe(2);
    expect(scheme.err).toContain("scheme");

    const path = render("PUBLIC_DOMAIN=parachute.unforced.dev/mcp");
    expect(path.code).toBe(2);
    expect(path.err).toContain("path");

    const port = render("PUBLIC_DOMAIN=parachute.unforced.dev:8443");
    expect(port.code).toBe(2);
    expect(port.err).toContain("port");

    const chars = render("PUBLIC_DOMAIN=bad_host.example.com");
    expect(chars.code).toBe(2);
    expect(chars.err).toContain("plain host name");
  });

  it("gives a clear length error when PREFIX is outside 4-42 characters", () => {
    const short = render("", `PREFIX=abc\nOWNER_PUBKEY=${OWNER}\nOWNER_PLAN=power\n`);
    expect(short.code).toBe(2);
    expect(short.err).toContain("4-42");

    const long = render("", `PREFIX=${"a".repeat(43)}\nOWNER_PUBKEY=${OWNER}\nOWNER_PLAN=power\n`);
    expect(long.code).toBe(2);
    expect(long.err).toContain("4-42");

    const badFmt = render("", `PREFIX=-bad-\nOWNER_PUBKEY=${OWNER}\nOWNER_PLAN=power\n`);
    expect(badFmt.code).toBe(2);
    expect(badFmt.err).toContain("4-42");
  });

  it("rejects self-origin, vault origin, and PUBLIC_DOMAIN in TRUSTED_ISSUERS", () => {
    const selfId = render(`TRUSTED_ISSUERS=${ISSUER}`);
    expect(selfId.code).toBe(2);
    expect(selfId.err).toContain("own origin");

    const selfVault = render(`TRUSTED_ISSUERS=${VAULT_ORIGIN}`);
    expect(selfVault.code).toBe(2);
    expect(selfVault.err).toContain("own vault origin");

    const selfPd = render("PUBLIC_DOMAIN=PARACHUTE.UNFORCED.DEV\nTRUSTED_ISSUERS=https://parachute.unforced.dev");
    expect(selfPd.code).toBe(2);
    expect(selfPd.err).toContain("PUBLIC_DOMAIN");
  });

  it("renders into --out-dir without touching the repo tree", () => {
    const r = render("PUBLIC_DOMAIN=parachute.unforced.dev");
    expect(r.code, r.err).toBe(0);
    expect(r.outDir).toBeTruthy();
    const outIdentity = readFileSync(join(r.outDir!, "workers/identity/wrangler.personal.gen.toml"), "utf8");
    const outVault = readFileSync(join(r.outDir!, "workers/vault/wrangler.personal.gen.toml"), "utf8");
    expect(outIdentity).toContain("parachute.unforced.dev");
    expect(outVault).toContain("aaron-parachute-vault");
  });
});
