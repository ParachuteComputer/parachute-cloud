/**
 * Who wrote it, at the account door (T-641, C1 + C2), through the whole router (`worker.fetch`).
 *
 * The vault is a small stand-in (VAULT_SERVICE) that keeps records stamped as the engine stamps them (`createdBy` the
 * writer's id, `createdVia` the key) and answers `created_by` / `last_updated_by` by exact stamp, as the engine's
 * indexed filter does (core attribution.test.ts holds the engine's side). It records each hop, so what the door
 * forwards can be read.
 *
 *   - `people` on a shared vault's answer: each stamp in the answer named, `you` on the person the connection works
 *     for, never an address; `writers` names the key behind a `key:` via.
 *   - A vault nobody else was ever in, and a connection narrowed to named vaults: the answer unchanged.
 *   - `created_by: "me"` / a name / a stamp: the vault gets the exact stamp.
 *   - Refusals name no one: an unknown name and a former member's are one refusal; two people with one name another.
 *   - C2: the account's own name (`display_name`) names the owner where the vault's invites carry no name.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import worker from "../src/index.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "../src/account-auth.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { signAccessToken } from "../src/tokens.ts";
import { ISSUER, decodeJwtPayload, seedUser, seedVault } from "./helpers.ts";

type Rec = { id: string; path: string; createdBy: string | null; createdVia: string | null; lastUpdatedBy: string | null; lastUpdatedVia: string | null };
type Hop = { path: string; vault: string; sub: string; args: Record<string, any> };

function app() {
  const hops: Hop[] = [];
  /** Each vault's records, by vault name. */
  const records = new Map<string, Rec[]>();
  /** Each vault's key names, as GET /api/writers lists them. */
  const writers = new Map<string, { via: string; name: string | null; kind: string | null; seen_at: string }[]>();
  const e = {
    ...env,
    VAULT_SERVICE: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const text = await req.clone().text();
        const auth = req.headers.get("authorization") ?? "";
        const claims = auth.startsWith("Bearer ") ? decodeJwtPayload(auth.slice(7)) : {};
        const body = text ? JSON.parse(text) : null;
        const vault = String(claims.aud ?? "").replace(/^vault\./, "");
        const path = new URL(req.url).pathname;
        const args = body?.params?.arguments ?? {};
        hops.push({ path, vault, sub: String(claims.sub ?? ""), args });
        if (path.endsWith("/api/writers")) return Response.json({ writers: writers.get(vault) ?? [] });
        if (path.endsWith("/mcp")) {
          const all = records.get(vault) ?? [];
          let answer: unknown;
          if (args?.versions) {
            answer = { versions: [{ record_id: args.versions.id, version_ix: 0, actor: all[0]?.createdBy ?? null, via: all[0]?.createdVia ?? null }], total: 1 };
          } else {
            answer = all.filter(
              (r) => (args?.created_by === undefined || r.createdBy === args.created_by) && (args?.last_updated_by === undefined || r.lastUpdatedBy === args.last_updated_by),
            );
          }
          return Response.json({ jsonrpc: "2.0", id: body?.id ?? 1, result: { content: [{ type: "text", text: JSON.stringify(answer) }] } });
        }
        return Response.json(path.includes("/api/internal/") ? { ok: true } : []);
      },
    },
  };
  const call = async (path: string, init: { method?: string; auth?: string; body?: unknown; origin?: string } = {}) => {
    const body = init.body === undefined ? undefined : JSON.stringify(init.body);
    const res = await worker.fetch(
      new Request(`${ISSUER}${path}`, {
        method: init.method ?? "GET",
        headers: {
          ...(init.auth ? { authorization: init.auth } : {}),
          ...(body !== undefined ? { "content-type": "application/json", accept: "application/json, text/event-stream" } : {}),
          ...(init.origin ? { origin: init.origin } : {}),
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
  /** One tools/call: the whole text the tool answered, parsed, or `{refused}`. */
  const tool = async (bearer: string, name: string, args: Record<string, unknown> = {}) => {
    const r = (await call("/account/mcp", { method: "POST", auth: bearer, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } })).json.result;
    if (r.isError) return { refused: r.structuredContent as { error_type: string; message: string }, raw: JSON.stringify(r) };
    return { ...JSON.parse(r.content[0].text), raw: r.content[0].text as string };
  };
  const toolsList = async (bearer: string) =>
    (await call("/account/mcp", { method: "POST", auth: bearer, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).json.result.tools as { name: string; description: string }[];
  return { call, tool, toolsList, hops, records, writers };
}

let seq = 0;
const uniq = (p: string) => `${p}${Date.now().toString(36)}${seq++}`;

async function accountBearer(userId: string, clientId = ACCOUNT_TOKEN_CLIENT_ID) {
  const s = await signAccessToken(env.DB, { sub: userId, scopes: [`account:${userId}:admin`], audience: ACCOUNT_TOKEN_AUDIENCE, clientId, issuer: ISSUER, vaultScope: [], ttlSeconds: 600, emailVerified: true });
  return `Bearer ${s.token}`;
}
/** The connection an AI holds on the one address: every vault, or only the vaults named. */
async function aiBearer(userId: string, grant: "read" | "write" | Record<string, "read" | "write"> = "read") {
  const scopes = typeof grant === "string" ? [`account:${userId}:vaults:*:${grant}`] : Object.entries(grant).map(([v, l]) => `account:${userId}:vaults:${v}:${l}`);
  const s = await signAccessToken(env.DB, { sub: userId, scopes, audience: ACCOUNT_TOKEN_AUDIENCE, clientId: "claude-ai", issuer: ISSUER, vaultScope: [], ttlSeconds: 600, emailVerified: true });
  return `Bearer ${s.token}`;
}
async function person(name: string) {
  const email = `${uniq(name)}@example.com`;
  const { id } = await seedUser(email);
  return { id, email, auth: await accountBearer(id) };
}
async function letIn(a: ReturnType<typeof app>, ownerAuth: string, v: string, email: string, name: string, from?: string) {
  const made = await a.call(`/account/vaults/${v}/invites`, { method: "POST", auth: ownerAuth, body: { email, name, can: "write", ...(from ? { from } : {}) } });
  expect(made.status, JSON.stringify(made.json)).toBe(201);
  const code = made.headers.get("x-parachute-dev-invite-link")!.split("#")[1]!;
  const joined = await a.call("/account/invites/join", { method: "POST", body: { code } });
  const ok = await a.call("/account/invites/accept", { method: "POST", body: { code, signin_code: joined.headers.get("x-parachute-dev-magic-code")! }, origin: ISSUER });
  expect(ok.status, JSON.stringify(ok.json)).toBe(200);
}
const rec = (id: string, by: string, via: string | null = null, last: string = by, lastVia: string | null = via): Rec => ({
  id,
  path: `notes/${id}`,
  createdBy: by,
  createdVia: via,
  lastUpdatedBy: last,
  lastUpdatedVia: lastVia,
});
const setName = (a: ReturnType<typeof app>, auth: string, display_name: unknown) => a.call("/account/display-name", { method: "PUT", auth, body: { display_name } });

/**
 * Tess owns `shared` (Bo is in it, named "Tester B"; her invites carry no name of hers) and `alone` (nobody else ever).
 * Tess goes by "Tester A" (her account's own name). In `shared`: Tess wrote r1, Bo wrote r2 through his AI's key and
 * Tess last changed it, Bo wrote r3 himself.
 */
async function scene() {
  const a = app();
  const [tess, bo] = [await person("tess"), await person("bo")];
  const [shared, alone] = [uniq("shared"), uniq("alone")];
  await seedVault(shared, tess.id);
  await seedVault(alone, tess.id);
  expect((await setName(a, tess.auth, "Tester A")).status).toBe(200);
  await letIn(a, tess.auth, shared, bo.email, "Tester B");
  a.records.set(shared, [rec("r1", tess.id), rec("r2", bo.id, "key:claude-ai", tess.id, null), rec("r3", bo.id)]);
  a.records.set(alone, [rec("a1", tess.id), rec("a2", tess.id, "key:claude-ai")]);
  a.writers.set(shared, [{ via: "key:claude-ai", name: "Claude", kind: "agent", seen_at: "2026-12-08T00:00:00Z" }]);
  a.writers.set(alone, [{ via: "key:claude-ai", name: "Claude", kind: "agent", seen_at: "2026-12-08T00:00:00Z" }]);
  return { a, tess, bo, shared, alone };
}

/** What the vault itself was asked (the last query hop to `vault`). */
const asked = (a: ReturnType<typeof app>, vault: string) => a.hops.filter((h) => h.vault === vault && h.path.endsWith("/mcp")).at(-1)!;

describe("people and writers on a shared vault's answer", () => {
  test("a member's AI: people names each stamp, you on the member; writers names the key; no address anywhere; records untouched", async () => {
    const { a, tess, bo, shared } = await scene();
    const got = await a.tool(await aiBearer(bo.id), "query-records", { vault: shared });
    expect(got.results).toHaveLength(1);
    const row = got.results[0];
    expect(row.records).toEqual(a.records.get(shared));
    expect(row.people).toEqual({ [tess.id]: { name: "Tester A", you: false }, [bo.id]: { name: "Tester B", you: true } });
    expect(row.writers).toEqual({ "key:claude-ai": { name: "Claude", kind: "app" } });
    expect(got.raw).not.toContain("@");
    expect(got.raw).not.toContain(tess.email);
    expect(got.raw).not.toContain(bo.email);
    // the writers list was read as the member (the hop is theirs), at read
    expect(a.hops.find((h) => h.path.endsWith("/api/writers"))?.sub).toBe(bo.id);
  });

  test("the owner's AI, fanned out: you on the owner; the old name query-notes carries people too", async () => {
    const { a, tess, bo, shared, alone } = await scene();
    const ai = await aiBearer(tess.id);
    const got = await a.tool(ai, "query-records");
    const row = got.results.find((r: any) => r.vault === shared);
    expect(row.people).toEqual({ [tess.id]: { name: "Tester A", you: true }, [bo.id]: { name: "Tester B", you: false } });
    // a vault nobody else was ever in: the vault's answer as it was, nothing added
    expect(got.results.find((r: any) => r.vault === alone)).toEqual({ vault: alone, records: a.records.get(alone) });
    const old = await a.tool(ai, "query-notes", { vault: shared });
    expect(old.results[0].people[bo.id]).toEqual({ name: "Tester B", you: false });
  });

  test("only the stamps in this answer are named, never the roster", async () => {
    const { a, tess, bo, shared } = await scene();
    const cy = await person("cy");
    await letIn(a, tess.auth, shared, cy.email, "Cy");
    const got = await a.tool(await aiBearer(bo.id), "query-records", { vault: shared, created_by: "me" });
    // Bo made r2 and r3; Tess last changed r2: those two, and not Cy, who is on the vault but wrote none of them
    expect(Object.keys(got.results[0].people).sort()).toEqual([bo.id, tess.id].sort());
    expect(got.raw).not.toContain("Cy");
    expect(got.raw).not.toContain(cy.id);
  });

  test("a version's actor is named too", async () => {
    const { a, tess, bo, shared } = await scene();
    const got = await a.tool(await aiBearer(bo.id), "query-records", { vault: shared, versions: { id: "r1" } });
    expect(got.results[0].people).toEqual({ [tess.id]: { name: "Tester A", you: false } });
  });

  test("a vault never shared and a connection narrowed to named vaults: the answer is the same, byte for byte", async () => {
    const { a, tess, shared, alone } = await scene();
    const all = await aiBearer(tess.id);
    const narrowed = await aiBearer(tess.id, { [shared]: "read", [alone]: "read" });
    // the vault's own answer, as this door gave it before people existed
    const before = (vault: string) => JSON.stringify({ vaults_queried: [vault], results: [{ vault, records: a.records.get(vault) }] }, null, 2);
    expect((await a.tool(all, "query-records", { vault: alone })).raw).toBe(before(alone));
    expect((await a.tool(narrowed, "query-records", { vault: shared })).raw).toBe(before(shared));
    expect((await a.tool(narrowed, "query-records", { vault: alone })).raw).toBe(before(alone));
  });

  test("query-records describes people and writers in plain factual language without imperative directives", async () => {
    const { a, bo } = await scene();
    const listed = await a.toolsList(await aiBearer(bo.id));
    const q = listed.find((t) => t.name === "query-records")!;
    expect(q.description).toContain("`people` identifies each `createdBy` and `lastUpdatedBy` (marking the caller with `you`)");
    expect(q.description).toContain("Authorship is recorded automatically on every record.");
    expect(q.description).not.toMatch(/don't add tags/i);
  });
});

describe("created_by and last_updated_by in a person's words", () => {
  test('"me", a name (any case) and a stamp: the vault gets the exact stamp and answers only that person\'s records', async () => {
    const { a, tess, bo, shared } = await scene();
    const ai = await aiBearer(bo.id);
    const ids = (r: any) => r.results[0].records.map((x: Rec) => x.id);

    expect(ids(await a.tool(ai, "query-records", { vault: shared, created_by: "me" }))).toEqual(["r2", "r3"]);
    expect(asked(a, shared).args).toMatchObject({ created_by: bo.id });

    expect(ids(await a.tool(ai, "query-records", { vault: shared, created_by: "Tester A" }))).toEqual(["r1"]);
    expect(asked(a, shared).args).toMatchObject({ created_by: tess.id });
    expect(ids(await a.tool(ai, "query-records", { vault: shared, created_by: "tester a" }))).toEqual(["r1"]);
    expect(ids(await a.tool(ai, "query-records", { vault: shared, last_updated_by: "TESTER A" }))).toEqual(["r1", "r2"]);
    expect(asked(a, shared).args).toMatchObject({ last_updated_by: tess.id });
    expect(ids(await a.tool(ai, "query-records", { vault: shared, last_updated_by: "Tester B" }))).toEqual(["r3"]);

    // a stamp passes as it is
    await a.tool(ai, "query-records", { vault: shared, created_by: bo.id.toUpperCase() });
    expect(asked(a, shared).args.created_by).toBe(bo.id.toUpperCase());
    for (const stamp of ["key:claude-ai", "operator", "nostr:ab12"]) {
      await a.tool(ai, "query-records", { vault: shared, created_by: stamp });
      expect(asked(a, shared).args.created_by).toBe(stamp);
    }
  });

  test('"me" with no vault asks every vault of the person\'s own for their stamp; a name with no vault is refused', async () => {
    const { a, tess, shared, alone } = await scene();
    const ai = await aiBearer(tess.id);
    const got = await a.tool(ai, "query-records", { created_by: "me" });
    expect(got.vaults_queried.sort()).toEqual([shared, alone].sort());
    for (const v of [shared, alone]) expect(asked(a, v).args.created_by).toBe(tess.id);

    const hopsBefore = a.hops.length;
    const no = await a.tool(ai, "query-records", { created_by: "Tester A" });
    expect(no.refused.error_type).toBe("vault_required");
    expect(no.refused.message).toContain('"me" works across your vaults');
    expect(a.hops.length).toBe(hopsBefore); // refused before any vault is asked
  });

  test("an unknown name and a former member's name get one refusal that names no one", async () => {
    const { a, tess, bo, shared } = await scene();
    const cy = await person("cy");
    await letIn(a, tess.auth, shared, cy.email, "Cy Former");
    a.records.get(shared)!.push(rec("r4", cy.id));
    expect((await a.call(`/account/vaults/${shared}/people/${cy.id}`, { method: "DELETE", auth: tess.auth })).status).toBe(200);
    const ai = await aiBearer(bo.id);

    const hopsBefore = a.hops.length;
    const former = await a.tool(ai, "query-records", { vault: shared, created_by: "Cy Former" });
    const unknown = await a.tool(ai, "query-records", { vault: shared, created_by: "Nobody Here" });
    expect(a.hops.length).toBe(hopsBefore);
    const shape = (name: string) => ({
      error_type: "no_such_person",
      message: `No one in ${shared} is called "${name}". \`people\` on any answer from this vault has the names.`,
      field: "created_by",
      vault: shared,
      docs: unknown.refused.docs,
    });
    expect(unknown.refused.docs).toContain("/fix/refusals/");
    expect(former.refused).toEqual(shape("Cy Former"));
    expect(unknown.refused).toEqual(shape("Nobody Here"));
    for (const r of [former, unknown]) for (const leak of ["Tester", "@", tess.id, bo.id, cy.id]) expect(r.raw).not.toContain(leak);

    // the former member keeps their name on their old writes
    const got = await a.tool(ai, "query-records", { vault: shared, created_by: cy.id });
    expect(got.results[0].people).toEqual({ [cy.id]: { name: "Cy Former", you: false } });
  });

  test("two people in force with one name: ambiguous_person, naming no one", async () => {
    const { a, tess, bo, shared } = await scene();
    const [s1, s2] = [await person("sam"), await person("sam")];
    await letIn(a, tess.auth, shared, s1.email, "Sam");
    await letIn(a, tess.auth, shared, s2.email, "sam");
    const r = await a.tool(await aiBearer(bo.id), "query-records", { vault: shared, created_by: "SAM" });
    expect(r.refused.error_type).toBe("ambiguous_person");
    for (const leak of ["@", s1.id, s2.id, tess.id, "Tester"]) expect(r.raw).not.toContain(leak);
  });
});

describe("the account's own name (display_name, C2)", () => {
  test("PUT /account/display-name sets, cleans and clears it; GET /account/summary reads it; only the person sets it", async () => {
    const a = app();
    const p = await person("dee");
    expect((await a.call("/account/summary", { auth: p.auth })).json.display_name).toBeNull();
    expect((await setName(a, p.auth, "  Dee   Dee ")).json).toEqual({ display_name: "Dee Dee" });
    expect((await a.call("/account/summary", { auth: p.auth })).json.display_name).toBe("Dee Dee");
    for (const bad of ["x".repeat(41), "you", "two\nlines", 7]) {
      const r = await setName(a, p.auth, bad);
      expect(r.status, String(bad)).toBe(400);
      expect(r.json.error).toBe("invalid_name");
    }
    expect((await setName(a, p.auth, "")).json).toEqual({ display_name: null });
    expect((await setName(a, p.auth, "Dee")).status).toBe(200);
    expect((await setName(a, p.auth, null)).json).toEqual({ display_name: null });
    expect((await a.call("/account/display-name", { method: "PUT", auth: p.auth, body: {} })).status).toBe(400);
    // an app the person connected never names them
    const app2 = await setName(a, await accountBearer(p.id, "some-app"), "Mallory");
    expect(app2.status).toBe(403);
    expect((await a.call("/account/summary", { auth: p.auth })).json.display_name).toBeNull();
  });

  test("the owner is named by their account's name with no name on any invite; a rename shows on old records at once", async () => {
    const { a, tess, bo, shared } = await scene();
    const ai = await aiBearer(bo.id);
    expect((await a.tool(ai, "query-records", { vault: shared })).results[0].people[tess.id].name).toBe("Tester A");
    await setName(a, tess.auth, "Tess Renamed");
    expect((await a.tool(ai, "query-records", { vault: shared })).results[0].people[tess.id].name).toBe("Tess Renamed");
    expect((await a.tool(ai, "query-records", { vault: shared, created_by: "tess renamed" })).results[0].records.map((r: Rec) => r.id)).toEqual(["r1"]);
    // /names, the app's lookup (one shared resolver, vault-members.ts namesFor), says the same to a member's own app
    const t = await signAccessToken(env.DB, { sub: bo.id, scopes: [`vault:${shared}:read`], audience: `vault.${shared}`, clientId: "parachute-app", issuer: ISSUER, vaultScope: [shared], ttlSeconds: 600, emailVerified: true });
    const names = await a.call(`/account/vaults/${shared}/names?by=${tess.id}&by=${bo.id}`, { auth: `Bearer ${t.token}` });
    expect(names.json).toEqual({ names: { [tess.id]: { name: "Tess Renamed", you: false }, [bo.id]: { name: "Tester B", you: true } } });
    // cleared, the owner has no name again (the app says what it says for that)
    await setName(a, tess.auth, null);
    expect((await a.call(`/account/vaults/${shared}/names?by=${tess.id}`, { auth: `Bearer ${t.token}` })).json.names[tess.id]).toEqual({ name: null, you: false });
  });

  test("a name given for one vault wins there and never shows in another", async () => {
    const { a, tess, bo, shared } = await scene();
    const other = uniq("other");
    await seedVault(other, tess.id);
    const ed = await person("ed");
    // Tess calls herself "Coach T" on her invite to `other` only
    await letIn(a, tess.auth, other, ed.email, "Ed", "Coach T");
    await letIn(a, tess.auth, other, bo.email, "Bo");
    a.records.set(other, [rec("o1", tess.id)]);
    const ai = await aiBearer(bo.id);
    expect((await a.tool(ai, "query-records", { vault: other })).results[0].people[tess.id].name).toBe("Coach T");
    expect((await a.tool(ai, "query-records", { vault: shared })).results[0].people[tess.id].name).toBe("Tester A");
    // and a name filter follows the same name, vault by vault
    expect((await a.tool(ai, "query-records", { vault: other, created_by: "coach t" })).results[0].records.map((r: Rec) => r.id)).toEqual(["o1"]);
    expect((await a.tool(ai, "query-records", { vault: shared, created_by: "Coach T" })).refused.error_type).toBe("no_such_person");
  });
});
