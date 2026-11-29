/**
 * Where the Parachute app is, for the links an AI hands a person (T-476): the vault worker's APP_ORIGIN.
 *
 * A write's reply builds `<APP_ORIGIN>/v/<vault>/n/<id>` (workers/vault/src/mcp.ts appAddress). The address only
 * opens if the identity worker serves the app's web build at that origin, and the value is written by hand in two
 * wrangler files per environment. This holds them together:
 *   - production and staging: the vault worker's APP_ORIGIN is the identity worker's APP_ORIGIN, and that worker has
 *     the app's assets, served as a single-page application (so /v/... reaches the app);
 *   - a personal door serves no web app (its identity template has no assets), so its vault template sets no
 *     APP_ORIGIN: it hands out no links.
 * Runs under `bun test` (root suite): Bun parses `.toml` on import.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import identityWrangler from "../workers/identity/wrangler.toml";
import vaultWrangler from "../workers/vault/wrangler.toml";

type Toml = { vars?: Record<string, string>; assets?: { not_found_handling?: string }; env?: Record<string, Toml> };
const identity = identityWrangler as Toml, vault = vaultWrangler as Toml;

describe("the vault worker's APP_ORIGIN is where the identity worker serves the Parachute app", () => {
  it("production: both say my.parachute.computer, and the identity worker serves the app there", () => {
    expect(vault.vars?.APP_ORIGIN).toBe("https://my.parachute.computer");
    expect(vault.vars?.APP_ORIGIN).toBe(identity.vars?.APP_ORIGIN);
    expect(identity.assets?.not_found_handling).toBe("single-page-application");
  });
  it("staging: both say the staging identity worker's own origin, which serves the app", () => {
    const v = vault.env?.staging?.vars?.APP_ORIGIN, i = identity.env?.staging?.vars?.APP_ORIGIN;
    expect(v).toMatch(/^https:\/\/parachute-identity-staging\./);
    expect(v).toBe(i);
    expect(identity.env?.staging?.assets?.not_found_handling).toBe("single-page-application");
  });
  it("a personal door serves no web app, so its vault worker has no APP_ORIGIN", () => {
    const dir = join(import.meta.dir, "..", "deploy", "personal");
    expect(readFileSync(join(dir, "identity.toml.tmpl"), "utf8")).not.toMatch(/^\s*\[assets\]/m);
    expect(readFileSync(join(dir, "vault.toml.tmpl"), "utf8")).not.toMatch(/^\s*APP_ORIGIN\s*=/m);
  });
});
