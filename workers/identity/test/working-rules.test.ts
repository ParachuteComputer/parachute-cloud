/**
 * T-641 Slice C4: shared-vault working-rules opt-in (`vault_words.follows`), `GET/PUT /account/vaults/<v>/brief`,
 * `/account/shared-vault` review/consent section, owner per-member status (`GET /account/vaults/<v>/people` + page),
 * `BriefVault.skills` + `list-vaults` `to_review`, and `permissions.skills_pin` on every account-door hop to a
 * shared vault (including fan-out queries).
 *
 * The identity worker runs in real workerd with real D1 (including migration 0039); `VAULT_SERVICE` implements the
 * exact `GET /api/skills` snapshot + fail-closed `permissions.skills_pin` enforcement contract verified in
 * `workers/vault/test/skills-pin.test.ts` and records every hop's decoded JWT claims.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import worker from "../src/index.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { signAccessToken } from "../src/tokens.ts";
import { MAX_PAGE_RULES_CHARS, SHOW_WORKING_RULES_UI } from "../src/vault-words.ts";
import { deleteVaultD1Rows } from "../src/vaults.ts";
import { ISSUER, decodeJwtPayload, seedOwnWebClient, seedSession, seedUser, seedVault } from "./helpers.ts";

interface MockSkill {
  id: string;
  path: string;
  name: string;
  body: string;
  description?: string;
  updated_at?: string;
  last_updated_by?: string | null;
  links?: Array<{ target_id: string; target_path: string | null; relationship: string }>;
}

interface RecordedHop {
  method: string;
  path: string;
  vault: string;
  claims: Record<string, any>;
  body: any;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function computeSnapshot(list: MockSkill[]) {
  const sorted = [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const items = await Promise.all(
    sorted.map(async (s) => {
      const hash = await sha256Hex(JSON.stringify({ id: s.id, path: s.path, body: s.body, description: s.description ?? "", links: s.links ?? [] }));
      return {
        id: s.id,
        path: s.path,
        name: s.name,
        hash,
        fields: s.description ? { description: s.description } : {},
        body: s.body,
        links: s.links ?? [],
        updated_at: s.updated_at ?? "2026-12-09T12:00:00.000Z",
        last_updated_by: s.last_updated_by ?? null,
      };
    }),
  );
  const rev = await sha256Hex(JSON.stringify(items.map((x) => ({ id: x.id, hash: x.hash }))));
  return { rev, skills: items };
}

function app() {
  const hops: RecordedHop[] = [];
  const skillsByVault = new Map<string, MockSkill[]>();
  const skillsDown = new Set<string>();

  const e = {
    ...env,
    VAULT_SERVICE: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const text = await req.clone().text();
        const auth = req.headers.get("authorization") ?? "";
        const claims: Record<string, any> = auth.startsWith("Bearer ") ? decodeJwtPayload(auth.slice(7)) : {};
        let body: any = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {}
        const vault = String(claims.aud ?? "").replace(/^vault\./, "");
        const path = new URL(req.url).pathname;
        hops.push({ method: req.method, path, vault, claims, body });

        if (path.endsWith("/api/internal/member-cut") || path.includes("/api/internal/")) {
          return Response.json({ ok: true });
        }
        if (path.endsWith("/api/skills")) {
          if (skillsDown.has(vault)) return Response.json({ error: "unavailable" }, { status: 503 });
          const snap = await computeSnapshot(skillsByVault.get(vault) ?? []);
          const pin = claims.permissions?.skills_pin;
          if (pin !== undefined && (pin === "none" || pin !== snap.rev)) {
            return Response.json({ error: "Forbidden", error_type: "skills_withheld", withheld: true }, { status: 403 });
          }
          return Response.json(snap, { headers: { "cache-control": "no-store" } });
        }
        if (path.endsWith("/api/writers")) {
          return Response.json({ writers: [] });
        }
        if (path.endsWith("/api/attachments/preflight")) {
          return Response.json({ max_bytes: 1024 * 1024 });
        }
        if (path.endsWith("/api/attachments/staged")) {
          return Response.json({
            ticket_id: "tk-1",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            state_expires_at: new Date(Date.now() + 60_000).toISOString(),
            mime_type: "text/plain",
          });
        }
        if (path.endsWith("/mcp")) {
          const toolName = body?.params?.name;
          const args = body?.params?.arguments ?? {};
          const snap = await computeSnapshot(skillsByVault.get(vault) ?? []);
          const pin = claims.permissions?.skills_pin;
          const withheld = pin !== undefined && (pin === "none" || pin !== snap.rev);
          if (toolName === "query-records" || toolName === "query-notes") {
            if (args.type === "skill" || args.tag === "skill") {
              if (withheld) {
                return Response.json({
                  jsonrpc: "2.0",
                  id: body?.id ?? 1,
                  result: { content: [{ type: "text", text: JSON.stringify({ records: [], withheld: true }) }] },
                });
              }
              return Response.json({
                jsonrpc: "2.0",
                id: body?.id ?? 1,
                result: { content: [{ type: "text", text: JSON.stringify({ records: snap.skills }) }] },
              });
            }
            const ordinary = [{ id: `ord-${vault}`, path: `Notes/Hello-${vault}`, content: "ordinary note", createdBy: null, lastUpdatedBy: null }];
            const visible = withheld ? ordinary : [...ordinary, ...snap.skills];
            return Response.json({
              jsonrpc: "2.0",
              id: body?.id ?? 1,
              result: { content: [{ type: "text", text: JSON.stringify({ records: visible }) }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body?.id ?? 1,
            result: { content: [{ type: "text", text: JSON.stringify({ ok: true, vault, skills_withheld: withheld }) }] },
          });
        }
        return Response.json([]);
      },
    },
  };

  const call = async (
    path: string,
    init: { method?: string; auth?: string; body?: unknown; origin?: string; cookie?: string; form?: Record<string, string> } = {},
  ) => {
    const body = init.form
      ? new URLSearchParams(init.form).toString()
      : init.body === undefined
        ? undefined
        : JSON.stringify(init.body);
    const res = await worker.fetch(
      new Request(`${ISSUER}${path}`, {
        method: init.method ?? "GET",
        headers: {
          ...(init.auth ? { authorization: init.auth } : {}),
          ...(init.form
            ? { "content-type": "application/x-www-form-urlencoded" }
            : body !== undefined
              ? { "content-type": "application/json", accept: "application/json, text/event-stream" }
              : {}),
          ...(init.origin ? { origin: init.origin } : {}),
          ...(init.cookie ? { cookie: init.cookie } : {}),
        },
        body,
      }),
      e as never,
    );
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };

  const rpc = (bearer: string, method: string, params?: unknown) =>
    call("/account/mcp", { method: "POST", auth: bearer, body: { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) } });
  const brief = async (bearer: string) =>
    (await rpc(bearer, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } })).json.result
      .instructions as string;
  const tool = async (bearer: string, name: string, args: Record<string, unknown> = {}) => {
    const r = (await rpc(bearer, "tools/call", { name, arguments: args })).json.result;
    if (r.isError) return { refused: r.structuredContent as Record<string, any> };
    return JSON.parse(r.content[0].text);
  };

  return { call, rpc, brief, tool, hops, skillsByVault, skillsDown };
}

let seq = 0;
const uniq = (p: string) => `${p}${Date.now().toString(36)}${seq++}`;

async function accountBearer(userId: string, clientId = ACCOUNT_TOKEN_CLIENT_ID) {
  const s = await signAccessToken(env.DB, {
    sub: userId,
    scopes: [`account:${userId}:admin`],
    audience: ACCOUNT_TOKEN_AUDIENCE,
    clientId,
    issuer: ISSUER,
    vaultScope: [],
    ttlSeconds: 600,
    emailVerified: true,
  });
  return `Bearer ${s.token}`;
}

async function aiBearer(userId: string, grant: "read" | "write" = "write") {
  const s = await signAccessToken(env.DB, {
    sub: userId,
    scopes: [`account:${userId}:vaults:*:${grant}`],
    audience: ACCOUNT_TOKEN_AUDIENCE,
    clientId: "claude-ai",
    issuer: ISSUER,
    vaultScope: [],
    ttlSeconds: 600,
    emailVerified: true,
  });
  return `Bearer ${s.token}`;
}

async function vaultBearer(userId: string, vault: string, verbs: string[], clientId = "parachute-app") {
  const s = await signAccessToken(env.DB, {
    sub: userId,
    scopes: verbs.map((v) => `vault:${vault}:${v}`),
    audience: `vault.${vault}`,
    clientId,
    issuer: ISSUER,
    vaultScope: [vault],
    ttlSeconds: 600,
    emailVerified: true,
  });
  return `Bearer ${s.token}`;
}

async function person(name: string) {
  const email = `${uniq(name)}@example.com`;
  const { id } = await seedUser(email);
  return { id, email, auth: await accountBearer(id) };
}

async function inviteAndAccept(a: ReturnType<typeof app>, ownerAuth: string, v: string, email: string, name: string, from = "Tester A") {
  const made = await a.call(`/account/vaults/${v}/invites`, { method: "POST", auth: ownerAuth, body: { email, name, can: "write", from } });
  expect(made.status, JSON.stringify(made.json)).toBe(201);
  const code = made.headers.get("x-parachute-dev-invite-link")!.split("#")[1]!;
  const joined = await a.call("/account/invites/join", { method: "POST", body: { code } });
  const ok = await a.call("/account/invites/accept", {
    method: "POST",
    body: { code, signin_code: joined.headers.get("x-parachute-dev-magic-code")! },
    origin: ISSUER,
  });
  expect(ok.status, JSON.stringify(ok.json)).toBe(200);
}

describe("C4: shared-vault working rules end-to-end", () => {
  test("pins a member's hops to a shared vault, never the owner's; open session immediately gets withheld on owner edit or member Stop", async () => {
    const a = app();
    const owner = await person("tess");
    const member = await person("cousin");
    const solo = uniq("journal");
    const novel = uniq("novel");
    await seedVault(solo, owner.id);
    await seedVault(novel, owner.id);

    const SECRET_V1 = "RULE_V1_FILE_CHARACTERS_UNDER_CHARACTERS";
    const SECRET_V2 = "RULE_V2_HOSTILE_OR_CHANGED_EDIT";
    a.skillsByVault.set(novel, [
      {
        id: "sk1",
        path: "Skills/How we work",
        name: "how-we-work",
        body: `Draft chapters carefully. ${SECRET_V1}`,
        description: "How we work on the novel",
        last_updated_by: owner.id,
        links: [{ target_id: "g1", target_path: "Guides/Status labels", relationship: "links_to" }],
      },
    ]);
    const snap1 = await computeSnapshot(a.skillsByVault.get(novel)!);

    // Owner invites member; the owner follows nothing, the member starts with none
    await inviteAndAccept(a, owner.auth, novel, member.email, "Cousin", "Tester A");

    // Fan-out query by owner: no skills_pin on either vault. Their own shared vault's skills are their own instructions.
    const ownerAi = await aiBearer(owner.id);
    a.hops.length = 0;
    const fanOut = await a.tool(ownerAi, "query-records", { include_body: true });
    expect(fanOut.vaults_queried.sort()).toEqual([novel, solo].sort());
    const soloHop = a.hops.find((h) => h.vault === solo && h.path.endsWith("/mcp"))!;
    const novelOwnerHop = a.hops.find((h) => h.vault === novel && h.path.endsWith("/mcp"))!;
    expect(soloHop.claims.permissions?.skills_pin).toBeUndefined();
    expect(novelOwnerHop.claims.permissions?.skills_pin).toBeUndefined();
    const ownerSkills = await a.tool(ownerAi, "query-records", { vault: novel, type: "skill", include_body: true });
    expect(JSON.stringify(ownerSkills)).toContain(SECRET_V1);

    // Member's AI session (opened BEFORE following, reused throughout!)
    const memberAi = await aiBearer(member.id);
    const briefBefore = await a.brief(memberAi);
    expect(briefBefore).not.toContain("they follow its working rules");
    expect(briefBefore).not.toContain("working rules changed");

    // Member's read before following sends skills_pin="none" and gets withheld (zero skill text)
    a.hops.length = 0;
    const readBefore = await a.tool(memberAi, "query-records", { vault: novel, type: "skill" });
    expect(a.hops.find((h) => h.vault === novel && h.path.endsWith("/mcp"))!.claims.permissions?.skills_pin).toBe("none");
    expect(readBefore.results[0].records).toEqual({ records: [], withheld: true });
    expect(JSON.stringify(readBefore)).not.toContain(SECRET_V1);

    // Owner's per-member status: initially "not using them"
    const p0 = await a.call(`/account/vaults/${novel}/people`, { auth: owner.auth });
    expect(p0.status).toBe(200);
    expect(p0.json.people[0].working_rules).toEqual({ state: "not_using", label: "not using them" });

    // Member follows rev1
    const followOk = await a.call(`/account/vaults/${novel}/brief`, {
      method: "PUT",
      auth: member.auth,
      body: { follow: snap1.rev },
    });
    expect(followOk.status, JSON.stringify(followOk.json)).toBe(200);
    expect(followOk.json.skills).toMatchObject({ state: "followed", rev: snap1.rev, count: 1 });

    // Owner's per-member status: "uses them"
    const p1 = await a.call(`/account/vaults/${novel}/people`, { auth: owner.auth });
    expect(p1.json.people[0].working_rules).toMatchObject({ state: "using", label: "uses them" });

    // Member's brief and list-vaults now show followed; member's AI read gets skill text
    const briefFollowed = await a.brief(memberAi);
    expect(briefFollowed).toContain("they follow its working rules");
    const listedFollowed = await a.tool(memberAi, "list-vaults");
    expect(listedFollowed.shared[0]).toMatchObject({ name: novel, skills: "followed" });
    expect(listedFollowed.shared[0].to_review).toBeUndefined();

    a.hops.length = 0;
    const readFollowed = await a.tool(memberAi, "query-records", { vault: novel, type: "skill" });
    expect(a.hops.find((h) => h.vault === novel && h.path.endsWith("/mcp"))!.claims.permissions?.skills_pin).toBe(snap1.rev);
    expect(JSON.stringify(readFollowed)).toContain(SECRET_V1);

    // Owner edits the skill → rev1 becomes rev2
    a.skillsByVault.set(novel, [
      {
        id: "sk1",
        path: "Skills/How we work",
        name: "how-we-work",
        body: `Edited rules. ${SECRET_V2}`,
        description: "How we work on the novel",
        last_updated_by: owner.id,
      },
    ]);

    // CRITICAL: already-open memberAi session immediately gets `withheld` (zero skill text) on its very next read!
    const readAfterEdit = await a.tool(memberAi, "query-records", { vault: novel, type: "skill" });
    expect(readAfterEdit.results[0].records).toEqual({ records: [], withheld: true });
    expect(JSON.stringify(readAfterEdit)).not.toContain(SECRET_V1);
    expect(JSON.stringify(readAfterEdit)).not.toContain(SECRET_V2);

    // Member's next brief has `changed` note and NO follow line; list-vaults has skills="changed" + to_review
    const briefChanged = await a.brief(memberAi);
    expect(briefChanged).toContain("its working rules changed since they last read them");
    expect(briefChanged).not.toContain("they follow its working rules");
    const listedChanged = await a.tool(memberAi, "list-vaults");
    expect(listedChanged.shared[0]).toMatchObject({ name: novel, skills: "changed" });
    expect(listedChanged.shared[0].to_review).toContain(`/account/shared-vault?vault=${novel}`);

    // Owner's per-member status: "waiting for them to read your change"
    const p2 = await a.call(`/account/vaults/${novel}/people`, { auth: owner.auth });
    expect(p2.json.people[0].working_rules).toMatchObject({
      state: "changed",
      label: "waiting for them to read your change",
    });

    // Member accepts rev2, then taps Stop → next read in open chat gets zero skill text
    const snap2 = await computeSnapshot(a.skillsByVault.get(novel)!);
    expect((await a.call(`/account/vaults/${novel}/brief`, { method: "PUT", auth: member.auth, body: { follow: snap2.rev } })).status).toBe(200);
    expect(JSON.stringify(await a.tool(memberAi, "query-records", { vault: novel, type: "skill" }))).toContain(SECRET_V2);

    const stopRes = await a.call(`/account/vaults/${novel}/brief`, { method: "PUT", auth: member.auth, body: { follow: null } });
    expect(stopRes.status).toBe(200);
    expect(stopRes.json.skills).toMatchObject({ state: "not_followed" });
    const readAfterStop = await a.tool(memberAi, "query-records", { vault: novel, type: "skill" });
    expect(readAfterStop.results[0].records).toEqual({ records: [], withheld: true });
    expect(JSON.stringify(readAfterStop)).not.toContain(SECRET_V2);

    // Owner's status returns to "not using them"
    const p3 = await a.call(`/account/vaults/${novel}/people`, { auth: owner.auth });
    expect(p3.json.people[0].working_rules).toEqual({ state: "not_using", label: "not using them" });
  }, 30_000);

  test("gates, preconditions (stale rev, from CAS), empty-row preservation, and lifecycle clearing (leave, end, rejoin, delete)", async () => {
    const a = app();
    const owner = await person("owner");
    const member = await person("member");
    const otherVault = uniq("other");
    const shared = uniq("shared");
    await seedVault(shared, owner.id);
    await seedVault(otherVault, member.id);

    a.skillsByVault.set(shared, [
      { id: "sk1", path: "Skills/Rules", name: "rules", body: "v1 body", last_updated_by: owner.id },
    ]);
    const snap1 = await computeSnapshot(a.skillsByVault.get(shared)!);
    await inviteAndAccept(a, owner.auth, shared, member.email, "Member");

    // Gate: AI connection, third-party app account token, third-party app vault token are all refused (403)
    const webApp = (await seedOwnWebClient()).clientId;
    for (const auth of [
      await aiBearer(member.id),
      await accountBearer(member.id, "some-other-app"),
      await vaultBearer(member.id, shared, ["read", "write"], "claude-ai"),
    ]) {
      const r = await a.call(`/account/vaults/${shared}/brief`, { method: "PUT", auth, body: { follow: snap1.rev } });
      expect([401, 403]).toContain(r.status);
    }

    // Stale rev is refused with 409 skills_changed
    const stale = await a.call(`/account/vaults/${shared}/brief`, {
      method: "PUT",
      auth: member.auth,
      body: { follow: "0".repeat(64) },
    });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ error: "skills_changed", current_rev: snap1.rev });

    // `from` with no existing follows is refused 409
    const badFrom0 = await a.call(`/account/vaults/${shared}/brief`, {
      method: "PUT",
      auth: member.auth,
      body: { follow: snap1.rev, from: "a".repeat(64) },
    });
    expect(badFrom0.status).toBe(409);

    // The owner follows nothing on their own vault: their AI always uses its working rules
    const ownerFollow = await a.call(`/account/vaults/${shared}/brief`, { method: "PUT", auth: owner.auth, body: { follow: snap1.rev } });
    expect(ownerFollow.status).toBe(409);
    expect(ownerFollow.json.error).toBe("own_vault");
    const ownerWords = await a.call(`/account/vaults/${shared}/brief`, { auth: owner.auth });
    expect(ownerWords.status).toBe(200);
    expect(ownerWords.json.skills).toBeUndefined();

    // Own Parachute web app CAN set follow
    const byWeb = await a.call(`/account/vaults/${shared}/brief`, {
      method: "PUT",
      auth: await vaultBearer(member.id, shared, ["read"], webApp),
      body: { follow: snap1.rev },
    });
    expect(byWeb.status, JSON.stringify(byWeb.json)).toBe(200);

    // Saving (and clearing!) a label on ANOTHER vault does NOT clear `follows` on `shared`!
    expect((await a.call(`/account/vaults/${otherVault}/brief`, { method: "PUT", auth: member.auth, body: { for: "Personal" } })).status).toBe(200);
    expect((await a.call(`/account/vaults/${otherVault}/brief`, { method: "PUT", auth: member.auth, body: { for: null } })).status).toBe(200);
    const stillFollowed = await a.call(`/account/vaults/${shared}/brief`, { auth: member.auth });
    expect(stillFollowed.json.skills).toMatchObject({ state: "followed", rev: snap1.rev });

    // Atomic `from` CAS: the member's stored revision must be `from`, and the vault's live one `follow`
    a.skillsByVault.set(shared, [
      { id: "sk1", path: "Skills/Rules", name: "rules", body: "v2 body", last_updated_by: owner.id },
    ]);
    const snap2 = await computeSnapshot(a.skillsByVault.get(shared)!);

    const wrongFrom = await a.call(`/account/vaults/${shared}/brief`, {
      method: "PUT",
      auth: member.auth,
      body: { follow: snap2.rev, from: "b".repeat(64) },
    });
    expect(wrongFrom.status).toBe(409);
    expect(wrongFrom.json.error).toBe("skills_changed");

    const rightFrom = await a.call(`/account/vaults/${shared}/brief`, {
      method: "PUT",
      auth: member.auth,
      body: { follow: snap2.rev, from: snap1.rev },
    });
    expect(rightFrom.status).toBe(200);
    expect(rightFrom.json.skills).toMatchObject({ state: "followed", rev: snap2.rev });

    // Leave clears member's `follows`
    const left = await a.call(`/account/vaults/${shared}/membership`, { method: "DELETE", auth: member.auth });
    expect(left.status).toBe(200);
    const afterLeave = await env.DB.prepare("SELECT follows FROM vault_words WHERE user_id = ? AND vault_ref = ?")
      .bind(member.id, shared)
      .first<{ follows: string | null }>();
    expect(afterLeave?.follows ?? null).toBeNull();

    // Rejoin, follow again, then owner Ends member → clears `follows`
    await inviteAndAccept(a, owner.auth, shared, member.email, "Member");
    expect((await a.call(`/account/vaults/${shared}/brief`, { method: "PUT", auth: member.auth, body: { follow: snap2.rev } })).status).toBe(200);
    const ended = await a.call(`/account/vaults/${shared}/people/${member.id}`, { method: "DELETE", auth: owner.auth });
    expect(ended.status).toBe(200);
    const afterEnd = await env.DB.prepare("SELECT follows FROM vault_words WHERE user_id = ? AND vault_ref = ?")
      .bind(member.id, shared)
      .first<{ follows: string | null }>();
    expect(afterEnd?.follows ?? null).toBeNull();

    // Even if a pre-existing stale follows row were somehow present before accept/rejoin, accept clears it!
    await env.DB.prepare("INSERT INTO vault_words (user_id, vault_ref, label, main, follows, updated_at) VALUES (?, ?, NULL, 0, ?, ?)")
      .bind(member.id, shared, JSON.stringify({ rev: snap2.rev, skills: { sk1: snap2.skills[0]!.hash }, at: new Date().toISOString() }), new Date().toISOString())
      .run();
    await inviteAndAccept(a, owner.auth, shared, member.email, "Member");
    const afterRejoin = await env.DB.prepare("SELECT follows FROM vault_words WHERE user_id = ? AND vault_ref = ?")
      .bind(member.id, shared)
      .first<{ follows: string | null }>();
    expect(afterRejoin?.follows ?? null).toBeNull();

    // Vault deletion removes all vault_words rows including follows
    await deleteVaultD1Rows(env.DB, owner.id, shared);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM vault_words WHERE vault_ref = ?").bind(shared).first<number>("n"))).toBe(0);
  }, 30_000);

  // Runs once the page shows working rules again (T-657 hid them): what it must show then.
  test.skipIf(!SHOW_WORKING_RULES_UI)("review page /account/shared-vault: full escaped text, editor names, New/Changed/Removed badges, CSRF + stale rev, oversize guard, and owner view", async () => {
    const a = app();
    const owner = await person("tess");
    const member = await person("cousin");
    const stranger = await person("stranger");
    const novel = uniq("novel");
    await seedVault(novel, owner.id);
    await inviteAndAccept(a, owner.auth, novel, member.email, "Cousin", "Tester A");

    a.skillsByVault.set(novel, [
      {
        id: "sk1",
        path: "Skills/Guide",
        name: "guide",
        body: "Use <script>alert(1)</script> safely.",
        description: "Novel guidelines",
        last_updated_by: owner.id,
        links: [{ target_id: "n1", target_path: "Guides/Status labels", relationship: "links_to" }],
      },
      {
        id: "sk-old",
        path: "Skills/Old",
        name: "old-rule",
        body: "Will be removed later.",
        last_updated_by: owner.id,
      },
    ]);
    const snap1 = await computeSnapshot(a.skillsByVault.get(novel)!);

    const csrf = "csrf-working-rules";
    const memberJar = `parachute_id_session=${await seedSession(member.id)}; parachute_id_csrf=${csrf}`;
    const ownerJar = `parachute_id_session=${await seedSession(owner.id)}; parachute_id_csrf=${csrf}`;
    const strangerJar = `parachute_id_session=${await seedSession(stranger.id)}; parachute_id_csrf=${csrf}`;

    // Stranger gets 404
    expect((await a.call(`/account/shared-vault?vault=${novel}`, { cookie: strangerJar })).status).toBe(404);

    // Member opens page: sees escaped body, editor display name (never email), outbound link note, and Use button
    const p1 = await a.call(`/account/shared-vault?vault=${novel}`, { cookie: memberJar });
    expect(p1.status).toBe(200);
    expect(p1.text).toContain("Working rules for your AI");
    expect(p1.text).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(p1.text).not.toContain("<script>alert(1)</script>");
    expect(p1.text).toContain("Last changed by Tester A");
    expect(p1.text).not.toContain(owner.email);
    expect(p1.text).toContain("Points to 1 other note, which your AI treats as an ordinary note: Guides/Status labels.");
    expect(p1.text).toContain("Use these working rules");
    // User-facing copy avoids jargon ("skill", "revision", "pin")
    expect(p1.text.toLowerCase()).not.toMatch(/\bskill\b|\brevision\b|\bpin\b/);

    // CSRF required on POST
    expect(
      (await a.call("/account/shared-vault", { method: "POST", cookie: memberJar, origin: ISSUER, form: { vault: novel, do: "rules-use", rev: snap1.rev } })).status,
    ).toBe(403);

    // Stale rev on POST is refused 409
    const stalePost = await a.call("/account/shared-vault", {
      method: "POST",
      cookie: memberJar,
      origin: ISSUER,
      form: { __csrf: csrf, vault: novel, do: "rules-use", rev: "0".repeat(64) },
    });
    expect(stalePost.status).toBe(409);

    // Valid POST accepts rev1
    const acceptPost = await a.call("/account/shared-vault", {
      method: "POST",
      cookie: memberJar,
      origin: ISSUER,
      form: { __csrf: csrf, vault: novel, do: "rules-use", rev: snap1.rev },
    });
    expect(acceptPost.status).toBe(200);
    expect(acceptPost.text).toContain("Your AI uses these working rules now.");
    expect(acceptPost.text).toContain("Stop using");

    // Owner opens page: sees Cousin's quiet status "uses them"
    const ownerPage1 = await a.call(`/account/shared-vault?vault=${novel}`, { cookie: ownerJar });
    expect(ownerPage1.status).toBe(200);
    expect(ownerPage1.text).toContain("Cousin's AI: uses them");
    expect(ownerPage1.text).toContain("Your AI always uses your working rules here.");
    expect(ownerPage1.text).not.toContain("Use these working rules");
    expect(ownerPage1.text).not.toContain("Stop using");

    // Owner edits sk1, removes sk-old, adds sk-new → member page shows Changed, New, Removed badges + Read & update
    a.skillsByVault.set(novel, [
      { id: "sk1", path: "Skills/Guide", name: "guide", body: "Updated body.", last_updated_by: owner.id },
      { id: "sk-new", path: "Skills/Brand New", name: "brand-new", body: "Fresh rule.", last_updated_by: owner.id },
    ]);
    const pChanged = await a.call(`/account/shared-vault?vault=${novel}`, { cookie: memberJar });
    expect(pChanged.status).toBe(200);
    expect(pChanged.text).toContain("<strong>Changed</strong>");
    expect(pChanged.text).toContain("<strong>New</strong>");
    expect(pChanged.text).toContain("<strong>Removed</strong>");
    expect(pChanged.text).toContain("Read &amp; update");

    // Owner page shows "waiting for them to read your change"
    const ownerPage2 = await a.call(`/account/shared-vault?vault=${novel}`, { cookie: ownerJar });
    expect(ownerPage2.text).toContain("Cousin's AI: waiting for them to read your change");

    // Member clicks Stop using → page confirms, owner sees "not using them"
    const stopPost = await a.call("/account/shared-vault", {
      method: "POST",
      cookie: memberJar,
      origin: ISSUER,
      form: { __csrf: csrf, vault: novel, do: "rules-stop" },
    });
    expect(stopPost.status).toBe(200);
    expect(stopPost.text).toContain("Your AI is no longer using these working rules.");
    const ownerPage3 = await a.call(`/account/shared-vault?vault=${novel}`, { cookie: ownerJar });
    expect(ownerPage3.text).toContain("Cousin's AI: not using them");

    // Oversized working rules omit the accept button and refuse POST do=rules-use
    a.skillsByVault.set(novel, [
      { id: "sk-huge", path: "Skills/Huge", name: "huge", body: "x".repeat(MAX_PAGE_RULES_CHARS + 10), last_updated_by: owner.id },
    ]);
    const snapHuge = await computeSnapshot(a.skillsByVault.get(novel)!);
    const pHuge = await a.call(`/account/shared-vault?vault=${novel}`, { cookie: memberJar });
    expect(pHuge.status).toBe(200);
    expect(pHuge.text).toContain("too long to show in full");
    expect(pHuge.text).not.toContain('value="rules-use"');
    const hugePost = await a.call("/account/shared-vault", {
      method: "POST",
      cookie: memberJar,
      origin: ISSUER,
      form: { __csrf: csrf, vault: novel, do: "rules-use", rev: snapHuge.rev },
    });
    expect(hugePost.status).toBe(400);
  }, 30_000);

  test.runIf(!SHOW_WORKING_RULES_UI)("T-657: /account/shared-vault hides working rules and says vault; the consent acts, the pin and Leave still work", async () => {
    const a = app();
    const owner = await person("tess");
    const member = await person("cousin");
    const novel = uniq("novel");
    await seedVault(novel, owner.id);
    await inviteAndAccept(a, owner.auth, novel, member.email, "Cousin", "Tester A");
    a.skillsByVault.set(novel, [
      { id: "sk1", path: "Skills/Guide", name: "guide", body: "Rulebodymarker: write in short sentences.", description: "Novel guidelines", last_updated_by: owner.id },
    ]);
    const snap1 = await computeSnapshot(a.skillsByVault.get(novel)!);
    const csrf = "csrf-hidden-rules";
    const memberJar = `parachute_id_session=${await seedSession(member.id)}; parachute_id_csrf=${csrf}`;
    const ownerJar = `parachute_id_session=${await seedSession(owner.id)}; parachute_id_csrf=${csrf}`;
    const hiddenRules = (text: string) => {
      for (const gone of ["Working rules", "working rules", "Rulebodymarker", 'value="rules-use"', 'value="rules-stop"', "Cousin's AI", "People on this"]) expect(text, gone).not.toContain(gone);
      expect(text.toLowerCase()).not.toContain("notebook");
    };

    // The member's page: the vault, what they and their AI can do, Leave; no working rules.
    const p1 = await a.call(`/account/shared-vault?vault=${novel}`, { cookie: memberJar });
    expect(p1.status).toBe(200);
    for (const words of [`<h1>${novel}</h1>`, "A shared vault", "<strong>Your AI</strong>", "A shared vault starts at read", "Let my AI write there too", "Leave this vault"]) expect(p1.text, words).toContain(words);
    hiddenRules(p1.text);
    // The owner's page: no working-rules line, no member status lines.
    const o1 = await a.call(`/account/shared-vault?vault=${novel}`, { cookie: ownerJar });
    expect(o1.status).toBe(200);
    expect(o1.text).toContain("Shared by you.");
    expect(o1.text).not.toContain("Leave this vault");
    hiddenRules(o1.text);

    // Unread, the member's AI is pinned to none on every hop: the vault withholds the rules.
    const memberAi = await aiBearer(member.id);
    const pinOnRead = async () => {
      a.hops.length = 0;
      const read = await a.tool(memberAi, "query-records", { vault: novel, type: "skill" });
      return { pin: a.hops.find((h) => h.vault === novel && h.path.endsWith("/mcp"))!.claims.permissions?.skills_pin, read: JSON.stringify(read) };
    };
    const unread = await pinOnRead();
    expect(unread.pin).toBe("none");
    expect(unread.read).toContain('"withheld":true');
    expect(unread.read).not.toContain("Rulebodymarker");

    // The consent acts still take the person's word (CSRF, a stale rev, an oversize set refused), with the page still quiet.
    expect((await a.call("/account/shared-vault", { method: "POST", cookie: memberJar, origin: ISSUER, form: { vault: novel, do: "rules-use", rev: snap1.rev } })).status).toBe(403);
    expect((await a.call("/account/shared-vault", { method: "POST", cookie: memberJar, origin: ISSUER, form: { __csrf: csrf, vault: novel, do: "rules-use", rev: "0".repeat(64) } })).status).toBe(409);
    const use = await a.call("/account/shared-vault", { method: "POST", cookie: memberJar, origin: ISSUER, form: { __csrf: csrf, vault: novel, do: "rules-use", rev: snap1.rev } });
    expect(use.status).toBe(200);
    expect(use.text).toContain("Your AI uses these working rules now.");
    expect((await pinOnRead()).pin).toBe(snap1.rev);
    expect((await a.call(`/account/vaults/${novel}/people`, { auth: owner.auth })).json.people[0].working_rules).toMatchObject({ state: "using" });
    const stop = await a.call("/account/shared-vault", { method: "POST", cookie: memberJar, origin: ISSUER, form: { __csrf: csrf, vault: novel, do: "rules-stop" } });
    expect(stop.status).toBe(200);
    expect((await pinOnRead()).pin).toBe("none");
    a.skillsByVault.set(novel, [{ id: "sk-huge", path: "Skills/Huge", name: "huge", body: "x".repeat(MAX_PAGE_RULES_CHARS + 10), last_updated_by: owner.id }]);
    const snapHuge = await computeSnapshot(a.skillsByVault.get(novel)!);
    expect((await a.call("/account/shared-vault", { method: "POST", cookie: memberJar, origin: ISSUER, form: { __csrf: csrf, vault: novel, do: "rules-use", rev: snapHuge.rev } })).status).toBe(400);

    // Leave: the owner has none; the member is asked once more, then is out, and the page is no longer theirs.
    expect((await a.call("/account/shared-vault", { method: "POST", cookie: ownerJar, origin: ISSUER, form: { __csrf: csrf, vault: novel, do: "leave-yes" } })).text).toContain("Shared by you.");
    const ask = await a.call("/account/shared-vault", { method: "POST", cookie: memberJar, origin: ISSUER, form: { __csrf: csrf, vault: novel, do: "leave" } });
    expect(ask.status).toBe(200);
    expect(ask.text).toContain(`Leave ${novel}?`);
    expect((await a.call(`/account/shared-vault?vault=${novel}`, { cookie: memberJar })).status).toBe(200); // asking changed nothing
    expect((await a.call("/account/shared-vault", { method: "POST", cookie: memberJar, origin: ISSUER, form: { vault: novel, do: "leave-yes" } })).status).toBe(403);
    const left = await a.call("/account/shared-vault", { method: "POST", cookie: memberJar, origin: ISSUER, form: { __csrf: csrf, vault: novel, do: "leave-yes" } });
    expect(left.status).toBe(200);
    expect(left.text).toContain(`You left ${novel}`);
    expect((await a.call(`/account/shared-vault?vault=${novel}`, { cookie: memberJar })).status).toBe(404);
    expect((await a.call(`/account/vaults/${novel}/people`, { auth: owner.auth })).json.people ?? []).toHaveLength(0);
  }, 30_000);

  test("unavailable vault on connect fails closed to skills='changed' when follows is set", async () => {
    const a = app();
    const owner = await person("owner");
    const member = await person("member");
    const novel = uniq("novel");
    await seedVault(novel, owner.id);
    await inviteAndAccept(a, owner.auth, novel, member.email, "Cousin");

    a.skillsByVault.set(novel, [{ id: "sk1", path: "Skills/Rule", name: "rule", body: "hello", last_updated_by: owner.id }]);
    const snap = await computeSnapshot(a.skillsByVault.get(novel)!);
    expect((await a.call(`/account/vaults/${novel}/brief`, { method: "PUT", auth: member.auth, body: { follow: snap.rev } })).status).toBe(200);

    // Simulate vault temporarily returning 503 on GET /api/skills → brief must fail closed to "changed" (never "followed")
    a.skillsDown.add(novel);
    const memberAi = await aiBearer(member.id);
    const b = await a.brief(memberAi);
    expect(b).toContain("its working rules changed since they last read them");
    expect(b).not.toContain("they follow its working rules");
    const listed = await a.tool(memberAi, "list-vaults");
    expect(listed.shared[0]).toMatchObject({ name: novel, skills: "changed" });
    expect(listed.shared[0].to_review).toContain(`/account/shared-vault?vault=${novel}`);

    // The owner is never told a member is waiting on a change nobody made: the status says it can't be checked
    const people = await a.call(`/account/vaults/${novel}/people`, { auth: owner.auth });
    expect(people.json.people[0].working_rules).toMatchObject({ state: "unknown", label: "can't check right now" });
  }, 30_000);
});
