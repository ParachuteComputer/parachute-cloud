/**
 * T-646: Zero-token large-file uploads on `my.parachute.computer/mcp`:
 *   - Claude `io.modelcontextprotocol/files` (MCP 2026-07-28): capability negotiation, adapted `tools/list`,
 *     Call 1 `upload_required` + signed `requestState`, PUT bytes, Call 2 verification & idempotent finalize,
 *     `-32021` missing capability error, `-32602` forged/expired/wrong-user/wrong-vault/tampered `requestState`.
 *   - ChatGPT `_meta["openai/fileParams"]`: adapted `tools/list` descriptor, preflight + SSRF-safe streaming
 *     fetch-to-R2, strict SSRF rejection (HTTP, loopback, metadata, private IPv4/IPv6, redirect to private host),
 *     oversized stream abort, zero logging/echoing of `download_url`, and mobile string-ref resilience.
 *   - Security & parity: read-only refused, write-only on one vault refused on read-only vault, K0 skill refusal,
 *     tag-scope refusal, legacy protocol revisions unchanged.
 */
import { describe, expect, test, vi } from "vitest";
import { handleAccountMcp } from "../src/account-mcp-http.ts";
import { SafeDownloadError, safeFetchStream, validateSafeDownloadUrl } from "../src/safe-fetch.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import type { OAuthDeps } from "../src/oauth-shared.ts";
import { signAccessToken } from "../src/tokens.ts";
import { ISSUER, db, deps, seedUser, seedVault } from "./helpers.ts";

const MODERN = "2026-07-28";
const FILES_EXT = "io.modelcontextprotocol/files";
const MCP_URL = "https://my.parachute.computer/mcp";

function modernMeta(extensions?: Record<string, unknown>): Record<string, unknown> {
  return {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0" },
    "io.modelcontextprotocol/clientCapabilities": extensions ? { extensions } : {},
  };
}

async function mintAccountToken(
  userId: string,
  scopes: string[],
  now?: () => Date,
): Promise<string> {
  const signed = await signAccessToken(db(), {
    sub: userId,
    scopes,
    audience: ACCOUNT_TOKEN_AUDIENCE,
    clientId: ACCOUNT_TOKEN_CLIENT_ID,
    issuer: ISSUER,
    vaultScope: [],
    ttlSeconds: 600,
    now,
  });
  return signed.token;
}

function mcpPost(
  token: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
  });
}

function modernPost(
  token: string,
  id: number | string,
  method: string,
  params: Record<string, unknown>,
): Request {
  const headers: Record<string, string> = {
    "mcp-protocol-version": MODERN,
    "mcp-method": method,
  };
  if (method === "tools/call" && typeof params.name === "string") {
    headers["mcp-name"] = params.name;
  }
  return mcpPost(token, { id, method, params }, headers);
}

/**
 * In-memory vault backend simulating the Vault DO's `/api/attachments/*` and `/tickets/:id` endpoints
 * so we can exercise the full multi-round-trip Claude flow and streaming ChatGPT flow through `handleAccountMcp`.
 */
