/**
 * T-668 3.1: the vault worker hands queued notification events to identity's `Push` entrypoint over a service
 * binding. Bindings are not inherited by named envs, so production and staging each name their own identity worker;
 * a staging vault bound to production's identity would send staging's events through production's keys.
 * vitest.config.ts strips the top-level block by exact text, so its shape is held here too.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import vaultWrangler from "../workers/vault/wrangler.toml";
import identityWrangler from "../workers/identity/wrangler.toml";

interface Service { binding: string; service: string; entrypoint?: string }
interface Shape { name?: string; services?: Service[]; env?: { staging?: { name?: string; services?: Service[] } } }
const vault = vaultWrangler as Shape;
const identity = identityWrangler as Shape;

describe("vault → identity PUSH binding", () => {
  it("production binds production's identity worker, entrypoint Push", () => {
    expect(vault.services).toEqual([{ binding: "PUSH", service: identity.name!, entrypoint: "Push" }]);
    expect(identity.name).toBe("parachute-identity");
  });
  it("staging binds staging's identity worker", () => {
    expect(vault.env?.staging?.services).toEqual([{ binding: "PUSH", service: "parachute-identity-staging", entrypoint: "Push" }]);
  });
  it("identity exports the Push entrypoint the binding names", () => {
    const src = readFileSync(new URL("../workers/identity/src/index.ts", import.meta.url), "utf8");
    expect(src).toMatch(/export \{ Push \} from "\.\/push-entrypoint\.ts";/);
  });
  it("the block vitest.config.ts strips is there, once, as written", () => {
    const src = readFileSync(new URL("../workers/vault/wrangler.toml", import.meta.url), "utf8");
    const m = src.match(/^\[\[services\]\]\nbinding = "PUSH"\nservice = "parachute-identity"\nentrypoint = "Push"\n/gm) ?? [];
    expect(m.length).toBe(1);
  });
});
