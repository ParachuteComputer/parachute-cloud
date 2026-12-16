/**
 * Unit verification of the /llms.txt handler and its run_worker_first wiring
 * (T-797). Runs under root `bun test` (no workerd needed — llms-txt.ts is pure
 * web-standard Request/Response). End-to-end workerd fetch + Hono routing is
 * also pinned in workers/identity/test/llms-txt.test.ts.
 */
import { describe, expect, it } from "bun:test";
import { handleLlmsTxt, llmsTxtBody, llmsTxtPreflight } from "../workers/identity/src/llms-txt.ts";
import { CEREMONY_PREFIXES, isCeremonyPath, runsWorkerFirst } from "../workers/identity/src/route-manifest.ts";

describe("GET / HEAD / OPTIONS /llms.txt (T-797)", () => {
  it("GET /llms.txt returns 200 text/plain; charset=utf-8 with cache + CORS headers and never HTML", async () => {
    const res = handleLlmsTxt(new Request("https://my.parachute.computer/llms.txt", { method: "GET" }), "https://my.parachute.computer", "https://my.parachute.computer/vault/<vault>");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const text = await res.text();
    expect(text).toBe(llmsTxtBody("https://my.parachute.computer/", "https://my.parachute.computer/vault/<vault>"));
    expect(text).not.toMatch(/<!doctype\s+html/i);
    expect(text).not.toContain("<html");
    expect(text).not.toContain('id="root"');

    // MCP + OAuth 2.1 + DCR
    expect(text).toContain("https://my.parachute.computer/mcp");
    expect(text).toContain("OAuth 2.1");
    expect(text).toMatch(/dynamic client registration/i);

    // HTTP REST API + scoped key on /console
    expect(text).toContain("Authorization: Bearer");
    expect(text).toContain("/console");
    expect(text).toContain("https://my.parachute.computer/vault/<vault>/api");
    // The entry point an HTTP-only agent starts from: the vault's own API brief (T-797, core 854ab8b1).
    expect(text).toContain("Start with `GET https://my.parachute.computer/vault/<vault>/api`");
    expect(text).toContain("/vault/<vault>/api/records");
    expect(text).toContain("/vault/<vault>/api/types");
    expect(text).toContain("/vault/<vault>/api/vault");

    // Safety warning: never sign into a human's /console login link
    expect(text).toMatch(/never.*\/console.*login link/i);

    // Canonical docs links
    expect(text).toContain("https://parachute.computer/docs/");
    expect(text).toContain("https://parachute.computer/docs/build/scripts/");
    expect(text).toContain("https://parachute.computer/docs/build/keys-and-scopes/");
    expect(text).toContain("https://parachute.computer/docs/use/connect-your-ai/");

    // No internal, staging, legacy, or private hostnames
    expect(text).not.toContain("u.parachute.computer");
    expect(text).not.toContain("workers.dev");
    expect(text).not.toContain(".ts.net");
  });

  it("HEAD /llms.txt returns 200 with identical headers and empty body", async () => {
    const res = handleLlmsTxt(new Request("https://my.parachute.computer/llms.txt", { method: "HEAD" }), "https://my.parachute.computer", "https://my.parachute.computer/vault/<vault>");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.text()).toBe("");
  });

  it("OPTIONS /llms.txt returns 204 with wildcard CORS", async () => {
    const res = llmsTxtPreflight();
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toContain("GET");
    expect(res.headers.get("access-control-allow-methods")).toContain("HEAD");
    expect(await res.text()).toBe("");
  });

  it("/llms.txt is in CEREMONY_PREFIXES and runs worker-first (never falls through to SPA)", () => {
    expect((CEREMONY_PREFIXES as readonly string[]).includes("/llms.txt")).toBe(true);
    expect(isCeremonyPath("/llms.txt")).toBe(true);
    expect(runsWorkerFirst("/llms.txt")).toBe(true);
  });
});
