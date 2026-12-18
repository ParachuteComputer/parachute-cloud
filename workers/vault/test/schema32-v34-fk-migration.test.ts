/**
 * Regression test for T-668 P0-1 (core #321): Schema 32 → 35 migration on real
 * Cloudflare Durable Object SQLite when a vault holds plain-tagged notes.
 *
 * DO SQLite keeps `PRAGMA foreign_keys = ON` locked on. Before core #321,
 * `migrateToV34` created `_note_tags_v34` referencing `tags(name)` and then
 * dropped `tags` while rows still referenced it, throwing
 * `FOREIGN KEY constraint failed` and leaving any Schema 32 vault with plain
 * tags bricked (500) on boot.
 *
 * Also pins post-migration idempotency, plain-tag + type preservation,
 * `type_in_tags` auto-filing (core #320), `applet_needs_admin` (core #317),
 * and `GET /api` HTTP API brief (core #303).
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { VaultDO } from "../src/vault-do.ts";
import { base, freshVault, mintToken } from "./helpers.ts";

type Fetcher = { fetch(req: Request): Promise<Response> };

function coldWake(inst: unknown, ctx: DurableObjectState): Fetcher {
  return new VaultDO(ctx, (inst as { env: never }).env) as unknown as Fetcher;
}

const authed = (vault: string, path: string, token: string, init: RequestInit = {}) =>
  new Request(`${base(vault)}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });

const stubFor = (vault: string) => env.VAULT.get(env.VAULT.idFromName(vault)) as unknown as DurableObjectStub;

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function seedSchema32WithPlainTags(ctx: DurableObjectState, vault: string) {
  const sql = ctx.storage.sql;
  const ts = "2026-12-09T11:00:00.000Z";
  const tsMs = Date.parse(ts);

  sql.exec(`
    CREATE TABLE notes (
      id TEXT PRIMARY KEY,
      content TEXT DEFAULT '',
      path TEXT,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT,
      extension TEXT NOT NULL DEFAULT 'md',
      created_by TEXT,
      created_via TEXT,
      last_updated_by TEXT,
      last_updated_via TEXT,
      updated_at_ms INTEGER,
      "meta_prep_minutes" INTEGER GENERATED ALWAYS AS (json_extract(metadata, '$."prep_minutes"')) VIRTUAL
    );
    CREATE INDEX idx_notes_meta_prep_minutes ON notes("meta_prep_minutes");
    CREATE TABLE tags (
      name TEXT PRIMARY KEY,
      description TEXT,
      fields TEXT,
      relationships TEXT,
      parent_names TEXT,
      created_at TEXT,
      updated_at TEXT,
      kind TEXT,
      created_by TEXT,
      created_via TEXT
    );
    CREATE TABLE note_tags (
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      tag_name TEXT NOT NULL REFERENCES tags(name),
      PRIMARY KEY (note_id, tag_name)
    );
    CREATE TABLE attachments (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE TABLE links (
      source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      relationship TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(source_id, target_id, relationship)
    );
    CREATE TABLE unresolved_wikilinks (
      source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      target_path TEXT NOT NULL COLLATE NOCASE,
      relationship TEXT NOT NULL DEFAULT 'wikilink',
      PRIMARY KEY (source_id, target_path, relationship)
    );
    CREATE TABLE ambiguous_wikilinks (
      source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      target_path TEXT NOT NULL COLLATE NOCASE,
      relationship TEXT NOT NULL DEFAULT 'wikilink',
      PRIMARY KEY (source_id, target_path, relationship)
    );
    CREATE TABLE note_blobs (
      hash TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      encoding TEXT,
      delta_of TEXT REFERENCES note_blobs(hash)
    );
    CREATE TABLE note_versions (
      note_id TEXT NOT NULL,
      version_ix INTEGER NOT NULL,
      content_hash TEXT REFERENCES note_blobs(hash),
      path TEXT,
      metadata TEXT,
      extension TEXT,
      superseded_at TEXT NOT NULL,
      actor TEXT,
      via TEXT,
      via_kind TEXT,
      op TEXT NOT NULL,
      content_len INTEGER NOT NULL,
      encoding TEXT,
      created_at TEXT,
      PRIMARY KEY (note_id, version_ix)
    );
    CREATE TABLE indexed_fields (
      field TEXT PRIMARY KEY,
      sqlite_type TEXT NOT NULL,
      declarer_tags TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE notes_field_text (
      note_id TEXT PRIMARY KEY,
      text TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE history_compact_state (
      note_id TEXT PRIMARY KEY, versions INTEGER NOT NULL, stored INTEGER NOT NULL,
      live INTEGER NOT NULL, refused INTEGER NOT NULL DEFAULT 0, refreshed_at INTEGER NOT NULL
    );
    CREATE TABLE key_names (via TEXT PRIMARY KEY, name TEXT, kind TEXT, seen_at TEXT NOT NULL);
    CREATE TABLE grants (
      id TEXT PRIMARY KEY,
      origin TEXT NOT NULL CHECK (origin IN ('door')),
      grantee TEXT NOT NULL,
      by_kind TEXT NOT NULL CHECK (by_kind IN ('signer')),
      types TEXT NOT NULL,
      deny TEXT NOT NULL DEFAULT '[]',
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE VIEW notes_fts_source AS
      SELECT n.rowid AS rid, COALESCE(n.path, '') AS path, n.content AS content, COALESCE(f.text, '') AS fields
      FROM notes n LEFT JOIN notes_field_text f ON f.note_id = n.id;
    CREATE VIRTUAL TABLE notes_fts USING fts5(
      path, content, fields,
      content='notes_fts_source', content_rowid='rid',
      tokenize='porter unicode61'
    );
    INSERT INTO schema_version (version, applied_at) VALUES (32, '${ts}');
  `);

  const tags: Array<[string, string | null, string | null, string | null, string | null]> = [
    ["recipe", "Cooking recipes", JSON.stringify({ prep_minutes: { type: "integer", indexed: true } }), null, "type"],
    ["journal", "Daily journal", null, null, "tag"],
    ["quick-note", null, null, null, "tag"],
    ["skill", "Vault skills", null, null, "type"],
    ["team-skill", "Team skills", null, JSON.stringify(["skill"]), "type"],
    ["applet", null, null, null, "tag"],
    ["parachute-bundle", null, null, null, "tag"],
  ];
  for (const [name, desc, fields, parents, kind] of tags) {
    sql.exec(
      "INSERT INTO tags (name, description, fields, parent_names, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      name,
      desc,
      fields,
      parents,
      kind,
      ts,
      ts,
    );
  }
  sql.exec("INSERT INTO indexed_fields (field, sqlite_type, declarer_tags) VALUES ('prep_minutes', 'INTEGER', '[\"recipe\"]')");

  const IDS = {
    journal: "01FK0000000000000000000001",
    recipe: "01FK0000000000000000000002",
    applet: "01FK0000000000000000000003",
    bundle: "01FK0000000000000000000004",
    skill: "01FK0000000000000000000005",
    subSkill: "01FK0000000000000000000006",
  };

  const insNote = (id: string, path: string, ext: string, content: string, meta: Record<string, unknown>) => {
    sql.exec(
      `INSERT INTO notes (id, path, extension, content, metadata, created_at, updated_at, updated_at_ms, created_by, created_via, last_updated_by, last_updated_via)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'owner-1', 'key:app', 'owner-1', 'key:app')`,
      id,
      path,
      ext,
      content,
      JSON.stringify(meta),
      ts,
      ts,
      tsMs,
    );
  };

  insNote(IDS.journal, "Journal/2026-12-09", "md", "Made [[Recipes/Pasta]] and [[Missing Dish]].", { mood: "happy" });
  insNote(IDS.recipe, "Recipes/Pasta", "md", "# Pasta\nBoil water.", { prep_minutes: 15 });
  insNote(IDS.applet, "Parachute/Applets/Budget", "tsx", "export default function Budget() { return null; }", {
    applet: { contract: 2, id: "budget", name: "Budget", glyph: "wallet" },
  });
  insNote(IDS.bundle, "Parachute/Bundles/main", "md", "Main setup.", { bundle: { contract: 1, id: "main", name: "Main" } });
  insNote(IDS.skill, "Skills/Cook", "md", "Check salt.", { description: "Cooking" });
  insNote(IDS.subSkill, "Skills/Team", "md", "Be clear.", { description: "Team" });

  const memberships: Array<[string, string]> = [
    [IDS.journal, "journal"],
    [IDS.journal, "quick-note"],
    [IDS.recipe, "recipe"],
    [IDS.recipe, "quick-note"],
    [IDS.applet, "applet"],
    [IDS.bundle, "parachute-bundle"],
    [IDS.skill, "skill"],
    [IDS.subSkill, "team-skill"],
  ];
  for (const [nid, tname] of memberships) {
    sql.exec("INSERT INTO note_tags (note_id, tag_name) VALUES (?, ?)", nid, tname);
  }

  sql.exec(
    "INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'wikilink', '{}', ?)",
    IDS.journal,
    IDS.recipe,
    ts,
  );
  sql.exec("INSERT INTO unresolved_wikilinks (source_id, target_path, relationship) VALUES (?, 'Missing Dish', 'wikilink')", IDS.journal);

  const v0 = "# Pasta v0";
  const h0 = await sha256Hex(v0);
  sql.exec("INSERT INTO note_blobs (hash, content, byte_size, encoding, delta_of) VALUES (?, ?, ?, NULL, NULL)", h0, v0, v0.length);
  sql.exec(
    `INSERT INTO note_versions (note_id, version_ix, content_hash, path, metadata, extension, superseded_at, actor, via, via_kind, op, content_len, encoding, created_at)
     VALUES (?, 0, ?, 'Recipes/Pasta', '{"prep_minutes":10}', 'md', ?, 'owner-1', 'key:app', 'person', 'update', ?, NULL, ?)`,
    IDS.recipe,
    h0,
    ts,
    v0.length,
    ts,
  );

  await ctx.storage.put("config", {
    name: vault,
    description: "Schema 32 kitchen vault",
    created_at: ts,
    closed: false,
    deleted: false,
    frozen: false,
  });
  await ctx.storage.put("welcome_seeded", true);

  return { IDS };
}

describe("Schema 32 → 35 migration on DO SQLite with plain tags + types (T-668 P0-1, core #321)", () => {
  it("migrates cleanly under locked PRAGMA foreign_keys = ON, preserves plain tags & types, and is idempotent", async () => {
    const v = freshVault("s32fk");
    const admin = await mintToken({
      vault: v,
      scopes: `vault:${v}:read vault:${v}:write vault:${v}:admin`,
      vaultScope: [v],
      sub: "owner-1",
      clientId: "parachute-web",
    });
    const write = await mintToken({
      vault: v,
      scopes: `vault:${v}:read vault:${v}:write`,
      vaultScope: [v],
      sub: "owner-1",
      clientId: "parachute-web",
    });

    await runInDurableObject(stubFor(v), async (inst, ctx) => {
      const { IDS } = await seedSchema32WithPlainTags(ctx, v);

      // 1. First cold wake: Schema 32 -> 35 with plain tags (`journal`, `quick-note`) MUST succeed (was 500 FK error).
      const cold1 = coldWake(inst, ctx);
      const infoRes = await cold1.fetch(authed(v, "/api/vault?include_stats=true", admin));
      expect(infoRes.status).toBe(200);
      const info = (await infoRes.json()) as { schema_version: number; description: string };
      expect(info.schema_version).toBe(35);
      expect(info.description).toBe("Schema 32 kitchen vault");

      const schemaMax = ctx.storage.sql.exec("SELECT MAX(version) AS v FROM schema_version").toArray()[0] as { v: number };
      expect(schemaMax.v).toBe(35);

      // Plain tags survived in slim `tags` and `note_tags` tables.
      const plainTags = ctx.storage.sql
        .exec("SELECT name FROM tags ORDER BY name")
        .toArray()
        .map((r) => String(r.name));
      expect(plainTags).toEqual(["journal", "quick-note"]);

      const journalTags = ctx.storage.sql
        .exec("SELECT tag_name FROM note_tags WHERE note_id = ? ORDER BY tag_name", IDS.journal)
        .toArray()
        .map((r) => String(r.tag_name));
      expect(journalTags).toEqual(["journal", "quick-note"]);

      // Recipe has both type `recipe` (in `record_types`) AND plain tag `quick-note` (in `note_tags`).
      const recRes = await cold1.fetch(authed(v, `/api/records/${IDS.recipe}?include_body=true`, write));
      expect(recRes.status).toBe(200);
      const rec = (await recRes.json()) as { types: string[]; tags: string[]; fields: Record<string, unknown> };
      expect(rec.types).toEqual(["recipe"]);
      expect(rec.tags).toEqual(["quick-note"]);
      expect(rec.fields.prep_minutes).toBe(15);

      // Platform records reshaped to built-in types.
      const recTypes = (id: string) =>
        ctx.storage.sql
          .exec("SELECT type_name FROM record_types WHERE note_id = ? ORDER BY type_name", id)
          .toArray()
          .map((r) => String(r.type_name));
      expect(recTypes(IDS.applet)).toContain("parachute/applet");
      expect(recTypes(IDS.bundle)).toContain("parachute/setup");
      expect(recTypes(IDS.skill)).toContain("parachute/skill");
      expect(recTypes(IDS.subSkill)).toContain("parachute/skill");

      // Version history survived.
      const v0Res = await cold1.fetch(authed(v, `/api/records/${IDS.recipe}/versions/0`, admin));
      expect(v0Res.status).toBe(200);
      expect(((await v0Res.json()) as { body?: string; content?: string }).body).toBe("# Pasta v0");

      // 2. Second cold wake is idempotent.
      const counts = () => ({
        notes: Number((ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM notes").toArray()[0] as { c: number }).c),
        tags: Number((ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM tags").toArray()[0] as { c: number }).c),
        note_tags: Number((ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM note_tags").toArray()[0] as { c: number }).c),
        types: Number((ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM types").toArray()[0] as { c: number }).c),
        record_types: Number((ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM record_types").toArray()[0] as { c: number }).c),
      });
      const before = counts();
      const cold2 = coldWake(inst, ctx);
      expect((await cold2.fetch(authed(v, "/api/vault", admin))).status).toBe(200);
      expect(counts()).toEqual(before);

      // 3. Core #320: sending user type `recipe` in `tags` auto-files into `types` with a `type_in_tags` warning.
      const autoFiled = await cold2.fetch(
        authed(v, "/api/records", write, {
          method: "POST",
          body: JSON.stringify({ path: "Recipes/Soup", body: "Simmer.", tags: ["recipe", "journal"], fields: { prep_minutes: 20 } }),
        }),
      );
      expect(autoFiled.status).toBe(201);
      const filedBody = (await autoFiled.json()) as { types: string[]; tags: string[]; warnings?: Array<{ code?: string }> };
      expect(filedBody.types).toContain("recipe");
      expect(filedBody.tags).toEqual(["journal"]);
      const hdrWarn = autoFiled.headers.get("x-parachute-warnings");
      const allWarnings = [...(filedBody.warnings ?? []), ...(hdrWarn ? JSON.parse(decodeURIComponent(hdrWarn)) : [])];
      expect(allWarnings.some((w: { code?: string }) => w.code === "type_in_tags")).toBe(true);

      // 4. Core #317: non-admin write key cannot modify the migrated `parachute/applet` record.
      const writeApplet = await cold2.fetch(
        authed(v, `/api/records/${IDS.applet}`, write, {
          method: "PATCH",
          body: JSON.stringify({ body: "export default () => 'pwned';", force: true }),
        }),
      );
      expect(writeApplet.status).toBe(403);
      expect(((await writeApplet.json()) as { error_type?: string }).error_type).toBe("applet_needs_admin");

      // 5. Core #303: GET /api returns the self-describing HTTP API brief.
      const briefRes = await cold2.fetch(authed(v, "/api", write));
      expect(briefRes.status).toBe(200);
      expect(await briefRes.text()).toContain("/api/records");
    });
  });
});
