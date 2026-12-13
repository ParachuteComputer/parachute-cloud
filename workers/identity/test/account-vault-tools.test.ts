/**
 * The rest of a vault's tools at the account door (T-573): `my.parachute.computer/mcp` with an account connection loses
 * nothing a single vault's `/mcp` would give. `docs` is answered by the account door itself (no vault, so a new account
 * with none reads it too); list-types, vault-info, doctor, read-attachment, attachment-url and manage-types are the
 * named vault's own tools, reached through one hop at the level the call needs there, never more.
 *
 * The whole identity worker runs under workerd with real D1; the vault worker behind `VAULT_SERVICE` is the one thing
 * stubbed, and the stub records every hop so the test reads the level each one carries and what it was sent. (The same
 * tools against the real vault worker: scripts/door-parity.sh's local run, and workers/vault/test/account-vault-tools.test.ts
 * holds the listed words and schemas to a vault's own tools/list.)
 */
import { env, fetchMock } from "cloudflare:test";
import { afterEach, describe, expect, test } from "vitest";
import worker from "../src/index.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "../src/account-token.ts";
import { signAccessToken } from "../src/tokens.ts";
import { ISSUER, decodeJwtPayload, seedUser, seedVault } from "./helpers.ts";

type Hop = { url: string; vault: string; claims: Record<string, any>; body: any };
/** What the stub vault answers every MCP call with, so a pass-through is visible as itself. */
const VAULT_ANSWER = { content: [{ type: "text", text: "the vault's own answer" }], structuredContent: { made_up: true } };

