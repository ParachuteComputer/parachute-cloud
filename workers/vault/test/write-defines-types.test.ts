/**
 * Owner write lossless cross-AI schema evolution (T-476; widened T-581 / core #230;
 * packages/vault/docs/contracts/write-defines-types.md).
 *
 * An unscoped owner key with write (not admin, not a member) may perform lossless schema evolution at
 * `/api/types/*` and with MCP's `manage-types`:
 *   - create/update types, edit descriptions, add non-binding fields, set non-binding `parent_names`,
 *     promote plain tags to types, rename, merge, migrate (strict-checked), losslessly retype fields,
 *     drop unused enum values, and delete empty unused types.
 *   - MCP `manage-types` also accepts `name` (alias for `tag`), batch `types: [...]`, and includes
 *     accepted-parameter hints on unknown-parameter refusals.
 *   - Destructive/lossy/security actions stay admin: non-empty deletes, lossy retypes, in-use enum drops,
 *     binding fields (`required`, `strict`, `default`, new `indexed`) on others' records/types, `prune`,
 *     `relationships`, `kind: "tag"`, `_default`/`_`/`skill`/reserved types, live grant fences (even with
 *     `force: true`), and all `/api/tags/*` mutations.
 *   - `doctor` flags plain-text title matches in `declared_reference_gap`.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken, op } from "./helpers.ts";

const BOTH_ACCEPT = "application/json, text/event-stream";

const keyFor = (v: string, name: string, can: "read" | "write" | "admin" = "write") =>
  mintToken({
    vault: v,
    scopes: can === "admin" ? `vault:${v}:read vault:${v}:write vault:${v}:admin` : can === "write" ? `vault:${v}:read vault:${v}:write` : `vault:${v}:read`,
    clientId: "parachute-app-key",
    key: { name, kind: "app" },
    permissions: { app_key: name },
  });

const req = (v: string, token: string, method: string, path: string, body?: unknown) =>
  SELF.fetch(`${base(v)}/api/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const put = (v: string, token: string, path: string, body: unknown) => req(v, token, "PUT", path, body);

async function rpc(v: string, token: string, method: string, params: unknown): Promise<any> {
  const res = await SELF.fetch(`${base(v)}/mcp`, {
    method: "POST",
    headers: { Accept: BOTH_ACCEPT, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function callTool(
  v: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; text: string; structured: any }> {
  const msg = await rpc(v, token, "tools/call", { name, arguments: args });
  if (msg.error) return { ok: false, text: JSON.stringify(msg.error), structured: msg.error };
  return {
    ok: !msg.result.isError,
    text: msg.result.content[0].text as string,
    structured: msg.result.structuredContent ?? null,
  };
}

const manageTypes = (v: string, token: string, args: Record<string, unknown>) => callTool(v, token, "manage-types", args);

describe("owner write evolves types over REST (/api/types/*)", () => {
  it("makes a new type and adds fields to it; the type records who made it", async () => {
    const v = freshVault("wtrest");
    const a = await keyFor(v, "podcast-studio");
    const made = await put(v, a, "types/episode", { fields: { guest: { type: "string" } } });
    expect(made.status, await made.clone().text()).toBe(200);
    const more = await put(v, a, "types/episode", { fields: { number: { type: "integer" } } });
    expect(more.status, await more.clone().text()).toBe(200);
    const read = await SELF.fetch(`${base(v)}/api/types/episode`, { headers: { Authorization: `Bearer ${a}` } });
    expect(read.status).toBe(200);
    expect(JSON.stringify(await read.json())).toMatch(/guest[\s\S]*number|number[\s\S]*guest/);
    await runInDurableObject(env.VAULT.get(env.VAULT.idFromName(v)), async (_inst, state) => {
      const row = [...state.storage.sql.exec("SELECT created_by, created_via FROM types WHERE name = 'episode'")][0] as any;
      expect(row.created_via).toBe("key:podcast-studio");
    });
  });

  it("evolves types losslessly across keys while blocking lossy/destructive/protected changes and /api/tags/*", async () => {
    const v = freshVault("wtrestno");
    const a = await keyFor(v, "studio-a");
    const b = await keyFor(v, "studio-b");
    expect((await put(v, a, "types/recipe", { fields: { servings: { type: "string" }, status: { type: "string", enum: ["draft", "kept", "old"] } } })).status).toBe(200);
    // Another key may add a plain field and set non-binding parents, but may not bind (required/strict/default/indexed).
    expect((await put(v, b, "types/recipe", { fields: { cuisine: { type: "string" } } })).status).toBe(200);
    const other = await put(v, b, "types/recipe", { fields: { diet: { type: "string", required: true } } });
    expect(other.status).toBe(403);
    expect(((await other.json()) as any).required_scope).toBe("vault:admin");
    expect((await put(v, a, "types/recipe", { parent_names: ["food"] })).status).toBe(200);

    // Seed a record with servings="4" and status="kept"
    expect(
      (
        await req(v, a, "POST", "records", {
          path: "Recipes/Soup",
          types: ["recipe"],
          fields: { servings: "4", status: "kept" },
          body: "soup",
        })
      ).status,
    ).toBe(201);

    // Lossy retype string -> integer fails before migrate; migrate dry-run + apply + lossless retype succeeds.
    expect((await put(v, b, "types/recipe", { fields: { servings: { type: "integer" } } })).status).toBe(403);
    const dry = await req(v, b, "POST", "types/recipe/migrate", { field: "servings", transform: { kind: "to_int" } });
    expect(dry.status, await dry.clone().text()).toBe(200);
    expect(((await dry.json()) as any).would_change).toBe(1);
    const applied = await req(v, b, "POST", "types/recipe/migrate", { field: "servings", transform: { kind: "to_int" }, apply: true });
    expect(applied.status, await applied.clone().text()).toBe(200);
    expect(((await applied.json()) as any).changed).toBe(1);
    expect((await put(v, b, "types/recipe", { fields: { servings: { type: "integer" } } })).status).toBe(200);

    // Unused enum value ("old") can be dropped; in-use ("kept") stays 403.
    expect((await put(v, b, "types/recipe", { fields: { status: { type: "string", enum: ["draft", "kept"] } } })).status).toBe(200);
    expect((await put(v, b, "types/recipe", { fields: { status: { type: "string", enum: ["draft"] } } })).status).toBe(403);

    // Admin-only mutations remain 403.
    expect((await put(v, a, "types/dish", { relationships: { serves: { target: "recipe" } } })).status).toBe(403);
    expect((await put(v, a, "types/_default", { fields: { x: { type: "string" } } })).status).toBe(403);
    expect((await put(v, a, "types/recipe", { fields: { servings: { type: "integer" } }, replace_fields: true })).status).toBe(403);
    expect((await put(v, a, "types/recipe", { kind: "tag" })).status).toBe(403);
    expect((await put(v, a, "types/recipe", { fields: null })).status).toBe(403);
    expect((await put(v, a, "types/recipe", { fields: ["not", "a", "map"] })).status).toBe(400);

    // A name another type lists as its parent takes nothing that binds; a plain label needs kind: "type" to promote.
    const admin0 = await keyFor(v, "owner-setup", "admin");
    expect((await put(v, admin0, "types/meal", { parent_names: ["food"] })).status).toBe(200);
    expect((await put(v, a, "types/food", { fields: { x: { type: "string", strict: true } } })).status).toBe(403);
    expect((await req(v, a, "POST", "records", { body: "x", tags: ["pinned"] })).status).toBe(201);
    expect((await put(v, a, "types/pinned", { fields: { x: { type: "string" } } })).status).toBe(403);
    expect((await put(v, a, "types/pinned", { kind: "type", fields: { x: { type: "string" } } })).status).toBe(200);

    // Non-empty delete stays 403; empty delete, rename, and merge succeed under /api/types/*.
    expect((await req(v, a, "DELETE", "types/recipe")).status).toBe(403);
    expect((await put(v, a, "types/empty_kind", { kind: "type" })).status).toBe(200);
    expect((await req(v, b, "DELETE", "types/empty_kind")).status).toBe(200);
    expect((await req(v, b, "POST", "types/recipe/rename", { new_name: "formula" })).status).toBe(200);
    expect((await put(v, a, "types/extra_kind", { kind: "type" })).status).toBe(200);
    expect((await req(v, b, "POST", "types/merge", { sources: ["extra_kind"], target: "formula" })).status).toBe(200);

    // Reserved empty type (applet) stays 403 on delete.
    expect((await put(v, admin0, "types/applet", { kind: "type", fields: { a: { type: "string" } } })).status).toBe(200);
    expect((await req(v, a, "DELETE", "types/applet")).status).toBe(403);

    // Write caller's REST migrate enforces strict rules (422 schema_validation); admin still writes through.
    expect((await put(v, admin0, "types/strictbook", { fields: { pages: { type: "integer", strict: true } } })).status).toBe(200);
    expect((await req(v, a, "POST", "records", { path: "Books/One", types: ["strictbook"], fields: { pages: 3 } })).status).toBe(201);
    const strictMig = await req(v, a, "POST", "types/strictbook/migrate", { field: "pages", transform: { kind: "to_string" }, apply: true });
    expect(strictMig.status).toBe(422);
    expect(((await strictMig.json()) as any).error_type).toBe("schema_validation");
    const adminMig = await req(v, admin0, "POST", "types/strictbook/migrate", { field: "pages", transform: { kind: "to_string" }, apply: true });
    expect(adminMig.status).toBe(200);

    // The old /api/tags/* door stays admin on every mutation.
    expect((await put(v, a, "tags/menu", { fields: { day: { type: "string" } } })).status).toBe(403);
    expect((await req(v, a, "POST", "tags/formula/rename", { new_name: "nope" })).status).toBe(403);
    expect((await req(v, a, "POST", "tags/merge", { sources: ["formula"], target: "nope" })).status).toBe(403);
    expect((await req(v, a, "POST", "tags/formula/migrate", { field: "servings", transform: { kind: "to_string" } })).status).toBe(403);
    expect((await req(v, a, "DELETE", "tags/formula")).status).toBe(403);
    // Promoting a plain tag to a type changes the schema: admin on /api/tags, as on a box (routing.ts isTagSchemaMutation).
    expect((await req(v, admin0, "POST", "records", { path: "Notes/Tagged", tags: ["loose"] })).status).toBe(201);
    const promoteByWrite = await req(v, a, "POST", "tags/loose/promote", {});
    expect(promoteByWrite.status).toBe(403);
    expect(((await promoteByWrite.json()) as any).required_scope).toBe("vault:admin");
    expect((await req(v, admin0, "POST", "tags/loose/promote", {})).status).toBe(200);
    expect((await req(v, admin0, "GET", "types/loose")).status).toBe(200);

    // Read token: refused on /api/types/:name citing vault:write (T-797 H4 + M6, T-592 F5), not vault:admin.
    const r = await keyFor(v, "reader", "read");
    const readTypePut = await put(v, r, "types/note-kind", { fields: { x: { type: "string" } } });
    expect(readTypePut.status).toBe(403);
    const readTypeBody = (await readTypePut.json()) as { error_type?: string; required_scope?: string; message?: string; hint?: string; docs?: string };
    expect(readTypeBody.error_type).toBe("insufficient_scope");
    expect(readTypeBody.required_scope).toBe("vault:write");
    expect(readTypeBody.message).toContain("vault:write");
    expect(readTypeBody.message).not.toContain("vault:admin");
    expect(readTypeBody.hint).toBe("this needs a write key for this vault: it may define a type and add fields; changing an existing field's rules needs admin");
    expect(readTypeBody.docs).toMatch(/^http:\/\/127\.0\.0\.1:9\//);
    // Legacy /api/tags/:name still cites vault:admin for a read token.
    const readTagPut = await put(v, r, "tags/note-kind", { fields: { x: { type: "string" } } });
    expect(readTagPut.status).toBe(403);
    const readTagBody = (await readTagPut.json()) as { required_scope?: string; hint?: string };
    expect(readTagBody.required_scope).toBe("vault:admin");
    expect(readTagBody.hint).toBe("this needs an admin key for this vault; ask the vault's owner for one, or for the change");

    // Admin still may do all of it.
    expect((await put(v, admin0, "types/formula", { fields: { diet: { type: "string", required: true } } })).status).toBe(200);
  });

  it("blocks owner write from crossing an in-force typed-key grant fence on REST and MCP even with force", async () => {
    const v = freshVault("wtfence");
    const writer = await keyFor(v, "claude");
    const admin = await keyFor(v, "owner-admin", "admin");
    expect((await put(v, admin, "types/recipe", { kind: "type", description: "recipes" })).status).toBe(200);
    expect((await put(v, admin, "types/diary", { kind: "type", description: "private diary" })).status).toBe(200);
    // File an in-force typed-key grant scoped to `recipe`.
    const g = await op(v, "/api/grants/kitchen", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grantee: "key:kitchen", types: { recipe: ["read"] }, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
    });
    expect(g.status).toBe(201);

    // REST: reparenting diary under recipe, renaming recipe, merging into recipe, deleting recipe all 403 even with ?force=true.
    // Each refusal is the fence's own (it names the key), not some other engine refusal.
    for (const r of [
      await req(v, writer, "PUT", "types/diary?force=true", { parent_names: ["recipe"] }),
      await req(v, writer, "POST", "types/recipe/rename?force=true", { new_name: "dishes" }),
      await req(v, writer, "POST", "types/merge?force=true", { sources: ["diary"], target: "recipe" }),
      await req(v, writer, "DELETE", "types/recipe?force=true"),
    ]) {
      expect(r.status).toBe(403);
      expect(((await r.json()) as { keys?: string[] }).keys).toEqual(["kitchen"]);
    }
    // A change no grant reaches goes through for the same write key.
    expect((await req(v, writer, "POST", "types/diary/rename", { new_name: "journal" })).status).toBe(200);
    expect((await req(v, writer, "POST", "types/journal/rename", { new_name: "diary" })).status).toBe(200);

    // MCP: the exact same grant fence holds even with force: true.
    for (const args of [
      { action: "update", tag: "diary", parent_names: ["recipe"], force: true },
      { action: "rename", old_name: "recipe", new_name: "dishes", force: true },
      { action: "merge", sources: ["diary"], target: "recipe", force: true },
      { action: "delete", tag: "recipe", force: true },
    ]) {
      const res = await manageTypes(v, writer, args);
      expect(res.ok, JSON.stringify(args)).toBe(false);
      expect(res.structured?.error_type, JSON.stringify(args)).toBe("insufficient_scope");
      expect(String(res.structured?.message), JSON.stringify(args)).toContain("1 key can see (kitchen)");
    }
    expect((await SELF.fetch(`${base(v)}/api/types/recipe`, { headers: { Authorization: `Bearer ${admin}` } })).status).toBe(200);
  });
});

describe("owner write evolves types over MCP (manage-types + doctor title matching)", () => {
  it("supports name alias, batch types: [...], accepted-parameter hints, lossless evolution, and admin gates", async () => {
    const v = freshVault("wtmcp");
    const a = await keyFor(v, "claude-a");
    const b = await keyFor(v, "claude-b");
    const listedTools = (await rpc(v, a, "tools/list", {})).result.tools as { name: string; description: string; inputSchema: any }[];
    const mt = listedTools.find((t) => t.name === "manage-types")!;
    expect(mt).toBeTruthy();
    expect(mt.inputSchema.properties.name).toBeTruthy();
    expect(mt.inputSchema.properties.types).toBeTruthy();

    // Batch update via `types: [...]` with `name` alias.
    const batch = await manageTypes(v, a, {
      types: [
        { name: "client", kind: "type", description: "People and companies" },
        {
          name: "invoice",
          description: "Client invoices",
          fields: {
            client: { type: "string" },
            status: { type: "string", enum: ["draft", "sent", "paid", "void"] },
            amount: { type: "string" },
          },
        },
        { name: "unused_draft", kind: "type", description: "Temporary" },
      ],
    });
    expect(batch.ok, batch.text).toBe(true);
    expect(JSON.parse(batch.text).updated).toBe(3);

    // Unknown parameter lists accepted parameters.
    const unknown = await manageTypes(v, a, { name: "client", bogus_param: 1 });
    expect(unknown.ok).toBe(false);
    expect(unknown.structured?.error_type).toBe("unknown_parameter");
    expect(unknown.text).toContain("Accepted parameters");

    // Seed two clients + two invoices (doctor's declared_reference_gap needs >= 2 matching records).
    const c1 = await callTool(v, a, "create-record", { path: "Clients/Elena Ruiz", types: ["client"], body: "# Elena Ruiz" });
    expect(c1.ok, c1.text).toBe(true);
    const c2 = await callTool(v, a, "create-record", { path: "Clients/Marco Silva", types: ["client"], body: "# Marco Silva" });
    expect(c2.ok, c2.text).toBe(true);
    const inv1 = await callTool(v, a, "create-record", {
      path: "Invoices/INV-1",
      types: ["invoice"],
      fields: { client: "Elena Ruiz", status: "sent", amount: "420" },
    });
    expect(inv1.ok, inv1.text).toBe(true);
    const inv2 = await callTool(v, a, "create-record", {
      path: "Invoices/INV-2",
      types: ["invoice"],
      fields: { client: "Marco Silva", status: "draft", amount: "180" },
    });
    expect(inv2.ok, inv2.text).toBe(true);

    // Doctor detects plain-text title matches as declared_reference_gap; its remedy names target_types (Schema 34).
    const doc = await callTool(v, b, "doctor", {});
    expect(doc.ok, doc.text).toBe(true);
    const findings = JSON.parse(doc.text).findings as any[];
    const refGap = findings.find((f) => f.type === "declared_reference_gap" && f.subject === "client");
    expect(refGap, JSON.stringify(findings)).toBeTruthy();
    expect(String(refGap.remedy)).toContain('target_types: ["client"]');

    // Another AI (claude-b) performs lossless evolution on types claude-a created:
    // 1. string -> reference with target_tags: ["client"]
    expect((await manageTypes(v, b, { name: "invoice", fields: { client: { type: "reference", target_tags: ["client"] } } })).ok).toBe(true);
    // 2. drop unused enum value "void"; dropping in-use "sent" is refused.
    expect((await manageTypes(v, b, { name: "invoice", fields: { status: { type: "string", enum: ["draft", "sent", "paid"] } } })).ok).toBe(true);
    const dropUsed = await manageTypes(v, b, { name: "invoice", fields: { status: { type: "string", enum: ["draft", "paid"] } } });
    expect(dropUsed.ok).toBe(false);
    expect(dropUsed.structured?.error_type).toBe("insufficient_scope");
    // 3. binding field on another key's type stays refused.
    const binding = await manageTypes(v, b, { name: "invoice", fields: { shelf: { type: "string", default: "x" } } });
    expect(binding.ok).toBe(false);
    expect(binding.text).toMatch(/admin/);
    // 4. lossy retype refused -> migrate dry-run + apply -> lossless retype succeeds.
    const lossy = await manageTypes(v, b, { name: "invoice", fields: { amount: { type: "integer" } } });
    expect(lossy.ok).toBe(false);
    expect(lossy.text).toContain("migrate");
    const dry = await manageTypes(v, b, { action: "migrate", name: "invoice", field: "amount", transform: { kind: "to_int" } });
    expect(dry.ok, dry.text).toBe(true);
    expect(JSON.parse(dry.text).would_change).toBe(2);
    const applied = await manageTypes(v, b, { action: "migrate", name: "invoice", field: "amount", transform: { kind: "to_int" }, apply: true });
    expect(applied.ok, applied.text).toBe(true);
    expect(JSON.parse(applied.text).changed).toBe(2);
    expect((await manageTypes(v, b, { name: "invoice", fields: { amount: { type: "integer" } } })).ok).toBe(true);
    // 5. empty delete succeeds; non-empty delete stays admin.
    expect((await manageTypes(v, b, { action: "delete", name: "unused_draft" })).ok).toBe(true);
    const delUsed = await manageTypes(v, b, { action: "delete", name: "invoice" });
    expect(delUsed.ok).toBe(false);
    expect(delUsed.structured?.error_type).toBe("insufficient_scope");
    // 6. rename + merge succeed; prune stays admin.
    expect((await manageTypes(v, b, { action: "rename", old_name: "invoice", new_name: "bill" })).ok).toBe(true);
    expect((await manageTypes(v, b, { name: "receipt", description: "Receipts" })).ok).toBe(true);
    expect((await manageTypes(v, b, { action: "merge", sources: ["receipt"], target: "bill" })).ok).toBe(true);
    const prune = await manageTypes(v, b, { action: "prune" });
    expect(prune.ok).toBe(false);
    expect(prune.structured?.error_type).toBe("insufficient_scope");
  });
});
