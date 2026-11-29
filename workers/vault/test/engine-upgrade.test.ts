import { env, runInDurableObject } from "cloudflare:test";
import type { DurableObject } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createNote, freshVault, op } from "./helpers.ts";
import { NewerSchemaError, READABLE_SCHEMA_VERSION, SCHEMA_VERSION } from "@openparachute/core/src/schema.js";
import { DoSqliteStore } from "../src/store-do.ts";
import { ROLLBACK_ENGINE, ROLLBACK_ENGINE_DDL } from "./fixtures/engine-ddl-f147e34.ts";

/**
 * Engine upgrade on a LIVE vault DO. A deploy that moves the engine pin does
 * not recreate any DO: the next wake runs the new engine's `initSchema` over
 * the SQLite the old engine wrote. These tests do that on DO SQLite (a second
 * `DoSqliteStore` over the same storage = the first wake after a deploy):
 * no DDL may run, `schema_version` must not move, and the engine's new reads
 * (`PRAGMA data_version` in the config cache, the newer-schema guard) must
 * work under workerd. Data written by 1a66150 vs this engine is compared
 * byte-for-byte under bun:sqlite in the pin PR (same SCHEMA_VERSION, same DDL).
 */

const stubFor = (v: string) => env.VAULT.get(env.VAULT.idFromName(v));
const master = (sql: SqlStorage) =>
  sql.exec("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").toArray();
const versions = (sql: SqlStorage) => sql.exec("SELECT version FROM schema_version ORDER BY version").toArray();

