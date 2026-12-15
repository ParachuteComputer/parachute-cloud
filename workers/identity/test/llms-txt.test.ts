/**
 * T-797: `GET /llms.txt` (and `HEAD` / `OPTIONS`) on `my.parachute.computer`
 * (and `cloud.`) must return `200 text/plain; charset=utf-8` — never the SPA
 * HTML shell and never a front-door redirect. Also verifies single-owner
 * forwarding of `/vault/<v>/api` (with and without trailing slash) over
 * `VAULT_SERVICE`.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import worker from "../src/index.ts";
import { ISSUER } from "./helpers.ts";

type Env = typeof env;
const prodEnv = { ...env, ENVIRONMENT: "production" } as Env;

describe("GET / HEAD / OPTIONS /llms.txt (T-797)", () => {
  test("GET my./llms.txt returns 200 text/plain; charset=utf-8 with agent guide and never HTML", async () => {
    const res = await worker.fetch(
      new Request("https://my.parachute.computer/llms.txt", {
        headers: { accept: "text/plain, text/html, */*" },
      }),
      prodEnv,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const body = await res.text();
    expect(body).not.toMatch(/<!doctype\s+html/i);
    expect(body).not.toContain("<html");
    expect(body).not.toContain('id="root"');

    // MCP + OAuth 2.1 + DCR
    expect(body).toContain("https://my.parachute.computer/mcp");
    expect(body).toContain("OAuth 2.1");
    expect(body).toMatch(/dynamic client registration/i);

    // HTTP REST API + scoped key creation on /console
    expect(body).toContain("Authorization: Bearer");
    expect(body).toContain("/console");
    expect(body).toContain("https://my.parachute.computer/vault/<vault>/api");
    expect(body).toContain("/vault/<vault>/api/records");
    expect(body).toContain("/vault/<vault>/api/types");
    expect(body).toContain("/vault/<vault>/api/vault");

    // Safety rule: never sign into a human's /console login link
    expect(body).toMatch(/never.*\/console.*login link/i);

    // Canonical docs links
    expect(body).toContain("https://parachute.computer/docs/");
    expect(body).toContain("https://parachute.computer/docs/build/scripts/");
    expect(body).toContain("https://parachute.computer/docs/build/keys-and-scopes/");
    expect(body).toContain("https://parachute.computer/docs/use/connect-your-ai/");

    // Never leak internal, legacy, or private hostnames
    expect(body).not.toContain("u.parachute.computer");
    expect(body).not.toContain("workers.dev");
    expect(body).not.toContain(".ts.net");
  });

  test("GET cloud./llms.txt in production serves 200 text/plain directly (never 3xx redirect)", async () => {
    const res = await worker.fetch(new Request(`${ISSUER}/llms.txt`), prodEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("https://my.parachute.computer/mcp");
  });

  test("a personal door's /llms.txt names its own origin, never Parachute Cloud's", async () => {
    const personal = { ...env, VAULT_PUBLIC_ORIGIN: "https://vault.example.org" } as Env;
    const res = await worker.fetch(new Request("https://vault.example.org/llms.txt"), personal);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("https://vault.example.org/mcp");
    expect(body).toContain("https://vault.example.org/vault/<vault>/api/records");
    expect(body).toContain("https://vault.example.org/console");
    expect(body).not.toContain("my.parachute.computer");
  });

  test("staging (no public vault origin): vault URLs name the vault worker's origin, /mcp and /console the identity's", async () => {
    const staging = {
      ...env,
      VAULT_PUBLIC_ORIGIN: undefined,
      VAULT_ORIGIN: "https://vault-staging.example.dev",
      APP_ORIGIN: "https://identity-staging.example.dev",
    } as unknown as Env;
    const body = await (await worker.fetch(new Request("https://identity-staging.example.dev/llms.txt"), staging)).text();
    expect(body).toContain("https://identity-staging.example.dev/mcp");
    expect(body).toContain("https://identity-staging.example.dev/console");
    expect(body).toContain("https://vault-staging.example.dev/vault/<vault>/api/records");
    expect(body).toContain("https://vault-staging.example.dev/vault/<vault>/mcp");
    expect(body).not.toContain("https://identity-staging.example.dev/vault/");
  });

  test("HEAD my./llms.txt returns 200 with matching headers and empty body", async () => {
    const res = await worker.fetch(
      new Request("https://my.parachute.computer/llms.txt", { method: "HEAD" }),
      prodEnv,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.text()).toBe("");
  });

  test("OPTIONS my./llms.txt returns 204 with wildcard CORS", async () => {
    const res = await worker.fetch(
      new Request("https://my.parachute.computer/llms.txt", { method: "OPTIONS" }),
      prodEnv,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("single-owner forwarding of /vault/<v>/api (with and without trailing slash, T-797)", () => {
  test("GET /vault/<v>/api and /vault/<v>/api/ forward cleanly to VAULT_SERVICE without Cookie", async () => {
    const seen: Request[] = [];
    const fetcher = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input as RequestInfo, init);
        seen.push(req);
        return Response.json({ forwarded: new URL(req.url).pathname }, { status: 200 });
      },
      connect: () => {
        throw new Error("not used");
      },
    } as unknown as Fetcher;
    const singleOwner = { ...env, OWNER_PUBKEY: "a".repeat(64), VAULT_SERVICE: fetcher } as Env;

    for (const path of ["/vault/demo/api", "/vault/demo/api/"]) {
      const res = await worker.fetch(
        new Request(`https://my.parachute.computer${path}`, {
          headers: { authorization: "Bearer vault-key", cookie: "parachute_id_session=secret" },
        }),
        singleOwner,
      );
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type") ?? "", path).toContain("application/json");
      expect(await res.json(), path).toEqual({ forwarded: path });
    }
    expect(seen.map((r) => new URL(r.url).pathname)).toEqual(["/vault/demo/api", "/vault/demo/api/"]);
    expect(seen.every((r) => r.headers.get("cookie") === null)).toBe(true);
    expect(seen.every((r) => r.headers.get("authorization") === "Bearer vault-key")).toBe(true);
  });
});
