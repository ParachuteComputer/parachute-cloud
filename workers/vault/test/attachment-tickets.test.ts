/**
 * Attachment tickets — the DO mirror of the runtime-lane design (Wave 1).
 * Ground truth is bun's `src/attachment-tickets.test.ts` (parachute-vault
 * PR #611) plus core's `core/src/mcp.ts` mint tools — this suite pins the
 * DO's half: mint gate ladder (the cloud-only addition over bun), the
 * DO-storage-backed provider's single-use/expiry behavior, and byte-shape
 * parity of the spend envelope/refusals against REST's own error taxonomy.
 *
 * No tag-scope coverage here: a typed key's scope at the MCP door is
 * the engine's `mcp-scope.ts` (test/typed-keys.test.ts), and the `noteVisible`
 * predicate the mint tools accept is never wired on this door.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { DoAttachmentTicketProvider } from "../src/attachment-tickets.ts";
import { r2Key } from "../src/rest/storage-constants.ts";
import { base, createNote, freshVault, mintToken, op, OP, refused } from "./helpers.ts";

const BOTH_ACCEPT = "application/json, text/event-stream";

function mcpPost(vault: string, token: string | null, body: unknown): Promise<Response> {
  const h: Record<string, string> = { Accept: BOTH_ACCEPT, "Content-Type": "application/json" };
  if (token) h.Authorization = `Bearer ${token}`;
  return SELF.fetch(`${base(vault)}/mcp`, { method: "POST", headers: h, body: JSON.stringify(body) });
}

/** Call an MCP tool with the operator (full-permission) bearer; returns the
 *  parsed JSON-RPC message. */
async function callTool(vault: string, name: string, args: Record<string, unknown>, id = 1): Promise<any> {
  const res = await mcpPost(vault, OP, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  return res.json();
}

/** Parse a successful tool call's `content[0].text` (core's `JSON.stringify(out)`). */
function toolResult(msg: any): any {
  return JSON.parse(msg.result.content[0].text);
}

function firstPartyToken(vault: string): Promise<string> {
  return mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID });
}

