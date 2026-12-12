/**
 * T-641 Slice C3: `GET /api/skills`, `if_skills_rev` / `skills_rev_after`, and fail-closed
 * `permissions.skills_pin` enforcement across every vault worker surface (REST, MCP, Skills extension,
 * storage, attachment tickets, history, doctor, vault-info, export, view, and live subscriptions).
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, createNote, freshVault, mintToken, op, refused } from "./helpers.ts";

const CANARY_V1 = "CANARY_SKILL_SECRET_ALPHA_9182";
const CANARY_V2 = "CANARY_SKILL_SECRET_BRAVO_7364";
const ATT_CANARY = "CANARY_SKILL_ATTACHMENT_BYTES_5541";

function rest(vault: string, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  if (init.body !== undefined && !("Content-Type" in headers) && !("content-type" in headers)) {
    headers["Content-Type"] = "application/json";
  }
  return SELF.fetch(`${base(vault)}${path}`, { ...init, headers });
}

async function mcpRpc(vault: string, token: string, method: string, params?: Record<string, unknown>): Promise<{ status: number; json: any }> {
  const res = await SELF.fetch(`${base(vault)}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params !== undefined ? { params } : {}) }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json };
}

async function modernRpc(vault: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; json: any }> {
  const MODERN = "2026-07-28";
  const res = await SELF.fetch(`${base(vault)}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MODERN,
      "Mcp-Method": method,
      ...(method === "resources/read" && typeof params.uri === "string" ? { "Mcp-Name": params.uri } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: "skills-pin-test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json };
}

async function mcpCall(vault: string, token: string, name: string, args: Record<string, unknown> = {}) {
  return (await mcpRpc(vault, token, "tools/call", { name, arguments: args })).json;
}

function mcpText(body: any): string {
  return body?.result?.content?.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n") ?? "";
}

/** Seed a vault with one skill (carrying a secret canary + attachment + outbound link) and two ordinary notes. */
async function seedVaultWithSkill() {
  const v = freshVault("spin");
  const admin = await mintToken({ vault: v, scopes: `vault:${v}:admin vault:${v}:write vault:${v}:read`, sub: "owner-1" });
  const reader = (skillsPin?: unknown, extraPerms?: Record<string, unknown>) =>
    mintToken({
      vault: v,
      scopes: `vault:${v}:read vault:${v}:write`,
      sub: "member-1",
      member: true,
      permissions: { ...(extraPerms ?? {}), ...(skillsPin !== undefined ? { skills_pin: skillsPin } : {}) },
    });

  // Two ordinary notes (n1 links to the skill; n2 is linked FROM the skill so a path n1 -> skill -> n2 exists)
  const n2 = await createNote(v, { path: "Guides/Target", content: "Ordinary target note.", tags: ["guide"] });
  // Schema 34: a skill is a record of the built-in type `parachute/skill` (no declaration needed).
  const skillRes = await rest(v, admin, "/api/notes", {
    method: "POST",
    body: JSON.stringify({
      path: "Skills/How We Work",
      content: `Follow these rules.\n${CANARY_V1}\nSee [[Guides/Target]].`,
      tags: ["parachute/skill"],
      metadata: { description: `Shared workflow (${CANARY_V1})` },
    }),
  });
  expect(skillRes.status, await skillRes.clone().text()).toBe(201);
  const skill = (await skillRes.json()) as any;
  const revAfterCreate = skill.skills_rev_after as string;
  expect(revAfterCreate).toMatch(/^[0-9a-f]{64}$/);
  expect(skillRes.headers.get("x-parachute-skills-rev-after")).toBe(revAfterCreate);

  // Upload attachment bytes via /api/storage/upload, then attach to the skill record
  const form = new FormData();
  form.append("file", new File([ATT_CANARY], "checklist.txt", { type: "text/plain" }));
  const upRes = await SELF.fetch(`${base(v)}/api/storage/upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${admin}` },
    body: form,
  });
  expect(upRes.status, await upRes.clone().text()).toBe(201);
  const uploaded = (await upRes.json()) as { path: string; mimeType: string };
  const attRes = await rest(v, admin, `/api/notes/${encodeURIComponent(skill.id)}/attachments`, {
    method: "POST",
    body: JSON.stringify({ path: uploaded.path, mimeType: uploaded.mimeType }),
  });
  expect(attRes.status, await attRes.clone().text()).toBe(201);
  const att = (await attRes.json()) as any;
  const rev1 = attRes.headers.get("x-parachute-skills-rev-after")!;
  expect(rev1).toMatch(/^[0-9a-f]{64}$/);
  expect(rev1).not.toBe(revAfterCreate);

  // Ordinary note linking directly to the skill
  const n1 = await createNote(v, {
    path: "Notes/Overview",
    content: "Ordinary overview note referencing [[Skills/How We Work]].",
    tags: ["note"],
  });

  return { v, admin, reader, skill, att, n1, n2, rev1 };
}

