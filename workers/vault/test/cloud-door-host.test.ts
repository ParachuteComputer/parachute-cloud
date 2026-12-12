/**
 * Cloud's DoorHost (T-700 C-2): the engine's REST handlers (core/src/rest/, the code a box runs) reach what is Cloud's
 * own only through workers/vault/src/cloud-door-host.ts. These run the real handlers under workerd, through the DO,
 * with a real R2 binding, and check each thing the host answers for: the vault's card and settings, attachment paths
 * and file facts on R2, what a typed key may attach, transcription at attach time, and the engine's streaming JSON
 * body cap on this door.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION } from "@openparachute/core/src/schema.js";
import { MAX_JSON_BODY_BYTES } from "@openparachute/core/src/rest/json.js";
import { WorkersAiProvider } from "../src/transcription/workers-ai.ts";
import { r2Key } from "../src/rest/storage-constants.ts";
import { canonicalAttachmentPath, decideCloudTranscription, isFreshUploadPath } from "../src/cloud-door-host.ts";
import { base, createNote, freshVault, mintToken, op } from "./helpers.ts";

const stub = (v: string) => env.VAULT.get(env.VAULT.idFromName(v));
const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function upload(v: string, bytes: Uint8Array, name = "memo.webm", type = "audio/webm"): Promise<string> {
  const form = new FormData();
  form.set("file", new File([bytes], name, { type }));
  const up = await op(v, "/api/storage/upload", { method: "POST", body: form });
  expect(up.status).toBe(201);
  return ((await up.json()) as { path: string }).path;
}

describe("the vault's card and settings come from the DO's config, with Cloud's defaults", () => {
  it("GET /api/vault reports the engine's schema_version, auto_transcribe off and Cloud's auto hybrid default", async () => {
    const v = freshVault("dh-card");
    await createNote(v, { content: "wake" });
    const r = await op(v, "/api/vault");
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.schema_version).toBe(SCHEMA_VERSION);
    expect(body.config.auto_transcribe).toEqual({ enabled: false });
    expect(body.config.audio_retention).toBe("keep");
    // The operator token is admin: it sees the effective search setting, Cloud's default (off).
    expect(body.config.search).toEqual({ auto_hybrid: false });
  });

  it("a PATCH is the DO's own config: it survives the DO waking again, and only what it names moves", async () => {
    const v = freshVault("dh-patch");
    await createNote(v, { content: "wake" });
    const p = await op(v, "/api/vault", { ...json({ description: "Kept words", config: { audio_retention: "never" } }), method: "PATCH" });
    expect(p.status).toBe(200);
    const p2 = await op(v, "/api/vault", { ...json({ config: { auto_transcribe: { enabled: true } } }), method: "PATCH" });
    expect(p2.status).toBe(200);
    const stored = await runInDurableObject<DurableObject, any>(stub(v) as never, async (inst: any) => inst.ctx.storage.get("config"));
    expect(stored.description).toBe("Kept words");
    expect(stored.audio_retention).toBe("never");
    expect(stored.auto_transcribe).toEqual({ enabled: true });
    const after = (await (await op(v, "/api/vault")).json()) as any;
    expect(after.description).toBe("Kept words");
    expect(after.config).toMatchObject({ audio_retention: "never", auto_transcribe: { enabled: true } });
  });
});

describe("attachments on R2", () => {
  it("a path is stored in its one spelling; one that leaves the vault's files is refused", async () => {
    const v = freshVault("dh-path");
    const note = await createNote(v, { content: "n" });
    const path = await upload(v, new Uint8Array([1, 2, 3]), "a.png", "image/png");
    const dotted = `./${path.split("/")[0]}/./${path.split("/")[1]}`;
    const ok = await op(v, `/api/notes/${note.id}/attachments`, json({ path: dotted, mimeType: "image/png" }));
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as any).path).toBe(path);
    for (const bad of ["../x.png", `${path.split("/")[0]}/../../x.png`, "./"]) {
      const r = await op(v, `/api/notes/${note.id}/attachments`, json({ path: bad, mimeType: "image/png" }));
      expect(r.status, bad).toBe(400);
      expect(((await r.json()) as any).error_type).toBe("invalid_path");
    }
  });

  it("the size an attach records is the R2 object's own, not the caller's", async () => {
    const v = freshVault("dh-size");
    const note = await createNote(v, { content: "n" });
    const path = await upload(v, new Uint8Array(7), "b.png", "image/png");
    const r = await op(v, `/api/notes/${note.id}/attachments`, json({ path, mimeType: "image/png", size: 999, original_name: "b.png" }));
    expect(r.status).toBe(201);
    expect(((await r.json()) as any).metadata).toMatchObject({ size: 7, original_name: "b.png" });
  });

  it("a skills-pinned member attaches its own fresh upload, never a file it can't already read", async () => {
    const v = freshVault("dh-pinned");
    const member = await mintToken({
      vault: v,
      scopes: `vault:${v}:read vault:${v}:write`,
      sub: "member-1",
      member: true,
      permissions: { skills_pin: "none" },
    });
    const asMember = (path: string, init: any) =>
      SELF.fetch(`${base(v)}${path}`, { ...init, headers: { Authorization: `Bearer ${member}`, ...(init.headers ?? {}) } });
    const mine = await createNote(v, { path: "notes/mine", content: "mine" });
    // The owner's file, on a skill the pin withholds from the member: refused as if missing.
    const skill = await createNote(v, { path: "skills/house", content: "rules", types: ["parachute/skill"] });
    const ownerFile = await upload(v, new Uint8Array([5, 5]), "o.png", "image/png");
    expect((await op(v, `/api/notes/${skill.id}/attachments`, json({ path: ownerFile, mimeType: "image/png" }))).status).toBe(201);
    const stolen = await asMember(`/api/notes/${mine.id}/attachments`, json({ path: ownerFile, mimeType: "image/png" }));
    expect(stolen.status, await stolen.clone().text()).toBe(404);
    // A path of the upload shape that isn't in R2: refused the same way.
    const ghost = `${new Date().toISOString().split("T")[0]}/${Date.now()}-${crypto.randomUUID()}.png`;
    expect((await asMember(`/api/notes/${mine.id}/attachments`, json({ path: ghost, mimeType: "image/png" }))).status).toBe(404);
    // Its own upload, just made: attached.
    const form = new FormData();
    form.set("file", new File([new Uint8Array([1])], "k.png", { type: "image/png" }));
    const up = await asMember("/api/storage/upload", { method: "POST", body: form });
    expect(up.status).toBe(201);
    const fresh = ((await up.json()) as { path: string }).path;
    const ok = await asMember(`/api/notes/${mine.id}/attachments`, json({ path: fresh, mimeType: "image/png" }));
    expect(ok.status, await ok.clone().text()).toBe(201);
  });

  it("a typed key attaches to its own records over REST, and an out-of-scope record is a 404 (the box's T-684 rule)", async () => {
    const v = freshVault("dh-typed");
    const put = await op(v, "/api/types/recipe", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ description: "r" }) });
    expect(put.status, await put.clone().text()).toBeLessThan(300);
    const grant = await op(v, "/api/grants/k1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grantee: "key:k1", types: { recipe: ["read", "create", "update", "delete"] }, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
    });
    expect(grant.status).toBe(201);
    const key = await mintToken({
      vault: v,
      scopes: `vault:${v}:read vault:${v}:write`,
      clientId: "parachute-app-key",
      key: { name: "k1", kind: "agent" },
      permissions: { app_key: "k1", grant: "k1" },
    });
    const mine = await createNote(v, { path: "food/soup", content: "soup", types: ["recipe"] });
    const file = await upload(v, new Uint8Array([1]), "s.png", "image/png");
    const r = await SELF.fetch(`${base(v)}/api/notes/${mine.id}/attachments`, {
      ...json({ path: file, mimeType: "image/png" }),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    });
    expect(r.status, await r.clone().text()).toBe(201);
    const other = await createNote(v, { path: "notes/secret", content: "secret" });
    const file2 = await upload(v, new Uint8Array([2]), "t.png", "image/png");
    const r2 = await SELF.fetch(`${base(v)}/api/notes/${other.id}/attachments`, {
      ...json({ path: file2, mimeType: "image/png" }),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    });
    expect(r2.status).toBe(404);
    // Its own upload, attached to its own record, it can read; a file only an out-of-scope record holds is a 404.
    const asKey = { Authorization: `Bearer ${key}` };
    const form = new FormData();
    form.set("file", new File([new Uint8Array([7, 7])], "own.png", { type: "image/png" }));
    const up = await SELF.fetch(`${base(v)}/api/storage/upload`, { method: "POST", body: form, headers: asKey });
    expect(up.status, await up.clone().text()).toBe(201);
    const own = ((await up.json()) as { path: string }).path;
    const att = await SELF.fetch(`${base(v)}/api/notes/${mine.id}/attachments`, {
      ...json({ path: own, mimeType: "image/png" }),
      headers: { ...asKey, "Content-Type": "application/json" },
    });
    expect(att.status).toBe(201);
    const got = await SELF.fetch(`${base(v)}/api/storage/${own}`, { headers: asKey });
    expect(got.status).toBe(200);
    expect([...new Uint8Array(await got.arrayBuffer())]).toEqual([7, 7]);
    const held = await op(v, `/api/notes/${other.id}/attachments`, { ...json({ path: file2, mimeType: "image/png" }), method: "POST" });
    expect(held.status).toBe(201);
    const secret = await SELF.fetch(`${base(v)}/api/storage/${file2}`, { headers: asKey });
    expect(secret.status).toBe(404);
    // Its card is the vault's, not the owner's plan: no settings, no voice minutes left.
    const card = (await (await SELF.fetch(`${base(v)}/api/vault`, { headers: asKey })).json()) as any;
    expect(card.name).toBe(v);
    expect(card.config).toBeUndefined();
    expect(card.transcription?.minutes_remaining).toBeUndefined();
  });

  it("a refused transcribe:true under audio_retention never lets the audio go, once the row says so", async () => {
    const v = freshVault("dh-never");
    await createNote(v, { content: "wake" });
    await op(v, "/api/vault", { ...json({ config: { audio_retention: "never" } }), method: "PATCH" });
    await runInDurableObject<DurableObject, void>(stub(v) as never, async (inst: any) => inst.__setTestProvider(new WorkersAiProvider(undefined)));
    const note = await createNote(v, { content: "# memo\n\n_Transcript pending._\n" });
    const path = await upload(v, new Uint8Array([1, 2, 3, 4]));
    expect(await env.ATTACHMENTS.head(r2Key(v, path))).not.toBeNull();
    const r = await op(v, `/api/notes/${note.id}/attachments`, json({ path, mimeType: "audio/webm", transcribe: true }));
    expect(r.status).toBe(201);
    const att = (await r.json()) as any;
    expect(att.metadata).toMatchObject({ transcribe_status: "failed", transcribe_error_code: "missing_provider" });
    // The retention ran before the answer: the file is gone and the row says so; the marker says unavailable.
    expect(await env.ATTACHMENTS.head(r2Key(v, path))).toBeNull();
    const rows = (await (await op(v, `/api/notes/${note.id}/attachments`)).json()) as any[];
    expect(rows[0].metadata.file_released).toBe(true);
    const body = ((await (await op(v, `/api/notes/${note.id}`)).json()) as any).content as string;
    expect(body).toContain("_Transcription unavailable._");
    // A skill record takes no marker, but `never` still keeps no audio it can't transcribe.
    const skill = await createNote(v, { path: "skills/how", content: "Be brief.", types: ["parachute/skill"] });
    const p2 = await upload(v, new Uint8Array([5, 6]));
    const r2 = await op(v, `/api/notes/${skill.id}/attachments`, json({ path: p2, mimeType: "audio/webm", transcribe: true }));
    expect(r2.status, await r2.clone().text()).toBe(201);
    expect(await env.ATTACHMENTS.head(r2Key(v, p2))).toBeNull();
  });

  it("auto_transcribe on stays quiet when engine is unavailable (saves audio without error)", async () => {
    const v = freshVault("dh-auto");
    await createNote(v, { content: "wake" });
    await op(v, "/api/vault", { ...json({ config: { auto_transcribe: { enabled: true } } }), method: "PATCH" });
    await runInDurableObject<DurableObject, void>(stub(v) as never, async (inst: any) => inst.__setTestProvider(new WorkersAiProvider(undefined)));
    const note = await createNote(v, { content: "# memo" });
    const path = await upload(v, new Uint8Array([1, 2]));
    const r = await op(v, `/api/notes/${note.id}/attachments`, json({ path, mimeType: "audio/webm" }));
    expect(r.status).toBe(201);
    expect(((await r.json()) as any).metadata?.transcribe_status).toBeUndefined();
    expect(await env.ATTACHMENTS.head(r2Key(v, path))).not.toBeNull();
  });
});

describe("the attach decision (decideCloudTranscription)", () => {
  const ready = { ok: true };
  const down = { ok: false, reason: "no engine bound" };
  it("follows §2.1 decision ladder: explicit false skips, explicit true checks engine, omitted consults auto_transcribe + audio MIME + engine & plan", () => {
    // Explicit transcribe: false → NEVER transcribe, even when auto_transcribe + engine + plan are all ready.
    expect(decideCloudTranscription({ mimeType: "audio/webm", transcribe: false }, ready, { enabled: true, planReady: true })).toEqual({ action: "skip" });
    // Explicit transcribe: true → enqueue legacy when ready, else fail missing_provider.
    expect(decideCloudTranscription({ mimeType: "audio/webm", transcribe: true }, ready, { enabled: false, planReady: false })).toEqual({ action: "enqueue", origin: "legacy" });
    expect(decideCloudTranscription({ mimeType: "image/png", transcribe: true }, down)).toMatchObject({ action: "fail", origin: "legacy", code: "missing_provider", reason: "no engine bound" });
    expect(decideCloudTranscription({ mimeType: "audio/webm", transcribe: true }, undefined)).toMatchObject({ action: "fail" });
    // Omitted transcribe → auto_transcribe off (default) skips quietly.
    expect(decideCloudTranscription({ mimeType: "audio/webm" }, ready)).toEqual({ action: "skip" });
    expect(decideCloudTranscription({ mimeType: "audio/webm" }, ready, { enabled: false, planReady: true })).toEqual({ action: "skip" });
    // Omitted transcribe → auto_transcribe on + audio MIME + engine & plan ready → enqueue auto!
    expect(decideCloudTranscription({ mimeType: "audio/webm" }, ready, { enabled: true, planReady: true })).toEqual({ action: "enqueue", origin: "auto" });
    expect(decideCloudTranscription({ mimeType: "AUDIO/MPEG" }, ready, { enabled: true, planReady: true })).toEqual({ action: "enqueue", origin: "auto" });
    // Omitted transcribe → non-audio, engine down, or plan not ready → skip quietly (no error).
    expect(decideCloudTranscription({ mimeType: "image/png" }, ready, { enabled: true, planReady: true })).toEqual({ action: "skip" });
    expect(decideCloudTranscription({ mimeType: "audio/webm" }, down, { enabled: true, planReady: true })).toEqual({ action: "skip" });
    expect(decideCloudTranscription({ mimeType: "audio/webm" }, ready, { enabled: true, planReady: false })).toEqual({ action: "skip" });
  });

  it("paths: one spelling, nothing above the top; fresh means the upload shape within the hour", () => {
    expect(canonicalAttachmentPath("a/./b/../c.png")).toBe("a/c.png");
    expect(canonicalAttachmentPath("/a//b.png")).toBe("a/b.png");
    expect(canonicalAttachmentPath("../a.png")).toBeNull();
    expect(canonicalAttachmentPath("a/../..")).toBeNull();
    expect(canonicalAttachmentPath("")).toBeNull();
    const now = Date.now();
    const p = (at: number) => `2026-12-11/${at}-${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}.png`;
    expect(isFreshUploadPath(p(now - 60_000), now)).toBe(true);
    expect(isFreshUploadPath(p(now - 2 * 3_600_000), now)).toBe(false);
    expect(isFreshUploadPath("notes/photo.png", now)).toBe(false);
  });
});

describe("the engine's JSON body cap holds while the body streams in (core K-2), on this door", () => {
  it("a 90 MB JSON body with no declared length is refused 413 without the whole body being read", async () => {
    const v = freshVault("dh-cap");
    await createNote(v, { content: "wake" });
    const chunk = new TextEncoder().encode(" ".repeat(1024 * 1024));
    const total = 90;
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"content":"'));
      },
      pull(c) {
        if (pulled >= total) return c.close();
        pulled++;
        c.enqueue(chunk);
      },
    });
    const r = await op(v, "/api/notes", { method: "POST", headers: { "Content-Type": "application/json" }, body, duplex: "half" });
    expect(r.status).toBe(413);
    const out = (await r.json()) as any;
    expect(out.error_type ?? out.code ?? out.error).toBeTruthy();
    // The reader stopped near the cap: far fewer than the 90 chunks were ever pulled.
    expect(pulled * chunk.byteLength).toBeLessThan(MAX_JSON_BODY_BYTES * 3);
    // And the vault still answers the next request.
    expect((await op(v, "/api/vault")).status).toBe(200);
  });

});
