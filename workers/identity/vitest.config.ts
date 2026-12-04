import fs from "node:fs";
import path from "node:path";
import { defineWorkersProject, readD1Migrations } from "@cloudflare/vitest-pool-workers/config";
import { configDefaults, defineConfig } from "vitest/config";

/**
 * P1.1 added `[assets] directory = "./dist-assets"` to wrangler.toml, and
 * vitest-pool-workers reads that config at pool startup and HARD-ERRORS if the
 * directory is missing. The real bundle is a build artifact (scripts/build-spa.sh,
 * gitignored) that CI's test job never produces — so ensure a minimal stub
 * index.html exists here (this factory runs in Node, before the pool parses
 * wrangler.toml). When the real build IS present (a deploy, or a local build) it
 * is left untouched: the stub only fills the gap so the ASSETS binding + the `/`
 * SPA-serve path have SOMETHING to serve. Real SPA serving is verified on
 * staging, not in-process.
 */
function ensureAssetsDir(): void {
  const dir = path.join(__dirname, "dist-assets");
  const index = path.join(dir, "index.html");
  if (fs.existsSync(index)) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    index,
    '<!doctype html><html><head><meta charset="utf-8"><title>Parachute</title>' +
      '<meta name="parachute-spa-stub" content="test"></head><body><div id="root"></div></body></html>\n',
  );
}
ensureAssetsDir();

/**
 * The config the test pool reads: wrangler.toml without its top-level `[[services]]` VAULT_SERVICE binding (T-573,
 * production's binding to the vault worker). Under miniflare a service binding needs an auxiliary worker, and bound,
 * every vault call would go through it instead of the global fetch the suite stubs; the tests that want a vault worker
 * pass a stub VAULT_SERVICE in their own env. Everything else is byte for byte the committed file (main, assets and
 * migrations resolve from this directory, as they do for wrangler.toml). Fails loudly if the block is not exactly
 * where expected, so a reshaped wrangler.toml can't quietly test with or without the binding.
 */
function testWranglerConfig(): string {
  const src = fs.readFileSync(path.join(__dirname, "wrangler.toml"), "utf8");
  const block = /^\[\[services\]\]\nbinding = "VAULT_SERVICE"\nservice = "parachute-vault-do"\n/m;
  const blocks = src.match(new RegExp(block.source, "gm")) ?? [];
  if (blocks.length !== 1) throw new Error(`vitest.config.ts: expected one top-level VAULT_SERVICE [[services]] block in wrangler.toml, found ${blocks.length}`);
  const out = path.join(__dirname, "wrangler.test.gen.toml");
  fs.writeFileSync(out, src.replace(block, ""));
  return out;
}
const TEST_WRANGLER = testWranglerConfig();

/**
 * The conformance corpus runs the Identity Worker inside workerd (real D1, real
 * WebCrypto, real jose) via `@cloudflare/vitest-pool-workers`. Migrations are
 * read at config time and handed to the worker as a `TEST_MIGRATIONS` binding;
 * `test/apply-migrations.ts` applies them once per worker (outside isolated
 * storage) so every test sees the schema but its own row writes roll back.
 */
/**
 * TWO PROJECTS, one `bun x vitest run` (T-318 money switch). BILLING_MODE is a
 * worker env var, so it is pinned per project rather than per test:
 *   - `identity`           — the whole corpus under BILLING_MODE="paid": the
 *                            trial clock, the expired floor, Stripe checkout,
 *                            promo and mock billing all stay exercised exactly
 *                            as before (the dormant paid path must not rot).
 *   - `identity-open-beta` — test/open-beta/**, under "open_beta" (the deployed
 *                            default in wrangler.toml).
 * test/helpers.ts `deps()` reads the same binding, so hand-built deps agree.
 */
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  const project = (name: string, billingMode: "paid" | "open_beta", files: { include?: string[]; exclude?: string[] }) =>
    defineWorkersProject({
      test: {
        name,
        ...files,
        setupFiles: ["./test/apply-migrations.ts"],
        poolOptions: {
          workers: {
            wrangler: { configPath: TEST_WRANGLER },
            miniflare: {
              // Surfaced to `test/apply-migrations.ts` via `env.TEST_MIGRATIONS`.
              // ENVIRONMENT is PINNED here (overrides the wrangler.toml [vars],
              // which say "production" since the top level became the production
              // deploy): the suite depends on the x-parachute-dev-magic-link echo
              // being ON by default, with the production-drops-it case exercised
              // via an explicit env override in auth.test.ts.
              // CROSS_DOOR is pinned off the same way (production's [vars] turn it on since 12-01): a test that wants
              // it on says so in its own env (test/cross-door.test.ts), and the others see a door without it.
              bindings: { TEST_MIGRATIONS: migrations, ENVIRONMENT: "test", BILLING_MODE: billingMode, CROSS_DOOR: "" },
              // A second, separate D1 (T-476 cross-door tests): another door's own database, so two doors with their
              // own accounts and signing keys run in one process (test/cross-door.test.ts).
              d1Databases: { DB_DOOR: { id: "identity-test-other-door" } },
            },
          },
        },
      },
    });
  return {
    test: {
      projects: [
        project("identity", "paid", { exclude: [...configDefaults.exclude, "test/open-beta/**"] }),
        project("identity-open-beta", "open_beta", { include: ["test/open-beta/**/*.test.ts"] }),
      ],
    },
  };
});
