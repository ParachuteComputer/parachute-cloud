/**
 * T-592: Cloud account `/mcp` serves real core engine schemas for `create-record`, `update-record`, `delete-record`,
 * and `query-records` (derived from `@openparachute/core` `SHORT_TOOLS` + `recordSchema` + `vault`, never `properties: {}`
 * or a 6-field hand-written stub), forwards single-vault `query-records` through the vault's `/mcp` door so `id`,
 * `path`, `path_prefix`, `include_body`, `lines`, `find`, `near`, `aggregate`, etc. work identically to the per-vault
 * door and box, preserves multi-vault fan-out when `vault` is omitted, and preserves every security boundary.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { RECORD_DESCRIPTIONS, noteAliasSchema, recordSchema } from "@openparachute/core/src/mcp-records.js";
import { SHORT_TOOLS } from "@openparachute/core/src/mcp-short.js";
import worker from "../src/index.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { signAccessToken } from "../src/tokens.ts";
import { buildAccountConnectionGrant, callableToolsFor } from "../src/account-mcp.ts";
import { ISSUER, decodeJwtPayload, seedUser, seedVault } from "./helpers.ts";

type Hop = { url: string; method: string; vault: string; claims: Record<string, any>; body: any };

function app(opts: { mcpReply?: (hop: Hop) => Response | null; restReply?: (hop: Hop) => Response | null } = {}) {
  const hops: Hop[] = [];
  const e = {
    ...env,
    PARACHUTE_DOCS_URL: "http://127.0.0.1:9",
    VAULT_SERVICE: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const text = await req.clone().text();
        const auth = req.headers.get("authorization") ?? "";
        const claims = auth.startsWith("Bearer ") ? decodeJwtPayload(auth.slice(7)) : {};
        const body = text ? JSON.parse(text) : null;
        const hop: Hop = {
          url: req.url,
          method: req.method,
          vault: String(claims.aud ?? "").replace(/^vault\./, ""),
          claims,
          body,
        };
        hops.push(hop);
        if (new URL(req.url).pathname.endsWith("/mcp")) {
          const custom = opts.mcpReply?.(hop);
          if (custom) return custom;
          const toolName = body?.params?.name;
          const toolArgs = body?.params?.arguments ?? {};
          if (toolName === "query-records") {
            const payload = toolArgs.id
              ? {
                  id: toolArgs.id,
                  path: "Notes/Spec",
                  types: ["note"],
                  tags: ["t592"],
                  fields: { status: "open" },
                  ...(toolArgs.include_body ? { body: "# Spec\n\nFull record body via vault hop." } : {}),
                  updatedAt: "2026-12-06T00:00:00.000Z",
                }
              : [{ id: "r1", path: "Notes/Spec", ...(toolArgs.include_body ? { body: "list body" } : {}) }];
            return Response.json({
              jsonrpc: "2.0",
              id: body?.id ?? 1,
              result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body?.id ?? 1,
            result: { content: [{ type: "text", text: JSON.stringify({ ok: true, echoed: toolArgs }) }] },
          });
        }
        const customRest = opts.restReply?.(hop);
        if (customRest) return customRest;
        return Response.json([{ id: `rest-${hop.vault}`, path: `Notes/${hop.vault}` }]);
      },
    },
  };
  const rpc = async (bearer: string, method: string, params?: unknown, path = "/mcp") => {
    const res = await worker.fetch(
      new Request(`${ISSUER}${path}`, {
        method: "POST",
        headers: {
          authorization: bearer,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
      }),
      e as never,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  };
  const tools = async (bearer: string) =>
    (await rpc(bearer, "tools/list")).result.tools as {
      name: string;
      title?: string;
      description: string;
      inputSchema: any;
      annotations: Record<string, unknown>;
    }[];
  const call = async (bearer: string, name: string, args: Record<string, unknown>) =>
    (await rpc(bearer, "tools/call", { name, arguments: args })).result;
  return { tools, call, hops, rpc };
}

let seq = 0;
async function setup() {
  seq += 1;
  const tag = `${seq}-${crypto.randomUUID().slice(0, 6)}`;
  const { id } = await seedUser(`t592-${tag}@example.com`);
  const A = `alpha-${tag}`;
  const B = `beta-${tag}`;
  const C = `gamma-${tag}`;
  for (const v of [A, B, C]) await seedVault(v, id);
  const sign = async (scopes: string[], key?: { name: string; kind: "app" | "agent" | "person" | "service" }) =>
    `Bearer ${(await signAccessToken(env.DB, {
      sub: id,
      scopes,
      audience: "account",
      clientId: "claude-ai",
      issuer: ISSUER,
      vaultScope: [],
      ttlSeconds: 600,
      emailVerified: true,
      ...(key ? { key } : {}),
    })).token}`;
  const mixed = await sign([`account:${id}:vaults:${A}:read`, `account:${id}:vaults:${B}:write`], {
    name: `k-${tag}`,
    kind: "agent",
  });
  const reader = await sign([`account:${id}:vaults:${A}:read`]);
  const adminWildcard = await sign([`account:${id}:vaults:*:admin`]);
  return { id, A, B, C, mixed, reader, adminWildcard, sign };
}

describe("T-592: /mcp tools/list serves real core schemas for record tools", () => {
  test("create-record, update-record, delete-record, and query-records match core SHORT_TOOLS + recordSchema + vault", async () => {
    const a = app();
    const s = await setup();
    const listed = await a.tools(s.mixed);
    const by = new Map(listed.map((t) => [t.name, t]));

    const expectedWrites: [string, string, string[]][] = [
      ["create-record", "create-note", ["path", "body", "types", "tags", "fields", "links", "created_at", "if_exists", "extension", "records", "vault"]],
      ["update-record", "update-note", ["id", "body", "append", "prepend", "body_edit", "fields", "tags", "types", "links", "path", "if_updated_at", "if_body_rev", "force", "if_missing", "extension", "records", "vault"]],
      ["delete-record", "delete-note", ["id", "ids", "erase_history", "vault"]],
    ];

    for (const [recName, noteName, keys] of expectedWrites) {
      const t = by.get(recName)!;
      expect(t, recName).toBeTruthy();
      expect(t.description, recName).toBe(RECORD_DESCRIPTIONS[recName]);
      const coreSchema = recordSchema(noteName, SHORT_TOOLS[noteName]!.inputSchema as Record<string, unknown>);
      const coreProps = coreSchema.properties as Record<string, unknown>;
      for (const [prop, def] of Object.entries(coreProps)) {
        expect(t.inputSchema.properties[prop], `${recName}.${prop}`).toEqual(def);
      }
      for (const k of keys) {
        expect(t.inputSchema.properties[k], `${recName} has ${k}`).toBeTruthy();
      }
      expect(t.inputSchema.required, recName).toContain("vault");
      // Must NOT lock out full-reference parameters such as `extension`.
      expect(t.inputSchema.additionalProperties, recName).not.toBe(false);
    }

    // query-records: full core schema + optional vault (NOT required, NOT additionalProperties: false).
    const qr = by.get("query-records")!;
    expect(qr).toBeTruthy();
    // the engine's words, then the account door's one factual addition (T-641 / T-573): what `people` and `writers` on its rows are
    expect(qr.description).toBe(
      `${RECORD_DESCRIPTIONS["query-records"]} In a vault other people write, \`people\` identifies each \`createdBy\` and \`lastUpdatedBy\` (marking the caller with \`you\`), and \`writers\` names the app or key behind each \`createdVia\`. Authorship is recorded automatically on every record.`,
    );
    // Plain-descriptions guard (T-573): no imperative directive in any tool description on /mcp.
    for (const t of listed) {
      expect(t.description, t.name).not.toMatch(/\bdon't\b|\bdo not\b|\bmust not\b|\bnever\b/i);
    }
    const coreQr = recordSchema("query-notes", SHORT_TOOLS["query-notes"]!.inputSchema as Record<string, unknown>);
    for (const [prop, def] of Object.entries(coreQr.properties as Record<string, unknown>)) {
      expect(qr.inputSchema.properties[prop], `query-records.${prop}`).toEqual(def);
    }
    for (const k of [
      "vault",
      "id",
      "path",
      "path_prefix",
      "include_body",
      "include_links",
      "include_attachments",
      "near",
      "lines",
      "versions",
      "find",
      "aggregate",
      "sort",
      "since",
      "date_filter",
      "fields",
      "type",
      "tag",
      "search",
      "limit",
    ]) {
      expect(qr.inputSchema.properties[k], `query-records has ${k}`).toBeTruthy();
    }
    expect(qr.inputSchema.required ?? []).not.toContain("vault");
    expect(qr.inputSchema.additionalProperties).not.toBe(false);

    // Old note aliases are no longer listed (T-700 K-8); a call still reaches them with these schemas + vault.
    for (const noteName of ["create-note", "update-note", "delete-note", "query-notes"]) expect(by.has(noteName), noteName).toBe(false);
    const callable = new Map(callableToolsFor(buildAccountConnectionGrant(["account:schemas:vaults:*:write"], "schemas")!).map((t) => [t.name, t as any]));
    for (const noteName of ["create-note", "update-note", "delete-note", "query-notes"]) {
      const t = callable.get(noteName)!;
      const aliasProps = (noteAliasSchema(SHORT_TOOLS[noteName]!.inputSchema).properties ?? {}) as Record<string, unknown>;
      for (const [prop, def] of Object.entries(aliasProps)) {
        expect(t.inputSchema.properties[prop], `${noteName}.${prop}`).toEqual(def);
      }
      expect(t.inputSchema.properties.vault, `${noteName}.vault`).toBeTruthy();
      if (noteName === "query-notes") expect(t.inputSchema.required ?? []).not.toContain("vault");
      else expect(t.inputSchema.required, noteName).toContain("vault");
    }
  });

  test("read-only connection gets full query-records schema and no record write tools", async () => {
    const a = app();
    const s = await setup();
    const listed = await a.tools(s.reader);
    const by = new Map(listed.map((t) => [t.name, t]));
    expect(by.get("query-records")?.inputSchema.properties.id).toBeTruthy();
    expect(by.get("query-records")?.inputSchema.properties.include_body).toBeTruthy();
    expect(by.has("create-record")).toBe(false);
    expect(by.has("update-record")).toBe(false);
    expect(by.has("delete-record")).toBe(false);
  });
});

describe("T-592: query-records single-vault MCP hop vs multi-vault fan-out", () => {
  test("query-records with { vault, id, include_body: true } hops to the vault MCP door at read and returns the record body", async () => {
    const a = app();
    const s = await setup();
    const res = await a.call(s.mixed, "query-records", {
      vault: s.A,
      id: "rec-42",
      include_body: true,
    });
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(res.content[0].text);
    expect(out.vaults_queried).toEqual([s.A]);
    expect(out.results).toEqual([
      {
        vault: s.A,
        records: {
          id: "rec-42",
          path: "Notes/Spec",
          types: ["note"],
          tags: ["t592"],
          fields: { status: "open" },
          body: "# Spec\n\nFull record body via vault hop.",
          updatedAt: "2026-12-06T00:00:00.000Z",
        },
      },
    ]);
    expect(a.hops).toHaveLength(1);
    expect(new URL(a.hops[0]!.url).pathname).toBe(`/vault/${s.A}/mcp`);
    expect(a.hops[0]!.method).toBe("POST");
    expect(a.hops[0]!.body.params).toEqual({
      name: "query-records",
      arguments: { id: "rec-42", include_body: true },
    });
    expect(a.hops[0]!.claims.scope).toBe(`vault:${s.A}:read`);
    expect(a.hops[0]!.claims.client_id).toBe(ACCOUNT_TOKEN_CLIENT_ID);
  });

  test("query-records with vault forwards path_prefix, lines, find, aggregate, extension, and never mints above read even for write/admin grants", async () => {
    const a = app();
    const s = await setup();
    const args = {
      vault: s.B,
      path_prefix: "Applets/",
      include_body: true,
      include_links: true,
      include_attachments: true,
      extension: "tsx",
      sort: "desc",
    };
    const res = await a.call(s.adminWildcard, "query-records", args);
    expect(res.isError).toBeFalsy();
    expect(a.hops).toHaveLength(1);
    expect(new URL(a.hops[0]!.url).pathname).toBe(`/vault/${s.B}/mcp`);
    const { vault: _v, ...expectedArgs } = args;
    expect(a.hops[0]!.body.params).toEqual({ name: "query-records", arguments: expectedArgs });
    expect(a.hops[0]!.claims.scope).toBe(`vault:${s.B}:read`);
    expect(String(a.hops[0]!.claims.scope)).not.toMatch(/:(admin|write)\b/);
  });

  test("single-vault query-records surfaces a vault MCP refusal in the result row", async () => {
    const a = app({
      mcpReply: () =>
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            isError: true,
            content: [{ type: "text", text: "Record not found" }],
            structuredContent: { error_type: "not_found", message: "Record not found" },
          },
        }),
    });
    const s = await setup();
    const res = await a.call(s.mixed, "query-records", { vault: s.A, id: "missing-id", include_body: true });
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(res.content[0].text);
    expect(out).toEqual({
      vaults_queried: [s.A],
      results: [{ vault: s.A, error: "Record not found", error_type: "not_found" }],
    });
  });

  test("query-records with vault omitted asks every covered vault its own query-records, every argument passed on", async () => {
    const a = app();
    const s = await setup();
    const args = { search: "roadmap", type: "note", tag: "q4", fields: { status: { eq: "open" } }, include_body: true, limit: 10 };
    const res = await a.call(s.mixed, "query-records", args);
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(res.content[0].text);
    expect(out.vaults_queried.sort()).toEqual([s.A, s.B].sort());
    expect(a.hops.map((h) => h.vault).sort()).toEqual([s.A, s.B].sort());
    for (const h of a.hops) {
      expect(new URL(h.url).pathname).toBe(`/vault/${h.vault}/mcp`);
      expect(h.claims.scope).toBe(`vault:${h.vault}:read`);
      expect(h.body.params).toEqual({ name: "query-records", arguments: args });
    }
    // every vault answers in the same shape a named one does
    for (const r of out.results) expect(r.records).toEqual([{ id: "r1", path: "Notes/Spec", body: "list body" }]);
  });

  test("query-records with vault omitted holds limit to the fan-out ceiling, and a vault's refusal stays in its own row", async () => {
    const a = app({
      mcpReply: (hop) =>
        hop.body?.params?.arguments?.query !== undefined
          ? Response.json({
              jsonrpc: "2.0",
              id: 1,
              result: { isError: true, structuredContent: { error_type: "unknown_parameter", message: "query-records has no `query`; use `search`." }, content: [{ type: "text", text: "no query" }] },
            })
          : null,
    });
    const s = await setup();
    await a.call(s.mixed, "query-records", { search: "x", limit: 100000 });
    for (const h of a.hops) expect(h.body.params.arguments.limit).toBe(100);
    a.hops.length = 0;
    await a.call(s.mixed, "query-records", { search: "x", limit: "10" });
    for (const h of a.hops) expect(h.body.params.arguments.limit).toBe(10);
    const typo = await a.call(s.mixed, "query-records", { query: "roadmap" });
    expect(typo.isError).toBeFalsy();
    const out = JSON.parse(typo.content[0].text);
    for (const r of out.results) expect(r).toEqual({ vault: r.vault, error: "query-records has no `query`; use `search`.", error_type: "unknown_parameter" });
  });

  test("query-records without vault refuses a hybrid search, aggregate and near (an embed or a scan per vault) before any hop", async () => {
    const a = app();
    const s = await setup();
    for (const args of [
      { search: "x", search_mode: "hybrid" },
      { semantic: true, near_text: "that idea about remixes" },
      { aggregate: { op: "count" } },
      { near: { note_id: "n1" } },
      { versions: { note_id: "n1" } },
      { cursor: "" },
    ]) {
      const r = await a.call(s.mixed, "query-records", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.structuredContent.error_type).toBe("invalid_vault");
      expect(r.structuredContent.vaults).toEqual({ [s.A]: "read", [s.B]: "write" });
    }
    expect(a.hops).toHaveLength(0);
    // named, the same question goes to that vault
    expect((await a.call(s.mixed, "query-records", { vault: s.A, search: "x", search_mode: "hybrid" })).isError).toBeFalsy();
    expect(a.hops).toHaveLength(1);
    // a connection that reaches one vault asks it: nothing is multiplied
    expect((await a.call(s.reader, "query-records", { aggregate: { op: "count" } })).isError).toBeFalsy();
    expect(a.hops).toHaveLength(2);
    expect(a.hops[1]!.vault).toBe(s.A);
  });

  test("query-records targeting an uncovered vault or traversal spelling is refused before any hop", async () => {
    const a = app();
    const s = await setup();
    for (const bad of [s.C, `${s.A}/../${s.C}`, `${s.B}/../${s.C}`]) {
      const r = await a.call(s.mixed, "query-records", { vault: bad, id: "rec-1", include_body: true });
      expect(r.isError, bad).toBe(true);
      expect(r.structuredContent.error_type, bad).toBe("vault_not_covered");
    }
    expect(a.hops).toHaveLength(0);
  });
});

describe("T-592: record writes forward full core parameters including extension while enforcing scope boundaries", () => {
  test("create-record, update-record, and delete-record forward full core parameters (and extension) at write scope, never admin", async () => {
    const a = app();
    const s = await setup();

    const createArgs = {
      path: "Applets/Tracker",
      body: "export default function App() { return null; }",
      types: ["applet"],
      tags: ["pinned"],
      fields: { applet: { id: "tracker", name: "Tracker" } },
      links: [{ target: "Notes/Home", relationship: "belongs_to" }],
      if_exists: "replace",
      extension: "tsx",
    };
    const created = await a.call(s.mixed, "create-record", { vault: s.B, ...createArgs });
    expect(created.isError).toBeFalsy();
    expect(a.hops).toHaveLength(1);
    expect(a.hops[0]!.body.params).toEqual({ name: "create-record", arguments: createArgs });
    expect(a.hops[0]!.claims.scope).toBe(`vault:${s.B}:write`);
    expect(a.hops[0]!.claims.client_id).toBe(ACCOUNT_TOKEN_CLIENT_ID);

    a.hops.length = 0;
    const updateArgs = {
      id: "Applets/Tracker",
      body_edit: [{ old_text: "return null;", new_text: "return <div/>;" }],
      fields: { version: 2 },
      if_updated_at: "2026-12-06T00:00:00.000Z",
      if_body_rev: "0123456789abcdef",
      extension: "tsx",
    };
    const updated = await a.call(s.adminWildcard, "update-record", { vault: s.B, ...updateArgs });
    expect(updated.isError).toBeFalsy();
    expect(a.hops).toHaveLength(1);
    expect(a.hops[0]!.body.params).toEqual({ name: "update-record", arguments: updateArgs });
    // Even an admin wildcard account token MUST clamp write hops to :write, never :admin.
    expect(a.hops[0]!.claims.scope).toBe(`vault:${s.B}:write`);

    a.hops.length = 0;
    const delArgs = { ids: ["rec-1", "rec-2"] };
    const deleted = await a.call(s.mixed, "delete-record", { vault: s.B, ...delArgs });
    expect(deleted.isError).toBeFalsy();
    expect(a.hops).toHaveLength(1);
    expect(a.hops[0]!.body.params).toEqual({ name: "delete-record", arguments: delArgs });
    expect(a.hops[0]!.claims.scope).toBe(`vault:${s.B}:write`);
  });

  test("record writes refuse read-only vaults, uncovered vaults, and read-only connections before any hop", async () => {
    const a = app();
    const s = await setup();

    for (const [name, args] of [
      ["create-record", { path: "Notes/X", body: "hi", extension: "md" }],
      ["update-record", { id: "rec-1", body: "hi", if_updated_at: "2026-12-06T00:00:00.000Z" }],
      ["delete-record", { id: "rec-1" }],
    ] as const) {
      const ro = await a.call(s.mixed, name, { vault: s.A, ...args });
      expect(ro.isError, `${name} on read-only vault`).toBe(true);
      expect(ro.structuredContent.error_type, name).toBe("vault_read_only");

      const uncovered = await a.call(s.mixed, name, { vault: s.C, ...args });
      expect(uncovered.isError, `${name} on uncovered vault`).toBe(true);
      expect(uncovered.structuredContent.error_type, name).toBe("vault_not_covered");

      const hidden = await a.call(s.reader, name, { vault: s.A, ...args });
      expect(hidden.isError, `${name} on read-only connection`).toBe(true);
      expect(hidden.structuredContent.error_type, name).toBe("unknown_tool");
    }
    expect(a.hops).toHaveLength(0);
  });
});
