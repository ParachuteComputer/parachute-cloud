/**
 * Vault DO staged out-of-band uploads (`io.modelcontextprotocol/files`) and streamed attachment uploads
 * (ChatGPT `_meta["openai/fileParams"]`, T-646), exercised end-to-end against real workerd DO + R2.
 */
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { base, createNote, freshVault, mintToken, op, OP } from "./helpers.ts";

const BOTH_ACCEPT = "application/json, text/event-stream";

function apiPost(vault: string, token: string, path: string, body: unknown): Promise<Response> {
  return SELF.fetch(`${base(vault)}/api${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function mcpCall(vault: string, token: string, name: string, args: Record<string, unknown>): Promise<Response> {
  return SELF.fetch(`${base(vault)}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: BOTH_ACCEPT, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
}

function putConfig(vault: string, body: unknown): Promise<Response> {
  return mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID }).then((t) =>
    SELF.fetch(`${base(vault)}/api/internal/config`, {
      method: "PUT",
      headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

async function sha256Base64url(bytes: Uint8Array): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  let s = "";
  for (const b of sum) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("Vault DO staged uploads (Claude io.modelcontextprotocol/files)", () => {
  it("stages → PUTs raw bytes → invisible until finalize → finalizes idempotently and reads back via read-attachment", async () => {
    const v = freshVault("stg");
    const note = await createNote(v, { content: "report note" });
    const writer = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    const bytes = new TextEncoder().encode("Hello large out-of-band attachment content!");
    const digest = await sha256Base64url(bytes);

    // Call 1: prepare staged upload
    const stageRes = await apiPost(v, writer, "/attachments/staged", {
      record: note.id,
      filename: "notes.txt",
      mime_type: "text/plain",
      size_bytes: bytes.byteLength,
      digest: { algorithm: "sha-256", value: digest },
    });
    expect(stageRes.status).toBe(201);
    const staged = (await stageRes.json()) as {
      ticket_id: string;
      upload_path: string;
      expires_at: string;
      state_expires_at: string;
      mime_type: string;
      filename: string;
    };
    expect(staged.upload_path).toBe(`/vault/${v}/tickets/${staged.ticket_id}`);
    expect(Date.parse(staged.state_expires_at)).toBeGreaterThan(Date.parse(staged.expires_at));

    // Finalize BEFORE PUT must fail with 409 upload_not_received
    const earlyFin = await apiPost(v, writer, `/attachments/staged/${staged.ticket_id}/finalize`, {});
    expect(earlyFin.status).toBe(409);
    expect(((await earlyFin.json()) as any).error_type).toBe("upload_not_received");

    // PUT bytes to the single-use ticket URL (credentials: omit — no Authorization header!)
    const putRes = await SELF.fetch(`https://vault.test${staged.upload_path}`, {
      method: "PUT",
      headers: { "content-type": staged.mime_type, "content-length": String(bytes.byteLength) },
      body: bytes,
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({ uploaded: true, size: bytes.byteLength });

    // Second PUT to same ticket URL fails with uniform 404 (single-use)
    const secondPut = await SELF.fetch(`https://vault.test${staged.upload_path}`, {
      method: "PUT",
      headers: { "content-type": staged.mime_type, "content-length": String(bytes.byteLength) },
      body: bytes,
    });
    expect(secondPut.status).toBe(404);

    // Staged bytes are NOT exposed as an attachment row before Call 2 finalize!
    const preAtts = (await (await op(v, `/api/notes/${note.id}/attachments`)).json()) as any[];
    expect(preAtts).toHaveLength(0);

    // Call 2: finalize
    const finRes = await apiPost(v, writer, `/attachments/staged/${staged.ticket_id}/finalize`, {});
    expect(finRes.status).toBe(200);
    const fin = (await finRes.json()) as { attachment: { id: string; path: string; mime_type: string; size: number }; record: string };
    expect(fin.record).toBe(note.id);
    expect(fin.attachment.size).toBe(bytes.byteLength);

    // Repeated Call 2 retry is idempotent: returns same attachment, does not double-store or double-meter
    const finRetry = await apiPost(v, writer, `/attachments/staged/${staged.ticket_id}/finalize`, {});
    expect(finRetry.status).toBe(200);
    expect(await finRetry.json()).toEqual(fin);

    const postAtts = (await (await op(v, `/api/notes/${note.id}/attachments`)).json()) as any[];
    expect(postAtts).toHaveLength(1);
    expect(postAtts[0].id).toBe(fin.attachment.id);

    // Readable via MCP read-attachment!
    const readRes = await mcpCall(v, writer, "read-attachment", { attachment_id: fin.attachment.id });
    const readJson = (await readRes.json()) as any;
    expect(readJson.result.isError).toBeFalsy();
    const readPayload = JSON.parse(readJson.result.content[0].text);
    expect(readPayload.content).toBe("Hello large out-of-band attachment content!");
  });

  it("supports transcribe: true on staged audio uploads", async () => {
    const v = freshVault("stgtr");
    const note = await createNote(v, { content: "voice memo" });
    const writer = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);

    const stageRes = await apiPost(v, writer, "/attachments/staged", {
      record: note.id,
      filename: "memo.webm",
      mime_type: "audio/webm",
      size_bytes: bytes.byteLength,
      transcribe: true,
    });
    expect(stageRes.status).toBe(201);
    const staged = (await stageRes.json()) as { ticket_id: string; upload_path: string; mime_type: string };

    const putRes = await SELF.fetch(`https://vault.test${staged.upload_path}`, {
      method: "PUT",
      headers: { "content-type": staged.mime_type, "content-length": String(bytes.byteLength) },
      body: bytes,
    });
    expect(putRes.status).toBe(200);

    const finRes = await apiPost(v, writer, `/attachments/staged/${staged.ticket_id}/finalize`, {});
    expect(finRes.status).toBe(200);

    const atts = (await (await op(v, `/api/notes/${note.id}/attachments`)).json()) as any[];
    expect(atts).toHaveLength(1);
    expect(atts[0].metadata.transcribe_status).toBe("pending");
    const updatedNote = (await (await op(v, `/api/notes/${note.id}`)).json()) as any;
    expect(updatedNote.metadata.transcribe_stub).toBe(true);
  });

  it("rejects digest mismatch and cleans up the staged R2 object", async () => {
    const v = freshVault("stgdig");
    const note = await createNote(v, { content: "n" });
    const writer = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    const bytes = new TextEncoder().encode("real bytes");
    const wrongDigest = await sha256Base64url(new TextEncoder().encode("different bytes"));

    const stageRes = await apiPost(v, writer, "/attachments/staged", {
      record: note.id,
      filename: "doc.txt",
      mime_type: "text/plain",
      size_bytes: bytes.byteLength,
      digest: { algorithm: "sha-256", value: wrongDigest },
    });
    expect(stageRes.status).toBe(201);
    const staged = (await stageRes.json()) as { ticket_id: string; upload_path: string; mime_type: string };

    await SELF.fetch(`https://vault.test${staged.upload_path}`, {
      method: "PUT",
      headers: { "content-type": staged.mime_type, "content-length": String(bytes.byteLength) },
      body: bytes,
    });

    const finRes = await apiPost(v, writer, `/attachments/staged/${staged.ticket_id}/finalize`, {});
    expect(finRes.status).toBe(400);
    expect(((await finRes.json()) as any).error_type).toBe("digest_mismatch");

    const listed = await env.ATTACHMENTS.list({ prefix: `vault-${v}/attachments/` });
    expect(listed.objects).toHaveLength(0);
  });

  it("enforces K0 skillAuthority at both Call 1 and Call 2 (including promotion to skill mid-flight) and tag scope", async () => {
    const v = freshVault("stgk0");
    await createNote(v, { content: "materialize" });
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read` });
    const member = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read`, member: true });
    const reader = await mintToken({ vault: v, scopes: `vault:${v}:read` });

    // Create a skill record and a plain record
    const skill = (await (await apiPost(v, admin, "/notes", { path: "Skills/Test", content: "Do X", tags: ["parachute/skill"], metadata: { description: "s" } })).json()) as any;
    const plain = (await (await apiPost(v, admin, "/notes", { path: "Notes/SoonSkill", content: "Plain", tags: ["work"] })).json()) as any;
    const privateNote = (await (await apiPost(v, admin, "/notes", { path: "Notes/Secret", content: "Private", tags: ["private"] })).json()) as any;

    // Read-only refused
    expect((await apiPost(v, reader, "/attachments/staged", { record: plain.id, filename: "a.txt", mime_type: "text/plain", size_bytes: 5 })).status).toBe(403);

    // Member refused on skill at Call 1
    const m1 = await apiPost(v, member, "/attachments/staged", { record: skill.id, filename: "a.txt", mime_type: "text/plain", size_bytes: 5 });
    expect(m1.status).toBe(403);
    expect(((await m1.json()) as any).error_type).toBe("skill_needs_admin");

    // Member stages on plain note, PUTs bytes, then admin promotes note to skill before Call 2 -> Call 2 refused & R2 cleaned up
    const bytes = new TextEncoder().encode("12345");
    const st = (await (await apiPost(v, member, "/attachments/staged", { record: plain.id, filename: "a.txt", mime_type: "text/plain", size_bytes: bytes.byteLength })).json()) as any;
    expect((await SELF.fetch(`https://vault.test${st.upload_path}`, {
      method: "PUT",
      headers: { "content-type": st.mime_type, "content-length": String(bytes.byteLength) },
      body: bytes,
    })).status).toBe(200);

    await SELF.fetch(`${base(v)}/api/notes/${encodeURIComponent(plain.id)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ tags: { add: ["parachute/skill"] }, metadata: { description: "promoted" }, force: true }),
    });

    const finRefused = await apiPost(v, member, `/attachments/staged/${st.ticket_id}/finalize`, {});
    expect(finRefused.status).toBe(403);
    expect(((await finRefused.json()) as any).error_type).toBe("skill_needs_admin");
    expect((await env.ATTACHMENTS.list({ prefix: `vault-${v}/attachments/` })).objects).toHaveLength(0);

    // Tag-scoped key allowed on in-scope `work` record, refused (404) on out-of-scope `private` record
    const inScopeNote = (await (await apiPost(v, admin, "/notes", { path: "Notes/WorkDoc", content: "In scope", tags: ["work"] })).json()) as any;
    const grantRes = await SELF.fetch(`${base(v)}/api/grants/work-key`, {
      method: "PUT",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ grantee: "key:work-key", types: { work: ["read", "create", "update", "delete"] }, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
    });
    expect(grantRes.status).toBe(201);
    const scoped = await mintToken({
      vault: v,
      scopes: `vault:${v}:write vault:${v}:read`,
      clientId: "parachute-app-key",
      key: { name: "work-key", kind: "agent" },
      permissions: { app_key: "work-key", grant: "work-key" },
    });
    const outOfScope = await apiPost(v, scoped, "/attachments/staged", {
      record: privateNote.id,
      filename: "a.txt",
      mime_type: "text/plain",
      size_bytes: 5,
    });
    expect(outOfScope.status).toBe(404);

    const outOfScopePre = await apiPost(v, scoped, "/attachments/preflight", {
      record: privateNote.id,
      filename: "a.txt",
      mime_type: "text/plain",
    });
    expect(outOfScopePre.status).toBe(404);

    const inScope = await apiPost(v, scoped, "/attachments/staged", {
      record: inScopeNote.id,
      filename: "work.txt",
      mime_type: "text/plain",
      size_bytes: 5,
    });
    expect(inScope.status).toBe(201);
  });

  it("an applet takes an attachment only from admin; a tag-scoped key is told only that it is an app record (core #317)", async () => {
    const v = freshVault("stgapp");
    await createNote(v, { content: "materialize" });
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read` });
    const writer = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    const applet = (await (await apiPost(v, admin, "/notes", { path: "Notes/Widget", content: "Plain", tags: ["work"] })).json()) as any;
    expect((await SELF.fetch(`${base(v)}/api/notes/${encodeURIComponent(applet.id)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ tags: { add: ["parachute/applet"] }, metadata: { contract: 2, slug: "widget", name: "Widget" }, force: true }),
    })).status).toBe(200);
    expect((await SELF.fetch(`${base(v)}/api/grants/work-key`, {
      method: "PUT",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ grantee: "key:work-key", types: { work: ["read", "create", "update", "delete"] }, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
    })).status).toBe(201);
    const scoped = await mintToken({
      vault: v,
      scopes: `vault:${v}:write vault:${v}:read`,
      clientId: "parachute-app-key",
      key: { name: "work-key", kind: "agent" },
      permissions: { app_key: "work-key", grant: "work-key" },
    });
    // Upload tickets minted while the record was plain, spent after it became an applet (the spend's own refusal).
    const plainNow = (await (await apiPost(v, admin, "/notes", { path: "Notes/SoonApplet", content: "Plain", tags: ["work"] })).json()) as any;
    const mintTicket = async (token: string) => {
      const res = await mcpCall(v, token, "request-attachment-upload", { note: plainNow.id, filename: "late.txt", size_bytes: 3, mime_type: "text/plain" });
      const text = await res.text();
      const line = text.split("\n").find((l) => l.startsWith("data:"));
      const body = JSON.parse(line ? line.slice(5) : text);
      return new URL(JSON.parse(body.result.content[0].text).url).pathname;
    };
    const writerTicket = await mintTicket(writer);
    const scopedTicket = await mintTicket(scoped);
    expect((await SELF.fetch(`${base(v)}/api/notes/${encodeURIComponent(plainNow.id)}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ tags: { add: ["parachute/applet"] }, metadata: { contract: 2, slug: "soon", name: "Soon" }, force: true }),
    })).status).toBe(200);
    const spend = (path: string) =>
      SELF.fetch(`https://vault.test${path}`, { method: "PUT", headers: { "content-type": "text/plain", "content-length": "3" }, body: new Uint8Array([1, 2, 3]) });

    // What the engine's own REST attach route answers each key on an applet: Cloud's routes answer the same, but for
    // the scoped code's case: the engine's REST mapper upper-cases it (core rest/helpers.ts conflictResponse writes a
    // BuiltinRecordError's `code`), while its MCP, store and recipe say `builtin_class_forbidden`, which this door keeps.
    const engine = async (token: string) => {
      const r = await apiPost(v, token, `/notes/${applet.id}/attachments`, { path: "2026-01-01/a.txt", mimeType: "text/plain" });
      expect(r.status).toBe(403);
      return (await r.json()) as any;
    };
    const engineWriter = await engine(writer);
    expect(engineWriter.error_type).toBe("applet_needs_admin");
    expect(typeof engineWriter.hint).toBe("string");
    const { docs: _scopedDocs, ...engineScopedRest } = await engine(scoped);
    expect(String(engineScopedRest.error_type).toLowerCase()).toBe("builtin_class_forbidden");
    const engineScoped = { ...engineScopedRest, error_type: "builtin_class_forbidden" };
    const same = async (r: Response, want: Record<string, unknown>, label: string) => {
      expect(r.status, label).toBe(403);
      const b = (await r.json()) as any;
      if (want === engineScoped) {
        expect(typeof b.docs, label).toBe("string");
        delete b.docs; // the docs page follows the code's case on the engine's side
      }
      expect(b, label).toEqual(want);
    };
    await same(await spend(writerTicket), engineWriter, "ticket spend, writer");
    await same(await spend(scopedTicket), engineScoped, "ticket spend, scoped");

    const file = { record: applet.id, filename: "a.txt", mime_type: "text/plain", size_bytes: 5 };
    for (const route of ["/attachments/staged", "/attachments/preflight"]) {
      await same(await apiPost(v, writer, route, file), engineWriter, `${route}, writer`);
      const s = await apiPost(v, scoped, route, file);
      expect(JSON.stringify(await s.clone().json()), route).not.toContain("applet");
      await same(s, engineScoped, `${route}, scoped`);
    }
    const stream = (token: string) =>
      SELF.fetch(`${base(v)}/api/attachments/stream`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-parachute-record": encodeURIComponent(applet.id),
          "x-parachute-filename": encodeURIComponent("a.txt"),
          "x-parachute-mime-type": "text/plain",
          "content-length": "3",
        },
        body: new Uint8Array([1, 2, 3]),
      });
    await same(await stream(writer), engineWriter, "stream, writer");
    await same(await stream(scoped), engineScoped, "stream, scoped");
    expect((await apiPost(v, admin, "/attachments/staged", file)).status).toBe(201);
  });

  it("skill refusals on Cloud's attachment and transcript routes match Core's SkillWriteError wording", async () => {
    const v = freshVault("stgskl");
    await createNote(v, { content: "materialize" });
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read` });
    const writer = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    const member = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read`, member: true });

    const skill = (await (await apiPost(v, admin, "/notes", {
      path: "Skills/AttachGuard",
      content: "Rules",
      tags: ["parachute/skill"],
      metadata: { description: "s" },
    })).json()) as any;
    const ownerAtt = (await (await apiPost(v, admin, `/notes/${encodeURIComponent(skill.id)}/attachments`, {
      path: "2026-01-01/audio.webm",
      mimeType: "audio/webm",
    })).json()) as any;

    // Ground truth: Core's own REST attach route refusal for a skill.
    const engineRes = await apiPost(v, writer, `/notes/${encodeURIComponent(skill.id)}/attachments`, {
      path: "2026-01-01/a.txt",
      mimeType: "text/plain",
    });
    expect(engineRes.status).toBe(403);
    const engineSkill = (await engineRes.json()) as Record<string, unknown>;
    expect(engineSkill.error).toBe("Forbidden");
    expect(engineSkill.error_type).toBe("skill_needs_admin");
    expect(engineSkill.message).toBe(
      "Only an admin key can add an attachment to a skill: a skill is instructions every AI connected to this vault may follow.",
    );
    expect(typeof engineSkill.hint).toBe("string");
    expect(String(engineSkill.hint)).toContain("admin key");

    const file = { record: skill.id, filename: "a.txt", mime_type: "text/plain", size_bytes: 3 };
    const same = async (r: Response, want: Record<string, unknown>, label: string) => {
      expect(r.status, label).toBe(403);
      expect(await r.json(), label).toEqual(want);
    };

    for (const [label, tok] of [["writer", writer], ["member", member]] as const) {
      await same(await apiPost(v, tok, "/attachments/staged", file), engineSkill, `staged, ${label}`);
      await same(await apiPost(v, tok, "/attachments/preflight", file), engineSkill, `preflight, ${label}`);
      const streamRes = await SELF.fetch(`${base(v)}/api/attachments/stream`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tok}`,
          "x-parachute-record": encodeURIComponent(skill.id),
          "x-parachute-filename": encodeURIComponent("a.txt"),
          "x-parachute-mime-type": "text/plain",
          "content-length": "3",
        },
        body: new Uint8Array([1, 2, 3]),
      });
      await same(streamRes, engineSkill, `stream, ${label}`);

      // Transcript PUT on a skill must also match Core's SkillWriteError("update a transcript on a skill") wording.
      const trRes = await SELF.fetch(
        `${base(v)}/api/notes/${encodeURIComponent(skill.id)}/attachments/${encodeURIComponent(ownerAtt.id)}/transcript`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
          body: JSON.stringify({ text: "hello" }),
        },
      );
      expect(trRes.status, `transcript, ${label}`).toBe(403);
      const trBody = (await trRes.json()) as Record<string, unknown>;
      expect(trBody, `transcript, ${label}`).toEqual({
        ...engineSkill,
        message:
          "Only an admin key can update a transcript on a skill: a skill is instructions every AI connected to this vault may follow.",
      });
    }

    // Staged finalize race: staged while plain, promoted to skill before finalize.
    const soonSkill = (await (await apiPost(v, admin, "/notes", { path: "Notes/SoonSkillFin", content: "plain" })).json()) as any;
    const bytes = new Uint8Array([1, 2, 3]);
    const stg = await apiPost(v, writer, "/attachments/staged", {
      record: soonSkill.id,
      filename: "late.txt",
      mime_type: "text/plain",
      size_bytes: bytes.byteLength,
    });
    expect(stg.status).toBe(201);
    const { ticket_id, upload_path } = (await stg.json()) as { ticket_id: string; upload_path: string };
    expect(
      (
        await SELF.fetch(`https://vault.test${upload_path}`, {
          method: "PUT",
          headers: { "content-type": "text/plain", "content-length": String(bytes.byteLength) },
          body: bytes,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await SELF.fetch(`${base(v)}/api/notes/${encodeURIComponent(soonSkill.id)}`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
          body: JSON.stringify({ tags: { add: ["parachute/skill"] }, metadata: { description: "promoted" }, force: true }),
        })
      ).status,
    ).toBe(200);
    await same(await apiPost(v, writer, `/attachments/staged/${ticket_id}/finalize`, {}), engineSkill, "finalize race");
  });

  it("refuses active content extensions/MIME and Entry-tier / quota-exceeded vaults at stage time", async () => {
    const v = freshVault("stgpol");
    const note = await createNote(v, { content: "n" });
    const writer = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });

    const html = await apiPost(v, writer, "/attachments/staged", { record: note.id, filename: "evil.html", mime_type: "text/html", size_bytes: 10 });
    expect(html.status).toBe(400);
    expect(((await html.json()) as any).error_type).toBe("blocked_upload_extension");

    await putConfig(v, { caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 0 } });
    const entry = await apiPost(v, writer, "/attachments/staged", { record: note.id, filename: "a.pdf", mime_type: "application/pdf", size_bytes: 100 });
    expect(entry.status).toBe(403);
    expect(((await entry.json()) as any).error_type).toBe("attachments_not_included");

    await putConfig(v, { caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 500 } });
    const over = await apiPost(v, writer, "/attachments/staged", { record: note.id, filename: "a.pdf", mime_type: "application/pdf", size_bytes: 1000 });
    expect(over.status).toBe(413);
    expect(((await over.json()) as any).error_type).toBe("storage_cap_exceeded");
  });

  async function stageAndPut(v: string, writer: string, noteId: string, bytes: Uint8Array): Promise<string> {
    const stageRes = await apiPost(v, writer, "/attachments/staged", {
      record: noteId,
      filename: "a.txt",
      mime_type: "text/plain",
      size_bytes: bytes.byteLength,
    });
    expect(stageRes.status).toBe(201);
    const staged = (await stageRes.json()) as { ticket_id: string; upload_path: string };
    const putRes = await SELF.fetch(`https://vault.test${staged.upload_path}`, {
      method: "PUT",
      headers: { "content-type": "text/plain", "content-length": String(bytes.byteLength) },
      body: bytes,
    });
    expect(putRes.status).toBe(200);
    return staged.ticket_id;
  }

  it("bytes uploaded but not yet finalized count against the attachment cap", async () => {
    const v = freshVault("stgpend");
    const note = await createNote(v, { content: "n" });
    const writer = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });
    await putConfig(v, { caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 1000 } });
    const first = await stageAndPut(v, writer, note.id, new Uint8Array(700).fill(65));

    // The 700 bytes are in R2 but not on the meter: a second 700-byte stage would go past the 1000-byte cap.
    const over = await apiPost(v, writer, "/attachments/staged", { record: note.id, filename: "b.txt", mime_type: "text/plain", size_bytes: 700 });
    expect(over.status).toBe(413);
    expect(((await over.json()) as any).error_type).toBe("storage_cap_exceeded");

    // Finalizing the first doesn't count it twice.
    const fin = await apiPost(v, writer, `/attachments/staged/${first}/finalize`, {});
    expect(fin.status).toBe(200);
  });
});

