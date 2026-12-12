// T-700 B1 + F7, moved to the engine's format at C-2. Every export (the download, a `?since=` pull and the nightly
// snapshot) is the engine's default format (`EXPORT_FORMAT_VERSION`, 4 at this pin), so a list inside a list comes
// back exact: format 1 wrote `[["d","x"],["t","y"]]` as `["d,x","t,y"]`, which broke every signed applet approval on
// restore. A format 1 snapshot still restores and says so. An export the vault can't read (a format newer than the
// engine's READABLE_FORMATS) is refused with a reason and a hint a person can act on. (The file keeps its B1 name.)
// Made-up data.
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { EXPORT_FORMAT_VERSION, READABLE_FORMATS } from "@openparachute/core/src/portable-md.js";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { toTar } from "../src/export.ts";
import { parseTarBinary } from "../src/restore.ts";
import type { SnapshotEntry } from "../src/snapshots.ts";
import { base, createNote, freshVault, mintToken, op } from "./helpers.ts";

// A signed applet approval keeps its event tags as a list of lists; `matrix` is a person's own nested list field.
const NESTED = {
  tags: [
    ["d", "parachute-approval:01JAPPLETAPPROVAL0000000000"],
    ["t", "parachute-approval"],
  ],
  matrix: [
    ["a", "b"],
    ["c", "d"],
  ],
};

async function adminFor(vault: string): Promise<string> {
  return mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID });
}

async function seed(v: string): Promise<string> {
  const n = await createNote(v, { content: "approval", path: "Applets/approval", metadata: NESTED });
  return n.id as string;
}

async function metadataOf(v: string, id: string): Promise<Record<string, unknown>> {
  const r = await op(v, `/api/notes/${id}`);
  expect(r.status).toBe(200);
  return ((await r.json()) as { metadata: Record<string, unknown> }).metadata;
}

function vaultYaml(tar: Uint8Array): string {
  const meta = parseTarBinary(tar).find((f) => f.name === ".parachute/vault.yaml");
  expect(meta).toBeTruthy();
  return new TextDecoder().decode(meta!.bytes);
}

async function takeSnapshot(v: string): Promise<SnapshotEntry> {
  const res = await op(v, "/api/internal/snapshot", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ retention: { daily: 14, weekly: 8, monthly: 12 } }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { entry: SnapshotEntry }).entry;
}

async function restoreInto(target: string, source: string, key: string): Promise<Response> {
  return SELF.fetch(`${base(target)}/api/internal/restore`, {
    method: "POST",
    headers: { authorization: `Bearer ${await adminFor(target)}`, "content-type": "application/json" },
    body: JSON.stringify({ source_vault: source, snapshot_key: key }),
  });
}

async function importInto(target: string, tar: Uint8Array): Promise<Response> {
  return SELF.fetch(`${base(target)}/api/internal/import`, {
    method: "POST",
    headers: { authorization: `Bearer ${await adminFor(target)}`, "content-type": "application/x-tar" },
    body: tar,
  });
}

describe("a list inside a list survives export and snapshot, at the engine's format (T-700 B1, C-2)", () => {
  it("the download is the engine's format (4) and imports back exact", async () => {
    const src = freshVault("f2d");
    const id = await seed(src);
    const r = await op(src, "/api/export");
    expect(r.status).toBe(200);
    const tar = new Uint8Array(await r.arrayBuffer());

    const dst = freshVault("f2di");
    expect((await op(dst, "")).status).toBe(200);
    const imp = await importInto(dst, tar);
    expect(imp.status, await imp.clone().text()).toBe(200);
    expect(await metadataOf(dst, id)).toEqual(NESTED);
    expect(EXPORT_FORMAT_VERSION).toBe(4);
    expect(vaultYaml(tar)).toMatch(/^export_format_version: 4$/m);
  });

  it("the nightly snapshot is the engine's format (4) and restores exact, and says so", async () => {
    const src = freshVault("f2s");
    const id = await seed(src);
    const snap = await takeSnapshot(src);
    const dst = freshVault("f2sr");
    const res = await restoreInto(dst, src, snap.key);
    expect(res.status).toBe(200);
    expect(await metadataOf(dst, id)).toEqual(NESTED);
    expect(((await res.json()) as { export_format_version: number }).export_format_version).toBe(4);
    const stored = await env.ATTACHMENTS.get(snap.key);
    expect(vaultYaml(new Uint8Array(await stored!.arrayBuffer()))).toMatch(/^export_format_version: 4$/m);
  });

  it("a snapshot taken before the fix (format 1) still restores, and the reply says it is format 1", async () => {
    const src = freshVault("f1s");
    const snap = await takeSnapshot(src);
    const enc = new TextEncoder();
    // What format 1 wrote for NESTED: each inner list joined into one string.
    const OLD = `---\nid: 01M66HE43WKN0Z7EZ0766D7S6P\npath: Applets/approval\nmetadata:\n  matrix:\n    - a,b\n    - c,d\n  tags:\n    - d,parachute-approval:01JAPPLETAPPROVAL0000000000\n    - t,parachute-approval\ncreated_at: 2026-11-27T13:54:21.437Z\nupdated_at: 2026-11-27T13:54:21.437Z\n---\napproval\n`;
    await env.ATTACHMENTS.put(
      snap.key,
      toTar([
        { name: ".parachute/vault.yaml", bytes: enc.encode("export_format_version: 1\nexported_at: 2026-11-28T04:00:00.000Z\nname: f1s\n") },
        { name: "Applets/approval.md", bytes: enc.encode(OLD) },
      ]),
    );
    const dst = freshVault("f1sr");
    const res = await restoreInto(dst, src, snap.key);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { export_format_version: number }).export_format_version).toBe(1);
  });
});

