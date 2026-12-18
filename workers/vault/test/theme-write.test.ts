/**
 * T-798 / T-800 (core #302, 94823310) on Cloud: a write in the old `fields.theme` shape lands flat on
 * `parachute/theme`, at both REST and MCP, and the `docs` tool serves the two recipes the pin added. Box twin: core
 * packages/vault/core/src/theme-write-compat.test.ts. Through the whole worker (SELF: router → vault DO → engine).
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken, op } from "./helpers.ts";

async function mcpCall(vault: string, token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const res = await SELF.fetch(`${base(vault)}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as any;
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  return body.result;
}

describe("legacy fields.theme on parachute/theme (T-798)", () => {
  it("REST: POST /api/records with fields.theme lands flat", async () => {
    const v = freshVault("themerest");
    const res = await op(v, "/api/records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "Parachute/Theme", types: ["parachute/theme"], fields: { theme: { look: "ink", accent: "#123456" } } }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const made = (await res.json()) as any;
    expect(made.types).toEqual(["parachute/theme"]);
    expect(made.fields).toEqual({ look: "ink", accent: "#123456" });
  });

  it("MCP: create-record with fields.theme lands flat", async () => {
    const v = freshVault("thememcp");
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin` });
    const result = await mcpCall(v, admin, "create-record", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      fields: { theme: { look: "ink", accent: "#123456" } },
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const made = JSON.parse(result.content[0].text);
    expect(made.fields).toEqual({ look: "ink", accent: "#123456" });
  });
});

describe("the docs tool serves the recipes the pin added (T-800)", () => {
  it("build/change-the-look and build/a-website answer from the engine, with no network", async () => {
    const v = freshVault("recipes");
    const read = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    for (const [topic, words] of [["build/change-the-look", "Parachute/Theme"], ["build/a-website", "OAuth"]] as const) {
      const result = await mcpCall(v, read, "docs", { topic });
      expect(result.isError, `${topic}: ${JSON.stringify(result).slice(0, 300)}`).not.toBe(true);
      expect(result.content[0].text, topic).toContain(words);
    }
  });
});
