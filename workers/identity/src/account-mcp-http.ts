/**
 * The account-level MCP endpoint (Wave A PR3) — `my.parachute.computer/mcp`, the default address since T-573 (index.ts
 * rootMcp sends an account token here and a single vault's token on to the vault worker), and its older alias
 * `my.parachute.computer/account/mcp`, kept so the clients and keys already pointed at it keep working.
 *
 * A stateless Streamable-HTTP MCP server, POST-only JSON-response mode, run
 * IN-PROCESS in the identity worker (everything the tools need — the account-token
 * validator, D1 ownership, the plan cap, the `vault-call.ts` mint bridge — is
 * already wired here; one trust domain). The vault worker's root/per-vault
 * `/mcp` is untouched: an account token derives no vault and 401s there.
 *
 * ## Transport framing is TRANSCRIBED from `workers/vault/src/mcp.ts`
 * The Accept-both 406 / Content-Type 415 / parse-error 400 / notifications-202 /
 * GET-405 / DELETE-200 / protocol-version rules are byte-shape-copied from the
 * vault door's `handleMcp` (itself transcribed from the SDK's
 * `WebStandardStreamableHTTPServerTransport`). This is a DELIBERATE DUPLICATION:
 * the vault door's framing lives inside a Durable Object with vault-specific auth
 * + tool wiring, so it can't be imported here without dragging that in — the two
 * copies are pinned to the SAME wire contract by their respective conformance
 * suites (`workers/vault/test/mcp.test.ts` and `test/account-mcp.test.ts`). Keep
 * them in lockstep; a divergence presents as an opaque connector failure.
 *
 * ## The auth gate runs BEFORE any JSON-RPC (the enforcement seam)
 * Bearer → `validateAccountToken` (kid + `iss` pin + jti revocation + strict
 * `aud="account"` + `sub===id` belt) → `buildAccountConnectionGrant` non-null (a
 * read/admin-only account token — the 10-min cookie bearer — does NOT pass; only
 * a legacy account-vaults OR composed connection grant opens this door) →
 * suspended-owner refusal.
 * A failure is a 401/403 carrying the RFC 9728 `WWW-Authenticate` challenge that
 * points at THIS resource's PRM, so a bare 401 walks a spec-following client to
 * discovery.
 */
import { APP_KEY_CLIENT_ID } from "./account-keys.ts";
import { isDoorGuest } from "./door-gate.ts";
import { parseKeyLabel } from "@openparachute/core/src/write-stamp.js";
import { ACCOUNT_VAULTS_UNNARROWED } from "@openparachute/door-contract";
import { internalRefusal, refusal, refusalResult, unknownToolRefusal } from "@openparachute/core/src/mcp-refusal.js";
import { RECORD_TOOL_NAMES } from "@openparachute/core/src/mcp-records.js";
import { OLD_TOOL_NAMES } from "./account-vault-tools.js";
import { withRefusalDocs } from "@openparachute/core/src/docs-tool.js";
import { accountBrief } from "@openparachute/core/src/account-brief.js";
import { FILES_EXTENSION, MAX_INLINE_ATTACHMENT_BYTES } from "@openparachute/core/src/attachment/inline.js";
import { validateAccountToken } from "./account-auth.ts";
import {
  AccountRpcError,
  callableToolsFor,
  toolsFor,
  briefRows,
  docsOf,
  grantCanWrite,
  isUploadRequiredResult,
  type AccountConnectionGrant,
  type AccountToolContext,
  type ClientFilesCapability,
  AccountToolError,
  buildAccountConnectionGrant,
} from "./account-mcp.ts";
import { type OAuthDeps, doorOf, frontDoorOrigin, jsonResponse, resolveBoundOrigins } from "./oauth-shared.ts";
import { type User, getUserById } from "./users.ts";
import { getClient } from "./clients.ts";
import type { Env } from "./env.ts";
import { bufferHealth, connectorClass } from "./health-counters.ts";
import { PARACHUTE_VERSION } from "./parachute-version.js";

// --- transport constants (transcribed from workers/vault/src/mcp.ts) ---------

const LATEST_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = [
  LATEST_PROTOCOL_VERSION,
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
];