describe("C3: auth permissions.skills_pin validation", () => {
  it("refuses malformed skills_pin values with 401 on REST and MCP (fail closed)", async () => {
    const v = freshVault("spin-auth");
    await createNote(v, { path: "Notes/Hello", content: "hello" });

    for (const bad of [null, "", "all", "NONE", "A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64), 123, true, [], {}]) {
      const tok = await mintToken({
        vault: v,
        scopes: `vault:${v}:read`,
        permissions: { skills_pin: bad },
      });
      const r = await rest(v, tok, "/api/notes?limit=1");
      expect(r.status, `REST skills_pin=${JSON.stringify(bad)}`).toBe(401);
      const m = await mcpRpc(v, tok, "tools/list");
      expect(m.status, `MCP skills_pin=${JSON.stringify(bad)}`).toBe(401);
    }
  });

  it("still refuses unknown permissions even when skills_pin is valid", async () => {
    const v = freshVault("spin-unk");
    await createNote(v, { path: "Notes/Hello", content: "hello" });

    const tok = await mintToken({
      vault: v,
      scopes: `vault:${v}:read`,
      permissions: { skills_pin: "none", write_tags: ["note"] },
    });
    expect((await rest(v, tok, "/api/notes?limit=1")).status).toBe(401);
    expect((await mcpRpc(v, tok, "tools/list")).status).toBe(401);
  });
});

describe("C3: GET /api/skills & if_skills_rev preconditions", () => {
  it("returns atomic { rev, skills } snapshot, refuses tag-limited keys and mismatched pins, and tracks edits", async () => {
    const { v, admin, reader, skill, rev1 } = await seedVaultWithSkill();

    // Unpinned read succeeds
    const snap1Res = await rest(v, admin, "/api/skills");
    expect(snap1Res.status).toBe(200);
    expect(snap1Res.headers.get("cache-control")).toBe("no-store");
    const snap1 = (await snap1Res.json()) as any;
    expect(snap1.rev).toBe(rev1);
    expect(snap1.skills).toHaveLength(1);
    expect(snap1.skills[0]).toMatchObject({
      id: skill.id,
      path: "Skills/How We Work",
      body: expect.stringContaining(CANARY_V1),
      last_updated_by: "owner-1",
    });
    expect(snap1.skills[0].links).toEqual([expect.objectContaining({ target_path: "Guides/Target" })]);

    // Pinned token with matching rev succeeds
    const pinnedMatch = await reader(rev1);
    const snapMatch = await rest(v, pinnedMatch, "/api/skills");
    expect(snapMatch.status).toBe(200);
    expect((await snapMatch.json() as any).rev).toBe(rev1);

    // Pinned token with "none" or stale rev is refused 403 skills_withheld without leaking rev or text
    for (const pin of ["none", "0".repeat(64)]) {
      const tok = await reader(pin);
      const r = await rest(v, tok, "/api/skills");
      expect(r.status).toBe(403);
      const text = await r.text();
      expect(text).not.toContain(CANARY_V1);
      expect(text).not.toContain(rev1);
      expect(JSON.parse(text)).toMatchObject({ error_type: "skills_withheld", withheld: true });
    }

    // Tag-limited key (grant-narrowed) is refused GET /api/skills with 403 tag_scope_violation
    const grantRes = await op(v, "/api/grants/guide-only", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grantee: "key:guide-only",
        types: { guide: ["read"] },
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    expect(grantRes.status, await grantRes.clone().text()).toBe(201);
    const scopedTok = await mintToken({
      vault: v,
      scopes: `vault:${v}:read`,
      clientId: "parachute-app-key",
      key: { name: "guide-only", kind: "agent" },
      permissions: { app_key: "guide-only", grant: "guide-only" },
    });
    const scopedRes = await rest(v, scopedTok, "/api/skills");
    expect(scopedRes.status).toBe(403);
    const scopedText = await scopedRes.text();
    expect(scopedText).not.toContain(CANARY_V1);
    expect(JSON.parse(scopedText)).toMatchObject({ error_type: "tag_scope_violation" });

    // Editing an ordinary note does NOT change skillsRev
    await createNote(v, { path: "Notes/Unrelated", content: "nothing to do with skills" });
    const snapUnchanged = (await (await rest(v, admin, "/api/skills")).json()) as any;
    expect(snapUnchanged.rev).toBe(rev1);

    // REST PATCH with stale if_skills_rev → 409 skills_changed
    const badPatch = await rest(v, admin, `/api/notes/${encodeURIComponent(skill.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ content: CANARY_V2, if_skills_rev: "f".repeat(64), force: true }),
    });
    expect(badPatch.status).toBe(409);
    expect(await badPatch.json()).toMatchObject({ error_type: "skills_changed", current_skills_rev: rev1 });

    // Pinned-mismatched caller sending stale if_skills_rev on an ordinary note gets 409 WITHOUT leaking current_skills_rev
    const pinnedStale = await reader("0".repeat(64));
    const noLeakConflict = await rest(v, pinnedStale, "/api/notes", {
      method: "POST",
      body: JSON.stringify({ path: "Notes/Try", content: "ordinary", if_skills_rev: "f".repeat(64) }),
    });
    expect(noLeakConflict.status).toBe(409);
    const noLeakJson = (await noLeakConflict.json()) as any;
    expect(noLeakJson.error_type).toBe("skills_changed");
    expect(noLeakJson.current_skills_rev).toBeUndefined();
    expect(JSON.stringify(noLeakJson)).not.toContain(rev1);

    // REST PATCH with matching if_skills_rev → 200 with skills_rev_after + header
    const okPatch = await rest(v, admin, `/api/notes/${encodeURIComponent(skill.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ content: `Updated rules.\n${CANARY_V2}`, if_skills_rev: rev1, force: true }),
    });
    expect(okPatch.status).toBe(200);
    const patched = (await okPatch.json()) as any;
    const rev2 = patched.skills_rev_after as string;
    expect(rev2).toMatch(/^[0-9a-f]{64}$/);
    expect(rev2).not.toBe(rev1);
    expect(okPatch.headers.get("x-parachute-skills-rev-after")).toBe(rev2);

    // MCP update-record with stale if_skills_rev → skills_changed refusal; with rev2 → succeeds with skills_rev_after
    refused(
      await mcpCall(v, admin, "update-record", { id: skill.id, body: "nope", force: true, if_skills_rev: rev1 }),
      "skills_changed",
    );
    const mcpOk = await mcpCall(v, admin, "update-record", { id: skill.id, body: `MCP updated.\n${CANARY_V2}`, force: true, if_skills_rev: rev2 });
    expect(mcpOk.result?.isError ?? false, JSON.stringify(mcpOk)).toBe(false);
    const mcpParsed = JSON.parse(mcpText(mcpOk));
    expect(mcpParsed.skills_rev_after).toMatch(/^[0-9a-f]{64}$/);
    expect(mcpParsed.skills_rev_after).not.toBe(rev2);
  });
});

describe("C3: fail-closed zero-leak sweep across all vault read surfaces", () => {
  it("a pinned member's update-note creates a missing note (if_missing) and still can't reach a hidden skill", async () => {
    const { v, admin, reader, skill } = await seedVaultWithSkill();
    const tok = await reader("none");
    const made = await mcpCall(v, tok, "update-note", { id: "Notes/Upserted", content: "made by a member", if_missing: "create" });
    expect(made.result?.isError ?? false, JSON.stringify(made)).toBe(false);
    const got = await rest(v, admin, `/api/notes/${encodeURIComponent("Notes/Upserted")}`, { method: "GET" });
    expect(got.status).toBe(200);

    for (const ref of [{ id: skill.id }, { id: "Skills/How We Work" }]) {
      const res = await mcpCall(v, tok, "update-note", { ...ref, content: "overwritten", force: true });
      expect(mcpText(res)).not.toContain(CANARY_V1);
    }
    const after = await rest(v, admin, `/api/notes/${encodeURIComponent(skill.id)}`, { method: "GET" });
    expect(((await after.json()) as any).content).toContain(CANARY_V1);
  });

  it("a withheld pass's REST aggregate counts every record but the skills, and a matching pin counts them all", async () => {
    const { v, admin, reader, rev1 } = await seedVaultWithSkill();
    // Schema 34: `parachute/skill` is a hidden built-in, which an unnamed query leaves out (core rest/parse.ts
    // `excludeHiddenTypes`), so the rollup asks for hidden types: the skill is in the admin's count, out of a withheld one.
    const agg = async (tok: string, q: string) => {
      const res = await rest(v, tok, `/api/notes?include_hidden=true&${q}`, { method: "GET" });
      expect(res.status, await res.clone().text()).toBe(200);
      return (await res.json()) as Array<{ group: string | null; value: number }>;
    };
    const total = (await agg(admin, "aggregate[op]=count"))[0]!.value;
    expect((await agg(await reader(rev1), "aggregate[op]=count"))[0]!.value).toBe(total);
    expect((await agg(await reader("none"), "aggregate[op]=count"))[0]!.value).toBe(total - 1);
    // (the owner's rollup names the skill's group, so its absence below is the withholding, not the grouping)
    expect((await agg(admin, "aggregate[group_by]=tag&aggregate[op]=count")).some((r) => r.group === "parachute/skill")).toBe(true);
    const byTag = await agg(await reader("none"), "aggregate[group_by]=tag&aggregate[op]=count");
    expect(byTag.some((r) => r.group === "parachute/skill")).toBe(false);
    expect(byTag.some((r) => r.group === "note")).toBe(true);
  });

  it("hides skill text, metadata, attachments, tickets, links, tags, history, export, view, doctor, and Skills extension on pin='none' and stale pin", async () => {
    const { v, admin, reader, skill, att, n1, n2, rev1 } = await seedVaultWithSkill();

    // 1. Positive baseline: with matching pin === rev1, the member CAN see the skill and download its attachment
    const matchTok = await reader(rev1);
    const matchList = await mcpCall(v, matchTok, "query-records", { type: "parachute/skill", include_body: true });
    expect(mcpText(matchList)).toContain(CANARY_V1);

    // Mint an attachment download ticket while rev1 still matches (for TOCTOU check after edit)
    const ticketMcp = await mcpCall(v, matchTok, "attachment-url", { action: "download", attachment_id: att.id });
    expect(ticketMcp.result?.isError ?? false, JSON.stringify(ticketMcp)).toBe(false);
    const ticketBeforeEdit = JSON.parse(mcpText(ticketMcp)) as { url: string };
    const ticketPath = new URL(ticketBeforeEdit.url).pathname;

    // Matching pin sees the skill via 2026-07-28 Skills extension
    const extMatch = await modernRpc(v, matchTok, "skills/list");
    expect(extMatch.status).toBe(200);
    expect(JSON.stringify(extMatch.json)).toContain("how-we-work");
    const extReadMatch = await modernRpc(v, matchTok, "resources/read", { uri: "skill://vault/how-we-work/SKILL.md" });
    expect(extReadMatch.status).toBe(200);
    expect(JSON.stringify(extReadMatch.json)).toContain(CANARY_V1);

    // 2. Owner edits the skill → rev changes from rev1 to rev2. Now BOTH `skills_pin: "none"` AND `matchTok` (still carrying rev1!) are withheld!
    const editRes = await rest(v, admin, `/api/notes/${encodeURIComponent(skill.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ content: `Changed rules.\n${CANARY_V2}\nSee [[Guides/Target]].`, force: true }),
    });
    expect(editRes.status).toBe(200);

    // Spending the ticket minted BEFORE the edit must now fail with 404 (zero bytes leaked!)
    const spentAfterEdit = await SELF.fetch(`https://vault.test${ticketPath}`);
    expect(spentAfterEdit.status).toBe(404);
    expect(await spentAfterEdit.text()).not.toContain(ATT_CANARY);

    const noneTok = await reader("none");
    for (const [label, tok] of [
      ["skills_pin='none'", noneTok],
      ["stale skills_pin=rev1", matchTok],
    ] as const) {
      const assertNoCanary = (surface: string, raw: string, allowMention = false) => {
        expect(raw, `${label} leaked V1 on ${surface}`).not.toContain(CANARY_V1);
        expect(raw, `${label} leaked V2 on ${surface}`).not.toContain(CANARY_V2);
        expect(raw, `${label} leaked attachment on ${surface}`).not.toContain(ATT_CANARY);
        if (!allowMention) expect(raw, `${label} leaked skill path on ${surface}`).not.toContain("Skills/How We Work");
      };

      // REST list / search / tag=skill / by-id / versions / deleted / expand_links
      const restAll = await rest(v, tok, "/api/notes?include_content=true");
      expect(restAll.status).toBe(200);
      const restAllText = await restAll.text();
      assertNoCanary("GET /api/notes", restAllText, true);
      expect((JSON.parse(restAllText) as any[]).map((n) => n.id)).not.toContain(skill.id);

      const restSkillTag = await rest(v, tok, "/api/notes?tag=parachute%2Fskill&include_content=true");
      expect(restSkillTag.status).toBe(200);
      expect(restSkillTag.headers.get("x-parachute-skills-withheld")).toBe("true");
      expect(await restSkillTag.json()).toEqual([]);

      const restSearch = await rest(v, tok, `/api/notes?search=${encodeURIComponent(CANARY_V2)}&include_content=true`);
      expect(restSearch.status).toBe(200);
      assertNoCanary("GET /api/notes?search", await restSearch.text());

      const restById = await rest(v, tok, `/api/notes/${encodeURIComponent(skill.id)}`);
      expect(restById.status).toBe(404);
      assertNoCanary("GET /api/notes/:id", await restById.text());

      const restVersions = await rest(v, tok, `/api/notes/${encodeURIComponent(skill.id)}/versions`);
      expect(restVersions.status).toBe(404);
      assertNoCanary("GET /api/notes/:id/versions", await restVersions.text());

      const restDeleted = await rest(v, tok, "/api/notes/deleted");
      expect(restDeleted.status).toBe(404);

      for (const mode of ["summary", "full"]) {
        const exp = await rest(v, tok, `/api/notes/${encodeURIComponent(n1.id)}?expand_links=${mode}`);
        expect(exp.status).toBe(200);
        const expText = await exp.text();
        assertNoCanary(`GET /api/notes/:n1?expand_links=${mode}`, expText, true);
        const expJson = JSON.parse(expText);
        expect(expJson.expandedLinks ?? expJson.links ?? []).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ id: skill.id })]),
        );
      }

      // REST tags & find-path
      const tagsRes = await rest(v, tok, "/api/tags");
      expect(tagsRes.status).toBe(200);
      const tagsJson = (await tagsRes.json()) as any[];
      const skillTagEntry = tagsJson.find((t) => t.name === "parachute/skill");
      expect(skillTagEntry?.note_count ?? 0).toBe(0);

      const singleTagRes = await rest(v, tok, "/api/tags/parachute%2Fskill");
      if (singleTagRes.status === 200) {
        const singleTag = (await singleTagRes.json()) as any;
        expect(singleTag.note_count ?? 0).toBe(0);
      }

      const pathToSkill = await rest(v, tok, `/api/find-path?source=${encodeURIComponent(n1.id)}&target=${encodeURIComponent(skill.id)}`);
      expect(pathToSkill.status).toBe(404);

      const pathViaSkill = await rest(v, tok, `/api/find-path?source=${encodeURIComponent(n1.id)}&target=${encodeURIComponent(n2.id)}`);
      expect(pathViaSkill.status).toBe(200);
      expect(await pathViaSkill.json()).toBeNull();

      // REST vault-info & doctor
      const vaultInfo = await rest(v, tok, "/api/vault");
      expect(vaultInfo.status).toBe(200);
      const viText = await vaultInfo.text();
      assertNoCanary("GET /api/vault", viText);
      expect(JSON.parse(viText).skills_withheld).toBe(true);

      const docRes = await rest(v, tok, "/api/doctor");
      expect(docRes.status).toBe(200);
      assertNoCanary("GET /api/doctor", await docRes.text());

      const docDeep = await rest(v, tok, "/api/doctor?deep=true");
      expect(docDeep.status).toBe(403);

      // REST storage direct byte-serve
      const storageKey = String(att.path ?? "").replace(/^\/?storage\//, "");
      expect(storageKey.length).toBeGreaterThan(0);
      const stRes = await rest(v, tok, `/api/storage/${storageKey}`);
      expect(stRes.status).toBe(404);
      assertNoCanary("GET /api/storage", await stRes.text());

      // REST export (tarball)
      const expTar = await rest(v, tok, "/api/export");
      expect(expTar.status).toBe(200);
      expect(expTar.headers.get("x-parachute-skills-withheld")).toBe("true");
      const tarText = new TextDecoder().decode(new Uint8Array(await expTar.arrayBuffer()));
      expect(tarText).toContain("Ordinary overview note");
      assertNoCanary("GET /api/export", tarText, true);
      expect(tarText).not.toContain("Skills/How We Work.md");

      // View route
      const viewRes = await rest(v, tok, `/view/${encodeURIComponent(skill.id)}`);
      expect(viewRes.status).toBe(404);
      assertNoCanary("GET /view/:id", await viewRes.text());

      // MCP initialize drops ## Skills
      const init = await mcpRpc(v, tok, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      });
      expect(init.status).toBe(200);
      const instr = String(init.json?.result?.instructions ?? "");
      expect(instr).not.toContain("## Skills");
      assertNoCanary("MCP initialize", instr);

      // MCP query-records: type=parachute/skill returns withheld envelope
      const qSkill = await mcpCall(v, tok, "query-records", { type: "parachute/skill", include_body: true });
      const qSkillJson = JSON.parse(mcpText(qSkill));
      expect(qSkillJson.withheld).toBe(true);
      expect(qSkillJson.records ?? qSkillJson.notes).toEqual([]);
      assertNoCanary("MCP query-records type=skill", JSON.stringify(qSkill));

      // MCP query-records: list, by id, search, expand_links, lines/find, aggregate, versions
      for (const [qName, qArgs, allowMention] of [
        ["list", { include_body: true }, true],
        ["by id", { id: skill.id, include_body: true }, false],
        ["search", { search: CANARY_V2, include_body: true }, false],
        ["expand_links full", { id: n1.id, expand_links: "full" }, true],
        ["expand_links summary", { id: n1.id, expand_links: "summary" }, true],
        ["lines", { id: skill.id, lines: { start: 1, end: 50 } }, false],
        ["find", { id: skill.id, find: CANARY_V2 }, false],
        ["aggregate", { aggregate: { by: "tag" } }, false],
        ["versions", { versions: { id: skill.id } }, false],
      ] as [string, Record<string, unknown>, boolean][]) {
        const ans = await mcpCall(v, tok, "query-records", qArgs);
        assertNoCanary(`MCP query-records (${qName})`, JSON.stringify(ans), allowMention);
      }

      // MCP create-record with if_exists: "ignore" must not leak the hidden skill (refuses path_conflict, no body/id)
      const ifExistsAns = await mcpCall(v, tok, "create-record", {
        path: "Skills/How We Work",
        body: "harmless",
        if_exists: "ignore",
      });
      assertNoCanary("MCP create-record if_exists=ignore", JSON.stringify(ifExistsAns), true);
      expect(JSON.stringify(ifExistsAns)).not.toContain(skill.id);
      expect(ifExistsAns.result?.isError).toBe(true);
      expect(ifExistsAns.result?.structuredContent?.error_type).toBe("path_conflict");

      // MCP vault-info, doctor, read-attachment, attachment-url, list-types, find-path
      const mcpVi = await mcpCall(v, tok, "vault-info");
      assertNoCanary("MCP vault-info", JSON.stringify(mcpVi));
      expect(JSON.parse(mcpText(mcpVi)).skills_withheld).toBe(true);

      const mcpDoc = await mcpCall(v, tok, "doctor");
      assertNoCanary("MCP doctor", JSON.stringify(mcpDoc));

      const mcpReadAtt = await mcpCall(v, tok, "read-attachment", { attachment_id: att.id });
      assertNoCanary("MCP read-attachment", JSON.stringify(mcpReadAtt));
      expect(mcpReadAtt.result?.isError).toBe(true);

      const mcpAttUrl = await mcpCall(v, tok, "attachment-url", { action: "download", attachment_id: att.id });
      assertNoCanary("MCP attachment-url", JSON.stringify(mcpAttUrl));
      expect(mcpAttUrl.result?.isError).toBe(true);

      const mcpPath = await mcpCall(v, tok, "find-path", { source: n1.id, target: n2.id });
      assertNoCanary("MCP find-path via skill", JSON.stringify(mcpPath));
      expect(mcpPath.result?.isError ?? false).toBe(false);
      expect(JSON.parse(mcpText(mcpPath))).toBeNull();

      const mcpPathToSkill = await mcpCall(v, tok, "find-path", { source: n1.id, target: skill.id });
      assertNoCanary("MCP find-path to skill", JSON.stringify(mcpPathToSkill));
      expect(JSON.parse(mcpText(mcpPathToSkill))).toBeNull();

      // Skills extension: skills/list + resources/read
      const sList = await modernRpc(v, tok, "skills/list");
      expect(sList.status).toBe(200);
      assertNoCanary("skills/list", JSON.stringify(sList.json));
      expect(JSON.stringify(sList.json)).not.toContain("how-we-work");

      const sRead = await modernRpc(v, tok, "resources/read", { uri: "skill://vault/how-we-work/SKILL.md" });
      assertNoCanary("resources/read skill://vault/...", JSON.stringify(sRead.json));
      expect(sRead.json?.error).toBeDefined();
    }
  });

  it("omits withheld skills from live SSE snapshot", async () => {
    const { v, reader, skill } = await seedVaultWithSkill();
    const noneTok = await reader("none");
    const ac = new AbortController();
    const res = await SELF.fetch(`${base(v)}/api/subscribe`, {
      headers: { Authorization: `Bearer ${noneTok}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    const bodyReader = res.body!.getReader();
    const dec = new TextDecoder();
    let seen = "";
    try {
      for (let i = 0; i < 10; i++) {
        const { value, done } = await bodyReader.read();
        if (done) break;
        seen += dec.decode(value, { stream: true });
        if (seen.includes("event: snapshot") && seen.includes("\n\n")) break;
      }
    } finally {
      ac.abort();
      await bodyReader.cancel().catch(() => {});
    }
    expect(seen).toContain("event: snapshot");
    const dataLine = seen.split("\n").find((l) => l.startsWith("data: "));
    expect(dataLine).toBeDefined();
    const snap = JSON.parse(dataLine!.slice("data: ".length)) as { notes: { id: string; path: string | null }[] };
    expect(snap.notes.map((n) => n.path)).toContain("Notes/Overview");
    expect(snap.notes.map((n) => n.id)).not.toContain(skill.id);
    expect(seen).not.toContain(CANARY_V1);
  });
});
