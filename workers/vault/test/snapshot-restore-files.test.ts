/**
 * Snapshots and attachment files (T-700 F2, PR 1B), under workerd with a real R2 binding.
 *
 * A snapshot names its files (`.parachute/attachments.ndjson` in the tar, `snapshots/<ts>.files.json` beside it). A
 * deleted attachment's file is released, not deleted: the meter drops at once, the key waits in
 * `pending_file_release`, and a restore of an earlier snapshot still brings the file back. The sweep after a prune
 * deletes what no snapshot names. Three exits skip the wait: discard after transcription, erase, and the retention
 * ceiling. A snapshot taken before this (no listing, no sidecar) still restores.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { toTar } from "../src/export.ts";
import { ATTACHMENTS_NDJSON, filesSidecarKey, isSafeAttachmentPath, parseAttachmentListing } from "../src/file-release.ts";
import { parseTarBinary } from "../src/restore.ts";
import { r2Key } from "../src/rest/storage-constants.ts";
import type { SnapshotEntry } from "../src/snapshots.ts";
import { base, createNote, freshVault, mintToken, op } from "./helpers.ts";

const PAID = { daily: 14, weekly: 8, monthly: 12 };
/** Keeps only the newest snapshot: the next snapshot prunes every earlier one. */
const NEWEST_ONLY = { daily: 1, weekly: 0, monthly: 0 };

const stub = (v: string) => env.VAULT.get(env.VAULT.idFromName(v));

async function snapshot(v: string, retention = PAID): Promise<{ entry: SnapshotEntry; pruned: string[]; files_swept: number }> {
  const res = await op(v, "/api/internal/snapshot", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ retention }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { skipped: boolean; entry: SnapshotEntry; pruned: string[]; files_swept: number };
  expect(body.skipped).toBe(false);
  return body;
}

type Files = { copied: number; released: number; missing: number; missing_paths?: string[] };

async function restore(target: string, source: string, key: string): Promise<{ status: number; files: Files }> {
  const token = await mintToken({ vault: target, scopes: `vault:${target}:admin`, vaultScope: [target], clientId: FIRST_PARTY_CLIENT_ID });
  const res = await SELF.fetch(`${base(target)}/api/internal/restore`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ source_vault: source, snapshot_key: key }),
  });
  const body = (await res.json()) as { files: Files };
  return { status: res.status, files: body.files };
}