/**
 * MCP 2026-07-28, the "modern" stateless era — transcribed from the vault
 * door's `handleModern` (workers/vault/src/mcp.ts, T-307), pinned by
 * test/account-mcp-modern.test.ts against its twin. A request carrying a
 * modern `_meta` version (or a modern version header) is served per request
 * with no initialize; everything else keeps the legacy path below.
 */
const MODERN_PROTOCOL_VERSIONS = ["2026-07-28"];
const ALL_SUPPORTED_VERSIONS = [...MODERN_PROTOCOL_VERSIONS, ...SUPPORTED_PROTOCOL_VERSIONS];
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const MODERN_CACHE_TTL_MS = 300_000;

// JSON-RPC error codes (SDK types.js ErrorCode).
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;

/** The vault worker's refusal of a key in the address (vault auth.ts KEY_IN_URL_MESSAGE; a test holds them equal). */
export const KEY_IN_URL_MESSAGE = "a key in the address (?key=) is not accepted: send it as Authorization: Bearer <key>";

/** The most JSON-RPC messages one POST may carry: the vault door's number (vault mcp.ts MAX_JSONRPC_BATCH, T-576). */
export const MAX_JSONRPC_BATCH = 20;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

type JsonRpcId = string | number | null;
interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

function result(id: JsonRpcId, value: unknown): JsonRpcMessage {
  return { jsonrpc: "2.0", id, result: value };
}
function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcMessage {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}
function isJsonRpc(m: unknown): m is JsonRpcMessage {
  return !!m && typeof m === "object" && (m as JsonRpcMessage).jsonrpc === "2.0";
}
/** A request carries both a method and an id; a notification has no id. */
function isRequest(m: JsonRpcMessage): boolean {
  return typeof m.method === "string" && m.id !== undefined;
}

// --- CORS (wildcard; expose the WWW-Authenticate challenge) -------------------

/** Wildcard CORS on every account-MCP response so a browser MCP client can read
 *  both the body AND the 401 challenge. The endpoint is Bearer-gated (never
 *  cookie-derived), so the wildcard is correct — nothing here is ambient-auth. */
function withMcpCors(res: Response): Response {
  res.headers.set("access-control-allow-origin", "*");
  res.headers.set("access-control-expose-headers", "WWW-Authenticate");
  return res;
}

/** OPTIONS preflight — the MCP POST is not a CORS-simple request (custom
 *  Authorization/Accept/Content-Type headers), so a browser client preflights. */
function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, DELETE, OPTIONS",
      "access-control-allow-headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Method, Mcp-Name",
      "access-control-max-age": "86400",
    },
  });
}

