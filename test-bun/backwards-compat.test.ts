// What existing Cloud users stand on that a code change could quietly move (T-592). The wire behaviour (old MCP
// tool names, /api/notes, both MCP doors, discovery, /health, /view) is held under real workerd in
// workers/vault/test/backwards-compat.test.ts; the account door's tool list in workers/identity/test/account-mcp.test.ts;
// the production routes in my-topology-routes.test.ts. This file holds what lives in config and files:
//   - an applied D1 migration never changes or disappears (D1 records it as applied by name; changed bytes never run
//     again, so production and a fresh database part ways). New migrations are appended with a higher number.
//   - the worker names and Durable Object classes stay (a renamed worker or class orphans every vault's storage).
//   - the identity worker's crons stay (billing sweeps, account purge, the daily line).
// If one of these goes red, don't update the expectation to match: undo the change, or make it on purpose with a
// migration plan and say so in the PR.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(ROOT, p));
const toml = (w: string) => Bun.TOML.parse(read(`workers/${w}/wrangler.toml`).toString()) as any;

// The first 16 hex of each applied migration's sha256, as of rc.272 (door/0.9, 2026-12-07). When a new migration has
// been applied in production, add its line here in the next PR, so its bytes are held too.
const APPLIED_IDENTITY_MIGRATIONS: Record<string, string> = {
  "0001_init.sql": "184359882996ca28",
  "0002_console.sql": "d6c10c4e98aca1c2",
  "0003_login_throttle.sql": "bcab5369f1ce36c3",
  "0004_magic_totp.sql": "15784f4cb1edb016",
  "0005_ops.sql": "0d0d7b943c89c133",
  "0006_retire_throttle_tables.sql": "c97ec9d212b07512",
  "0007_first_run_checklist.sql": "a3632d5d288ed5a4",
  "0008_drip.sql": "a83c81ae1dde8005",
  "0009_plans.sql": "f3c4710c91833ef7",
  "0010_usage.sql": "67543749349335b3",
  "0011_operator_admin.sql": "80f0bf69513e566a",
  "0012_billing.sql": "8dc2f965bf993879",
  "0013_snapshots.sql": "1a1287fcbc86d5e6",
  "0014_voice_minutes.sql": "accd4bee34cff02e",
  "0015_webhook_outcome.sql": "5e10216e9b14c4d0",
  "0016_promo_codes.sql": "a025d5c4d35e7686",
  "0017_magic_link_next.sql": "c4d2a8e41ade8d38",
  "0018_pricing_model.sql": "9e30f5dad679f2d3",
  "0019_import_pending.sql": "9ad52960a9a11b41",
  "0020_vault_id.sql": "aa648d1cb812f058",
  "0021_magic_code.sql": "8c94eae84590736f",
  "0022_owners.sql": "11b336ef0424de61",
  "0023_account_delete.sql": "5f76886dc67befca",
  "0024_account_delete_wiring.sql": "315bf87bd6a89243",
  "0025_account_purge_claim.sql": "ee9700215437ceb5",
  "0026_delete_account_audit.sql": "45b1076fb57361d1",
  "0027_ops_daily_line.sql": "9ac9814428095509",
  "0028_signup_verify.sql": "3ecbb2f9fe1a5533",
  "0029_health_counters.sql": "d16b3118f1ec5ef0",
  "0030_owner_keys.sql": "cda5e93e0e77d00e",
  "0031_vault_handovers.sql": "ce4adee263a17c66",
  "0032_multi_vault_keys.sql": "ce774e7c8bc400de",
  "0033_vault_limit_override.sql": "f0c5725212984c76",
  "0034_typed_keys.sql": "a8de990b564bb186",
  "0035_vault_members.sql": "022638a6818b3f33",
  "0036_cross_door.sql": "5de64f255fb06bd1",
  "0037_several_vaults.sql": "1479c644b084cac8",
};

describe("D1 migrations", () => {
  const dir = "workers/identity/migrations";
  const onDisk = readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".sql")).sort();

  test("every applied migration is still there, byte for byte", () => {
    for (const [file, hash] of Object.entries(APPLIED_IDENTITY_MIGRATIONS)) {
      expect(onDisk, `${file} was removed or renamed`).toContain(file);
      expect({ file, hash: createHash("sha256").update(read(`${dir}/${file}`)).digest("hex").slice(0, 16) }).toEqual({ file, hash });
    }
  });

  test("a new migration only comes after the last applied one, and numbers never repeat", () => {
    const last = Object.keys(APPLIED_IDENTITY_MIGRATIONS).sort().at(-1)!;
    const numbers = onDisk.map((f) => f.slice(0, 4));
    expect(new Set(numbers).size).toBe(numbers.length);
    for (const f of onDisk) if (!(f in APPLIED_IDENTITY_MIGRATIONS)) expect(f > last, `${f} sorts before ${last}`).toBe(true);
  });

  test("production and staging both read this directory", () => {
    const id = toml("identity");
    expect(id.d1_databases.map((d: any) => [d.binding, d.database_name, d.migrations_dir])).toEqual([["DB", "parachute-identity", "migrations"]]);
    expect(id.env.staging.d1_databases.map((d: any) => [d.binding, d.migrations_dir])).toEqual([["DB", "migrations"]]);
  });
});

describe("Workers and Durable Objects", () => {
  const cases = [
    { worker: "vault", name: "parachute-vault-do", binding: "VAULT", cls: "VaultDO" },
    { worker: "identity", name: "parachute-identity", binding: "RATE_LIMITER", cls: "RateLimiterDO" },
  ];
  for (const c of cases) {
    test(`${c.worker}: the worker is still ${c.name} and its ${c.cls} keeps its binding, class and migration`, () => {
      const t = toml(c.worker);
      expect(t.name).toBe(c.name);
      // Staging inherits the top-level DO migrations; it must not grow its own.
      expect(t.env.staging.migrations).toBeUndefined();
      for (const scope of [t, t.env.staging]) {
        expect(scope.durable_objects.bindings).toEqual([{ name: c.binding, class_name: c.cls }]);
      }
      expect(t.migrations).toEqual([{ tag: "v1", new_sqlite_classes: [c.cls] }]);
      const entry = read(`workers/${c.worker}/${t.main}`).toString();
      expect(entry).toMatch(new RegExp(`export \\{ ${c.cls} \\} from|export class ${c.cls}\\b`));
    });
  }
});

describe("redirect workers", () => {
  // Their routes are held in redirect-workers.test.ts; a renamed worker would leave the old one holding the route.
  test("app-redirect and notes-redirect keep their names", () => {
    expect(toml("app-redirect").name).toBe("parachute-app-redirect");
    expect(toml("notes-redirect").name).toBe("parachute-notes-redirect");
  });
});

describe("identity crons", () => {
  test("the five schedules stay, in production and staging", () => {
    const t = toml("identity");
    const crons = ["*/10 * * * *", "0 14 * * 1", "15 * * * *", "30 3 * * *", "0 4 * * *"];
    expect(t.triggers.crons).toEqual(crons);
    expect(t.env.staging.triggers.crons).toEqual(crons);
  });
});