/** The worker with a stub vault behind it; `docsUrl` is where its docs tool reads (a closed port: the copy built in). */
function app(docsUrl = "http://127.0.0.1:9", over: Record<string, unknown> = {}) {
  const hops: Hop[] = [];
  const e = {
    ...env,
    ...over,
    PARACHUTE_DOCS_URL: docsUrl,
    VAULT_SERVICE: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const text = await req.clone().text();
        const auth = req.headers.get("authorization") ?? "";
        const claims = auth.startsWith("Bearer ") ? decodeJwtPayload(auth.slice(7)) : {};
        const body = text ? JSON.parse(text) : null;
        hops.push({ url: req.url, vault: String(claims.aud ?? "").replace(/^vault\./, ""), claims, body });
        return Response.json({ jsonrpc: "2.0", id: body?.id ?? 1, result: VAULT_ANSWER });
      },
    },
  };
  const rpc = async (bearer: string, method: string, params?: unknown, path = "/mcp") => {
    const res = await worker.fetch(
      new Request(`${ISSUER}${path}`, {
        method: "POST",
        headers: { authorization: bearer, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
      }),
      e as never,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  };
  const tools = async (bearer: string) => (await rpc(bearer, "tools/list")).result.tools as { name: string; title?: string; inputSchema: any; annotations: Record<string, unknown>; description: string }[];
  const call = async (bearer: string, name: string, args: Record<string, unknown>) => (await rpc(bearer, "tools/call", { name, arguments: args })).result;
  return { tools, call, hops, rpc };
}

let n = 0;
/** A made-up person and an account connection with `scopes` (`*` for every vault of theirs). */
async function person(vaults: number) {
  n += 1;
  const { id } = await seedUser(`vt-${n}-${crypto.randomUUID().slice(0, 6)}@example.com`);
  const tag = crypto.randomUUID().slice(0, 6);
  const names = ["fern", "bake", "till"].slice(0, vaults).map((v) => `${v}-${tag}`);
  for (const v of names) await seedVault(v, id);
  const sign = async (scopes: string[]) =>
    `Bearer ${(await signAccessToken(env.DB, { sub: id, scopes, audience: "account", clientId: "an-ai-app", issuer: ISSUER, vaultScope: [], ttlSeconds: 600, emailVerified: true })).token}`;
  return { id, names, sign, owner: `Bearer ${(await signAccessToken(env.DB, { sub: id, scopes: [`account:${id}:admin`], audience: "account", clientId: ACCOUNT_TOKEN_CLIENT_ID, issuer: ISSUER, vaultScope: [], ttlSeconds: 600 })).token}` };
}

const HINTS = ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint", "title"];
const VAULT_TOOLS = ["list-types", "check-applet", "vault-info", "doctor", "read-attachment", "attachment-url", "manage-types"];

describe("tools/list: a vault's tools at the account door", () => {
  test("a read connection lists the vault's reading tools, with read hints; never manage-types", async () => {
    const a = app();
    const p = await person(1);
    const listed = await a.tools(await p.sign([`account:${p.id}:vaults:*:read`]));
    const by = new Map(listed.map((t) => [t.name, t]));
    for (const name of ["docs", "check-applet", "vault-info", "list-types", "doctor", "read-attachment", "attachment-url"]) expect(by.has(name), name).toBe(true);
    expect(by.has("manage-types")).toBe(false);
    for (const t of listed) expect({ tool: t.name, hints: Object.keys(t.annotations).sort() }).toEqual({ tool: t.name, hints: HINTS });
    // A reader can only read with vault-info and attachment-url, so they say so (a client needn't ask before each call).
    expect(by.get("vault-info")!.annotations).toEqual({ title: "Vault info", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(by.get("attachment-url")!.annotations).toEqual({ title: "Attachment upload/download URL", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    for (const t of listed.filter((x) => x.name !== "create-vault")) expect({ tool: t.name, readOnly: t.annotations.readOnlyHint }).toEqual({ tool: t.name, readOnly: true });
  });

  test("a write connection also lists manage-types; vault-info stays read-only, update-vault is never listed, and attachment-url says it can change the vault", async () => {
    const a = app();
    const p = await person(1);
    for (const verb of ["write", "admin"]) {
      const by = new Map((await a.tools(await p.sign([`account:${p.id}:vaults:*:${verb}`]))).map((t) => [t.name, t]));
      expect(by.has("update-vault"), verb).toBe(false);
      expect(by.get("manage-types")?.annotations, verb).toEqual({ title: "Manage types", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
      expect(by.get("vault-info")!.annotations, verb).toEqual({ title: "Vault info", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(by.get("attachment-url")!.annotations, verb).toEqual({ title: "Attachment upload/download URL", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    }
    // A connection write on one vault and read on another is a writer: the hints are the safe side's.
    const mixed = new Map((await a.tools(await p.sign([`account:${p.id}:vaults:${p.names[0]}:write`]))).map((t) => [t.name, t]));
    expect(mixed.has("manage-types")).toBe(true);
    expect(mixed.has("update-vault")).toBe(false);
  });

  test("each vault tool names its vault (required); docs names none; the whole writer's list stays small", async () => {
    const a = app();
    const p = await person(1);
    const listed = await a.tools(await p.sign([`account:${p.id}:vaults:*:write`]));
    for (const name of VAULT_TOOLS) {
      const t = listed.find((x) => x.name === name)!;
      expect(t.inputSchema.properties.vault, name).toEqual({ type: "string", description: "Vault name" });
      expect(t.inputSchema.required, name).toContain("vault");
    }
    const docs = listed.find((t) => t.name === "docs")!;
    expect(docs.inputSchema.properties.vault).toBeUndefined();
    expect(docs.inputSchema.required ?? []).not.toContain("vault");
    // The box's account door holds a writer's list to 4,000 tokens (core contracts/suites/door/multivault.test.ts, by
    // its count: characters / 4, the hints and display title left out). This one lists manage-types to a writer too, and stays under 5,000.
    const forModel = listed.map(({ annotations: _hints, title: _ui, ...t }) => t);
    expect(Math.ceil(JSON.stringify(forModel).length / 4)).toBeLessThanOrEqual(5000);
  });

  test("core #229 / #230: no root /mcp tool description points at vault-info {help:}, and manage-types exposes name + batch types with factual words", async () => {
    const a = app();
    const p = await person(1);
    for (const verb of ["read", "write"] as const) {
      const listed = await a.tools(await p.sign([`account:${p.id}:vaults:*:${verb}`]));
      expect(listed.length).toBeGreaterThan(0);
      for (const t of listed) {
        expect(JSON.stringify({ description: t.description, inputSchema: t.inputSchema }), `${verb}:${t.name}`).not.toMatch(/vault-info\s*\{\s*help\s*:|every parameter\s*:\s*vault-info/i);
      }
      if (verb === "write") {
        const mt = listed.find((t) => t.name === "manage-types")!;
        expect(mt.inputSchema.properties.name).toBeTruthy();
        expect(mt.inputSchema.properties.types).toBeTruthy();
        expect(mt.description).toContain("`name` or batch `types`");
      }
    }
  });
});

describe("docs: answered at the account door, no vault needed", () => {
  afterEach(() => {
    // Back as it was for the files after this one: the network on, the mock off (a mock left refusing the network
    // breaks the pool's own storage calls in later files).
    fetchMock.enableNetConnect();
    fetchMock.deactivate();
  });

  test("a new account with no vault reads build/make-an-applet (the copy built in when the site can't be read)", async () => {
    const a = app();
    const p = await person(0);
    const bearer = await p.sign([`account:${p.id}:vaults:*:read`, `account:${p.id}:vault-create`]);
    expect((await a.call(bearer, "list-vaults", {})).content[0].text).toContain('"vaults": []');
    const r = await a.call(bearer, "docs", { topic: "build/make-an-applet" });
    expect(r.isError).toBeFalsy();
    const text: string = r.content[0].text;
    expect(text).toContain("# Make an applet and get it approved");
    expect(text).toContain("applet");
    expect(text).toContain("/docs/v/0.9/build/make-an-applet/");
    expect(a.hops).toHaveLength(0);
    // The list of pages, and a search, the same way.
    expect((await a.call(bearer, "docs", {})).content[0].text).toContain("build/make-an-applet");
    expect((await a.call(bearer, "docs", { search: "applet" })).content[0].text).toContain("build/make-an-applet");
    expect(a.hops).toHaveLength(0);
  });

  test("it reads this version's page from the docs site", async () => {
    fetchMock.activate();
    fetchMock
      .get("https://docs.example.org")
      .intercept({ path: "/docs/v/0.9/build/make-an-applet.md" })
      .reply(200, "# Make an applet\n\nThe site's own page (made up for this test).", { headers: { "content-type": "text/markdown" } });
    const a = app("https://docs.example.org");
    const p = await person(0);
    const r = await a.call(await p.sign([`account:${p.id}:vaults:*:read`]), "docs", { topic: "build/make-an-applet" });
    expect(r.content[0].text).toContain("The site's own page (made up for this test).");
    expect(r.content[0].text).toContain("https://docs.example.org/docs/v/0.9/build/make-an-applet/");
  });

  test("a bad topic is the docs tool's own refusal, in the one refusal shape; docs off: no docs tool", async () => {
    const a = app();
    const p = await person(0);
    const bearer = await p.sign([`account:${p.id}:vaults:*:read`]);
    const bad = await a.call(bearer, "docs", { topic: "../etc/passwd" });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({ error_type: "invalid_topic", field: "topic" });
    const off = app("off");
    expect((await off.tools(bearer)).some((t) => t.name === "docs")).toBe(false);
    expect((await off.call(bearer, "docs", {})).structuredContent.error_type).toBe("unknown_tool");
  });
});

describe("a vault's tools: one named vault, at the level the call needs there", () => {
  async function setup() {
    const a = app();
    const p = await person(3);
    const [A, B, C] = p.names as [string, string, string];
    // A key that reads A, writes B, and doesn't reach C (the person owns all three).
    const minted = await worker.fetch(
      new Request(`${ISSUER}/account/keys`, { method: "POST", headers: { authorization: p.owner, "content-type": "application/json" }, body: JSON.stringify({ name: `vt-key-${n}`, vaults: { [A]: "read", [B]: "write" } }) }),
      env as never,
    );
    expect(minted.status).toBe(201);
    const key = `Bearer ${((await minted.json()) as { token: string }).token}`;
    return { a, A, B, C, key };
  }
  const scopeOf = (h: Hop) => h.claims.scope as string;

  test("the reads reach a read vault at read, pass the arguments through less `vault`, and give back the vault's answer", async () => {
    const { a, A, B, key } = await setup();
    const calls: [string, Record<string, unknown>][] = [
      ["list-types", { name: "book" }],
      ["vault-info", { include_stats: true }],
      ["doctor", { deep: true }],
      ["read-attachment", { attachment_id: "att-1" }],
      ["attachment-url", { action: "download", attachment_id: "att-1" }],
    ];
    for (const [name, args] of calls) {
      for (const v of [A, B]) {
        a.hops.length = 0;
        const r = await a.call(key, name, { vault: v, ...args });
        expect(r, `${name} on ${v}`).toEqual(VAULT_ANSWER);
        expect(a.hops).toHaveLength(1);
        expect(new URL(a.hops[0]!.url).pathname).toBe(`/vault/${v}/mcp`);
        expect(a.hops[0]!.body.params).toEqual({ name, arguments: args });
        // A read needs read: the hop asks for exactly that, even on the vault the key writes.
        expect({ name, v, scope: scopeOf(a.hops[0]!) }).toEqual({ name, v, scope: `vault:${v}:read` });
        expect(a.hops[0]!.claims.client_id).toBe(ACCOUNT_TOKEN_CLIENT_ID);
      }
    }
  });

  test("a change needs write there: refused on the read vault before any hop; at write on the write vault", async () => {
    const { a, A, B, key } = await setup();
    const changes: [string, Record<string, unknown>][] = [
      ["manage-types", { action: "update", tag: "book", kind: "type", fields: { title: { type: "string" } } }],
      // T-581 / core #230: `name` alias, batch `types: [...]`, rename, merge, migrate, and empty delete forward intact at write scope.
      ["manage-types", { name: "invoice", description: "Client invoices" }],
      ["manage-types", { types: [{ name: "client", description: "People" }, { name: "project", fields: { status: { type: "string" } } }] }],
      ["manage-types", { action: "rename", old_name: "invoice", new_name: "bill" }],
      ["manage-types", { action: "merge", sources: ["receipt"], target: "bill" }],
      ["manage-types", { action: "migrate", name: "bill", field: "amount", transform: { kind: "to_int" }, apply: true }],
      ["manage-types", { action: "delete", name: "unused_draft" }],
      ["attachment-url", { action: "upload", record: "r1", filename: "a.txt", size_bytes: 3 }],
      // No action at all is not a read: only a plain download is.
      ["attachment-url", { record: "r1", filename: "a.txt", size_bytes: 3 }],
    ];
    for (const [name, args] of changes) {
      a.hops.length = 0;
      const refused = await a.call(key, name, { vault: A, ...args });
      expect(refused.isError, name).toBe(true);
      expect(refused.structuredContent.error_type).toBe("vault_read_only");
      expect(refused.structuredContent.message).toContain(`can only read "${A}"`);
      expect(a.hops).toHaveLength(0);
      const done = await a.call(key, name, { vault: B, ...args });
      expect(done, name).toEqual(VAULT_ANSWER);
      expect(a.hops).toHaveLength(1);
      expect(scopeOf(a.hops[0]!)).toBe(`vault:${B}:write`);
      expect(a.hops[0]!.body.params).toEqual({ name, arguments: args });
      // The hop is the key's: the vault stamps a change with it.
      expect(a.hops[0]!.claims.key).toMatchObject({ name: expect.stringMatching(/^vt-key-/) });
    }
  });

  test("a vault the connection doesn't reach is refused, and a call with no vault names the ones it does", async () => {
    const { a, A, B, C, key } = await setup();
    for (const name of VAULT_TOOLS) {
      const args = name === "attachment-url" ? { action: "download", attachment_id: "x" } : name === "read-attachment" ? { attachment_id: "x" } : {};
      const outside = await a.call(key, name, { vault: C, ...args });
      expect(outside.structuredContent?.error_type, name).toBe("vault_not_covered");
      const none = await a.call(key, name, args);
      expect(none.structuredContent?.error_type, name).toBe("invalid_vault");
      expect(none.structuredContent.message).toContain(`${A} (read)`);
      expect(none.structuredContent.message).toContain(`${B} (write)`);
      // Not someone else's vault either, nor a spelling of one.
      expect((await a.call(key, name, { vault: `${B}/../${C}`, ...args })).structuredContent?.error_type).toBe("vault_not_covered");
    }
    expect(a.hops).toHaveLength(0);
  });

  test("a read connection is shown no manage-types and can't call it", async () => {
    const a = app();
    const p = await person(1);
    const reader = await p.sign([`account:${p.id}:vaults:*:read`]);
    const r = await a.call(reader, "manage-types", { vault: p.names[0], tag: "book" });
    expect(r.structuredContent.error_type).toBe("unknown_tool");
    expect(a.hops).toHaveLength(0);
  });

  test("a vault's refusal comes back as the vault said it", async () => {
    const p = await person(1);
    const e = {
      ...env,
      VAULT_SERVICE: {
        fetch: async () =>
          Response.json({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "needs admin" }], structuredContent: { error_type: "insufficient_scope", message: "Pruning unused columns needs admin." } } }),
      },
    };
    const res = await worker.fetch(
      new Request(`${ISSUER}/mcp`, {
        method: "POST",
        headers: { authorization: await p.sign([`account:${p.id}:vaults:*:write`]), "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "manage-types", arguments: { vault: p.names[0], action: "prune" } } }),
      }),
      e as never,
    );
    const r = ((await res.json()) as any).result;
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ error_type: "insufficient_scope", message: "Pruning unused columns needs admin." });
  });
});

/**
 * T-672: the vault worker builds every URL it gives out (attachment-url tickets, vault-info, discovery) from the URL its
 * request arrived on, so the account door's hop is addressed at the public origin (VAULT_PUBLIC_ORIGIN, my. in
 * production): a hop addressed at u. (VAULT_ORIGIN) handed Claude upload tickets on a host its network refuses.
 * The vault worker's half (a request on my. answers in my. URLs, a caller's X-Forwarded-Host names nothing):
 * workers/vault/test/public-origin.test.ts.
 */
describe("the account door reaches a vault at the public origin (T-672)", () => {
  const calls: [string, Record<string, unknown>][] = [
    ["attachment-url", { action: "upload", record: "r1", filename: "a.txt", size_bytes: 3 }],
    ["attachment-url", { action: "download", attachment_id: "att-1" }],
    ["vault-info", {}],
    ["query-records", {}],
  ];
  async function hopOrigins(a: ReturnType<typeof app>, bearer: string, v: string) {
    const seen: string[] = [];
    for (const [name, args] of calls) {
      a.hops.length = 0;
      await a.call(bearer, name, { vault: v, ...args });
      expect(a.hops, name).toHaveLength(1);
      expect(new URL(a.hops[0]!.url).pathname, name).toBe(`/vault/${v}/mcp`);
      seen.push(new URL(a.hops[0]!.url).origin);
    }
    return seen;
  }

  test("production: every hop is on my., never u.; list-vaults names my.", async () => {
    expect(env.VAULT_PUBLIC_ORIGIN).toBe("https://my.parachute.computer");
    expect(env.VAULT_ORIGIN).toBe("https://u.parachute.computer");
    const a = app();
    const p = await person(1);
    const bearer = await p.sign([`account:${p.id}:vaults:*:write`]);
    expect(await hopOrigins(a, bearer, p.names[0]!)).toEqual(calls.map(() => "https://my.parachute.computer"));
    const listed = JSON.stringify(await a.call(bearer, "list-vaults", {}));
    expect(listed).toContain(`https://my.parachute.computer/vault/${p.names[0]}`);
    expect(listed).not.toContain("u.parachute.computer");
  });

  test("production: a vault token's services catalog names my., never u.", async () => {
    const p = await person(1);
    const res = await worker.fetch(new Request(`${ISSUER}/account/vaults/${p.names[0]}/token`, { method: "POST", headers: { authorization: p.owner } }), env as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { services: Record<string, { url: string }> };
    expect(body.services[`vault:${p.names[0]}`]!.url).toBe(`https://my.parachute.computer/vault/${p.names[0]}`);
    expect(JSON.stringify(body.services)).not.toContain("u.parachute.computer");
  });

  test("a personal door's own public origin", async () => {
    const a = app(undefined, { VAULT_PUBLIC_ORIGIN: "https://door.example.org" });
    const p = await person(1);
    const bearer = await p.sign([`account:${p.id}:vaults:*:write`]);
    expect(await hopOrigins(a, bearer, p.names[0]!)).toEqual(calls.map(() => "https://door.example.org"));
  });

  test("staging (no public origin): the vault worker's own origin, as before", async () => {
    const staging = "https://parachute-vault-do-staging.parachute-staging.workers.dev";
    const a = app(undefined, { VAULT_PUBLIC_ORIGIN: undefined, VAULT_ORIGIN: staging });
    const p = await person(1);
    const bearer = await p.sign([`account:${p.id}:vaults:*:write`]);
    expect(await hopOrigins(a, bearer, p.names[0]!)).toEqual(calls.map(() => staging));
  });
});
