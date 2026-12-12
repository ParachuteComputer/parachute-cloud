import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken } from "./helpers.ts";
import { OLD_TOOL_NAMES as CORE_OLD_TOOL_NAMES } from "@openparachute/core/src/mcp-surface.js";
import { OLD_TOOL_NAMES as ACCOUNT_DOOR_OLD_NAMES } from "../../identity/src/account-vault-tools.ts";
import {
  OLD_QUERY_TOOL,
  OLD_WRITE_TOOLS,
  RECORD_QUERY_TOOL,
  RECORD_WRITE_TOOLS,
  VAULT_READ_TOOLS,
  VAULT_WRITE_TOOLS,
  vaultToolAnnotations,
} from "../../identity/src/account-vault-tools.ts";

/**
 * T-573: the account door (identity worker, account-vault-tools.ts) lists docs, list-types, vault-info, doctor,
 * read-attachment, attachment-url and manage-types with the words and schemas a vault lists them with, taken from the
 * engine's tables. This holds that list to this vault's live tools/list, so the two doors can't drift apart: a pin move
 * that changes how a vault lists one of them fails here until the account door follows.
 */
const list = async (v: string, token: string) => {
  const r = await SELF.fetch(`${base(v)}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return ((await r.json()) as any).result.tools as { name: string; description: string; inputSchema: unknown; annotations: unknown }[];
};

describe("the account door's old names are the engine's (T-700 K-8)", () => {
  it("identity's OLD_TOOL_NAMES is core's, name for name", () => {
    expect(ACCOUNT_DOOR_OLD_NAMES).toEqual(CORE_OLD_TOOL_NAMES);
  });
});

describe("the account door's vault tools are the vault's own (T-573)", () => {
  it("each one's words and schema are what a vault lists, and its hints are a vault's at read and at write", async () => {
    const v = freshVault("acct-tools");
    const read = new Map((await list(v, await mintToken({ vault: v, scopes: `vault:${v}:read` }))).map((t) => [t.name, t]));
    const write = new Map((await list(v, await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` }))).map((t) => [t.name, t]));
    for (const t of [RECORD_QUERY_TOOL, OLD_QUERY_TOOL, ...VAULT_READ_TOOLS]) {
      expect({ name: t.name, description: t.description, inputSchema: t.inputSchema }).toEqual({ name: t.name, description: read.get(t.name)?.description, inputSchema: read.get(t.name)?.inputSchema });
      expect({ tool: t.name, read: vaultToolAnnotations(t.name, false) }).toEqual({ tool: t.name, read: read.get(t.name)?.annotations });
      // A fresh vault has no description, so a writer's vault-info may set one: its hints are a change's, as here.
      expect({ tool: t.name, write: vaultToolAnnotations(t.name, true) }).toEqual({ tool: t.name, write: write.get(t.name)?.annotations });
    }
    for (const t of [...RECORD_WRITE_TOOLS, ...OLD_WRITE_TOOLS, ...VAULT_WRITE_TOOLS]) {
      expect(read.has(t.name)).toBe(false);
      expect({ name: t.name, description: t.description, inputSchema: t.inputSchema }).toEqual({ name: t.name, description: write.get(t.name)?.description, inputSchema: write.get(t.name)?.inputSchema });
      expect(vaultToolAnnotations(t.name, true)).toEqual(write.get(t.name)?.annotations);
    }
  });
});
