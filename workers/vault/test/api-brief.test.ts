/**
 * T-797 (core #303, 854ab8b1) on Cloud: the HTTP API describes itself, REST errors carry `docs`, misspelt parameters
 * are named. Box twins: core packages/vault/src/http-discovery-door.test.ts and core/src/rest/http-discovery.test.ts.
 *
 * Through the whole worker (SELF: router → vault DO → engine), so a header the router drops or a route the DO doesn't
 * dispatch fails here. The test pool's docs origin is PARACHUTE_DOCS_URL = http://127.0.0.1:9 (vitest.config.ts): a
 * `docs` link on that origin proves the DO registered its own docs context (setRestDocs(cloudDocs)); the engine's
 * unregistered default would be parachute.computer.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createNote, freshVault, mintToken, op } from "./helpers.ts";

const ORIGIN = "https://my.parachute.computer";
const DOCS = "http://127.0.0.1:9/";

function decodeWarnings(res: Response): any[] {
  const raw = res.headers.get("X-Parachute-Warnings");
  return raw ? JSON.parse(decodeURIComponent(raw)) : [];
}

async function key(vault: string, level: "read" | "write" | "admin"): Promise<string> {
  return mintToken({ vault, scopes: `vault:${vault}:${level}` });
}

function get(path: string, token: string | null, headers: Record<string, string> = {}, method = "GET"): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  });
}

describe("GET/HEAD /vault/<v>/api: the HTTP API brief (T-797)", () => {
  it("401 without a key, and says nothing of the vault", async () => {
    const v = freshVault("brief401");
    await createNote(v, { content: "secret", tags: [`hidden-${v}`] });
    for (const path of [`/vault/${v}/api`, `/vault/${v}/api/`]) {
      const res = await get(path, null);
      expect(res.status, path).toBe(401);
      expect(await res.text(), path).not.toContain(`hidden-${v}`);
    }
  });

  // Cloud pins a token's audience to one vault (aud = vault.<name>, auth.ts), so another vault's key is not a key here
  // at all: 401, as at every other route of this vault. A box, whose keys are the hub's, answers 403.
  it("a key for another vault is refused (401) and sees none of this vault's types", async () => {
    const v = freshVault("brief403");
    const other = freshVault("brief403other");
    await createNote(v, { content: "secret", tags: [`hidden-${v}`] });
    const res = await get(`/vault/${v}/api`, await key(other, "admin"));
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain(`hidden-${v}`);
    expect(text).not.toContain("# ");
  });

  it("a key with no read scope on this vault: 403 insufficient_scope with this door's docs", async () => {
    const v = freshVault("briefnoscope");
    const res = await get(`/vault/${v}/api`, await mintToken({ vault: v, scopes: "" }));
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error_type).toBe("insufficient_scope");
    expect(String(body.docs)).toMatch(new RegExp(`^${DOCS}`));
  });

  it("a read key: markdown for its level, on the URL the request came in on (never a forwarded host)", async () => {
    const v = freshVault("briefread");
    await createNote(v, { content: "a note", tags: [`kind-${v}`] });
    const res = await get(`/vault/${v}/api`, await key(v, "read"), { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "http" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    const md = await res.text();
    expect(md).toContain(`${ORIGIN}/vault/${v}/api`);
    expect(md).toContain(`${ORIGIN}/vault/${v}/mcp`);
    expect(md).not.toContain("evil.example");
    // The vault's own map is in it, and a read key is shown no writes.
    expect(md).toContain(`kind-${v}`);
    expect(md).not.toMatch(/POST \/api\/records/);
  });

  it("JSON on Accept: application/json (and ?format=json); /api/ is the same brief; a write key sees writes", async () => {
    const v = freshVault("briefjson");
    const read = await get(`/vault/${v}/api/`, await key(v, "read"), { Accept: "application/json" });
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toContain("application/json");
    const r = (await read.json()) as any;
    expect(r.base_url ?? r.api?.base_url).toBe(`${ORIGIN}/vault/${v}/api`);
    const routes = (b: any) => (b.endpoints as Array<{ method: string; path: string }>).map((e) => `${e.method} ${e.path}`);
    expect(routes(r)).toContain("GET /api/records");
    expect(routes(r)).not.toContain("POST /api/records");

    const write = await get(`/vault/${v}/api?format=json`, await key(v, "write"));
    expect(write.status).toBe(200);
    expect(routes(await write.json())).toContain("POST /api/records");
  });

  it("HEAD answers 200 with the headers and no body", async () => {
    const v = freshVault("briefhead");
    const res = await get(`/vault/${v}/api`, await key(v, "read"), {}, "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(await res.text()).toBe("");
  });

  it("any other method: 405 with Allow and docs", async () => {
    const v = freshVault("brief405");
    const res = await get(`/vault/${v}/api`, await key(v, "admin"), {}, "POST");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error_type).toBe("method_not_allowed");
    expect(String(body.docs)).toMatch(new RegExp(`^${DOCS}`));
  });
});

describe("misspelt parameters are named (T-797)", () => {
  it("an unknown GET parameter is answered, with a did-you-mean warning a browser may read", async () => {
    const v = freshVault("unknownget");
    await createNote(v, { content: "x", tags: [`t-${v}`] });
    const res = await get(`/vault/${v}/api/records?limt=5`, await key(v, "read"), { Origin: "https://app.example" });
    expect(res.status).toBe(200);
    const warnings = decodeWarnings(res);
    const w = warnings.find((x) => x.code === "unknown_parameter");
    expect(w, JSON.stringify(warnings)).toBeTruthy();
    expect(JSON.stringify(w)).toContain("limit");
    expect(res.headers.get("access-control-expose-headers") ?? "").toContain("X-Parachute-Warnings");
  });

  it("an unknown write body key: 400 unknown_parameter, the key it meant, docs", async () => {
    const v = freshVault("unknownbody");
    const res = await SELF.fetch(`${ORIGIN}/vault/${v}/api/records`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await key(v, "write")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "hello", tagz: ["x"] }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error_type).toBe("unknown_parameter");
    expect(body.field).toBe("tagz");
    // The engine's suggestion (core rest/params.ts): the accepted key nearest the misspelt one.
    expect(String(body.hint)).toContain("tags");
    expect(String(body.docs)).toMatch(new RegExp(`^${DOCS}`));
  });
});

describe("REST refusals carry this door's docs (T-797)", () => {
  it("404, 400, 403 and 409 each name a fix page on this door's docs origin", async () => {
    const v = freshVault("refusaldocs");
    const note = await createNote(v, { content: "one", path: `p-${v}` });
    const write = await key(v, "write");
    const read = await key(v, "read");
    const cases: Array<[string, Response]> = [
      ["404", await get(`/vault/${v}/api/records/does-not-exist-${v}`, read)],
      [
        "400",
        await SELF.fetch(`${ORIGIN}/vault/${v}/api/records`, {
          method: "POST",
          headers: { Authorization: `Bearer ${write}`, "Content-Type": "application/json" },
          body: JSON.stringify({ body: "x", tags: "not-a-list" }),
        }),
      ],
      [
        "403",
        await SELF.fetch(`${ORIGIN}/vault/${v}/api/records`, {
          method: "POST",
          headers: { Authorization: `Bearer ${read}`, "Content-Type": "application/json" },
          body: JSON.stringify({ body: "x" }),
        }),
      ],
      [
        "409",
        await SELF.fetch(`${ORIGIN}/vault/${v}/api/records/${note.id}`, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${write}`, "Content-Type": "application/json" },
          body: JSON.stringify({ body: "two", if_updated_at: "2000-01-01T00:00:00.000Z" }),
        }),
      ],
    ];
    for (const [status, res] of cases) {
      expect(res.status, status).toBe(Number(status));
      const body = (await res.json()) as Record<string, unknown>;
      expect(typeof body.error_type, `${status} ${JSON.stringify(body)}`).toBe("string");
      expect(String(body.docs), `${status} ${JSON.stringify(body)}`).toMatch(new RegExp(`^${DOCS}`));
    }
  });

  it("the operator hop's 404 on /api/notes carries docs too (the old door, same engine)", async () => {
    const v = freshVault("refusaldocsop");
    await createNote(v, { content: "seed" });
    const res = await op(v, `/api/notes/missing-${v}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body.docs)).toMatch(new RegExp(`^${DOCS}`));
  });
});
