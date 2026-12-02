/**
 * T-476: production's health report showed create-record throwing TypeError for one vault (`exception:typeerror`, a
 * server fault). The likeliest call is one the tools/list schema allows: a link with no `relationship` to a record
 * that exists. The engine (core mcp.ts checkCreateShapes) now refuses that and every other wrong argument shape before
 * writing; here it is through the real router, Durable Object, MCP door and health counters.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, freshVault, mintToken, op, refused } from "./helpers.ts";

async function fixture() {
  const vault = freshVault("shapes");
  const token = await mintToken({ vault, scopes: `vault:${vault}:write vault:${vault}:read` });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await SELF.fetch(`${base(vault)}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  };
  /** The vault's create-record counters, summed over days and versions (health.ts keys `subject|outcome`). */
  const counters = async () => {
    const res = await op(vault, "/api/internal/health?since=2000-01-01");
    expect(res.status).toBe(200);
    const out: Record<string, number> = {};
    const body = (await res.json()) as { days: Record<string, Record<string, Record<string, number>>> };
    for (const versions of Object.values(body.days)) for (const keys of Object.values(versions)) for (const [k, n] of Object.entries(keys)) {
      if (k.startsWith("mcp:create-record|")) out[k] = (out[k] ?? 0) + n;
    }
    return out;
  };
  return { vault, call, counters };
}

describe("create-record with a wrongly shaped argument (T-476)", () => {
  it("a link with no relationship to a record that exists is refused, nothing is written, and it is not a server fault", async () => {
    const f = await fixture();
    expect((await f.call("create-record", { path: "People/Ada", body: "Ada" })).result.isError).toBeFalsy();
    const body = await f.call("create-record", { path: "Notes/Garden", body: "See Ada.", links: [{ target: "People/Ada" }] });
    const r = refused(body, "invalid_query");
    expect(r.field).toBe("links.0.relationship");
    // Before the fix the record was written and then the link crashed.
    refused(await f.call("query-records", { id: "Notes/Garden" }), "not_found");
    const c = await f.counters();
    expect(Object.keys(c).filter((k) => k.includes("exception:"))).toEqual([]);
    expect(c["mcp:create-record|ok"]).toBe(1);
  });

  it("the other shapes that crashed are refused too", async () => {
    const f = await fixture();
    await f.call("create-record", { path: "People/Ada", body: "Ada" });
    // Each its own path: on the old engine a crash that had already written a shared path turned the next shape
    // into a path_conflict, so it proved nothing.
    const shapes: [Record<string, unknown>, string][] = [
      [{ path: 5, body: "x" }, "path"],
      [{ path: "S/body", body: ["x"] }, "body"],
      [{ path: "S/tags", tags: [null] }, "tags"],
      [{ path: "S/links", links: ["People/Ada"] }, "links.0"],
      [{ path: "S/target", links: [{ target: 5, relationship: "r" }] }, "links.0.target"],
      [{ records: { path: "S/records" } }, "records"],
      [{ records: [{ path: "S/item" }, null] }, "records"],
    ];
    for (const [args, field] of shapes) expect(refused(await f.call("create-record", args), "invalid_query").field, JSON.stringify(args)).toBe(field);
    for (const id of ["S/body", "S/tags", "S/links", "S/target", "S/records", "S/item"]) refused(await f.call("query-records", { id }), "not_found");
    const c = await f.counters();
    expect(Object.keys(c).filter((k) => k.includes("exception:"))).toEqual([]);
  });
});

/**
 * T-476 (Agent Building Night, 12-01): Claude in claude.ai kept a task's status, due and priority as fields and "they
 * came through as plain text and Parachute couldn't read them". Some MCP clients send an object argument as its JSON
 * text; the engine stored that text as the record's fields, so this door's new-type declaring (declareTypeFields)
 * declared nothing, a typed record crashed, and an update spread the text into one field per character. The engine
 * (core #211, mcp.ts readFieldsArg) reads JSON text holding an object as that object, and refuses any other shape.
 */
describe("fields sent as JSON text (T-476, core #211)", () => {
  const text = (o: unknown) => JSON.stringify(o);
  /** A tool's reply: structuredContent when it has one, else its text block read as JSON. */
  const reply = (body: any) => body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
  it("land as fields: the new type declares them, they filter, and an update merges them", async () => {
    const f = await fixture();
    const a = await f.call("create-record", { path: "Tasks/Book the venue", types: ["task"], fields: text({ status: "open", due: "2026-12-05", priority: "high" }) });
    expect(a.result.isError).toBeFalsy();
    expect(reply(a).fields).toEqual({ status: "open", due: "2026-12-05", priority: "high" });
    const t = await f.call("list-types", { name: "task" });
    expect(Object.keys(reply(t).fields ?? {}).sort()).toEqual(["due", "priority", "status"]);
    // the type has fields now: a second record's JSON text is validated as fields, not crashed on
    const b = await f.call("create-record", { path: "Tasks/Send the draft", types: ["task"], fields: text({ status: "done", due: "2026-12-03", priority: "low" }) });
    expect(b.result.isError).toBeFalsy();
    const u = await f.call("update-record", { id: "Tasks/Book the venue", force: true, fields: text({ status: "done" }) });
    expect(reply(u).fields).toEqual({ status: "done", due: "2026-12-05", priority: "high" });
    const done = reply(await f.call("query-records", { type: "task", fields: { status: "done" } }));
    expect((Array.isArray(done) ? done : done.records).map((r: { path: string }) => r.path).sort()).toEqual(["Tasks/Book the venue", "Tasks/Send the draft"]);
    const c = await f.counters();
    expect(Object.keys(c).filter((k) => k.includes("exception:"))).toEqual([]);
  });

  it("any other shape is refused before a write, naming fields", async () => {
    const f = await fixture();
    for (const fields of ["status: open", 5, [1]]) {
      const path = `Tasks/no-${typeof fields}`;
      expect(refused(await f.call("create-record", { path, fields }), "invalid_query").field).toBe("fields");
      refused(await f.call("query-records", { id: path }), "not_found");
    }
  });
});