describe("GET /api/export?since= (T-700 B1, C-2)", () => {
  it("answers 200 with a piece of the vault in the engine's format (4), never a 500", async () => {
    const v = freshVault("f2since");
    await seed(v);
    for (const since of ["2000-01-01T00:00:00Z", "2999-01-01T00:00:00Z"]) {
      const r = await op(v, `/api/export?since=${since}`);
      expect(r.status, `since=${since}`).toBe(200);
      const tar = new Uint8Array(await r.arrayBuffer());
      expect(vaultYaml(tar)).toMatch(/^export_format_version: 4$/m);
      const notes = parseTarBinary(tar).filter((f) => f.name.endsWith(".md"));
      expect(notes.length).toBe(since.startsWith("2000") ? 1 : 0);
    }
  });

  it("a since pull keeps a list inside a list exact: it imports back as it was", async () => {
    const src = freshVault("f4since");
    const id = await seed(src);
    const r = await op(src, "/api/export?since=2000-01-01T00:00:00Z");
    expect(r.status).toBe(200);
    const tar = new Uint8Array(await r.arrayBuffer());
    const dst = freshVault("f4sincei");
    expect((await op(dst, "")).status).toBe(200);
    const imp = await importInto(dst, tar);
    expect(imp.status, await imp.clone().text()).toBe(200);
    expect(await metadataOf(dst, id)).toEqual(NESTED);
  });
});

describe("an export this vault can't read is refused in words a person can act on (T-700 F7)", () => {
  it("a format 5 export (newer than the engine reads): 400 import_unreadable with reason, message and hint", async () => {
    expect(READABLE_FORMATS).toEqual([1, 2, 3, 4]);
    const dst = freshVault("f5i");
    expect((await op(dst, "")).status).toBe(200);
    const enc = new TextEncoder();
    const tar = toTar([
      { name: ".parachute/vault.yaml", bytes: enc.encode("export_format_version: 5\nexported_at: 2026-12-01T00:00:00.000Z\nname: box\n") },
      { name: "Notes/a.md", bytes: enc.encode("---\nparachute:\n  id: 01M66HE43WKN0Z7EZ0766D7S6Q\n---\nhi\n") },
    ]);
    const res = await importInto(dst, tar);
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, string>;
    expect(body.error_type).toBe("import_unreadable");
    expect(body.reason).toBe("unsupported_format");
    expect(body.message).toContain("format 5");
    expect(body.message).toContain("newer");
    expect(body.message).toContain("formats 1, 2, 3 and 4");
    expect(body.hint).toContain("--format 4");
    // Nothing landed.
    const list = await op(dst, "/api/notes");
    expect(((await list.json()) as unknown[]).length).toBe(0);
  });

  it("a format it can't read that isn't newer (a quoted \"2\") is not called newer", async () => {
    const dst = freshVault("f3q");
    const enc = new TextEncoder();
    const res = await importInto(dst, toTar([{ name: ".parachute/vault.yaml", bytes: enc.encode("export_format_version: '2'\nname: box\n") }]));
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, string>;
    expect(body.reason).toBe("unsupported_format");
    expect(body.message).not.toContain("newer");
    expect(body.message).toContain("doesn't know");
  });

  it("a tar with no vault.yaml: reason not_an_export", async () => {
    const dst = freshVault("f3n");
    const res = await importInto(dst, toTar([{ name: "a.md", bytes: new TextEncoder().encode("hi\n") }]));
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, string>;
    expect(body.error_type).toBe("import_unreadable");
    expect(body.reason).toBe("not_an_export");
    expect(body.hint).toBeTruthy();
  });
});
