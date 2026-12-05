/**
 * The vault tools the account door also serves (T-573), listed with the words, schemas and hints a vault lists them
 * with: parachute-core's own tables (mcp-short.ts, mcp-records.ts, mcp-annotations.ts, docs-tool.ts), the ones the vault
 * worker's tools/list is built from. Nothing is restated here, so a pin move that changes a tool changes it on both
 * doors. workers/vault/test/account-vault-tools.test.ts holds this list to a vault's live tools/list.
 *
 * Pure (engine text only, no SQLite), so the vault worker's tests can import it too.
 *
 *   - `docs` touches no vault: no `vault` to name, answered by the account door itself (account-mcp.ts docsTool).
 *   - the others are the vault's own tool of that name, reached through one hop to the vault the call names in
 *     `vault` (required), at the level the call needs there ({@link vaultToolNeed}).
 */
import { DOCS_DESCRIPTION, DOCS_INPUT_SCHEMA } from "@openparachute/core/src/docs-tool.js";
import { toolAnnotations, type McpToolAnnotations } from "@openparachute/core/src/mcp-annotations.js";
import { RECORD_DESCRIPTIONS, recordSchema } from "@openparachute/core/src/mcp-records.js";
import { NEW_TOOLS, SHORT_TOOLS } from "@openparachute/core/src/mcp-short.js";

/** One vault tool as a vault lists it: no `vault` selector yet. */
export interface ListedVaultTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const short = (name: string): ListedVaultTool => ({ name, description: SHORT_TOOLS[name]!.description, inputSchema: SHORT_TOOLS[name]!.inputSchema as Record<string, unknown> });
const folded = (name: string): ListedVaultTool => ({ name, description: NEW_TOOLS[name]!.description, inputSchema: NEW_TOOLS[name]!.inputSchema as Record<string, unknown> });

/** `docs`, as a vault lists it. */
export const DOCS_TOOL: ListedVaultTool = { name: "docs", description: DOCS_DESCRIPTION, inputSchema: DOCS_INPUT_SCHEMA as unknown as Record<string, unknown> };

/** The vault tools a connection that can only read is shown, in the order a vault lists them. */
export const VAULT_READ_TOOLS: readonly ListedVaultTool[] = [
  { name: "list-types", description: RECORD_DESCRIPTIONS["list-types"]!, inputSchema: recordSchema("list-tags", SHORT_TOOLS["list-tags"]!.inputSchema as Record<string, unknown>) },
  short("vault-info"),
  DOCS_TOOL,
  short("doctor"),
  short("read-attachment"),
  folded("attachment-url"),
];

/** And the one shown only to a connection that can write somewhere: it changes a vault's types. */
export const VAULT_WRITE_TOOLS: readonly ListedVaultTool[] = [folded("manage-types")];

/**
 * The level a call needs on the vault it names: what the account door checks before the hop, and the level a hop to
 * one of this door's vaults is minted at (never more). A vault on another door gets the member's token there, minted
 * at the member's level; there a read takes only its listed parameters (account-mcp.ts vaultTool). The vault then
 * applies its own rules at that level (owner write may evolve types losslessly — create/update/rename/merge/migrate
 * and empty delete; destructive changes like non-empty delete, lossy retype, in-use enum drop and prune need admin
 * there, which no hop through this door carries).
 */
export function vaultToolNeed(name: string, args: Record<string, unknown>): "read" | "write" {
  if (name === "manage-types") return "write";
  if (name === "vault-info") return args.description !== undefined ? "write" : "read";
  // Only a plain download is a read. Anything else counts as the upload, a missing action too: the engine picks its
  // action by key (`["upload"]` runs as one), and another door's engine may pick one for a call that names none.
  if (name === "attachment-url") return args.action === "download" ? "read" : "write";
  return "read";
}

/**
 * A tool's hints for this connection: the vault's own table at the level the hop can run at (`write` when the
 * connection can write somewhere, else `read`; never admin, which no hop through this door carries).
 */
export function vaultToolAnnotations(name: string, canWrite: boolean): McpToolAnnotations {
  return toolAnnotations(name, canWrite ? "write" : "read");
}
