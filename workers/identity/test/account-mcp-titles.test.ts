/**
 * T-573: Every MCP tool listed on the account door (`/mcp` and `/account/mcp`, legacy and modern 2026-07-28)
 * carries a human-readable top-level `title` mirrored in `annotations.title`, alongside all four boolean hints.
 * The 6 record/note read & write tools also reference the MCP API docs URL in their descriptions.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import worker from "../src/index.ts";
import { signAccessToken } from "../src/tokens.ts";
import { ISSUER, seedUser, seedVault } from "./helpers.ts";

const HINTS = ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint"] as const;
const MCP_DOCS_URL = "https://parachute.computer/docs/build/reference/mcp/";
// The record read and write tools a writer sees (T-700 K-8: their old note names are no longer listed).
const DOCS_URL_TOOLS = [
  "query-records",
  "create-record",
  "update-record",
] as const;

type ListedTool = {
  name: string;
  title?: unknown;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
};

const appEnv = { ...env, PARACHUTE_DOCS_URL: "http://127.0.0.1:9" };

async function listTools(bearer: string, path: "/mcp" | "/account/mcp" = "/mcp"): Promise<ListedTool[]> {
  const res = await worker.fetch(
    new Request(`${ISSUER}${path}`, {
      method: "POST",
      headers: {
        authorization: bearer,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    appEnv as never,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as any).result.tools as ListedTool[];
}

async function listToolsModern(bearer: string, path: "/mcp" | "/account/mcp" = "/mcp"): Promise<ListedTool[]> {
  const res = await worker.fetch(
    new Request(`${ISSUER}${path}`, {
      method: "POST",
      headers: {
        authorization: bearer,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    appEnv as never,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as any).result.tools as ListedTool[];
}

function assertToolTitlesAndHints(where: string, tools: ListedTool[]) {
  expect(tools.length, where).toBeGreaterThan(0);
  for (const t of tools) {
    const a = t.annotations ?? {};
    expect(typeof t.title === "string" && t.title.trim().length > 0 && t.title !== t.name, `${where} ${t.name} top-level title`).toBe(true);
    expect(a.title, `${where} ${t.name} annotations.title matches title`).toBe(t.title);
    for (const h of HINTS) {
      expect(typeof a[h], `${where} ${t.name} ${h}`).toBe("boolean");
    }
    expect(Object.keys(a).sort(), `${where} ${t.name} annotation keys`).toEqual([...HINTS, "title"]);
  }
}

let seq = 0;
async function mintFor(verb: "read" | "write") {
  seq += 1;
  const tag = `${seq}-${crypto.randomUUID().slice(0, 6)}`;
  const { id } = await seedUser(`titles-${tag}@example.com`);
  await seedVault(`vault-${tag}`, id);
  const { token } = await signAccessToken(env.DB, {
    sub: id,
    scopes: [`account:${id}:vaults:*:${verb}`, `account:${id}:vault-create`],
    audience: "account",
    clientId: "claude-ai",
    issuer: ISSUER,
    vaultScope: [],
    ttlSeconds: 600,
    emailVerified: true,
  });
  return `Bearer ${token}`;
}

describe("T-573: account door MCP tool titles and docs URLs", () => {
  test("every tool on /mcp (read and write, legacy and 2026-07-28) has matching top-level title, annotations.title, and all 4 boolean hints", async () => {
    const readBearer = await mintFor("read");
    const writeBearer = await mintFor("write");

    const readTools = await listTools(readBearer, "/mcp");
    const writeTools = await listTools(writeBearer, "/mcp");
    const modernWriteTools = await listToolsModern(writeBearer, "/mcp");

    assertToolTitlesAndHints("/mcp read", readTools);
    assertToolTitlesAndHints("/mcp write", writeTools);
    assertToolTitlesAndHints("/mcp modern write", modernWriteTools);
    // the older address lists the same tools the same way
    assertToolTitlesAndHints("/account/mcp write", await listTools(writeBearer, "/account/mcp"));
    assertToolTitlesAndHints("/account/mcp modern write", await listToolsModern(writeBearer, "/account/mcp"));

    const byName = new Map(writeTools.map((t) => [t.name, t]));
    expect(byName.get("list-vaults")?.title).toBe("List vaults");
    expect(byName.get("create-vault")?.title).toBe("Create vault");
    expect(byName.get("query-records")?.title).toBe("Query records");
    expect(byName.get("create-record")?.title).toBe("Create record");
    expect(byName.get("update-record")?.title).toBe("Update record");
    expect(byName.get("delete-record")?.title).toBe("Delete record");
    // T-700 K-8: old names are unlisted; they still answer calls.
    expect(byName.has("query-notes")).toBe(false);
    expect(byName.get("docs")?.title).toBe("Parachute docs");
  });

  test("the record read & write tools on /mcp include the MCP API docs URL in their description", async () => {
    const writeBearer = await mintFor("write");
    const writeTools = await listTools(writeBearer, "/mcp");
    const byName = new Map(writeTools.map((t) => [t.name, t]));
    for (const name of DOCS_URL_TOOLS) {
      const tool = byName.get(name);
      expect(tool, `${name} listed for write`).toBeDefined();
      expect(tool!.description ?? "", `${name} description includes MCP docs URL`).toContain(MCP_DOCS_URL);
    }
  });
});