/** The SDK's `createJsonErrorResponse` shape (`{jsonrpc,error:{code,message},id:null}`). */
function jsonRpcHttpError(status: number, code: number, message: string): Response {
  return withMcpCors(
    new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

// --- discovery: the RFC 9728 PRM + challenge for this resource ---------------

/**
 * Where the account door answers (T-573). `/mcp` is the default: one address for every vault a connection reaches, as
 * a box's hub serves it (parachute-hub 0.9.0). `/account/mcp` is the older address, kept as a quiet alias so the
 * clients and keys already pointed at it keep working. Each answers with its own resource and challenge, so a client
 * that connected at one is never walked to the other.
 */
export type AccountMcpPath = "/mcp" | "/account/mcp";

/**
 * The origin this door names as its resource. The root `/mcp` — and `/account/mcp` on a single-owner personal door
 * (`OWNER_PUBKEY` set, `doorOf(deps) === "personal"`) — names the origin it was asked on when that is one of this
 * worker's own serving origins (the front door, issuer, or a bound origin), as the vault worker's root document did
 * (discovery.ts, origin-derived): RFC 9728 §3.3 has a client check that the document's `resource` is the URL it
 * connected to, and a single-owner door answers at both its workers.dev name and its public name. Any other host
 * falls back to the front door. Hosted Cloud keeps `/account/mcp` on the front door origin (`my.` in prod,
 * `frontDoorOrigin` in tests) for backward compatibility. The authorization SERVER is always the issuer.
 */
function resourceOrigin(deps: OAuthDeps, path: AccountMcpPath, req?: Request): string {
  const front = frontDoorOrigin(deps);
  if ((path !== "/mcp" && doorOf(deps) !== "personal") || !req) return front;
  const asked = new URL(req.url).origin;
  return asked === front || resolveBoundOrigins(deps).includes(asked) ? asked : front;
}

/** The RFC 9728 `WWW-Authenticate` challenge value for an account-MCP 401/403.
 *  Points at THIS resource's PRM so a bare 401 walks the client to discovery. */
export function accountMcpChallenge(deps: OAuthDeps, path: AccountMcpPath = "/account/mcp", req?: Request): string {
  return `Bearer resource_metadata="${resourceOrigin(deps, path, req)}/.well-known/oauth-protected-resource${path}"`;
}

/**
 * `GET /.well-known/oauth-protected-resource/mcp` (and `/account/mcp`) — the RFC
 * 9728 PRM for the account-MCP resource. Public + wildcard-CORS. The PRM (not the
 * AS metadata doc — ADVERTISED_SCOPES stays unchanged) is the discovery carrier for
 * the account-vaults connection scope: a spec-following client reads
 * `scopes_supported: ["account:vaults"]` (the un-narrowed request form) and asks
 * for it; the issuer's consent step binds the id + narrows to the chosen vaults.
 * Only `account:vaults` is listed, never beside a vault scope: a client that copies
 * the list into its request asks for something authorize grants (it refuses
 * account:vaults mixed with vault scopes; parachute-cloud#274).
 */
export function accountMcpProtectedResource(deps: OAuthDeps, path: AccountMcpPath = "/account/mcp", req?: Request): Response {
  return jsonResponse(
    {
      resource: `${resourceOrigin(deps, path, req)}${path}`,
      authorization_servers: [deps.issuer],
      scopes_supported: [ACCOUNT_VAULTS_UNNARROWED],
      bearer_methods_supported: ["header"],
      resource_documentation: "https://parachute.computer",
    },
    200,
    { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" },
  );
}

// --- the auth gate -----------------------------------------------------------

/** Pull the `Bearer <token>` value from the Authorization header, or null. */
function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1]!.trim() : null;
}

type AuthResult =
  | { ok: true; accountId: string; grant: AccountConnectionGrant; user: User; key?: AccountToolContext["key"]; keyLabel?: string; clientId?: string | null }
  | { ok: false; status: 401 | 403; error: string; message: string };

/**
 * The account-MCP auth gate. In ORDER:
 *   1. Bearer present → else 401.
 *   2. `validateAccountToken` — kid + `iss` pin + jti revocation + strict
 *      `aud="account"` + `sub===id` belt (account-auth.ts). Failure → its
 *      401/403.
 *   3. `buildAccountConnectionGrant(scopes, sub)` non-null — a legacy OR composed
 *      connection grant is REQUIRED. A read/admin-only account token (the
 *      cookie-minted 10-min bearer) carries no such grant → 403; not an MCP
 *      credential.
 *   4. Suspended-owner refusal (the read-time chokepoint C1's stateless
 *      validator defers to the caller) → 401.
 */
async function authenticate(db: D1Database, req: Request, deps: OAuthDeps): Promise<AuthResult> {
  const token = bearerToken(req);
  if (!token) return { ok: false, status: 401, error: "invalid_token", message: "missing bearer token" };

  const validated = await validateAccountToken(db, token, { issuer: deps.issuer });
  if (!validated.ok) {
    return { ok: false, status: validated.status, error: validated.error, message: validated.message };
  }
  const accountId = validated.token.accountId;

  // Accept a LEGACY account-vaults grant OR a COMPOSED grant (unified /mcp):
  // buildAccountConnectionGrant unifies both and returns null only when the token
  // confers nothing that opens this door (no all-vaults grant, no per-vault grant,
  // no create capability). A read/admin-only account token (the cookie-minted
  // 10-min bearer) carries no such grant → 403; it is not an MCP credential.
  // T-700 K-8 (fail closed, as the box's account door): this door keeps no tag scope, skills pin or grant, and its hop
  // to a vault is minted without one (account-mcp.ts), so a narrowed key would come out wider than it went in. No key
  // identity mints for this door carries one; a key that does is refused, never widened. As on the vault (auth.ts, core
  // skills-rev.ts): a null scoped_tags is unscoped; a skills_pin or grant that is present is never ignored, and a null
  // one is malformed.
  const permissions = (validated.token.payload as { permissions?: unknown }).permissions;
  if (permissions && typeof permissions === "object") {
    const p = permissions as Record<string, unknown>;
    const malformed = ["skills_pin", "grant"].find((k) => k in p && p[k] === null);
    if (malformed) return { ok: false, status: 403, error: "insufficient_scope", message: `malformed key: permissions.${malformed} is present but null` };
    if (p.scoped_tags != null || "skills_pin" in p || "grant" in p) {
      return { ok: false, status: 403, error: "insufficient_scope", message: "a key narrowed to tags, a skills pin or a grant can't use the account door: connect it to its vault" };
    }
  }
  const grant = buildAccountConnectionGrant(validated.token.scopes, accountId);
  if (grant === null) {
    return {
      ok: false,
      status: 403,
      error: "insufficient_scope",
      message: "the account MCP requires an account-vaults connection scope (account:<id>:vaults)",
    };
  }

  const user = await getUserById(db, accountId);
  // A DELETED account (migration 0023) gets the exact same "account not
  // found" response as a missing row — no oracle, mirroring requireAccount
  // (account-api.ts) — never the distinguishable `account_suspended` below.
  if (!user || user.deletedAt !== null) {
    return { ok: false, status: 401, error: "invalid_token", message: "account not found" };
  }
  if (user.suspendedAt !== null) {
    return { ok: false, status: 401, error: "account_suspended", message: "this account is suspended" };
  }

  // A single-owner door's guest owns no vault and makes none (door-gate.ts): this door has nothing for them.
  if (await isDoorGuest(db, deps, user)) {
    return { ok: false, status: 403, error: "guest_account", message: "this Parachute has one owner; a guest reaches only the vaults shared with them" };
  }

  const clientId = typeof validated.token.payload.client_id === "string" ? validated.token.payload.client_id : null;
  return { ok: true, accountId, grant, user, clientId, ...keyClaimOf(validated.token.payload) };
}

const KEY_KINDS = new Set(["person", "agent", "app", "service"]);
/**
 * The signed `key` claim, if the token carries a well-formed one: a multi-vault key's (account-keys.ts), or an approved
 * OAuth app's (oauth-token.ts oauthAppKey), with its plain name (`key_label`) when it has one. The hop carries both.
 */
function keyClaimOf(payload: Record<string, unknown>): { key?: AccountToolContext["key"]; keyLabel?: string } {
  const k = payload.key as { name?: unknown; kind?: unknown } | undefined;
  if (!k || typeof k !== "object" || typeof k.name !== "string" || typeof k.kind !== "string" || !KEY_KINDS.has(k.kind)) return {};
  const label = parseKeyLabel(payload);
  return { key: { name: k.name, kind: k.kind as NonNullable<AccountToolContext["key"]>["kind"] }, ...(label ? { keyLabel: label } : {}) };
}

/** An auth-failure Response: `{error, error_description}` JSON + the RFC 9728
 *  challenge, wrapped in wildcard CORS (so the browser client can read it). */
function authFailure(status: 401 | 403, error: string, message: string, deps: OAuthDeps, path: AccountMcpPath, req: Request): Response {
  return withMcpCors(
    jsonResponse({ error, error_description: message }, status, {
      "cache-control": "no-store",
      "WWW-Authenticate": accountMcpChallenge(deps, path, req),
    }),
  );
}

// --- JSON-RPC dispatch -------------------------------------------------------

/**
 * Inspect `params._meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/files"]`
 * (MCP 2026-07-28 `io.modelcontextprotocol/files` extension, T-646).
 */
export function readClientFilesCapability(meta: unknown): ClientFilesCapability {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return { declared: false, upload: false };
  const caps = (meta as Record<string, unknown>)[META_CLIENT_CAPABILITIES];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return { declared: false, upload: false };
  const exts = (caps as Record<string, unknown>).extensions;
  if (!exts || typeof exts !== "object" || Array.isArray(exts)) return { declared: false, upload: false };
  const files = (exts as Record<string, unknown>)[FILES_EXTENSION];
  if (!files || typeof files !== "object" || Array.isArray(files)) return { declared: false, upload: false };
  const f = files as Record<string, unknown>;
  // Spec: a peer receiving an unknown extension revision should not enable the extension.
  if (f.revision !== undefined) return { declared: false, upload: false };
  const upload = f.upload !== undefined && f.upload !== null && typeof f.upload === "object" && !Array.isArray(f.upload);
  return { declared: true, upload };
}

async function handleToolCall(
  id: JsonRpcId,
  params: Record<string, unknown> | undefined,
  ctx: AccountToolContext,
): Promise<JsonRpcMessage> {
  const name = typeof params?.name === "string" ? params.name : "";
  const args = (params?.arguments ?? {}) as Record<string, unknown>;
  // One call rule (T-700 K-8): an old name 1.0 removes is unlisted but still callable; a tool above this connection's
  // level reads as one that doesn't exist.
  const tool = callableToolsFor(ctx.grant, docsOf(ctx.deps)).find((t) => t.name === name);
  // One way to refuse (T-476, the engine's mcp-refusal.ts, as core's hub answers): every refusal is an isError result
  // with structuredContent {error_type, message, ...}, never a JSON-RPC error; a vault's own refusal comes back as the
  // vault said it. Unknown tool → `unknown_tool`, the same as the vault door: "hidden" and "no such tool" look alike.
  if (!tool) return result(id, refusalResult(unknownToolRefusal(name)));
  const hasRequestState = params !== undefined && Object.hasOwn(params, "requestState");
  if (hasRequestState && name !== "add-attachment") {
    return rpcError(id, INVALID_PARAMS, "Invalid requestState for tool.");
  }
  // Name use (T-456): the old names (the engine's one list, core OLD_TOOL_NAMES) and the record names that replace the
  // note names, counted so 1.0 can drop the old ones on real use.
  if (Object.hasOwn(OLD_TOOL_NAMES, name)) ctx.countName?.(name, "old");
  else if (Object.values(RECORD_TOOL_NAMES).includes(name)) ctx.countName?.(name, "new");
  const callCtx: AccountToolContext = {
    ...ctx,
    clientFiles: readClientFilesCapability(params?._meta),
    ...(hasRequestState ? { hasRequestState: true, requestState: params?.requestState } : {}),
  };
  try {
    const out = await tool.execute(args, callCtx);
    // Out-of-band file upload interim result (`upload_required`, T-646): returned directly as the MCP result.
    if (isUploadRequiredResult(out)) return result(id, out);
    // A write tool hands back the vault's own MCP result (its content blocks, or its isError refusal), untouched.
    if (tool.passThrough) return result(id, out);
    return result(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
  } catch (err) {
    // Protocol-level JSON-RPC errors (-32021 MissingRequiredClientCapabilityError, -32602 invalid requestState).
    if (err instanceof AccountRpcError) return rpcError(id, err.code, err.message, err.data);
    // A refusal this door makes (or an older vault's, kept with its own error_type: account-mcp.ts writeTool), with its
    // fields; anything else is `internal_error`.
    if (err instanceof AccountToolError) return result(id, refusalResult(refusal(err.errorType, err.message, err.extra)));
    return result(id, refusalResult(internalRefusal(err)));
  }
}

/**
 * The connect brief (T-476 several vaults): which vaults this connection reaches, which is the person's main one,
 * which other people read, and where a thing goes when nobody said. The words are the engine's (account-brief.ts),
 * the same on a box; the rows are this door's (account-mcp.ts briefRows), the same ones `list-vaults` gives.
 */
async function instructions(ctx: AccountToolContext): Promise<string> {
  return accountBrief(await briefRows(ctx));
}

async function handleOne(m: JsonRpcMessage, ctx: AccountToolContext): Promise<JsonRpcMessage> {
  const { id = null, method, params } = m;
  try {
    switch (method) {
      case "initialize": {
        const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION;
        return result(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "parachute-account", version: PARACHUTE_VERSION },
          instructions: await instructions(ctx),
        });
      }
      case "tools/list": {
        const clientFiles = readClientFilesCapability(params?._meta);
        return result(id, {
          tools: toolsFor(ctx.grant, docsOf(ctx.deps)).map((t) => {
            const shaped = t.descriptorFor?.(clientFiles);
            return {
              name: t.name,
              title: t.annotations.title,
              description: shaped?.description ?? t.description,
              inputSchema: shaped?.inputSchema ?? t.inputSchema,
              annotations: t.annotations,
              ...(shaped?._meta ? { _meta: shaped._meta } : {}),
            };
          }),
        });
      }
      case "tools/call":
        // `await` (not a bare return) so a rejected tool-call promise unwinds
        // INTO this try/catch and becomes a JSON-RPC INTERNAL_ERROR — a bare
        // return would settle the promise outside the guard.
      {
        // T-476: every refusal names the page with its fix (a vault's own, passed through, already does).
        const answered = await handleToolCall(id, params, ctx);
        const r = answered.result as { isError?: unknown } | undefined;
        return r && r.isError === true ? { ...answered, result: withRefusalDocs(r as never, docsOf(ctx.deps)) } : answered;
      }
      case "ping":
        return result(id, {});
      default:
        return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  } catch (err) {
    return rpcError(id, INTERNAL_ERROR, err instanceof Error ? err.message : "Internal error");
  }
}

// --- the modern era (2026-07-28), transcribed from workers/vault/src/mcp.ts ---

function modernHttpError(status: number, id: JsonRpcId, code: number, message: string, data?: unknown): Response {
  return withMcpCors(
    new Response(JSON.stringify(rpcError(id, code, message, data)), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function requestMeta(m: JsonRpcMessage): Record<string, unknown> | undefined {
  const meta = m.params?._meta;
  return meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>) : undefined;
}

function isModernRequest(req: Request, messages: readonly JsonRpcMessage[]): boolean {
  const pv = req.headers.get("mcp-protocol-version");
  if (pv !== null && MODERN_PROTOCOL_VERSIONS.includes(pv)) return true;
  return messages.some((m) => requestMeta(m)?.[META_PROTOCOL_VERSION] !== undefined);
}

function decodeMirroredHeader(value: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value);
  if (!m) return value.startsWith("=?base64?") ? null : value;
  try {
    const bytes = Uint8Array.from(atob(m[1]!), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function modernRequestError(req: Request, m: JsonRpcMessage): Response | null {
  const id = m.id ?? null;
  const meta = requestMeta(m);
  const version = meta?.[META_PROTOCOL_VERSION];
  const header = req.headers.get("mcp-protocol-version");
  if (typeof version !== "string") {
    return modernHttpError(400, id, INVALID_PARAMS, `Invalid params: _meta["${META_PROTOCOL_VERSION}"] is required`);
  }
  const caps = meta?.[META_CLIENT_CAPABILITIES];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
    return modernHttpError(400, id, INVALID_PARAMS, `Invalid params: _meta["${META_CLIENT_CAPABILITIES}"] is required`);
  }
  if (header === null) {
    return modernHttpError(400, id, HEADER_MISMATCH, "Header mismatch: the MCP-Protocol-Version header is required");
  }
  if (header !== version) {
    return modernHttpError(
      400,
      id,
      HEADER_MISMATCH,
      `Header mismatch: MCP-Protocol-Version header value '${header}' does not match body value '${version}'`,
    );
  }
  const methodHeader = req.headers.get("mcp-method");
  if (methodHeader !== m.method) {
    return modernHttpError(
      400,
      id,
      HEADER_MISMATCH,
      methodHeader === null
        ? "Header mismatch: the Mcp-Method header is required"
        : `Header mismatch: Mcp-Method header value '${methodHeader}' does not match body value '${m.method}'`,
    );
  }
  if (m.method === "tools/call") {
    const raw = req.headers.get("mcp-name");
    const name = raw === null ? null : decodeMirroredHeader(raw);
    if (name === null || name !== m.params?.name) {
      return modernHttpError(
        400,
        id,
        HEADER_MISMATCH,
        raw === null ? "Header mismatch: the Mcp-Name header is required for tools/call" : "Header mismatch: Mcp-Name header value does not match body value",
      );
    }
  }
  if (!MODERN_PROTOCOL_VERSIONS.includes(version)) {
    return modernHttpError(400, id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
      supported: ALL_SUPPORTED_VERSIONS,
      requested: version,
    });
  }
  return null;
}

const MODERN_METHODS = new Set(["server/discover", "tools/list", "tools/call"]);

function modernEarlyResponse(req: Request, raw: unknown, m: JsonRpcMessage): Response | null {
  if (Array.isArray(raw)) {
    return modernHttpError(400, null, INVALID_REQUEST, "Invalid Request: a 2026-07-28 POST carries one JSON-RPC message, not a batch");
  }
  if (!isRequest(m)) return withMcpCors(new Response(null, { status: 202 }));
  const invalid = modernRequestError(req, m);
  if (invalid) return invalid;
  if (!MODERN_METHODS.has(m.method ?? "")) return modernHttpError(404, m.id ?? null, METHOD_NOT_FOUND, `Method not found: ${m.method}`);
  return null;
}

async function handleModern(m: JsonRpcMessage, ctx: AccountToolContext): Promise<Response> {
  const id = m.id ?? null;
  let reply: JsonRpcMessage;
  switch (m.method) {
    case "server/discover":
      reply = result(id, {
        supportedVersions: ALL_SUPPORTED_VERSIONS,
        capabilities: {
          tools: {},
          ...(grantCanWrite(ctx.grant)
            ? {
                extensions: {
                  [FILES_EXTENSION]: {
                    upload: {},
                    maxInlineBytes: MAX_INLINE_ATTACHMENT_BYTES,
                  },
                },
              }
            : {}),
        },
        instructions: await instructions(ctx),
        ttlMs: MODERN_CACHE_TTL_MS,
        cacheScope: "private",
      });
      break;
    case "tools/list": {
      const listed = await handleOne(m, ctx);
      reply = listed.result ? { ...listed, result: { ...(listed.result as object), ttlMs: MODERN_CACHE_TTL_MS, cacheScope: "private" } } : listed;
      break;
    }
    case "tools/call":
      reply = await handleOne(m, ctx);
      break;
    default:
      return modernHttpError(404, id, METHOD_NOT_FOUND, `Method not found: ${m.method}`);
  }
  if (reply.result && typeof reply.result === "object") {
    const r = reply.result as Record<string, unknown>;
    const meta = r._meta && typeof r._meta === "object" ? (r._meta as Record<string, unknown>) : {};
    reply = {
      ...reply,
      result: { resultType: "complete", ...r, _meta: { ...meta, [META_SERVER_INFO]: { name: "parachute-account", version: PARACHUTE_VERSION } } },
    };
  }
  return withMcpCors(new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } }));
}