/** A note with one uploaded attachment; returns the ids and the file's vault-relative path. */
async function noteWithFile(v: string, bytes: Uint8Array, name = "photo.png"): Promise<{ noteId: string; attId: string; path: string }> {
  const note = await createNote(v, { content: `note for ${name}`, path: `files/${name}` });
  const form = new FormData();
  form.set("file", new File([bytes], name, { type: "image/png" }));
  const up = await op(v, "/api/storage/upload", { method: "POST", body: form });
  expect(up.status).toBe(201);
  const { path } = (await up.json()) as { path: string };
  const att = await op(v, `/api/notes/${note.id}/attachments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, mimeType: "image/png" }),
  });
  expect(att.status).toBe(201);
  const { id } = (await att.json()) as { id: string };
  return { noteId: note.id, attId: id, path };
}

const meter = (v: string): Promise<number> => (stub(v) as any).debugR2MeterBytes(v);

type Pending = Array<{ key: string; bytes: number }>;

async function pending(v: string): Promise<Pending> {
  return runInDurableObject<DurableObject, Pending>(stub(v) as never, async (inst: any) => {
    const exists = inst.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'pending_file_release'").toArray().length > 0;
    if (!exists) return [];
    return inst.ctx.storage.sql.exec("SELECT key, bytes FROM pending_file_release ORDER BY released_at, key").toArray();
  });
}

async function inR2(key: string): Promise<boolean> {
  return (await env.ATTACHMENTS.head(key)) !== null;
}

async function tarEntries(key: string): Promise<Map<string, Uint8Array>> {
  const obj = await env.ATTACHMENTS.get(key);
  expect(obj).not.toBeNull();
  return new Map(parseTarBinary(new Uint8Array(await obj!.arrayBuffer())).map((e) => [e.name, e.bytes] as const));
}

async function fileBytes(v: string, path: string): Promise<number[] | null> {
  const res = await op(v, `/api/storage/${path}`);
  if (res.status !== 200) return null;
  return [...new Uint8Array(await res.arrayBuffer())];
}

const FOUR = new Uint8Array([1, 2, 3, 4]);

describe("a snapshot names its files", () => {
  it("writes .parachute/attachments.ndjson in the tar and a .files.json sidecar beside it", async () => {
    const v = freshVault("sf");
    const { noteId, attId, path } = await noteWithFile(v, FOUR);
    const { entry } = await snapshot(v);

    const entries = await tarEntries(entry.key);
    const listing = parseAttachmentListing(new TextDecoder().decode(entries.get(ATTACHMENTS_NDJSON)));
    expect(listing).toEqual([
      { id: attId, note_id: noteId, note_path: "files/photo.png", path, mime_type: "image/png", size_bytes: 4, released: false },
    ]);

    const sidecar = await env.ATTACHMENTS.get(filesSidecarKey(entry.key));
    expect(sidecar).not.toBeNull();
    expect(await sidecar!.json()).toEqual({ version: 1, snapshot: entry.key, keys: [r2Key(v, path)] });
    // Snapshots stay off the meter.
    expect(await meter(v)).toBe(4);
  });
});

describe("a deleted file waits for the snapshots that name it", () => {
  it("attachment delete: meter drops now, the file stays pending, and a restore of the earlier snapshot brings it back", async () => {
    const v = freshVault("sd");
    const { noteId, attId, path } = await noteWithFile(v, FOUR);
    const { entry } = await snapshot(v);

    expect((await op(v, `/api/notes/${noteId}/attachments/${attId}`, { method: "DELETE" })).status).toBe(204);
    expect(await meter(v)).toBe(0);
    expect(await inR2(r2Key(v, path))).toBe(true);
    expect(await pending(v)).toEqual([{ key: r2Key(v, path), bytes: 4 }]);
    expect(await fileBytes(v, path)).toBeNull(); // no row serves it any more

    const t = freshVault("sdt");
    const r = await restore(t, v, entry.key);
    expect(r.status).toBe(200);
    expect(r.files).toEqual({ copied: 1, released: 0, missing: 0 });
    expect(await fileBytes(t, path)).toEqual([1, 2, 3, 4]);
    expect(await meter(t)).toBe(4);
    // The copy is the target's own: in its prefix, and the source's pending file is untouched.
    expect(await inR2(r2Key(t, path))).toBe(true);
    expect(await pending(v)).toEqual([{ key: r2Key(v, path), bytes: 4 }]);
  });

  it("note delete releases the note's files (they used to leak) through the same path; MCP too", async () => {
    const v = freshVault("sn");
    const a = await noteWithFile(v, FOUR, "a.png");
    const b = await noteWithFile(v, new Uint8Array([9, 9]), "b.png");
    const { entry } = await snapshot(v);
    expect(await meter(v)).toBe(6);

    expect((await op(v, `/api/notes/${a.noteId}`, { method: "DELETE" })).status).toBe(200);
    expect(await meter(v)).toBe(2);
    // MCP delete-note goes through the same store seam.
    const mcp = await op(v, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delete-note", arguments: { id: b.noteId } } }),
    });
    expect(mcp.status).toBe(200);
    expect(await meter(v)).toBe(0);
    expect((await pending(v)).map((p) => p.key).sort()).toEqual([r2Key(v, a.path), r2Key(v, b.path)].sort());

    const t = freshVault("snt");
    const r = await restore(t, v, entry.key);
    expect(r.files).toEqual({ copied: 2, released: 0, missing: 0 });
    expect(await fileBytes(t, a.path)).toEqual([1, 2, 3, 4]);
    expect(await fileBytes(t, b.path)).toEqual([9, 9]);
    expect(await meter(t)).toBe(6);
  });

  it("the sweep keeps a file while a snapshot names it, and deletes it (and the sidecar) once that snapshot is pruned", async () => {
    const v = freshVault("sw");
    const { noteId, attId, path } = await noteWithFile(v, FOUR);
    const first = await snapshot(v);
    await op(v, `/api/notes/${noteId}/attachments/${attId}`, { method: "DELETE" });

    // A second snapshot keeps the first: its sweep must leave the file.
    const second = await snapshot(v);
    expect(second.files_swept).toBe(0);
    expect(await inR2(r2Key(v, path))).toBe(true);
    expect(await pending(v)).toHaveLength(1);
    // The second snapshot doesn't name the deleted file.
    expect(await (await env.ATTACHMENTS.get(filesSidecarKey(second.entry.key)))!.json()).toMatchObject({ keys: [] });

    // Keeping only the newest prunes both earlier tars with their sidecars; nothing names the file now.
    const third = await snapshot(v, NEWEST_ONLY);
    expect(third.pruned.sort()).toEqual([first.entry.key, second.entry.key].sort());
    expect(await inR2(filesSidecarKey(first.entry.key))).toBe(false);
    expect(await inR2(filesSidecarKey(second.entry.key))).toBe(false);
    expect(await inR2(filesSidecarKey(third.entry.key))).toBe(true);
    expect(third.files_swept).toBe(1);
    expect(await inR2(r2Key(v, path))).toBe(false);
    expect(await pending(v)).toEqual([]);
  });
});

describe("a released file linked again", () => {
  it("is live again: it reads, leaves the pending table, and is back on the meter", async () => {
    const v = freshVault("sl");
    const { noteId, attId, path } = await noteWithFile(v, FOUR);
    await snapshot(v);
    await op(v, `/api/notes/${noteId}/attachments/${attId}`, { method: "DELETE" });
    expect(await fileBytes(v, path)).toBeNull();
    expect(await meter(v)).toBe(0);

    // Linked to another note (a move, or an undo).
    const other = await createNote(v, { content: "the file moves here" });
    const link = await op(v, `/api/notes/${other.id}/attachments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, mimeType: "image/png" }),
    });
    expect(link.status).toBe(201);
    expect(await fileBytes(v, path)).toEqual([1, 2, 3, 4]);
    expect(await pending(v)).toEqual([]);
    expect(await meter(v)).toBe(4);
  });
});