describe("Vault DO preflight + streamed uploads (ChatGPT openai/fileParams)", () => {
  it("streams bytes with and without Content-Length straight to R2, meters bytes, and supports transcribe", async () => {
    const v = freshVault("strm");
    const note = await createNote(v, { content: "stream target" });
    const writer = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });

    // Preflight returns remaining max_bytes
    const pre = await apiPost(v, writer, "/attachments/preflight", { record: note.id, filename: "report.pdf", mime_type: "application/pdf" });
    expect(pre.status).toBe(200);
    const preBody = (await pre.json()) as { ok: boolean; note_id: string; max_bytes: number };
    expect(preBody.ok).toBe(true);
    expect(preBody.note_id).toBe(note.id);
    expect(preBody.max_bytes).toBeGreaterThan(0);

    // Stream WITH Content-Length
    const pdfBytes = new TextEncoder().encode("%PDF-1.4 fake pdf content");
    const s1 = await SELF.fetch(`${base(v)}/api/attachments/stream`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${writer}`,
        "x-parachute-record": encodeURIComponent(note.id),
        "x-parachute-filename": encodeURIComponent("report.pdf"),
        "x-parachute-mime-type": "application/pdf",
        "content-length": String(pdfBytes.byteLength),
      },
      body: pdfBytes,
    });
    expect(s1.status).toBe(201);
    const r1 = (await s1.json()) as { attachment: { id: string; path: string; size: number }; record: string };
    expect(r1.attachment.size).toBe(pdfBytes.byteLength);
    const fetched1 = await op(v, `/api/storage/${r1.attachment.path}`);
    expect(new Uint8Array(await fetched1.arrayBuffer())).toEqual(pdfBytes);

    // Stream WITHOUT Content-Length (chunked ReadableStream) + transcribe: true
    const chunkA = new Uint8Array([1, 2, 3, 4]);
    const chunkB = new Uint8Array([5, 6, 7, 8, 9]);
    const chunked = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(chunkA);
        c.enqueue(chunkB);
        c.close();
      },
    });
    const s2 = await SELF.fetch(`${base(v)}/api/attachments/stream`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${writer}`,
        "x-parachute-record": encodeURIComponent(note.id),
        "x-parachute-filename": encodeURIComponent("voice.mp3"),
        "x-parachute-mime-type": "audio/mpeg",
        "x-parachute-transcribe": "true",
      },
      body: chunked,
    });
    expect(s2.status).toBe(201);
    const r2 = (await s2.json()) as { attachment: { id: string; path: string; size: number } };
    expect(r2.attachment.size).toBe(9);

    const atts = (await (await op(v, `/api/notes/${note.id}/attachments`)).json()) as any[];
    expect(atts).toHaveLength(2);
    const audioAtt = atts.find((a) => a.id === r2.attachment.id);
    expect(audioAtt.metadata.transcribe_status).toBe("pending");
  });

  it("aborts an oversized chunked stream before exceeding vault quota and leaves nothing in R2", async () => {
    const v = freshVault("strmcap");
    const note = await createNote(v, { content: "small quota" });
    await putConfig(v, { caps: { notes_bytes: 100 * 1024 * 1024, attachment_bytes: 1024 } });
    const writer = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read` });

    const bigStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(600));
        c.enqueue(new Uint8Array(600));
        c.close();
      },
    });
    const res = await SELF.fetch(`${base(v)}/api/attachments/stream`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${writer}`,
        "x-parachute-record": encodeURIComponent(note.id),
        "x-parachute-filename": encodeURIComponent("too-big.bin"),
        "x-parachute-mime-type": "application/octet-stream",
      },
      body: bigStream,
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).error_type).toBe("storage_cap_exceeded");
    expect((await env.ATTACHMENTS.list({ prefix: `vault-${v}/attachments/` })).objects).toHaveLength(0);
  });

  it("refuses member attaching to skill record and blocks active HTML uploads on preflight and stream", async () => {
    const v = freshVault("strmsec");
    await createNote(v, { content: "materialize" });
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read` });
    const member = await mintToken({ vault: v, scopes: `vault:${v}:write vault:${v}:read`, member: true });
    const skill = (await (await apiPost(v, admin, "/notes", { path: "Skills/Guard", content: "Rules", tags: ["parachute/skill"], metadata: { description: "s" } })).json()) as any;
    const plain = (await (await apiPost(v, admin, "/notes", { path: "Notes/Ok", content: "ok" })).json()) as any;

    const preSkill = await apiPost(v, member, "/attachments/preflight", { record: skill.id, filename: "a.pdf", mime_type: "application/pdf" });
    expect(preSkill.status).toBe(403);
    expect(((await preSkill.json()) as any).error_type).toBe("skill_needs_admin");

    const streamSkill = await SELF.fetch(`${base(v)}/api/attachments/stream`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${member}`,
        "x-parachute-record": encodeURIComponent(skill.id),
        "x-parachute-filename": encodeURIComponent("a.pdf"),
        "x-parachute-mime-type": "application/pdf",
        "content-length": "3",
      },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(streamSkill.status).toBe(403);
    expect(((await streamSkill.json()) as any).error_type).toBe("skill_needs_admin");

    const preSvg = await apiPost(v, member, "/attachments/preflight", { record: plain.id, filename: "icon.svg", mime_type: "image/svg+xml" });
    expect(preSvg.status).toBe(400);
    expect(((await preSvg.json()) as any).error_type).toBe("blocked_upload_extension");
  });
});
