import { env, runInDurableObject } from "cloudflare:test";
import type { DurableObject } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createNote, freshVault, op } from "./helpers.ts";
import { NewerSchemaError, READABLE_SCHEMA_VERSION, SCHEMA_VERSION } from "@openparachute/core/src/schema.js";
import { DoSqliteStore } from "../src/store-do.ts";
import { ROLLBACK_ENGINE, ROLLBACK_ENGINE_DDL } from "./fixtures/engine-ddl-0b4905b.ts";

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
    // The same four notes the fixture was generated with: an unresolved and an ambiguous wikilink (rows of `links`
    // since Schema 35; before it they created the lazy unresolved/ambiguous tables).
    await createNote(v, { content: "x [[Nowhere]]" });
    await createNote(v, { content: "a", path: "A/Same" });
    await createNote(v, { content: "b", path: "B/Same" });
    await createNote(v, { content: "[[Same]]" });
    await runInDurableObject<DurableObject, void>(stubFor(v), async (inst: any) => {
      const sql: SqlStorage = inst.ctx.storage.sql;
      expect(SCHEMA_VERSION).toBe(ROLLBACK_ENGINE_DDL.schema_version);
      expect(versions(sql).at(-1)).toEqual({ version: ROLLBACK_ENGINE_DDL.schema_version });
      // Cloud-owned objects and the platform's own tables are not the engine's.
      const cloudOwned = new Set(["attachment_tickets", "pending_file_release"]);
      const engine = master(sql).filter((o: any) => !String(o.name).startsWith("_cf_") && !String(o.name).startsWith("sqlite_") && !cloudOwned.has(String(o.name)));
      // T-700 C-2 moved the pin across Schema 32 -> 35 on purpose, one way (see the fixture's header): the rollback
      // engine stays 0b4905b9, so a fresh DO must match its DDL exactly except for the one additive unnumbered column
      // added since (`types.max_versions INTEGER`, ensureTypeHistoryCap in core schema.ts, ignored on rollback).
      const typesTable = engine.find((o: any) => o.type === "table" && o.name === "types") as any;
      expect(String(typesTable?.sql)).toMatch(/,\n  max_versions  INTEGER\n\)$/);
      const withoutMaxVersions = (o: any) =>
        o.type === "table" && o.name === "types"
          ? { ...o, sql: String(o.sql).replace(",\n  max_versions  INTEGER\n)", "\n)") }
          : o;
      expect(engine.map(withoutMaxVersions)).toEqual(ROLLBACK_ENGINE_DDL.objects);
      // Schema 35's shape, so a regenerated fixture can't quietly drop it: one links table with a state per row,
      // and types apart from tags.
      const names = new Set(engine.map((o: any) => String(o.name)));
      for (const gone of ["unresolved_wikilinks", "ambiguous_wikilinks"]) expect(names.has(gone), gone).toBe(false);
      for (const kept of ["links", "types", "record_types", "tags", "key_names", "idx_notes_path_nocase", "notes_field_text", "notes_attachment_text"]) {
        expect(names.has(kept), kept).toBe(true);
      }
      expect(String((engine.find((o: any) => o.name === "links") as any).sql)).toMatch(/\bstate\s+TEXT NOT NULL\b/);
    });
  });
});