describe("the three exits", () => {
  it("discard after transcription: the file goes now, the row says released, and a restore counts it released", async () => {
    const v = freshVault("sx");
    const { noteId, attId, path } = await noteWithFile(v, FOUR, "memo.webm");
    await runInDurableObject<DurableObject, void>(stub(v) as never, async (inst: any) => {
      await inst.discardFile(v, await inst.store.getAttachment(attId));
    });
    expect(await inR2(r2Key(v, path))).toBe(false);
    expect(await meter(v)).toBe(0);
    expect(await pending(v)).toEqual([]);
    const atts = (await (await op(v, `/api/notes/${noteId}/attachments`)).json()) as Array<{ metadata: Record<string, unknown> }>;
    expect(atts[0]!.metadata.file_released).toBe(true);

    const { entry } = await snapshot(v);
    const listing = parseAttachmentListing(new TextDecoder().decode((await tarEntries(entry.key)).get(ATTACHMENTS_NDJSON)));
    expect(listing[0]).toMatchObject({ path, released: true, size_bytes: null });
    expect(await (await env.ATTACHMENTS.get(filesSidecarKey(entry.key)))!.json()).toMatchObject({ keys: [] });

    // Deleting the note afterwards releases nothing more (the row held no file).
    await op(v, `/api/notes/${noteId}`, { method: "DELETE" });
    expect(await pending(v)).toEqual([]);

    const t = freshVault("sxt");
    const r = await restore(t, v, entry.key);
    expect(r.files).toEqual({ copied: 0, released: 1, missing: 0 });
  });

  it("erase: the note's files go now, snapshot or not", async () => {
    const v = freshVault("se");
    const { noteId, path } = await noteWithFile(v, FOUR);
    const { entry } = await snapshot(v);
    const r = await op(v, `/api/notes/${noteId}?erase_history=true`, { method: "DELETE" });
    expect(r.status).toBe(200);
    expect(await inR2(r2Key(v, path))).toBe(false);
    expect(await meter(v)).toBe(0);
    expect(await pending(v)).toEqual([]);

    // A restore of the earlier snapshot says the file is gone.
    const t = freshVault("set");
    const res = await restore(t, v, entry.key);
    expect(res.files).toEqual({ copied: 0, released: 0, missing: 1, missing_paths: [path] });
  });

  it("erase inside an enclosing transaction (a skill record, if_skills_rev): its files go now too", async () => {
    const v = freshVault("sk");
    const { noteId, path } = await noteWithFile(v, FOUR);
    const other = await noteWithFile(v, new Uint8Array([8]), "other.png");
    await snapshot(v);
    // The engine runs this erase inside withSkillsPrecondition's transaction: the file leaves when that commits.
    const { rev } = (await (await op(v, "/api/skills")).json()) as { rev: string };
    const r = await op(v, `/api/notes/${noteId}?erase_history=true&if_skills_rev=${encodeURIComponent(rev)}`, { method: "DELETE" });
    expect(r.status, await r.clone().text()).toBe(200);
    expect(await inR2(r2Key(v, path))).toBe(false);
    expect(await pending(v)).toEqual([]);
    // A plain delete in the same kind of transaction still waits for the snapshots, as its own.
    const { rev: rev2 } = (await (await op(v, "/api/skills")).json()) as { rev: string };
    const d = await op(v, `/api/notes/${other.noteId}?if_skills_rev=${encodeURIComponent(rev2)}`, { method: "DELETE" });
    expect(d.status).toBe(200);
    expect(await inR2(r2Key(v, other.path))).toBe(true);
    expect(await pending(v)).toHaveLength(1);
    // ...and erasing it later still finds it by its note.
    const e = await op(v, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delete-note", arguments: { id: other.noteId, erase_history: true } } }),
    });
    expect(e.status).toBe(200);
    expect(await inR2(r2Key(v, other.path))).toBe(false);
    expect(await pending(v)).toEqual([]);
  });

  it("erase of a note already deleted: its files, pending for snapshots, go now", async () => {
    const v = freshVault("sa");
    const { noteId, path } = await noteWithFile(v, FOUR);
    const other = await noteWithFile(v, new Uint8Array([8]), "other.png");
    await snapshot(v);
    await op(v, `/api/notes/${noteId}`, { method: "DELETE" });
    await op(v, `/api/notes/${other.noteId}/attachments/${other.attId}`, { method: "DELETE" });
    expect(await pending(v)).toHaveLength(2);
    // The note is gone already; erasing it (MCP delete-note takes a deleted note's id) takes its history and its
    // pending file. Another note's stays.
    const r = await op(v, "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "delete-note", arguments: { id: noteId, erase_history: true } },
      }),
    });
    expect(r.status).toBe(200);
    expect(JSON.stringify(await r.json())).toContain("versions_deleted");
    expect(await inR2(r2Key(v, path))).toBe(false);
    expect((await pending(v)).map((p) => p.key)).toEqual([r2Key(v, other.path)]);
    expect(await meter(v)).toBe(0);
  });

  it("discard of a file already pending (its note deleted while it transcribed) drops the meter once", async () => {
    const v = freshVault("sp");
    const keep = await noteWithFile(v, new Uint8Array([6, 6, 6]), "keep.png");
    const { noteId, attId, path } = await noteWithFile(v, FOUR, "memo.webm");
    expect(await meter(v)).toBe(7);
    let att: unknown;
    await runInDurableObject<DurableObject, void>(stub(v) as never, async (inst: any) => {
      att = await inst.store.getAttachment(attId);
    });
    await op(v, `/api/notes/${noteId}`, { method: "DELETE" });
    expect(await meter(v)).toBe(3);
    await runInDurableObject<DurableObject, void>(stub(v) as never, async (inst: any) => {
      await inst.discardFile(v, att);
    });
    expect(await meter(v)).toBe(3);
    expect(await inR2(r2Key(v, path))).toBe(false);
    expect(await pending(v)).toEqual([]);
    expect(await fileBytes(v, keep.path)).toEqual([6, 6, 6]);
  });

  it("retention ceiling: pending bytes stay at or under 1× the attachment cap; the oldest go first", async () => {
    const v = freshVault("sc");
    await createNote(v, { content: "make the vault" });
    const caps = await op(v, "/api/internal/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ caps: { notes_bytes: 10_000_000, attachment_bytes: 10 } }),
    });
    expect(caps.status).toBe(200);
    const a = await noteWithFile(v, FOUR, "a.png");
    const b = await noteWithFile(v, FOUR, "b.png");
    await snapshot(v);
    const wait = () => new Promise((r) => setTimeout(r, 5));
    await op(v, `/api/notes/${a.noteId}/attachments/${a.attId}`, { method: "DELETE" });
    await wait();
    await op(v, `/api/notes/${b.noteId}/attachments/${b.attId}`, { method: "DELETE" });
    expect((await pending(v)).map((p) => p.key)).toEqual([r2Key(v, a.path), r2Key(v, b.path)]);
    expect(await meter(v)).toBe(0);

    // A third file fits under the cap now; releasing it would hold 12 bytes > 10, so the oldest (a) goes.
    await wait();
    const c = await noteWithFile(v, FOUR, "c.png");
    await op(v, `/api/notes/${c.noteId}/attachments/${c.attId}`, { method: "DELETE" });
    expect((await pending(v)).map((p) => p.key)).toEqual([r2Key(v, b.path), r2Key(v, c.path)]);
    expect(await inR2(r2Key(v, a.path))).toBe(false);
    expect(await inR2(r2Key(v, b.path))).toBe(true);
    expect(await inR2(r2Key(v, c.path))).toBe(true);
  });
});