describe("engine upgrade on an existing vault DO", () => {
  it("a re-boot over existing data runs no DDL, keeps schema_version, and serves the data", async () => {
    const v = freshVault("engup");
    const parent = await createNote(v, { content: "parent", path: "Projects/Old", tags: ["project"] });
    await runInDurableObject<DurableObject, void>(stubFor(v), async (inst: any) => {
      await inst.store.upsertTagRecord("task", {
        fields: { node: { type: "reference", indexed: true }, status: { type: "string", enum: ["open", "done"], indexed: true } },
      });
    });
    const child = await createNote(v, { content: "child [[Projects/Old]]", path: "Tasks/One", tags: ["task"], metadata: { node: "Projects/Old", status: "open" } });

    await runInDurableObject<DurableObject, void>(stubFor(v), async (inst: any) => {
      const sql: SqlStorage = inst.ctx.storage.sql;
      const masterBefore = master(sql);
      const versionsBefore = versions(sql);
      expect(versionsBefore.at(-1)).toEqual({ version: SCHEMA_VERSION });

      // The first wake after a deploy: a new store over the same DO storage.
      const next = new DoSqliteStore(inst.shim, inst.ctx.storage);
      expect(master(sql)).toEqual(masterBefore);
      expect(versions(sql)).toEqual(versionsBefore);

      // The config cache reads PRAGMA data_version on DO SQLite (new in v0.8).
      expect(sql.exec("PRAGMA data_version").toArray()[0]).toHaveProperty("data_version");
      expect(next.getTagHierarchy()).toBeTruthy();
      const found = await next.queryNotes({ tags: ["task"], metadata: { status: { eq: "open" } } } as never);
      expect(found.map((n: { id: string }) => n.id)).toEqual([child.id]);
      expect(next.validateNoteAgainstSchemas({ tags: ["task"], metadata: { status: "nope" } })?.warnings?.[0]?.reason).toBe("enum_mismatch");
    });

    // The live DO (its own store) still answers over REST, and v0.8's rename
    // repair rewrites the reference-field path on DO SQLite.
    const renamed = await op(v, `/api/notes/${parent.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "Projects/New", force: true }),
    });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    const after = await (await op(v, `/api/notes/${child.id}`)).json() as any;
    expect(after.metadata.node).toBe("Projects/New");
  });

  it("a DO stamped with a newer schema refuses to boot and writes nothing", async () => {
    const v = freshVault("engnewer");
    await createNote(v, { content: "x" });
    await runInDurableObject<DurableObject, void>(stubFor(v), async (inst: any) => {
      const sql: SqlStorage = inst.ctx.storage.sql;
      // Above the newest schema this engine reads (T-460: it opens one schema past its own).
      sql.exec("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)", READABLE_SCHEMA_VERSION + 1, new Date().toISOString());
      const before = versions(sql);
      const masterBefore = master(sql);
      expect(() => new DoSqliteStore(inst.shim, inst.ctx.storage)).toThrow(NewerSchemaError);
      expect(versions(sql)).toEqual(before);
      expect(master(sql)).toEqual(masterBefore);
      // Leave the DO usable for nothing else in this file: unique name, discarded.
      sql.exec("DELETE FROM schema_version WHERE version = ?", READABLE_SCHEMA_VERSION + 1);
    });
  });

  // The test above re-boots a DO the CURRENT engine already booted, so it cannot see DDL the current engine runs on
  // every boot. This one compares against what the rollback engine itself writes: if they differ, a deploy migrates
  // existing vaults to something the rollback target may not open.
  it(`a fresh DO has exactly the rollback engine's DDL (${ROLLBACK_ENGINE})`, async () => {
    const v = freshVault("engddl");
    // The same four notes the fixture was generated with: they create the lazy link tables.
    await createNote(v, { content: "x [[Nowhere]]" });
    await createNote(v, { content: "a", path: "A/Same" });
    await createNote(v, { content: "b", path: "B/Same" });
    await createNote(v, { content: "[[Same]]" });
    await runInDurableObject<DurableObject, void>(stubFor(v), async (inst: any) => {
      const sql: SqlStorage = inst.ctx.storage.sql;
      expect(SCHEMA_VERSION).toBe(ROLLBACK_ENGINE_DDL.schema_version);
      expect(versions(sql).at(-1)).toEqual({ version: ROLLBACK_ENGINE_DDL.schema_version });
      // Cloud-owned objects and the platform's own tables are not the engine's.
      const cloudOwned = new Set(["attachment_tickets"]);
      const engine = master(sql).filter((o: any) => !String(o.name).startsWith("_cf_") && !String(o.name).startsWith("sqlite_") && !cloudOwned.has(String(o.name)));
      // T-412's rollback story: the current engine adds exactly one index, idx_notes_path_nocase (case-insensitive
      // path lookups), and keeps SCHEMA_VERSION, so the rollback engine still opens the vault (no NewerSchemaError)
      // and SQLite keeps the extra index current under its writes. Nothing else may differ.
      const additive = new Set(["idx_notes_path_nocase"]);
      // door/0.9, 0.9.3 (core #93, search finds words in field values, no SCHEMA_VERSION bump): one table
      // (notes_field_text), one view (notes_fts_source), a `fields` column on notes_fts and its three triggers rebuilt
      // to fill it. Rollback rehearsed (T-456, scripts/engine-rollback-rehearsal.ts): Cloud's 0.8 engine (core
      // 53f956f) opens a vault this engine wrote, finds, writes, edits and deletes notes through the new triggers, and
      // SQLite's and FTS5's integrity checks pass; back on this engine, its writes are found by body and field words.
      const search093 = new Set(["notes_field_text", "notes_fts_source", "notes_fts", "notes_fts_insert", "notes_fts_update", "notes_fts_delete"]);
      for (const name of search093) {
        const o = engine.find((x: any) => x.name === name) as any;
        expect(o, name).toBeTruthy();
        if (name !== "notes_field_text") expect(String(o.sql), name).toMatch(/\bfields?\b/);
      }
      // door/0.9 (T-318 §8a): 0.9's engine adds one column, tags.kind, with no SCHEMA_VERSION bump (core schema.ts
      // ensureTagKinds). The rollback engines name every column they write, so they still open and write the vault;
      // a row they add has no kind and is read by the same rule (tag-kind.ts KIND_SQL). Nothing else may differ.
      // 0.9.1's write stamp adds one more, note_versions.via_kind (core schema.ts ensureRevisionKeyKind), also with no
      // SCHEMA_VERSION bump: the rollback engines name the columns they read and write, so they ignore it.
      // T-476 (core #134, write may define a type): two more on tags, created_by and created_via (who made a type, so
      // write may add fields to a type it made), added by ALTER with no SCHEMA_VERSION bump (core schema.ts): the
      // rollback engines name the columns they read and write, so they ignore them.
      const withoutKind = (o: any) =>
        o.name === "tags" ? { ...o, sql: String(o.sql).replace(/, created_by TEXT, created_via TEXT\)$/, ")").replace(/,\s*(?:--[^\n]*\n\s*)*kind TEXT/, "") }
          : o.name === "note_versions" ? { ...o, sql: String(o.sql).replace(/\n\s*(?:--[^\n]*\n\s*)*via_kind\s+TEXT,/, "") }
          : o;
      const revisions = engine.find((o: any) => o.name === "note_versions") as any;
      expect(String(revisions.sql)).toMatch(/\bvia_kind\s+TEXT,/);
      const tags = engine.find((o: any) => o.name === "tags") as any;
      expect(String(tags.sql)).toMatch(/\bkind TEXT\n, created_by TEXT, created_via TEXT\)$/);
      // T-476 picks (core key-names.ts, who wrote in words): one table, key_names, created by initSchema with no
      // SCHEMA_VERSION bump; the rollback engines never read or write it, and a vault keeps its rows across a rollback.
      const keyNames = engine.find((o: any) => o.name === "key_names") as any;
      expect(keyNames?.sql).toBe("CREATE TABLE key_names (via TEXT PRIMARY KEY, name TEXT, kind TEXT, seen_at TEXT NOT NULL)");
      expect(engine.filter((o: any) => !additive.has(String(o.name)) && !search093.has(String(o.name)) && !String(o.name).startsWith("sqlite_autoindex_key_names") && o.name !== "key_names").map(withoutKind)).toEqual(
        ROLLBACK_ENGINE_DDL.objects.filter((o) => !search093.has(o.name)),
      );
      expect(engine.filter((o: any) => additive.has(String(o.name)))).toEqual([
        {
          type: "index",
          name: "idx_notes_path_nocase",
          tbl_name: "notes",
          sql: "CREATE INDEX idx_notes_path_nocase ON notes(path COLLATE NOCASE) WHERE path IS NOT NULL",
        },
      ]);
    });
  });
});
