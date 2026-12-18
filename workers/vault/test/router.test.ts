/**
 * Router resolution — vault names are canonicalized to lowercase so a mixed-case
 * URL hits the SAME Durable Object as its lowercase form (vault names are created
 * lowercase + tokens carry a lowercase `aud=vault.<name>`). Without this, an
 * owner visiting `/vault/MyVault/…` self-locks-out onto a new empty DO.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { resolveVault } from "../src/index.ts";
import { freshVault, mintToken } from "./helpers.ts";

const env = { VAULT_BASE_DOMAIN: "u.parachute.computer" };

describe("router-level /health", () => {
  test("public 200 + {status:'ok'} — the identity ops cron's probe target (no DO wakeup)", async () => {
    const res = await SELF.fetch("https://u.parachute.computer/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});

describe("resolveVault case-normalization", () => {
  test("mixed-case path resolves to the canonical lowercase vault", () => {
    expect(resolveVault(new URL("https://u.parachute.computer/vault/MyVault/api/notes"), env)).toEqual({
      name: "myvault",
      rel: "/api/notes",
    });
    // …the same DO as the already-lowercase form.
    expect(resolveVault(new URL("https://u.parachute.computer/vault/myvault/api/notes"), env)).toEqual({
      name: "myvault",
      rel: "/api/notes",
    });
  });

  test("mixed-case subdomain resolves to the canonical lowercase vault", () => {
    expect(resolveVault(new URL("https://MyVault.u.parachute.computer/api/notes"), env)).toEqual({
      name: "myvault",
      rel: "/api/notes",
    });
  });

  test("bare vault root path (no trailing segment)", () => {
    expect(resolveVault(new URL("https://u.parachute.computer/vault/Demo"), env)).toEqual({
      name: "demo",
      rel: "",
    });
  });

  test("a non-vault path is not addressable", () => {
    expect(resolveVault(new URL("https://u.parachute.computer/health"), env)).toBeNull();
  });

  test("resolves /vault/<name>/api with and without trailing slash (and subdomain equivalents)", () => {
    expect(resolveVault(new URL("https://my.parachute.computer/vault/Demo/api"), env)).toEqual({
      name: "demo",
      rel: "/api",
    });
    expect(resolveVault(new URL("https://my.parachute.computer/vault/Demo/api/"), env)).toEqual({
      name: "demo",
      rel: "/api/",
    });
    expect(resolveVault(new URL("https://Demo.u.parachute.computer/api"), env)).toEqual({
      name: "demo",
      rel: "/api",
    });
    expect(resolveVault(new URL("https://Demo.u.parachute.computer/api/"), env)).toEqual({
      name: "demo",
      rel: "/api/",
    });
  });
});

describe("GET /vault/<v>/api forwarding (with and without trailing slash, T-797)", () => {
  test("unauthenticated GET /vault/<v>/api[/] reaches the vault API auth gate (401 JSON, never 302 landing or SPA HTML)", async () => {
    const v = freshVault("apiroot");
    for (const path of [`/vault/${v}/api`, `/vault/${v}/api/`]) {
      for (const accept of ["application/json", "text/html,application/xhtml+xml,*/*"]) {
        const res = await SELF.fetch(`https://my.parachute.computer${path}`, {
          redirect: "manual",
          headers: { Accept: accept },
        });
        expect(res.status, `${path} (${accept})`).toBe(401);
        expect(res.headers.get("content-type") ?? "", `${path} (${accept})`).toContain("application/json");
        const text = await res.text();
        expect(text, `${path} (${accept})`).not.toMatch(/<!doctype\s+html/i);
      }
    }
  });

  test("authenticated GET /vault/<v>/api[/] enters the vault DO REST dispatcher (never SPA HTML)", async () => {
    const v = freshVault("apirootauth");
    // A scopeless token reaching 403 insufficient_scope proves the request passed
    // the edge router, the `/api` prefix gate, and authentication into restDispatch.
    const noScopeToken = await mintToken({ vault: v, scopes: "" });
    for (const path of [`/vault/${v}/api`, `/vault/${v}/api/`]) {
      const denied = await SELF.fetch(`https://my.parachute.computer${path}`, {
        headers: { Authorization: `Bearer ${noScopeToken}` },
      });
      expect(denied.status, `${path} scopeless`).toBe(403);
      const deniedBody = (await denied.json()) as { error_type?: string; required_scope?: string };
      expect(deniedBody.error_type, `${path} scopeless`).toBe("insufficient_scope");
      expect(deniedBody.required_scope, `${path} scopeless`).toBe("vault:read");
    }

    // With read scope, both forms reach the engine's API brief (core #303 / 6a29923d): JSON, as the Accept header ranks it
    // level with markdown (api-brief.test.ts holds the brief itself).
    const readToken = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    for (const path of [`/vault/${v}/api`, `/vault/${v}/api/`]) {
      const res = await SELF.fetch(`https://my.parachute.computer${path}`, {
        headers: { Authorization: `Bearer ${readToken}`, Accept: "text/markdown, application/json, text/html" },
      });
      expect(res.status, `${path} read`).toBe(200);
      expect(res.headers.get("content-type") ?? "", `${path} read`).toContain("application/json");
      const text = await res.text();
      expect(text, `${path} read`).not.toMatch(/<!doctype\s+html/i);
    }
  });
});