describe("older snapshots and restore scope", () => {
  it("a snapshot taken before this (no listing, no sidecar) restores, files and all, and its sweep names nothing", async () => {
    const v = freshVault("so");
    const { noteId, attId, path } = await noteWithFile(v, FOUR);
    const { entry } = await snapshot(v);
    // Make it an old snapshot: the tar without the listing, and no sidecar.
    const old = parseTarBinary(new Uint8Array(await (await env.ATTACHMENTS.get(entry.key))!.arrayBuffer()))
      .filter((e) => e.name !== ATTACHMENTS_NDJSON)
      .map((e) => ({ name: e.name, bytes: e.bytes }));
    await env.ATTACHMENTS.put(entry.key, toTar(old));
    await env.ATTACHMENTS.delete(filesSidecarKey(entry.key));

    const t = freshVault("sot");
    const r = await restore(t, v, entry.key);
    expect(r.status).toBe(200);
    expect(r.files).toEqual({ copied: 1, released: 0, missing: 0 });
    expect(await fileBytes(t, path)).toEqual([1, 2, 3, 4]);

    // A tar with no sidecar names nothing: a released file goes at the next sweep.
    await op(v, `/api/notes/${noteId}/attachments/${attId}`, { method: "DELETE" });
    const next = await snapshot(v);
    expect(next.files_swept).toBe(1);
    expect(await inR2(r2Key(v, path))).toBe(false);
  });

  it("a restore builds every source key from the source vault's own prefix; a path can't climb out", () => {
    expect(isSafeAttachmentPath("2026-12-11/photo.png")).toBe(true);
    for (const bad of ["", "/abs/x.png", "../vault-other/attachments/x.png", "2026/../../x", "a//b", "a\\b", "a/./b", "x\u0000y"]) {
      expect(isSafeAttachmentPath(bad)).toBe(false);
    }
  });

  it("a blow-away import keeps a file an earlier snapshot names, and sweeps one no snapshot names", async () => {
    const v = freshVault("si");
    const kept = await noteWithFile(v, FOUR, "kept.png");
    await snapshot(v);
    const loose = await noteWithFile(v, new Uint8Array([5, 5]), "loose.png");
    // An empty export (no attachments) replayed over the vault.
    const empty = freshVault("sie");
    await createNote(empty, { content: "only note" });
    const tar = new Uint8Array(await (await op(empty, "/api/export")).arrayBuffer());
    const res = await op(v, "/api/internal/import", { method: "POST", body: tar });
    expect(res.status).toBe(200);
    expect(await meter(v)).toBe(0);
    expect(await inR2(r2Key(v, kept.path))).toBe(true); // the snapshot names it
    expect(await inR2(r2Key(v, loose.path))).toBe(false); // nothing does
    expect((await pending(v)).map((p) => p.key)).toEqual([r2Key(v, kept.path)]);
  });
});
