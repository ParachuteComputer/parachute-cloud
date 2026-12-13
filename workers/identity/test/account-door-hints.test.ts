// The account door's tools say what they do (MCP annotations, T-456), and a vault tool it serves says what the vault's
// own tool of that name says at the level the account door's hop runs at (write when the connection can write
// somewhere, else read; never admin). The record writes and the rest of a vault's tools (T-573) take them from the
// engine's table (account-vault-tools.ts). This holds them to that table (parachute-core mcp-annotations.ts, the one
// the vault worker lists).
import { describe, expect, test } from "vitest";
import { ACCOUNT_MCP_TOOLS, toolsFor, type AccountConnectionGrant } from "../src/account-mcp.ts";
import { toolAnnotations } from "../../vault/node_modules/@openparachute/core/src/mcp-annotations.js";

const OWN = new Set(["list-vaults", "create-vault", "query-records", "query-notes"]);
const grant = (verb: "read" | "write" | "admin"): AccountConnectionGrant => ({ wildcard: verb, vaults: new Map(), create: true });

describe("the account door's MCP annotations", () => {
  test("a vault tool carries the vault's own hints at the hop's level: write for a connection that can write, read for one that can't", async () => {
    const forwarded = ACCOUNT_MCP_TOOLS.filter((t) => t.passThrough);
    expect(forwarded.map((t) => t.name).sort()).toEqual([
      "add-attachment", "attachment-url", "check-applet", "create-note", "create-record", "delete-note", "delete-record", "docs", "doctor", "list-types",
      "manage-types", "read-attachment", "update-note", "update-record", "vault-info",
    ]);
    for (const [verb, level] of [["read", "read"], ["write", "write"], ["admin", "write"]] as const) {
      for (const t of toolsFor(grant(verb)).filter((x) => !OWN.has(x.name))) {
        expect({ verb, tool: t.name, hints: t.annotations }).toEqual({ verb, tool: t.name, hints: toolAnnotations(t.name, level) });
      }
    }
  });
  test("the reads are read-only; create-vault adds and overwrites nothing; nothing reaches past Parachute but docs, which reads the docs site", () => {
    const by = new Map(ACCOUNT_MCP_TOOLS.map((t) => [t.name, t.annotations]));
    expect(by.get("list-vaults")).toEqual({ title: "List vaults", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(by.get("query-records")).toEqual(toolAnnotations("query-records", "read"));
    expect(by.get("query-notes")).toEqual(toolAnnotations("query-notes", "read"));
    expect(by.get("create-vault")).toEqual({ title: "Create vault", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    for (const t of ACCOUNT_MCP_TOOLS) expect({ tool: t.name, openWorld: t.annotations.openWorldHint }).toEqual({ tool: t.name, openWorld: t.name === "docs" });
  });
});