// --- the endpoint ------------------------------------------------------------

/**
 * Handle a request at `/account/mcp`. Registered `app.all` (index.ts) so EVERY
 * method is worker-owned — the `/mcp`-style defensive backstop that keeps the
 * path from ever falling through to the SPA shell (it already sits under the
 * `/account/*` run_worker_first rule; this handler is what answers, not a 404).
 */
/**
 * Count an account-door name under `name:account <tool>` with `<old|new>:<client>`, in the identity worker's health
 * counters (names and counts only). The client is never the caller's own text: a key's kind (`key:agent`), else the
 * connector's class from what the issuer registered for its OAuth client (health-counters.ts connectorClass:
 * claude, chatgpt, …, other). One client lookup per request, only when a name is counted.
 */
function nameCounter(counting: AccountMcpCounting, db: D1Database, auth: { key?: AccountToolContext["key"]; clientId?: string | null }): (tool: string, kind: "old" | "new") => void {
  let client: Promise<string> | null = null;
  const clientOf = async (): Promise<string> => {
    // Only a key minted at /account/keys counts as a key; an approved OAuth app (which now carries a key too) is
    // counted by its connector class, as before it had one.
    if (auth.key && (auth.clientId === APP_KEY_CLIENT_ID || !auth.clientId)) return `key:${auth.key.kind}`;
    if (!auth.clientId) return "unknown";
    try {
      return connectorClass(auth.clientId, (await getClient(db, auth.clientId))?.redirectUris ?? null);
    } catch {
      return "unknown";
    }
  };
  return (tool, kind) => {
    client ??= clientOf();
    counting.waitUntil(
      client.then((who) => {
        const flush = bufferHealth(counting.env, [{ subject: `name:account ${tool}`, outcome: `${kind}:${who}` }]);
        return flush ?? undefined;
      }).catch(() => {}),
    );
  };
}