function createMockVaultBackend(opts: {
  skillRecords?: Set<string>;
  outOfScopeRecords?: Set<string>;
  maxBytes?: number;
} = {}) {
  const staged = new Map<
    string,
    {
      vault: string;
      record: string;
      filename: string;
      mimeType: string;
      expectedSize: number;
      transcribe: boolean;
      bytes: Uint8Array | null;
      finalized: { attachment: { id: string; path: string; mime_type: string; size: number }; record: string } | null;
      expiresAt: number;
      stateExpiresAt: number;
    }
  >();
  const storedAttachments: Array<{
    id: string;
    vault: string;
    record: string;
    filename: string;
    mimeType: string;
    transcribe: boolean;
    bytes: Uint8Array;
  }> = [];
  let seq = 0;
  const mcpCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];

  const vaultFetch: NonNullable<OAuthDeps["vaultFetch"]> = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const pathMatch = /^\/vault\/([^/]+)(\/.*)$/.exec(url.pathname);
    const vault = pathMatch ? pathMatch[1]! : url.hostname.split(".")[0]!;
    const sub = pathMatch ? pathMatch[2]! : url.pathname;

    // PUT /tickets/:id (direct upload from Claude host)
    const ticketMatch = /^\/tickets\/([^/]+)$/.exec(sub);
    if (ticketMatch && (init?.method === "PUT" || init?.method === "POST")) {
      const id = decodeURIComponent(ticketMatch[1]!);
      const entry = staged.get(id);
      if (!entry || entry.vault !== vault || entry.bytes !== null) {
        return Response.json({ error: "Not found", error_type: "not_found" }, { status: 404 });
      }
      const req = input instanceof Request ? input : new Request(url.toString(), init);
      const buf = new Uint8Array(await req.arrayBuffer());
      entry.bytes = buf;
      return Response.json({ uploaded: true, size: buf.byteLength }, { status: 200 });
    }

    // POST /mcp: the vault's own add-attachment, for inline bytes (answers as a vault does: a result, or a refusal).
    const rpc = sub === "/mcp" ? (JSON.parse(String(init?.body ?? "{}")) as { params?: { name: string; arguments: Record<string, unknown> } }) : null;
    if (rpc?.params?.name === "add-attachment") {
      mcpCalls.push(rpc.params);
      const file = rpc.params.arguments.file as Record<string, unknown>;
      if (file.digest === undefined) {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            isError: true,
            content: [{ type: "text", text: "file.digest is required" }],
            structuredContent: { error_type: "missing_required_field", message: "file.digest is required", field: "file.digest" },
          },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ id: "att-inline" }) }] } });
    }

    // POST /api/attachments/staged
    if (sub === "/api/attachments/staged") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const record = String(body.record ?? "");
      if (opts.outOfScopeRecords?.has(record)) {
        return Response.json({ error: "Note not found", error_type: "not_found", field: "record" }, { status: 404 });
      }
      if (opts.skillRecords?.has(record)) {
        return Response.json(
          { error: "Forbidden", error_type: "skill_needs_admin", message: "Adding an attachment to a skill requires admin." },
          { status: 403 },
        );
      }
      const ticketId = `tk-${++seq}-${crypto.randomUUID().slice(0, 8)}`;
      const now = Date.now();
      const expiresAt = now + 10 * 60_000;
      const stateExpiresAt = expiresAt + 5 * 60_000;
      staged.set(ticketId, {
        vault,
        record,
        filename: String(body.filename ?? "file"),
        mimeType: String(body.mime_type ?? "application/octet-stream"),
        expectedSize: Number(body.size_bytes),
        transcribe: body.transcribe === true,
        bytes: null,
        finalized: null,
        expiresAt,
        stateExpiresAt,
      });
      return Response.json(
        {
          ticket_id: ticketId,
          upload_path: `/vault/${vault}/tickets/${ticketId}`,
          expires_at: new Date(expiresAt).toISOString(),
          state_expires_at: new Date(stateExpiresAt).toISOString(),
          mime_type: String(body.mime_type ?? "application/octet-stream"),
          filename: String(body.filename ?? "file"),
          record,
        },
        { status: 201 },
      );
    }

    // POST /api/attachments/staged/:ticketId/finalize
    const finMatch = /^\/api\/attachments\/staged\/([^/]+)\/finalize$/.exec(sub);
    if (finMatch) {
      const id = decodeURIComponent(finMatch[1]!);
      const entry = staged.get(id);
      if (!entry || entry.vault !== vault) {
        return Response.json({ error: "Invalid state", error_type: "invalid_state" }, { status: 400 });
      }
      if (entry.finalized) {
        return Response.json(entry.finalized, { status: 200 });
      }
      if (!entry.bytes) {
        return Response.json({ error: "Upload not received", error_type: "upload_not_received" }, { status: 409 });
      }
      const attId = `att-${++seq}`;
      const path = `2026-12-08/${attId}-${entry.filename}`;
      storedAttachments.push({
        id: attId,
        vault,
        record: entry.record,
        filename: entry.filename,
        mimeType: entry.mimeType,
        transcribe: entry.transcribe,
        bytes: entry.bytes,
      });
      entry.finalized = {
        attachment: { id: attId, path, mime_type: entry.mimeType, size: entry.bytes.byteLength },
        record: entry.record,
      };
      return Response.json(entry.finalized, { status: 200 });
    }

    // POST /api/attachments/preflight
    if (sub === "/api/attachments/preflight") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const record = String(body.record ?? "");
      if (opts.outOfScopeRecords?.has(record)) {
        return Response.json({ error: "Note not found", error_type: "not_found", field: "record" }, { status: 404 });
      }
      if (opts.skillRecords?.has(record)) {
        return Response.json(
          { error: "Forbidden", error_type: "skill_needs_admin", message: "Adding an attachment to a skill requires admin." },
          { status: 403 },
        );
      }
      return Response.json({ ok: true, note_id: record, max_bytes: opts.maxBytes ?? 10 * 1024 * 1024 }, { status: 200 });
    }

    // POST /api/attachments/stream
    if (sub === "/api/attachments/stream") {
      const headers = new Headers(init?.headers);
      const record = decodeURIComponent(headers.get("x-parachute-record") ?? "");
      const filename = decodeURIComponent(headers.get("x-parachute-filename") ?? "file.bin");
      const mimeType = headers.get("x-parachute-mime-type") ?? "application/octet-stream";
      const transcribe = headers.get("x-parachute-transcribe") === "true";
      const body = init?.body as ReadableStream<Uint8Array>;
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      // As the real vault does (vault-do.ts /attachments/stream): a body that breaks mid-stream is a 500 upload_failed.
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          total += value.byteLength;
        }
      } catch {
        return Response.json({ error: "Upload failed", error_type: "upload_failed" }, { status: 500 });
      }
      const bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
      const attId = `att-${++seq}`;
      const path = `2026-12-08/${attId}-${filename}`;
      storedAttachments.push({ id: attId, vault, record, filename, mimeType, transcribe, bytes });
      return Response.json(
        { attachment: { id: attId, path, mime_type: mimeType, size: total }, record },
        { status: 201 },
      );
    }

    // POST /mcp (for read-attachment verification)
    if (sub === "/mcp") {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { params?: { name?: string; arguments?: Record<string, unknown> } };
      if (rpc.params?.name === "read-attachment") {
        const attId = String(rpc.params.arguments?.attachment_id ?? "");
        const found = storedAttachments.find((a) => a.id === attId && a.vault === vault);
        if (!found) {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { isError: true, structuredContent: { error_type: "not_found", message: "Attachment not found" }, content: [{ type: "text", text: "not found" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text: JSON.stringify({ id: found.id, content: new TextDecoder().decode(found.bytes) }) }],
          },
        });
      }
    }

    return Response.json({ error: "unhandled mock route", path: url.pathname }, { status: 404 });
  };

  return { vaultFetch, staged, storedAttachments, mcpCalls };
}

