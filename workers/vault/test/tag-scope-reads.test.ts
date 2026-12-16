/**
 * T-292 (core #301, f9cedfd6) on Cloud: two of the read leaks it closed are engine paths a Cloud typed key reaches.
 * Box twins: core contracts/suites/safety/read-leaks.test.ts R4 and R6 (that suite runs only against a box).
 *   R4: `order_by=link_count` ranked by the vault-wide degree, so a key's order told it about links to records it
 *       can't see.
 *   R6: `/types/<name>/effective` listed indexed fields declared by types outside the key's scope. On Cloud a typed key
 *       is refused that route (403), so this holds the leak closed, not the box's narrowed answer.
 * The others are covered elsewhere: G1 is Cloud's read gate (read-gate.test.ts: a token with no read scope is refused
 * at every door, /view included), G6 is the door contracts' typed-keys suite (Cloud's tag holders always read its
 * grants), and R7 is `private_tags`, which Cloud has none of.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, createNote, freshVault, mintToken, op } from "./helpers.ts";

async function fileGrant(v: string, name: string, types: Record<string, string[]>) {
  const r = await op(v, `/api/grants/${name}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grantee: `key:${name}`, types, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
  });
  expect(r.status, await r.clone().text()).toBe(201);
}

const readKey = (v: string, name: string) =>
  mintToken({ vault: v, scopes: `vault:${v}:read`, clientId: "parachute-app-key", key: { name, kind: "agent" }, permissions: { app_key: name, grant: name } });

const get = (v: string, token: string, path: string) => SELF.fetch(`${base(v)}/api${path}`, { headers: { Authorization: `Bearer ${token}` } });

describe("T-292 R4: order_by=link_count ranks by the links a typed key can see", () => {
  it("a note linked only to hidden records ranks last for the key, with a count of 0", async () => {
    const v = freshVault("r4");
    const MINE = `mine${v}`;
    const OTHER = `other${v}`;
    const a = (await createNote(v, { content: "a", path: "r4/a", tags: [MINE] })).id;
    const b = (await createNote(v, { content: "b", path: "r4/b", tags: [MINE] })).id;
    const c = (await createNote(v, { content: "c", path: "r4/c", tags: [MINE] })).id;
    const hidden = [];
    for (const n of [1, 2, 3]) hidden.push((await createNote(v, { content: `h${n}`, path: `r4/h${n}`, tags: [OTHER] })).id);
    const link = async (from: string, to: string) => {
      const r = await op(v, `/api/notes/${from}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ links: { add: [{ target: to, relationship: "mentions" }] }, force: true }),
      });
      expect(r.status, await r.clone().text()).toBe(200);
    };
    for (const h of hidden) await link(a, h);
    await link(b, c);

    // Setup holds: the operator sees a's three links rank it first.
    const all = (await (await op(v, `/api/notes?tag=${MINE}&order_by=link_count&sort=desc&include_link_count=true`)).json()) as any[];
    expect(all[0].id).toBe(a);
    expect(all[0].linkCount).toBe(3);

    await fileGrant(v, "r4-reader", { [MINE]: ["read"] });
    const key = await readKey(v, "r4-reader");
    for (const path of ["/notes", "/records"]) {
      const r = await get(v, key, `${path}?order_by=link_count&sort=desc&include_link_count=true`);
      expect(r.status, path).toBe(200);
      const body = (await r.json()) as any;
      const rows: any[] = Array.isArray(body) ? body : body.records ?? body.notes;
      expect(rows.map((n) => n.id).sort(), path).toEqual([a, b, c].sort());
      const counts = rows.map((n) => n.linkCount);
      expect(counts.every((n, i) => i === 0 || counts[i - 1] >= n), `${path}: ${JSON.stringify(counts)}`).toBe(true);
      expect(rows[rows.length - 1].id, path).toBe(a);
      expect(rows[rows.length - 1].linkCount, path).toBe(0);
    }
  });
});

describe("T-292 R6: /types/<name>/effective names only what the key's types declare", () => {
  it("a key held to one type sees its own indexed field and nothing of another type's", async () => {
    const v = freshVault("r6");
    const SEEN = `seen${v}`;
    const HIDDEN = `hidden${v}`;
    for (const [type, field] of [[SEEN, "seenfield"], [HIDDEN, "hiddenfield"]] as const) {
      const r = await op(v, `/api/types/${type}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fields: { [field]: { type: "string", indexed: true } } }),
      });
      expect(r.status, await r.clone().text()).toBeLessThan(300);
    }
    // Setup holds: the operator sees both indexed fields.
    const all = await op(v, `/api/types/${SEEN}/effective`);
    expect(all.status).toBe(200);
    expect(JSON.stringify(((await all.json()) as any).indexed_fields)).toContain("hiddenfield");

    await fileGrant(v, "r6-reader", { [SEEN]: ["read"] });
    for (const door of ["types", "tags"]) {
      const r = await get(v, await readKey(v, "r6-reader"), `/${door}/${SEEN}/effective`);
      const text = await r.text();
      // Cloud's typed-key gate (grantedRestGate) doesn't open /effective to a typed key: 403, stricter than a box,
      // which answers it narrowed. Either way the answer names nothing of the other type.
      expect([200, 403], `${door}: ${text.slice(0, 200)}`).toContain(r.status);
      if (r.status === 200) expect(JSON.stringify(JSON.parse(text).indexed_fields)).toContain("seenfield");
      expect(text, door).not.toContain("hiddenfield");
      expect(text, door).not.toContain(HIDDEN);
    }
  });
});