/** Where the account door counts its names: the identity worker's health counters, and the response's waitUntil. */
export interface AccountMcpCounting {
  env: Partial<Env>;
  waitUntil: (p: Promise<unknown>) => void;
}

/** The CORS preflight every account-MCP address answers (the root `/mcp` dispatcher answers it too, before any token). */
export const accountMcpPreflight = preflight;

export async function handleAccountMcp(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
  counting?: AccountMcpCounting,
  path: AccountMcpPath = "/account/mcp",
): Promise<Response> {
  if (req.method === "OPTIONS") return preflight();

  // A key in the address is refused before anything else (T-576), with the vault door's words and this door's
  // challenge, so a client still set up with one learns why and can sign in again. Both addresses (/mcp, /account/mcp).
  if (new URL(req.url).searchParams.get("key")) return authFailure(401, "invalid_request", KEY_IN_URL_MESSAGE, deps, path, req);

  // Auth gate — BEFORE any JSON-RPC (or method framing): a bare/invalid/wrong
  // credential gets the RFC 9728 challenge, not a transport-shaped answer.
  const auth = await authenticate(db, req, deps);
  if (!auth.ok) return authFailure(auth.status, auth.error, auth.message, deps, path, req);

  if (req.method === "DELETE") return withMcpCors(new Response(null, { status: 200 }));
  if (req.method !== "POST") {
    // GET (server-push SSE) + everything else. No server-initiated stream in v1.
    return withMcpCors(
      new Response(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }),
        { status: 405, headers: { Allow: "POST, DELETE, OPTIONS", "Content-Type": "application/json" } },
      ),
    );
  }

  const accept = req.headers.get("accept") ?? "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    return jsonRpcHttpError(
      406,
      -32000,
      "Not Acceptable: Client must accept both application/json and text/event-stream",
    );
  }
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.includes("application/json")) {
    return jsonRpcHttpError(415, -32000, "Unsupported Media Type: Content-Type must be application/json");
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return jsonRpcHttpError(400, PARSE_ERROR, "Parse error: Invalid JSON");
  }

  // A JSON-RPC batch (top-level array) carries at most MAX_JSONRPC_BATCH messages, on BOTH doors at once (T-576,
  // Mythos 1.6: the vault door's `handleMcp`, whose transport framing this file transcribes, holds the same cap, so
  // the wire contract the two conformance suites pin stays one). Each request in the batch is still auth-gated (the
  // gate ran above) and answered serially.
  if (Array.isArray(raw) && raw.length > MAX_JSONRPC_BATCH) {
    return jsonRpcHttpError(400, INVALID_REQUEST, `Invalid Request: a batch carries at most ${MAX_JSONRPC_BATCH} messages`);
  }
  const rawMessages = Array.isArray(raw) ? raw : [raw];
  const messages: JsonRpcMessage[] = [];
  for (const m of rawMessages) {
    if (!isJsonRpc(m)) return jsonRpcHttpError(400, PARSE_ERROR, "Parse error: Invalid JSON-RPC message");
    messages.push(m);
  }

  // Mcp-Protocol-Version validation (SDK rule): a NON-initialize POST carrying an
  // unsupported version header → 400. Absent header is fine; initialize negotiates
  // in-body and is exempt.
  const modern = isModernRequest(req, messages);
  const isInit = messages.some((m) => m.method === "initialize");
  if (!modern && !isInit) {
    const pv = req.headers.get("mcp-protocol-version");
    if (pv !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(pv)) {
      return jsonRpcHttpError(
        400,
        -32000,
        `Bad Request: Unsupported protocol version: ${pv} (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`,
      );
    }
  }

  if (modern) {
    const early = modernEarlyResponse(req, raw, messages[0]!);
    if (early) return early;
  }

  const requests = messages.filter(isRequest);
  if (!modern && requests.length === 0) {
    // Notifications / responses only — nothing to answer.
    return withMcpCors(new Response(null, { status: 202 }));
  }

  const ctx: AccountToolContext = {
    db,
    deps,
    accountId: auth.accountId,
    grant: auth.grant,
    user: auth.user,
    // Cloud account-MCP is Bearer-only. A NIP-98 door would set authKind
    // "nostr" and the verified event pubkey here; until then hop tokens
    // carry no permissions.principal_pubkey (cloud#278).
    principal: { authKind: "bearer" },
    ...(auth.key ? { key: auth.key, ...(auth.keyLabel ? { keyLabel: auth.keyLabel } : {}) } : {}),
    ...(counting ? { countName: nameCounter(counting, db, auth) } : {}),
  };
  if (modern) return handleModern(messages[0]!, ctx);
  const responses: JsonRpcMessage[] = [];
  for (const m of requests) responses.push(await handleOne(m, ctx));

  const body = responses.length === 1 ? responses[0] : responses;
  return withMcpCors(
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }),
  );
}