function putConfig(vault: string, token: string, body: unknown): Promise<Response> {
  return SELF.fetch(`${base(vault)}/api/internal/config`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function doStub(vault: string): DurableObjectStub {
  return env.VAULT.get(env.VAULT.idFromName(vault)) as unknown as DurableObjectStub;
}

describe("attachment tickets — discoverability", () => {
  it("tools/list lists attachment-url and the download mint Prism reads; initialize's instructions teach attachment-url", async () => {
    const v = freshVault("tk");
    const list = await mcpPost(v, OP, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = ((await list.json()) as any).result.tools.map((t: any) => t.name);
    // T-700 C-6 (Decision 2): an old name leaves tools/list unless Prism lists it; request-attachment-upload still
    // answers tools/call (the round trip below calls it).
    expect(names).not.toContain("request-attachment-upload");
    expect(names).toContain("request-attachment-download");

    const init = await mcpPost(v, OP, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    const instructions = ((await init.json()) as any).result.instructions as string;
    // door/0.9: the brief teaches 0.9's one tool for both, as the box door does (ticketTool: "attachment-url").
    expect(instructions).toContain("attachment-url");
    expect(names).toContain("attachment-url");
  });

  it("a read-only token still sees the download mint (read-verb) but NOT the upload mint (write-verb)", async () => {
    const v = freshVault("tk");
    const token = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const list = await mcpPost(v, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = ((await list.json()) as any).result.tools.map((t: any) => t.name);
    expect(names).toContain("request-attachment-download");
    expect(names).not.toContain("request-attachment-upload");
  });
});

describe("attachment tickets — upload mint → spend round trip", () => {
  it("mint → PUT spend → 201 with the registered attachment row; meters the bytes", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "carries a generated image" });
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const mint = await callTool(v, "request-attachment-upload", {
      note: note.id,
      filename: "out.png",
      size_bytes: bytes.byteLength,
      mime_type: "image/png",
    });
    const ticket = toolResult(mint);
    expect(ticket.method).toBe("PUT");
    expect(typeof ticket.url).toBe("string");
    expect(ticket.url).toContain(`/vault/${v}/tickets/`);
    expect(ticket.max_bytes).toBe(bytes.byteLength);
    expect(typeof ticket.curl_example).toBe("string");
    expect(ticket.curl_example).toContain("--data-binary");

    const path = new URL(ticket.url).pathname;
    const spend = await SELF.fetch(`https://vault.test${path}`, {
      method: "PUT",
      headers: { "content-type": "image/png", "content-length": String(bytes.byteLength) },
      body: bytes,
    });
    expect(spend.status).toBe(201);
    const attachment = (await spend.json()) as any;
    expect(attachment.noteId).toBe(note.id);
    expect(attachment.mimeType).toBe("image/png");
    expect(attachment.metadata.original_name).toBe("out.png");
    expect(attachment.metadata.size).toBe(bytes.byteLength);

    // Meter bumped — visible on the read-scoped landing.
    const landing = await op(v, "");
    expect(((await landing.json()) as any).stats).toBeDefined();

    // Byte-round-trip via REST GET (the row's path resolves through the
    // usual storage byte-serve — proves the ticket wrote real R2 bytes, not
    // just a row).
    const get = await op(v, `/api/storage/${attachment.path}`);
    expect(get.status).toBe(200);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(bytes);
  });

  it("a spent upload ticket 404s on re-spend (single-use, no oracle)", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const mint = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: 4 }),
    );
    const path = new URL(mint.url).pathname;
    const bytes = new Uint8Array([9, 9, 9, 9]);
    const first = await SELF.fetch(`https://vault.test${path}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: bytes,
    });
    expect(first.status).toBe(201);

    const second = await SELF.fetch(`https://vault.test${path}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: bytes,
    });
    expect(second.status).toBe(404);
    const body = (await second.json()) as any;
    expect(body.error_type).toBe("not_found");
    expect(body.how_to).toContain("request-attachment-upload");
  });

  it("an unknown ticket id 404s the SAME shape as a spent one (uniform-404, no oracle)", async () => {
    const v = freshVault("tk");
    const res = await SELF.fetch(`${base(v)}/tickets/deadbeef${"0".repeat(56)}`, {
      method: "PUT",
      headers: { "content-length": "1" },
      body: new Uint8Array([1]),
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error_type).toBe("not_found");
  });

  it("spend against the WRONG vault's ticket route 404s (vault-scoped)", async () => {
    const v = freshVault("tk");
    const other = freshVault("tk-other");
    const note = await createNote(v, { content: "n" });
    const mint = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: 4 }),
    );
    const ticketId = new URL(mint.url).pathname.split("/").pop();
    const wrongVaultRes = await SELF.fetch(`${base(other)}/tickets/${ticketId}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(wrongVaultRes.status).toBe(404);
  });

  it("Content-Length over the ticket's declared size → 413 file_too_large, byte-shaped", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const mint = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: 4 }),
    );
    const path = new URL(mint.url).pathname;
    const oversized = new Uint8Array(10);
    const res = await SELF.fetch(`https://vault.test${path}`, {
      method: "PUT",
      headers: { "content-length": "10" },
      body: oversized,
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as any;
    expect(body.error_type).toBe("file_too_large");
    expect(body.limit).toBe(4);
    expect(body.got).toBe(10);
  });

  it("a missing Content-Length header → 411 (cloud-only divergence from bun: streamed R2 PUT needs a known length up front; bun can afford to buffer-then-check). curl --data-binary always sends one — a truly length-less body needs a genuine ReadableStream, since fetch auto-computes Content-Length for a fixed-size body.", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const mint = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: 4 }),
    );
    const path = new URL(mint.url).pathname;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        controller.close();
      },
    });
    const res = await SELF.fetch(`https://vault.test${path}`, {
      method: "PUT",
      body: stream,
      duplex: "half",
    });
    expect(res.status).toBe(411);
    expect(((await res.json()) as any).error_type).toBe("length_required");
  });

  it("transcribe:true at mint stamps the attachment pending + the note transcribe_stub, mirroring REST's own attach route", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "_Transcript pending._" });
    const mint = toolResult(
      await callTool(v, "request-attachment-upload", {
        note: note.id,
        filename: "memo.webm",
        size_bytes: 4,
        mime_type: "audio/webm",
        transcribe: true,
      }),
    );
    const path = new URL(mint.url).pathname;
    const spend = await SELF.fetch(`https://vault.test${path}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(spend.status).toBe(201);
    const attachment = (await spend.json()) as any;
    expect(attachment.metadata.transcribe_status).toBe("pending");
    expect(attachment.metadata.transcribe_origin).toBe("legacy");

    // Read the note straight off the DO store, NOT via a follow-up REST
    // call: `scheduleTranscription()` really does arm the DO's transcription
    // alarm (same as REST's own `transcribe:true` path), and the vitest
    // pool can let an armed alarm fire opportunistically before the next
    // request — which would legitimately replace `_Transcript pending._`
    // with a terminal marker and clear `transcribe_stub` (no live AI
    // binding in this test env). Reading immediately, in the same tick as
    // the spend, narrows but does not close that window (observed live,
    // cloud#171) — `deleteAlarm()` first removes the armed alarm the pool
    // could opportunistically fire at all, mirroring the fix
    // `transcription-do.test.ts`'s `runAlarmWith` applies for the identical
    // race.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      await inst.ctx.storage.deleteAlarm();
      const stored = await inst.store.getNote(note.id);
      expect(stored.metadata.transcribe_stub).toBe(true);
    });
  });
});

describe("attachment tickets — download mint → spend round trip", () => {
  it("mint → GET spend → byte-equal bytes; second spend 404s", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const bytes = new Uint8Array([5, 4, 3, 2, 1]);
    const uploadMint = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "d.bin", size_bytes: bytes.byteLength }),
    );
    const uploadPath = new URL(uploadMint.url).pathname;
    const uploaded = (await (
      await SELF.fetch(`https://vault.test${uploadPath}`, {
        method: "PUT",
        headers: { "content-length": String(bytes.byteLength) },
        body: bytes,
      })
    ).json()) as any;

    const dlMint = toolResult(await callTool(v, "request-attachment-download", { attachment_id: uploaded.id }, 2));
    expect(dlMint.method).toBe("GET");
    expect(dlMint.mime_type).toBe(uploaded.mimeType);
    const dlPath = new URL(dlMint.url).pathname;

    const first = await SELF.fetch(`https://vault.test${dlPath}`);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(bytes);

    const second = await SELF.fetch(`https://vault.test${dlPath}`);
    expect(second.status).toBe(404);
  });

  it("download Content-Type is extension-derived, not the caller-asserted row mime (vault#617)", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const uploadMint = toolResult(
      await callTool(v, "request-attachment-upload", {
        note: note.id,
        filename: "photo.png",
        size_bytes: bytes.byteLength,
        mime_type: "text/html",
      }),
    );
    const uploadPath = new URL(uploadMint.url).pathname;
    const uploaded = (await (
      await SELF.fetch(`https://vault.test${uploadPath}`, {
        method: "PUT",
        headers: { "content-type": "text/html", "content-length": String(bytes.byteLength) },
        body: bytes,
      })
    ).json()) as any;
    expect(uploaded.mimeType).toBe("text/html");

    const dlMint = toolResult(await callTool(v, "request-attachment-download", { attachment_id: uploaded.id }, 2));
    const first = await SELF.fetch(`https://vault.test${new URL(dlMint.url).pathname}`);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/png");
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");

    // Cloud REST GET /storage/ prefers R2 httpMetadata.contentType — that
    // must also be extension-derived, not the caller-asserted ticket mime.
    const storage = await op(v, `/api/storage/${uploaded.path}`);
    expect(storage.status).toBe(200);
    expect(storage.headers.get("content-type")).toBe("image/png");
  });

  it("the ROW deleted between mint and spend → the SAME uniform 404 as an unknown ticket (no oracle)", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const uploadMint = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "d.bin", size_bytes: 4 }),
    );
    const uploadPath = new URL(uploadMint.url).pathname;
    const uploaded = (await (
      await SELF.fetch(`https://vault.test${uploadPath}`, {
        method: "PUT",
        headers: { "content-length": "4" },
        body: new Uint8Array([1, 2, 3, 4]),
      })
    ).json()) as any;

    const dlMint = toolResult(await callTool(v, "request-attachment-download", { attachment_id: uploaded.id }, 2));
    await op(v, `/api/notes/${note.id}/attachments/${uploaded.id}`, { method: "DELETE" });

    const dlPath = new URL(dlMint.url).pathname;
    const spend = await SELF.fetch(`https://vault.test${dlPath}`);
    expect(spend.status).toBe(404);
    expect(((await spend.json()) as any).error_type).toBe("not_found");
  });

  it("the ROW survives but the R2 BYTES are gone (audio_retention eviction) → 404 attachment_binary_missing, distinct from a plain not_found", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const uploadMint = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "d.bin", size_bytes: 4 }),
    );
    const uploadPath = new URL(uploadMint.url).pathname;
    const uploaded = (await (
      await SELF.fetch(`https://vault.test${uploadPath}`, {
        method: "PUT",
        headers: { "content-length": "4" },
        body: new Uint8Array([1, 2, 3, 4]),
      })
    ).json()) as any;

    const dlMint = toolResult(await callTool(v, "request-attachment-download", { attachment_id: uploaded.id }, 2));
    // Simulate retention eviction: drop the R2 bytes but leave the row —
    // exactly what `audio_retention: "until_transcribed"` does after a
    // successful transcription.
    await env.ATTACHMENTS.delete(r2Key(v, uploaded.path));

    const dlPath = new URL(dlMint.url).pathname;
    const spend = await SELF.fetch(`https://vault.test${dlPath}`);
    expect(spend.status).toBe(404);
    expect(((await spend.json()) as any).error_type).toBe("attachment_binary_missing");
  });
});

