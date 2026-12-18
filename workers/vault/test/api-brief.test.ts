/**
 * T-797 (core #303/#304/#316, 6a29923d) on Cloud: the HTTP API describes itself, REST errors carry `docs` + M6 `hint`,
 * misspelt parameters are named. Box twins: core packages/vault/src/http-discovery-door.test.ts and
 * core/src/rest/http-discovery.test.ts.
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
    await op(v, `/api/types/hidden-${v}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { label: { type: "string" } } }),
    });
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
    await op(v, `/api/types/hidden-${v}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { label: { type: "string" } } }),
    });
    await createNote(v, { content: "secret", tags: [`hidden-${v}`] });
    const res = await get(`/vault/${v}/api`, await key(other, "admin"));
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain(`hidden-${v}`);
    expect(text).not.toContain("# ");
  });

  it("a key with no read scope on this vault: 403 insufficient_scope with this door's docs and M6 hint", async () => {
    const v = freshVault("briefnoscope");
    const res = await get(`/vault/${v}/api`, await mintToken({ vault: v, scopes: "" }));
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error_type).toBe("insufficient_scope");
    expect(String(body.hint)).toContain("read on this vault");
    expect(String(body.docs)).toMatch(new RegExp(`^${DOCS}`));
  });

  it("a read key: markdown for its level, on the URL the request came in on (never a forwarded host)", async () => {
    const v = freshVault("briefread");
    const typeRes = await op(v, `/api/types/kind-${v}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { label: { type: "string" } } }),
    });
    expect(typeRes.status).toBe(200);
    await createNote(v, { content: "a note", tags: [`kind-${v}`] });
    const res = await get(`/vault/${v}/api`, await key(v, "read"), { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "http" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    const md = await res.text();
    expect(md).toContain(`${ORIGIN}/vault/${v}/api`);
    expect(md).toContain(`${ORIGIN}/vault/${v}/mcp`);
    expect(md).not.toContain("evil.example");
    // The vault's own map is in it (declared types with fields), and a read key is shown no writes.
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

describe("T-797 / T-592 (core 6a29923d): HTTP-only agent friction & M6 scope hints", () => {
  it("matches http-sim.test.ts end-to-end through the Vault worker", async () => {
    const v = freshVault("httpsim");
    const w = await key(v, "write");
    const r = await key(v, "read");
    const call = (path: string, token: string, init: RequestInit = {}) =>
      SELF.fetch(`${ORIGIN}/vault/${v}/api${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string> | undefined) },
      });

    // Unknown field-declaration word refused 400 with did_you_mean, nothing saved.
    const typeName = `simtype-${v}`;
    const badType = await call(`/types/${typeName}`, w, { method: "PUT", body: JSON.stringify({ fields: { stage: { type: "string", values: ["lead", "won"], strict: true } } }) });
    expect(badType.status).toBe(400);
    const badTypeBody = (await badType.json()) as Record<string, unknown>;
    expect(badTypeBody.error).toBe("unknown_parameter");
    expect(badTypeBody.field).toBe("fields.stage.values");
    expect(badTypeBody.did_you_mean).toBe("enum");
    expect((await call(`/types/${typeName}`, w)).status).toBe(404);
    expect((await call(`/types/${typeName}`, w, { method: "PUT", body: JSON.stringify({ fields: { stage: { type: "string", enum: ["lead", "won"], strict: true } } }) })).status).toBe(200);
    expect((await call("/records", w, { method: "POST", body: JSON.stringify({ path: "Sim/stage", body: "x", types: [typeName], fields: { stage: "maybe" } }) })).status).toBe(422);

    // Slashed paths answer 404 with %2F did_you_mean, method-aware on sub-routes.
    expect((await call("/records", w, { method: "POST", body: JSON.stringify({ path: "Sim/Alex-Rivera", body: "hi" }) })).status).toBe(201);
    const slashedRec = await call("/records/Sim/Alex-Rivera", r);
    expect(slashedRec.status).toBe(404);
    expect(((await slashedRec.json()) as Record<string, unknown>).did_you_mean).toBe("/api/records/Sim%2FAlex-Rivera");
    expect((await call("/records/Sim%2FAlex-Rivera", r)).status).toBe(200);
    const slashedType = await call("/types/sim/theme/effective", r);
    expect(slashedType.status).toBe(404);
    expect(((await slashedType.json()) as Record<string, unknown>).did_you_mean).toBe("/api/types/sim%2Ftheme/effective");
    const slashedGetAtt = await call("/records/Sim/Alex-Rivera/attachments/a1", r);
    expect(slashedGetAtt.status).toBe(404);
    expect(((await slashedGetAtt.json()) as Record<string, unknown>).did_you_mean).toBe("/api/records/Sim%2FAlex-Rivera%2Fattachments%2Fa1");
    const slashedDelAtt = await call("/records/Sim/Alex-Rivera/attachments/a1", w, { method: "DELETE" });
    expect(slashedDelAtt.status).toBe(404);
    expect(((await slashedDelAtt.json()) as Record<string, unknown>).did_you_mean).toBe("/api/records/Sim%2FAlex-Rivera/attachments/a1");

    // Unknown sort warns and suggests desc; fields[status]= filters records (core #316), while filter[status]= warns fields[status][eq].
    const badSort = await call("/records?sort=newest&limit=1", r);
    expect(badSort.status).toBe(200);
    const sortWarn = decodeWarnings(badSort).find((x) => x.param === "sort");
    expect(sortWarn?.code).toBe("invalid_value");
    expect(sortWarn?.did_you_mean).toBe("desc");
    expect((await call("/records", w, { method: "POST", body: JSON.stringify({ path: "Sim/fields-a", body: "active one", fields: { status: "active" } }) })).status).toBe(201);
    expect((await call("/records", w, { method: "POST", body: JSON.stringify({ path: "Sim/fields-b", body: "paused one", fields: { status: "paused" } }) })).status).toBe(201);
    const filtered = await call("/records?pathPrefix=Sim%2Ffields-&fields%5Bstatus%5D=active", r);
    expect(filtered.status).toBe(200);
    expect(((await filtered.json()) as Array<{ path: string }>).map((n) => n.path)).toEqual(["Sim/fields-a"]);
    expect(decodeWarnings(filtered).filter((x) => x.code === "unknown_parameter")).toEqual([]);
    const badFilter = await call("/records?filter%5Bstatus%5D=active&limit=1", r);
    expect(badFilter.status).toBe(200);
    expect(JSON.stringify(decodeWarnings(badFilter))).toContain("fields[status][eq]");

    // Unknown if_exists refused 400 with did_you_mean; taken path 409 names if_exists.
    const badIfx = await call("/records", w, { method: "POST", body: JSON.stringify({ path: "Sim/ifx", body: "x", if_exists: "skip" }) });
    expect(badIfx.status).toBe(400);
    const badIfxBody = (await badIfx.json()) as Record<string, unknown>;
    expect(badIfxBody.field).toBe("if_exists");
    expect(badIfxBody.did_you_mean).toBe("ignore");
    expect((await call("/records/Sim%2Fifx", r)).status).toBe(404);
    expect((await call("/records", w, { method: "POST", body: JSON.stringify({ path: "Sim/ifx", body: "x" }) })).status).toBe(201);
    const taken = await call("/records", w, { method: "POST", body: JSON.stringify({ path: "Sim/ifx", body: "y" }) });
    expect(taken.status).toBe(409);
    expect(String(((await taken.json()) as Record<string, unknown>).hint)).toContain("if_exists");

    // Deleted record restores with its types, plain tags, and fields.
    const madeRes = await call("/records", w, { method: "POST", body: JSON.stringify({ path: "Sim/restore", body: "body", types: [typeName], tags: ["cohort"], fields: { stage: "lead" } }) });
    expect(madeRes.status).toBe(201);
    const made = (await madeRes.json()) as { id: string };
    expect((await call(`/records/${made.id}`, w, { method: "DELETE" })).status).toBeLessThan(300);
    const versions = (await (await call(`/records/${made.id}/versions`, r)).json()) as { versions: Array<{ version_ix: number }> };
    const backRes = await call(`/records/${made.id}/restore`, w, { method: "POST", body: JSON.stringify({ version_ix: versions.versions[0].version_ix }) });
    expect(backRes.status).toBe(200);
    const back = (await backRes.json()) as { types: string[]; tags: string[]; fields: Record<string, unknown> };
    expect(back.types).toEqual([typeName]);
    expect(back.tags).toEqual(["cohort"]);
    expect(back.fields).toEqual({ stage: "lead" });

    // M6 insufficient_scope hints match a box's exact wording for write-short and admin-short.
    const writeShort = await call("/records", r, { method: "POST", body: JSON.stringify({ body: "no" }) });
    expect(writeShort.status).toBe(403);
    expect(((await writeShort.json()) as Record<string, unknown>).hint).toBe("this needs a key with write on this vault; ask the vault's owner for one");
    const adminShort = await call("/vault", w, { method: "PATCH", body: JSON.stringify({ description: "nope" }) });
    expect(adminShort.status).toBe(403);
    expect(((await adminShort.json()) as Record<string, unknown>).hint).toBe("this needs an admin key for this vault; ask the vault's owner for one, or for the change");
  });
});
