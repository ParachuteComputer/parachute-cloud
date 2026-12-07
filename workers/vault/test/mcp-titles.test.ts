/**
 * T-573: Every MCP tool listed on the per-vault door (`/vault/:name/mcp`, legacy and modern 2026-07-28)
 * carries a human-readable top-level `title` mirrored in `annotations.title`, alongside all four boolean hints.
 * The 6 record/note read & write tools also reference the MCP API docs URL in their descriptions.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken } from "./helpers.ts";

const HINTS = ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint"] as const;
const MCP_DOCS_URL = "https://parachute.computer/docs/build/reference/mcp/";
const DOCS_URL_TOOLS = [
  "query-records",
  "create-record",
  "update-record",
  "query-notes",
  "create-note",
  "update-note",
] as const;

type ListedTool = {
  name: string;
  title?: unknown;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
};

async function listTools(v: string, token: string): Promise<ListedTool[]> {
  const res = await SELF.fetch(`${base(v)}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as any).result.tools as ListedTool[];
}

async function listToolsModern(v: string, token: string): Promise<ListedTool[]> {
  const res = await SELF.fetch(`${base(v)}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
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
  });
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

describe("T-573: per-vault door MCP tool titles and docs URLs", () => {
  it("every tool on /vault/:name/mcp (read, write, admin, legacy and 2026-07-28) has matching top-level title, annotations.title, and all 4 boolean hints", async () => {
    const v = freshVault("titles");
    const read = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const write = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read` });

    const readTools = await listTools(v, read);
    const writeTools = await listTools(v, write);
    const adminTools = await listTools(v, admin);
    const modernAdminTools = await listToolsModern(v, admin);

    assertToolTitlesAndHints("vault read", readTools);
    assertToolTitlesAndHints("vault write", writeTools);
    assertToolTitlesAndHints("vault admin", adminTools);
    assertToolTitlesAndHints("vault modern admin", modernAdminTools);

    const byName = new Map(adminTools.map((t) => [t.name, t]));
    expect(byName.get("query-records")?.title).toBe("Query records");
    expect(byName.get("create-record")?.title).toBe("Create record");
    expect(byName.get("update-record")?.title).toBe("Update record");
    expect(byName.get("delete-record")?.title).toBe("Delete record");
    expect(byName.get("vault-info")?.title).toBe("Vault info");
    expect(byName.get("docs")?.title).toBe("Parachute docs");
    expect(byName.get("query-notes")?.title).toBe("Query notes (deprecated)");
  });

  it("the 6 record/note read & write tools on /vault/:name/mcp include the MCP API docs URL in their description", async () => {
    const v = freshVault("docsurl");
    const write = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    const writeTools = await listTools(v, write);
    const byName = new Map(writeTools.map((t) => [t.name, t]));
    for (const name of DOCS_URL_TOOLS) {
      const tool = byName.get(name);
      expect(tool, `${name} listed for write`).toBeDefined();
      expect(tool!.description ?? "", `${name} description includes MCP docs URL`).toContain(MCP_DOCS_URL);
    }
  });
});