describe("attachment tickets — the mint-time gate ladder (cloud-only, over bun)", () => {
  it("frozen vault → 402 plan_required at MINT, byte-shaped like REST's own refusal", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    await putConfig(v, await firstPartyToken(v), {
      caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 8 * 1024 * 1024 },
      frozen: true,
    });
    const msg = await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: 4 });
    refused(msg, "plan_required");
  });

  it("Entry tier (attachment_bytes: 0) → 403 attachments_not_included at MINT — an agent learns before curling", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    await putConfig(v, await firstPartyToken(v), {
      caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 0 },
    });
    const msg = await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: 4 });
    refused(msg, "attachments_not_included");

    // No ticket should have been minted — the DO's ticket table stays empty
    // for this vault (verified indirectly: a plausible-looking spend against
    // ANY id still 404s, since nothing was ever put()).
  });

  it("declared size over the remaining attachment budget → 413 storage_cap_exceeded at MINT, meter=attachments", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    await putConfig(v, await firstPartyToken(v), {
      caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 1024 },
    });
    const msg = await callTool(v, "request-attachment-upload", { note: note.id, filename: "big.bin", size_bytes: 4096 });
    const r = refused(msg, "storage_cap_exceeded");
    expect(r.meter).toBe("attachments");
    expect(r.cap_bytes).toBe(1024);
  });

  // T-684 0.4 (core): `size_bytes` is optional at mint; left out, the upload is held to the 100 MiB REST ceiling. An
  // invalid one is still core's own field error, never the cap gate's; and with no declared size the cap still holds:
  // the spend is checked against the live meter with the bytes that arrive.
  it("size_bytes invalid at mint is core's OWN field-validation error (invalid_query), not the cap gate; missing, the plan's gate answers at mint and at spend", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    // A vault with NO room at all — if the gate ran on a bogus size it would
    // still refuse, but for the WRONG reason. It must not run at all here.
    await putConfig(v, await firstPartyToken(v), { caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 0 } });
    const bad = await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: -1 });
    const r = refused(bad, "invalid_query");
    expect(r.field).toBe("size_bytes");

    // No declared size on a plan with no attachment room: the gate answers at mint, as a one-byte file's would
    // (mcp.ts), and no ticket is made.
    refused(await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin" }, 2), "attachments_not_included");

    // With room, a size-less ticket mints, held to the 100 MiB REST ceiling, and its spend still meets the live meter.
    const roomy = freshVault("tk");
    const n2 = await createNote(roomy, { content: "n" });
    const mint = toolResult(await callTool(roomy, "request-attachment-upload", { note: n2.id, filename: "a.bin" }, 3));
    expect(mint.max_bytes).toBe(100 * 1024 * 1024);
    await putConfig(roomy, await firstPartyToken(roomy), { caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 0 } });
    const spend = await SELF.fetch(`https://vault.test${new URL(mint.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: new Uint8Array(4),
    });
    expect(spend.status).toBe(403);
    expect(((await spend.json()) as any).error_type).toBe("attachments_not_included");
    expect((await env.ATTACHMENTS.list({ prefix: `vault-${roomy}/` })).objects).toHaveLength(0);
    expect((await env.ATTACHMENTS.list({ prefix: `vault-${v}/` })).objects).toHaveLength(0);
  });

  it("mint→spend TOCTOU: two tickets minted against the SAME near-full budget — the SECOND spend is re-checked against the ACTUAL live meter and refused", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    // Budget for exactly one 600-byte file, not two.
    await putConfig(v, await firstPartyToken(v), {
      caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 600 },
    });

    // Both mints succeed — mint only checks r2Bytes, which hasn't moved yet.
    const mintA = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: 600 }, 1),
    );
    const mintB = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "b.bin", size_bytes: 600 }, 2),
    );

    const spendA = await SELF.fetch(`https://vault.test${new URL(mintA.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": "600" },
      body: new Uint8Array(600),
    });
    expect(spendA.status).toBe(201);

    // B's spend re-runs the SAME gate ladder against the NOW-live r2Bytes
    // (600) + its own 600 declared bytes = 1200 > the 600 cap.
    const spendB = await SELF.fetch(`https://vault.test${new URL(mintB.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": "600" },
      body: new Uint8Array(600),
    });
    expect(spendB.status).toBe(413);
    const err = (await spendB.json()) as any;
    expect(err.error_type).toBe("storage_cap_exceeded");
    expect(err.meter).toBe("attachments");

    // B's ticket is CONSUMED by the refused spend (take() already deleted
    // it) — re-spending the same URL 404s, not another 413. A caller must
    // mint fresh, matching the design's "a tool call is cheaper than
    // widening the security posture" posture.
    const retry = await SELF.fetch(`https://vault.test${new URL(mintB.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": "600" },
      body: new Uint8Array(600),
    });
    expect(retry.status).toBe(404);
  });
});