function makeDeps(opts: {
  now?: () => Date;
  vaultFetch?: OAuthDeps["vaultFetch"];
  remoteFetch?: OAuthDeps["remoteFetch"];
} = {}): OAuthDeps {
  return {
    ...deps(opts.now),
    vaultPublicOrigin: "https://my.parachute.computer",
    vaultOrigin: "https://u.parachute.computer",
    vaultFetch: opts.vaultFetch,
    remoteFetch: opts.remoteFetch,
  };
}

describe("Claude io.modelcontextprotocol/files two-round-trip upload on /mcp", () => {
  test("server/discover advertises io.modelcontextprotocol/files.upload for writers and omits it for read-only connections", async () => {
    const { id } = await seedUser(`disc-${crypto.randomUUID().slice(0, 6)}@example.com`);
    await seedVault("garden-disc", id);

    const writeTok = await mintAccountToken(id, [`account:${id}:vaults:*:write`]);
    const readTok = await mintAccountToken(id, [`account:${id}:vaults:*:read`]);

    const wRes = await handleAccountMcp(db(), modernPost(writeTok, 1, "server/discover", { _meta: modernMeta() }), makeDeps(), undefined, "/mcp");
    const wBody = (await wRes.json()) as any;
    expect(wBody.result.supportedVersions).toContain(MODERN);
    expect(wBody.result.supportedVersions).toContain("2025-11-25");
    expect(wBody.result.capabilities.extensions[FILES_EXT]).toMatchObject({ upload: {}, maxInlineBytes: 81920 });

    const rRes = await handleAccountMcp(db(), modernPost(readTok, 2, "server/discover", { _meta: modernMeta() }), makeDeps(), undefined, "/mcp");
    const rBody = (await rRes.json()) as any;
    expect(rBody.result.capabilities.extensions?.[FILES_EXT]).toBeUndefined();
  });

  test("tools/list adapts add-attachment between Claude x-mcp-file and ChatGPT openai/fileParams", async () => {
    const { id } = await seedUser(`list-${crypto.randomUUID().slice(0, 6)}@example.com`);
    await seedVault("garden-list", id);
    const writeTok = await mintAccountToken(id, [`account:${id}:vaults:*:write`]);

    // Claude (declares io.modelcontextprotocol/files.upload)
    const cRes = await handleAccountMcp(
      db(),
      modernPost(writeTok, 1, "tools/list", { _meta: modernMeta({ [FILES_EXT]: { upload: {} } }) }),
      makeDeps(),
      undefined,
      "/mcp",
    );
    const cTools = ((await cRes.json()) as any).result.tools as any[];
    const cTool = cTools.find((t) => t.name === "add-attachment");
    expect(cTool).toBeDefined();
    expect(cTool._meta).toBeUndefined();
    expect(cTool.inputSchema.properties.file["x-mcp-file"].maxSize).toBe(100 * 1024 * 1024);
    expect(cTool.inputSchema.properties.file.required).toEqual(["id", "mimeType", "size"]);
    // Inline bytes need their digest: the vault's own add-attachment refuses data without one.
    expect(cTool.inputSchema.properties.file.dependentRequired).toEqual({ data: ["digest"] });

    // ChatGPT / default client (no io.modelcontextprotocol/files)
    const gRes = await handleAccountMcp(
      db(),
      mcpPost(writeTok, { id: 2, method: "tools/list" }),
      makeDeps(),
      undefined,
      "/mcp",
    );
    const gTools = ((await gRes.json()) as any).result.tools as any[];
    const gTool = gTools.find((t) => t.name === "add-attachment");
    expect(gTool).toBeDefined();
    expect(gTool._meta).toEqual({ "openai/fileParams": ["file"] });
    expect(gTool.inputSchema.properties.file.required).toEqual(["download_url", "file_id"]);
    expect(Object.keys(gTool.inputSchema.properties.file.properties).sort()).toEqual([
      "download_url",
      "file_id",
      "file_name",
      "mime_type",
    ]);
  });

  test("Call 1 → upload_required → PUT bytes → Call 2 with requestState → stored & readable via read-attachment (and Call 2 is idempotent)", async () => {
    const { id } = await seedUser(`oob-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const vaultName = `garden-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vaultName, id);
    const token = await mintAccountToken(id, [`account:${id}:vaults:*:write`]);
    const backend = createMockVaultBackend();
    const d = makeDeps({ vaultFetch: backend.vaultFetch });

    const payloadBytes = new TextEncoder().encode("Large PDF document bytes for zero-token upload");
    const callArgs = {
      vault: vaultName,
      record: "rec-42",
      file: { id: "file-1", name: "Q4.pdf", mimeType: "application/pdf", size: payloadBytes.byteLength },
      transcribe: false,
    };

    // Call 1: metadata-only with upload capability
    const c1Res = await handleAccountMcp(
      db(),
      modernPost(token, 1, "tools/call", {
        name: "add-attachment",
        arguments: callArgs,
        _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
      }),
      d,
      undefined,
      "/mcp",
    );
    expect(c1Res.status).toBe(200);
    const c1 = (await c1Res.json()) as any;
    expect(c1.error).toBeUndefined();
    expect(c1.result.resultType).toBe("upload_required");
    expect(c1.result.content).toEqual([]);
    expect(c1.result.uploads).toHaveLength(1);
    const target = c1.result.uploads[0];
    expect(target.fileId).toBe("file-1");
    expect(target.url).toMatch(new RegExp(`^https://my\\.parachute\\.computer/vault/${vaultName}/tickets/`));
    expect(target.headers).toEqual({ "Content-Type": "application/pdf" });
    expect(target.credentials).toBe("omit");
    expect(typeof target.expiresAt).toBe("string");
    expect(typeof c1.result.requestState).toBe("string");
    expect(c1.result.requestState.length).toBeLessThan(32_000);

    // Client PUTs bytes to upload URL
    const putRes = await backend.vaultFetch(target.url, {
      method: "PUT",
      headers: { ...target.headers, "content-length": String(payloadBytes.byteLength) },
      body: payloadBytes,
    });
    expect(putRes.status).toBe(200);

    // Call 2: retry with reordered object keys (JSON Schema instance equality) + requestState
    const reorderedArgs = {
      transcribe: false,
      file: { size: payloadBytes.byteLength, mimeType: "application/pdf", name: "Q4.pdf", id: "file-1" },
      record: "rec-42",
      vault: vaultName,
    };
    const c2Res = await handleAccountMcp(
      db(),
      modernPost(token, 2, "tools/call", {
        name: "add-attachment",
        arguments: reorderedArgs,
        requestState: c1.result.requestState,
        _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
      }),
      d,
      undefined,
      "/mcp",
    );
    expect(c2Res.status).toBe(200);
    const c2 = (await c2Res.json()) as any;
    expect(c2.error).toBeUndefined();
    expect(c2.result.resultType).toBe("complete");
    expect(c2.result.isError).toBeFalsy();
    const out = JSON.parse(c2.result.content[0].text);
    // The vault's own add-attachment answer, the same whichever way the file came.
    expect(Object.keys(out).sort()).toEqual(["attachment", "record"]);
    expect(out.record).toBe("rec-42");
    expect(out.attachment.size).toBe(payloadBytes.byteLength);
    expect(backend.storedAttachments).toHaveLength(1);

    // Idempotent Call 2 repeat: returns same attachment, never mints second ticket or double-stores
    const c2Again = await handleAccountMcp(
      db(),
      modernPost(token, 3, "tools/call", {
        name: "add-attachment",
        arguments: callArgs,
        requestState: c1.result.requestState,
        _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
      }),
      d,
      undefined,
      "/mcp",
    );
    const c2AgainBody = (await c2Again.json()) as any;
    expect(c2AgainBody.result.resultType).toBe("complete");
    expect(JSON.parse(c2AgainBody.result.content[0].text)).toEqual(out);
    expect(backend.storedAttachments).toHaveLength(1);

    // Readable via read-attachment
    const readRes = await handleAccountMcp(
      db(),
      modernPost(token, 4, "tools/call", {
        name: "read-attachment",
        arguments: { vault: vaultName, attachment_id: out.attachment.id },
        _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
      }),
      d,
      undefined,
      "/mcp",
    );
    const readBody = (await readRes.json()) as any;
    expect(JSON.parse(readBody.result.content[0].text).content).toBe("Large PDF document bytes for zero-token upload");
  });

  test("metadata-only call without io.modelcontextprotocol/files.upload returns JSON-RPC -32021 with requiredCapabilities", async () => {
    const { id } = await seedUser(`nocap-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const vaultName = `garden-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vaultName, id);
    const token = await mintAccountToken(id, [`account:${id}:vaults:*:write`]);
    const backend = createMockVaultBackend();

    // Case 1: no extensions declared at all
    const res1 = await handleAccountMcp(
      db(),
      modernPost(token, 1, "tools/call", {
        name: "add-attachment",
        arguments: { vault: vaultName, record: "r1", file: { id: "f1", name: "a.pdf", mimeType: "application/pdf", size: 1024 } },
        _meta: modernMeta(),
      }),
      makeDeps({ vaultFetch: backend.vaultFetch }),
      undefined,
      "/mcp",
    );
    const b1 = (await res1.json()) as any;
    expect(b1.error?.code).toBe(-32021);
    expect(b1.error?.data?.requiredCapabilities?.extensions?.[FILES_EXT]?.upload).toEqual({});

    // Case 2: files extension declared inline-only (no `upload` field)
    const res2 = await handleAccountMcp(
      db(),
      modernPost(token, 2, "tools/call", {
        name: "add-attachment",
        arguments: { vault: vaultName, record: "r1", file: { id: "f1", name: "a.pdf", mimeType: "application/pdf", size: 1024 } },
        _meta: modernMeta({ [FILES_EXT]: {} }),
      }),
      makeDeps({ vaultFetch: backend.vaultFetch }),
      undefined,
      "/mcp",
    );
    const b2 = (await res2.json()) as any;
    expect(b2.error?.code).toBe(-32021);
    expect(b2.error?.data?.requiredCapabilities?.extensions?.[FILES_EXT]?.upload).toEqual({});
  });

  test("inline bytes go to the vault's own add-attachment, and its refusal comes back in its own words", async () => {
    const { id } = await seedUser(`inl-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const vaultName = `garden-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vaultName, id);
    const token = await mintAccountToken(id, [`account:${id}:vaults:*:write`]);
    const backend = createMockVaultBackend();
    const call = (file: Record<string, unknown>) =>
      handleAccountMcp(
        db(),
        modernPost(token, 1, "tools/call", {
          name: "add-attachment",
          arguments: { vault: vaultName, record: "r1", file },
          _meta: modernMeta({ [FILES_EXT]: {} }),
        }),
        makeDeps({ vaultFetch: backend.vaultFetch }),
        undefined,
        "/mcp",
      );

    const ok = (await (await call({ id: "f1", mimeType: "text/plain", size: 2, data: "aGk=", digest: { algorithm: "sha-256", value: "x" } })).json()) as any;
    expect(ok.result.isError).toBeFalsy();
    expect(JSON.parse(ok.result.content[0].text)).toEqual({ id: "att-inline" });
    expect(backend.mcpCalls).toHaveLength(1);
    expect(backend.mcpCalls[0]!.name).toBe("add-attachment");
    expect(backend.mcpCalls[0]!.arguments.vault).toBeUndefined();

    const refused = (await (await call({ id: "f2", mimeType: "text/plain", size: 2, data: "aGk=" })).json()) as any;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.structuredContent.error_type).toBe("missing_required_field");
    expect(refused.result.structuredContent.field).toBe("file.digest");
  });

  test("rejects forged, expired, wrong-user, wrong-vault, and modified-argument requestState with -32602", async () => {
    const alice = await seedUser(`alice-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const bob = await seedUser(`bob-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const vaultA = `va-${crypto.randomUUID().slice(0, 6)}`;
    const vaultB = `vb-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vaultA, alice.id);
    await seedVault(vaultB, alice.id);

    let clockMs = Date.now();
    const now = () => new Date(clockMs);
    const aliceTok = await mintAccountToken(alice.id, [`account:${alice.id}:vaults:*:write`], now);
    const bobTok = await mintAccountToken(bob.id, [`account:${bob.id}:vaults:*:write`], now);
    const backend = createMockVaultBackend();
    const d = makeDeps({ now, vaultFetch: backend.vaultFetch });

    const args = {
      vault: vaultA,
      record: "r1",
      file: { id: "f1", name: "doc.pdf", mimeType: "application/pdf", size: 128 },
    };
    const c1 = (await (
      await handleAccountMcp(
        db(),
        modernPost(aliceTok, 1, "tools/call", {
          name: "add-attachment",
          arguments: args,
          _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
        }),
        d,
        undefined,
        "/mcp",
      )
    ).json()) as any;
    const realState: string = c1.result.requestState;

    // 1. Forged / tampered requestState
    const forged = await handleAccountMcp(
      db(),
      modernPost(aliceTok, 2, "tools/call", {
        name: "add-attachment",
        arguments: args,
        requestState: `${realState.slice(0, -4)}AAAA`,
        _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
      }),
      d,
      undefined,
      "/mcp",
    );
    expect(((await forged.json()) as any).error?.code).toBe(-32602);

    // 2. Wrong user (Bob replays Alice's requestState)
    const wrongUser = await handleAccountMcp(
      db(),
      modernPost(bobTok, 3, "tools/call", {
        name: "add-attachment",
        arguments: args,
        requestState: realState,
        _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
      }),
      d,
      undefined,
      "/mcp",
    );
    expect(((await wrongUser.json()) as any).error?.code).toBe(-32602);

    // 3. Wrong vault
    const wrongVault = await handleAccountMcp(
      db(),
      modernPost(aliceTok, 4, "tools/call", {
        name: "add-attachment",
        arguments: { ...args, vault: vaultB },
        requestState: realState,
        _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
      }),
      d,
      undefined,
      "/mcp",
    );
    expect(((await wrongVault.json()) as any).error?.code).toBe(-32602);

    // 4. Modified record argument
    const wrongRecord = await handleAccountMcp(
      db(),
      modernPost(aliceTok, 5, "tools/call", {
        name: "add-attachment",
        arguments: { ...args, record: "r2-different" },
        requestState: realState,
        _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
      }),
      d,
      undefined,
      "/mcp",
    );
    expect(((await wrongRecord.json()) as any).error?.code).toBe(-32602);

    // 5. Expired requestState (advance clock 60 minutes)
    clockMs += 60 * 60_000;
    const aliceFresh = await mintAccountToken(alice.id, [`account:${alice.id}:vaults:*:write`], now);
    const expired = await handleAccountMcp(
      db(),
      modernPost(aliceFresh, 6, "tools/call", {
        name: "add-attachment",
        arguments: args,
        requestState: realState,
        _meta: modernMeta({ [FILES_EXT]: { upload: {} } }),
      }),
      d,
      undefined,
      "/mcp",
    );
    expect(((await expired.json()) as any).error?.code).toBe(-32602);
  });
});

describe("ChatGPT _meta[\"openai/fileParams\"] server-side fetch-to-R2 on /mcp", () => {
  test("happy path streams remote file into vault R2 and never logs or echoes download_url", async () => {
    const { id } = await seedUser(`gpt-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const vaultName = `garden-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vaultName, id);
    const token = await mintAccountToken(id, [`account:${id}:vaults:*:write`]);
    const backend = createMockVaultBackend();
    const secretUrl = "https://files.oaiusercontent.com/file-secret-token-xyz987654321?sig=supersecretbearer";
    const fileBytes = new TextEncoder().encode("%PDF-1.7 ChatGPT uploaded PDF");

    const remoteFetch: typeof fetch = async (input) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(u).toBe(secretUrl);
      return new Response(fileBytes, {
        status: 200,
        headers: { "content-type": "application/pdf", "content-length": String(fileBytes.byteLength) },
      });
    };

    const logSpy = vi.spyOn(console, "log");
    const warnSpy = vi.spyOn(console, "warn");
    const errSpy = vi.spyOn(console, "error");
    try {
      const res = await handleAccountMcp(
        db(),
        mcpPost(token, {
          id: 1,
          method: "tools/call",
          params: {
            name: "add-attachment",
            arguments: {
              vault: vaultName,
              record: "rec-99",
              file: {
                download_url: secretUrl,
                file_id: "file_abc123",
                mime_type: "application/pdf",
                file_name: "invoice.pdf",
              },
            },
          },
        }),
        makeDeps({ vaultFetch: backend.vaultFetch, remoteFetch }),
        undefined,
        "/mcp",
      );
      expect(res.status).toBe(200);
      const rawText = await res.text();
      expect(rawText).not.toContain("supersecretbearer");
      expect(rawText).not.toContain("files.oaiusercontent.com");

      const body = JSON.parse(rawText);
      expect(body.result.isError).toBeFalsy();
      const out = JSON.parse(body.result.content[0].text);
      // The vault's own add-attachment answer, the same whichever way the file came.
      expect(Object.keys(out).sort()).toEqual(["attachment", "record"]);
      expect(out.record).toBe("rec-99");
      expect(out.attachment.size).toBe(fileBytes.byteLength);
      expect(backend.storedAttachments).toHaveLength(1);
      expect(backend.storedAttachments[0]!.bytes).toEqual(fileBytes);

      const allLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errSpy.mock.calls].flat().join(" ");
      expect(allLogs).not.toContain("supersecretbearer");
      expect(allLogs).not.toContain("files.oaiusercontent.com");
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  test("a content-encoded download's Content-Length (the encoded size) is not passed on as the stored length", async () => {
    const decoded = new TextEncoder().encode("decoded bytes are longer than the gzip header said");
    const remoteFetch: typeof fetch = async () =>
      new Response(decoded, { status: 200, headers: { "content-encoding": "gzip", "content-length": "12" } });
    const fetched = await safeFetchStream("https://files.example.com/f", { maxBytes: 1024, fetchFn: remoteFetch });
    expect(fetched.contentLength).toBeNull();
    expect(new Uint8Array(await new Response(fetched.stream).arrayBuffer())).toEqual(decoded);
  });

  test("SSRF guard rejects http://, loopback, cloud metadata, private IPv4/IPv6, internal hosts, and redirects to private hosts", async () => {
    const { id } = await seedUser(`ssrf-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const vaultName = `garden-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vaultName, id);
    const token = await mintAccountToken(id, [`account:${id}:vaults:*:write`]);
    const backend = createMockVaultBackend();

    let fetchedUrls: string[] = [];
    const remoteFetch: typeof fetch = async (input) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(u);
      if (u === "https://public.example.com/redirect-to-meta") {
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/iam" } });
      }
      if (u === "https://public.example.com/redirect-to-loopback") {
        return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secret" } });
      }
      return new Response("should not be reached", { status: 200 });
    };

    const staticBlockedUrls = [
      "http://files.oaiusercontent.com/file.pdf",
      "https://127.0.0.1/admin",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/internal",
      "https://172.16.0.1/internal",
      "https://192.168.1.10/internal",
      "https://[::1]/loopback",
      "https://[fc00::1]/ula",
      "https://[fe80::1]/link-local",
      "https://[::ffff:127.0.0.1]/mapped-loopback",
      "https://[::ffff:169.254.169.254]/mapped-meta",
      "https://localhost/local",
      "https://metadata.google.internal/computeMetadata",
      "https://redis/keys",
      "https://user:pass@files.oaiusercontent.com/file.pdf",
      "https://files.oaiusercontent.com:8443/file.pdf",
    ];
    for (const badUrl of staticBlockedUrls) {
      let caught: unknown = null;
      try {
        validateSafeDownloadUrl(badUrl);
      } catch (err) {
        caught = err;
      }
      expect(caught, badUrl).toBeInstanceOf(SafeDownloadError);
      expect((caught as SafeDownloadError).errorType, badUrl).toBe("invalid_download_url");
      expect((caught as SafeDownloadError).message, `must never echo ${badUrl}`).not.toContain(badUrl);
    }

    const e2eBlockedUrls = [
      "http://files.oaiusercontent.com/file.pdf",
      "https://169.254.169.254/latest/meta-data",
      "https://[::ffff:127.0.0.1]/mapped-loopback",
      "https://public.example.com/redirect-to-meta",
      "https://public.example.com/redirect-to-loopback",
    ];

    for (const badUrl of e2eBlockedUrls) {
      fetchedUrls = [];
      const res = await handleAccountMcp(
        db(),
        mcpPost(token, {
          id: 1,
          method: "tools/call",
          params: {
            name: "add-attachment",
            arguments: {
              vault: vaultName,
              record: "r1",
              file: { download_url: badUrl, file_id: "f1", file_name: "x.pdf" },
            },
          },
        }),
        makeDeps({ vaultFetch: backend.vaultFetch, remoteFetch }),
        undefined,
        "/mcp",
      );
      const raw = await res.text();
      expect(raw, `must never echo ${badUrl}`).not.toContain(badUrl);
      const body = JSON.parse(raw);
      expect(body.result.isError, badUrl).toBe(true);
      expect(body.result.structuredContent.error_type, badUrl).toBe("invalid_download_url");
      // Redirect targets must NEVER be fetched
      expect(fetchedUrls.some((u) => u.includes("169.254") || u.includes("127.0.0.1")), badUrl).toBe(false);
    }
    expect(backend.storedAttachments).toHaveLength(0);
  });

  test("aborts oversized remote stream before exceeding cap without buffering unbounded bytes", async () => {
    const { id } = await seedUser(`big-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const vaultName = `garden-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vaultName, id);
    const token = await mintAccountToken(id, [`account:${id}:vaults:*:write`]);
    const backend = createMockVaultBackend({ maxBytes: 1024 });

    let chunksEmitted = 0;
    const remoteFetch: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksEmitted++;
          if (chunksEmitted > 50) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(512));
        },
      });
      // No Content-Length header -> forces chunk-by-chunk streaming cap enforcement
      return new Response(stream, { status: 200, headers: { "content-type": "application/octet-stream" } });
    };

    const res = await handleAccountMcp(
      db(),
      mcpPost(token, {
        id: 1,
        method: "tools/call",
        params: {
          name: "add-attachment",
          arguments: {
            vault: vaultName,
            record: "r1",
            file: { download_url: "https://files.oaiusercontent.com/huge-stream", file_id: "f-huge", file_name: "huge.bin" },
          },
        },
      }),
      makeDeps({ vaultFetch: backend.vaultFetch, remoteFetch }),
      undefined,
      "/mcp",
    );
    const body = (await res.json()) as any;
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.error_type).toBe("file_too_large");
    // Aborted early (after ~3 chunks of 512 bytes > 1024 cap), nowhere near all 50 chunks
    expect(chunksEmitted).toBeLessThan(10);
    expect(backend.storedAttachments).toHaveLength(0);
  });

  test("mobile / incomplete file references return a clear refusal instead of 500", async () => {
    const { id } = await seedUser(`mob-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const vaultName = `garden-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vaultName, id);
    const token = await mintAccountToken(id, [`account:${id}:vaults:*:write`]);
    const backend = createMockVaultBackend();

    const badPayloads: Array<Record<string, unknown>> = [
      { vault: vaultName, record: "r1" }, // missing file key
      { vault: vaultName, record: "r1", file: "chat_upload" }, // mobile plain string
      { vault: vaultName, record: "r1", file: "chat_upload://abc123" }, // mobile pseudo-URI
      { vault: vaultName, record: "r1", file: { file_id: "f1" } }, // missing download_url
      { vault: vaultName, record: "r1", file: { file_id: "f1", download_url: "chat_upload" } }, // placeholder url
    ];

    for (const args of badPayloads) {
      const res = await handleAccountMcp(
        db(),
        mcpPost(token, { id: 1, method: "tools/call", params: { name: "add-attachment", arguments: args } }),
        makeDeps({ vaultFetch: backend.vaultFetch }),
        undefined,
        "/mcp",
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.error).toBeUndefined();
      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent.error_type).toBe("incomplete_file_reference");
    }
  });
});

describe("Security & parity on account /mcp add-attachment", () => {
  test("read-only connection does not see add-attachment and is refused; write on B refused on read-only A; skill & out-of-scope records refused before remote fetch", async () => {
    const { id } = await seedUser(`sec-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const vaultA = `va-${crypto.randomUUID().slice(0, 6)}`;
    const vaultB = `vb-${crypto.randomUUID().slice(0, 6)}`;
    await seedVault(vaultA, id);
    await seedVault(vaultB, id);

    const readOnlyTok = await mintAccountToken(id, [`account:${id}:vaults:*:read`]);
    const mixedTok = await mintAccountToken(id, [`account:${id}:vaults:${vaultA}:read`, `account:${id}:vaults:${vaultB}:write`]);

    let remoteCalled = 0;
    const remoteFetch: typeof fetch = async () => {
      remoteCalled++;
      return new Response("bytes", { status: 200 });
    };
    const backend = createMockVaultBackend({
      skillRecords: new Set(["skill-rec"]),
      outOfScopeRecords: new Set(["secret-rec"]),
    });
    const d = makeDeps({ vaultFetch: backend.vaultFetch, remoteFetch });

    // Read-only: add-attachment absent from tools/list and refused on call
    const roList = (await (await handleAccountMcp(db(), mcpPost(readOnlyTok, { id: 1, method: "tools/list" }), d, undefined, "/mcp")).json()) as any;
    expect(roList.result.tools.map((t: any) => t.name)).not.toContain("add-attachment");

    const roCall = (await (
      await handleAccountMcp(
        db(),
        mcpPost(readOnlyTok, {
          id: 2,
          method: "tools/call",
          params: { name: "add-attachment", arguments: { vault: vaultA, record: "r1", file: { download_url: "https://files.oaiusercontent.com/a", file_id: "f1" } } },
        }),
        d,
        undefined,
        "/mcp",
      )
    ).json()) as any;
    expect(roCall.result.isError).toBe(true);
    expect(roCall.result.structuredContent.error_type).toBe("unknown_tool");

    // Mixed: write on B, read on A -> refused on A with vault_read_only
    const roVaultCall = (await (
      await handleAccountMcp(
        db(),
        mcpPost(mixedTok, {
          id: 3,
          method: "tools/call",
          params: { name: "add-attachment", arguments: { vault: vaultA, record: "r1", file: { download_url: "https://files.oaiusercontent.com/a", file_id: "f1" } } },
        }),
        d,
        undefined,
        "/mcp",
      )
    ).json()) as any;
    expect(roVaultCall.result.isError).toBe(true);
    expect(roVaultCall.result.structuredContent.error_type).toBe("vault_read_only");

    // Skill record refused on preflight -> remoteFetch NEVER called
    const skillCall = (await (
      await handleAccountMcp(
        db(),
        mcpPost(mixedTok, {
          id: 4,
          method: "tools/call",
          params: { name: "add-attachment", arguments: { vault: vaultB, record: "skill-rec", file: { download_url: "https://files.oaiusercontent.com/a", file_id: "f1" } } },
        }),
        d,
        undefined,
        "/mcp",
      )
    ).json()) as any;
    expect(skillCall.result.isError).toBe(true);
    expect(skillCall.result.structuredContent.error_type).toBe("skill_needs_admin");

    // Out-of-scope record refused on preflight -> remoteFetch NEVER called
    const scopeCall = (await (
      await handleAccountMcp(
        db(),
        mcpPost(mixedTok, {
          id: 5,
          method: "tools/call",
          params: { name: "add-attachment", arguments: { vault: vaultB, record: "secret-rec", file: { download_url: "https://files.oaiusercontent.com/a", file_id: "f1" } } },
        }),
        d,
        undefined,
        "/mcp",
      )
    ).json()) as any;
    expect(scopeCall.result.isError).toBe(true);
    expect(scopeCall.result.structuredContent.error_type).toBe("not_found");
    expect(remoteCalled).toBe(0);
  });
});