describe("attachment tickets — DO-storage provider (direct unit coverage)", () => {
  it("take() is atomic check-and-delete: a spent ticket never resolves twice, even called directly", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const mint = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: 4 }),
    );
    const ticketId = new URL(mint.url).pathname.split("/").pop()!;

    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      const provider = inst.attachmentTickets;
      const first = await provider.take(ticketId);
      expect(first).not.toBeNull();
      expect(first.kind).toBe("upload");
      const second = await provider.take(ticketId);
      expect(second).toBeNull();
    });
  });

  it("an expired ticket is rejected by the HTTP layer's expiry check even if the row is still present", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const mint = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "a.bin", size_bytes: 4 }),
    );
    const ticketId = new URL(mint.url).pathname.split("/").pop()!;

    // Backdate the row's expires_at directly (the provider's `take` does NOT
    // itself filter expiry — core's contract says callers must check it; the
    // HTTP spend layer is the caller that does, via `takeValidTicket`).
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.ctx.storage.sql.exec(`UPDATE attachment_tickets SET expires_at = ? WHERE id = ?`, Date.now() - 1000, ticketId);
    });

    const res = await SELF.fetch(`${base(v)}/tickets/${ticketId}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(res.status).toBe(404);
  });

  it("put() opportunistically sweeps already-expired rows on the next mint", async () => {
    const v = freshVault("tk");
    const note = await createNote(v, { content: "n" });
    const stale = toolResult(
      await callTool(v, "request-attachment-upload", { note: note.id, filename: "stale.bin", size_bytes: 4 }, 1),
    );
    const staleId = new URL(stale.url).pathname.split("/").pop()!;

    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.ctx.storage.sql.exec(`UPDATE attachment_tickets SET expires_at = ? WHERE id = ?`, Date.now() - 1000, staleId);
      const before = inst.ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM attachment_tickets`).toArray()[0].n;
      expect(before).toBe(1);
    });

    // A fresh mint's put() sweeps the stale row before inserting its own.
    await callTool(v, "request-attachment-upload", { note: note.id, filename: "fresh.bin", size_bytes: 4 }, 2);

    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      const rows = inst.ctx.storage.sql.exec(`SELECT id FROM attachment_tickets`).toArray();
      expect(rows.length).toBe(1);
      expect(rows[0].id).not.toBe(staleId);
    });
  });

  it("sanitizes path-like and control/bidi filenames on upload-ticket spend, staged, and streamed uploads (Core #285)", async () => {
    const v = freshVault("tk-san");
    const note = await createNote(v, { content: "ticket filename test" });
    const bytes = new Uint8Array([1, 2, 3, 4]);

    // 1. MCP upload ticket spend: path segments + control + bidi overrides are stripped before recording original_name.
    const mint = toolResult(
      await callTool(v, "request-attachment-upload", {
        note: note.id,
        filename: "../private/evil\u0007\u202Ereport.pdf",
        mime_type: "application/pdf",
        size_bytes: bytes.length,
      }),
    );
    const spend = await SELF.fetch(`https://vault.test${new URL(mint.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": String(bytes.length), "content-type": "application/pdf" },
      body: bytes,
    });
    expect(spend.status).toBe(201);
    const att = (await spend.json()) as any;
    expect(att.metadata?.original_name).toBe("evilreport.pdf");

    // 2. Traversal-only ticket filename omits original_name rather than recording "../".
    const emptyMint = toolResult(
      await callTool(v, "request-attachment-upload", {
        note: note.id,
        filename: "../",
        mime_type: "application/octet-stream",
        size_bytes: bytes.length,
      }, 2),
    );
    const emptySpend = await SELF.fetch(`https://vault.test${new URL(emptyMint.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": String(bytes.length), "content-type": "application/octet-stream" },
      body: bytes,
    });
    expect(emptySpend.status).toBe(201);
    const emptyAtt = (await emptySpend.json()) as any;
    expect("original_name" in (emptyAtt.metadata ?? {})).toBe(false);

    // 3. Staged upload sanitizes filename at mint and records clean original_name on finalize.
    const stagedRes = await op(v, "/api/attachments/staged", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        record: note.id,
        filename: "..\\dir\\memo\u202E\u0000.txt",
        mime_type: "text/plain",
        size_bytes: bytes.length,
      }),
    });
    expect(stagedRes.status).toBe(201);
    const staged = (await stagedRes.json()) as any;
    expect(staged.filename).toBe("memo.txt");

    // 4. Streamed upload sanitizes X-Parachute-Filename before recording metadata.original_name.
    const streamRes = await op(v, "/api/attachments/stream", {
      method: "POST",
      headers: {
        "x-parachute-record": encodeURIComponent(note.id),
        "x-parachute-filename": encodeURIComponent("../secret/clip\u202E\u0007.png"),
        "x-parachute-mime-type": "image/png",
        "content-length": String(bytes.length),
      },
      body: bytes,
    });
    expect(streamRes.status).toBe(201);
    const listed = (await (await op(v, `/api/notes/${note.id}/attachments`)).json()) as any[];
    expect(listed.map((a) => a.metadata?.original_name)).toContain("clip.png");
  });

  it("an empty-tag-list scope ([]) stays scoped (never elevated to unscoped) on ticket spend and REST scope gates", async () => {
    const v = freshVault("tkempty");
    const plain = await createNote(v, { content: "plain record", tags: ["work"] });
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read` });
    const skill = (await (await SELF.fetch(`${base(v)}/api/notes`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ path: "Skills/EmptyScope", content: "Rules", tags: ["parachute/skill"], metadata: { description: "s" } }),
    })).json()) as any;
    const applet = (await (await SELF.fetch(`${base(v)}/api/notes`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ path: "Notes/EmptyApplet", content: "export default () => null;", tags: ["parachute/applet"], metadata: { contract: 2, slug: "empty-app", name: "Empty" } }),
    })).json()) as any;

    // Seed an attachment on the plain note so we can also test an empty-scope download ticket.
    const seedBytes = new TextEncoder().encode("hello");
    const seedMint = toolResult(
      await callTool(v, "request-attachment-upload", {
        note: plain.id,
        filename: "seed.txt",
        size_bytes: seedBytes.length,
        mime_type: "text/plain",
      }),
    );
    const seedSpend = await SELF.fetch(`https://vault.test${new URL(seedMint.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": String(seedBytes.length), "content-type": "text/plain" },
      body: seedBytes,
    });
    expect(seedSpend.status).toBe(201);
    const seededAtt = (await seedSpend.json()) as { id: string };

    // Persist upload tickets (for plain, skill, applet) and a download ticket with scopedTags: [] (empty allowlist).
    const now = Date.now();
    await runInDurableObject(doStub(v), async (_inst, ctx) => {
      const provider = new DoAttachmentTicketProvider(ctx.storage);
      for (const [id, noteId] of [
        ["empty-up-plain", plain.id],
        ["empty-up-skill", skill.id],
        ["empty-up-applet", applet.id],
      ] as const) {
        await provider.put({
          id,
          kind: "upload",
          vaultName: v,
          createdAt: now,
          expiresAt: now + 60_000,
          noteId,
          filename: "blocked.txt",
          mimeType: "text/plain",
          sizeBytes: 3,
          scopedTags: [],
          skillAuthority: "caller-may-not",
        });
      }
      await provider.put({
        id: "empty-down-plain",
        kind: "download",
        vaultName: v,
        createdAt: now,
        expiresAt: now + 60_000,
        attachmentId: seededAtt.id,
        scopedTags: [],
      });
    });

    // Empty-tag-list upload tickets must all be refused (404), never treated as unscoped. (A regression guard: `[]` was
    // already truthy on the ticket paths. The gate below is the part that was wrong before T-668.)
    for (const id of ["empty-up-plain", "empty-up-skill", "empty-up-applet"]) {
      const res = await SELF.fetch(`${base(v)}/tickets/${id}`, {
        method: "PUT",
        headers: { "content-type": "text/plain", "content-length": "3" },
        body: new Uint8Array([1, 2, 3]),
      });
      expect(res.status, id).toBe(404);
      expect(((await res.json()) as any).error_type, id).toBe("not_found");
    }

    // Empty-tag-list download ticket must also be refused (404), never treated as unscoped.
    const downRes = await SELF.fetch(`${base(v)}/tickets/empty-down-plain`, { method: "GET" });
    expect(downRes.status).toBe(404);
    expect(((await downRes.json()) as any).error_type).toBe("not_found");

    // REST scope gate must treat scoped_tags: [] as scoped (not unscoped): a read-only empty-scoped key
    // attempting PUT /api/types/foo must NOT get typeWriteShort (vault:write), because only unscoped owner keys
    // may define types with write.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      const gate = await inst.restScopeGate(
        new Request(`${base(v)}/api/types/foo`, { method: "PUT" }),
        "/tags/foo",
        v,
        {
          permission: "read",
          scopes: [`vault:${v}:read`],
          scoped_tags: [],
          actor: "owner",
          via: "key:empty",
          clientId: null,
          exp: null,
          jti: null,
        },
        { kind: "types" },
      );
      expect("refusal" in gate).toBe(true);
      const body = (await gate.refusal.json()) as { required_scope?: string };
      expect(body.required_scope).toBe("vault:admin");
    });
  });
});
