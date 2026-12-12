import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { OLD_NAMES_PRISM_LISTS, OLD_TOOL_NAMES } from "@openparachute/core/src/mcp-surface.js";
import { base, createNote, freshVault, mintToken, op, OP } from "./helpers.ts";

/**
 * What existing Cloud clients already use, held in one place (T-592). Each test is a call an 0.8 or 0.9 client makes
 * today; none of them may change until 1.0 says so. The new names have their own suites (door-09, mcp-modern,
 * root-mcp, discovery, view); this one asks only "does the old way still work?".
 *
 * If one of these goes red, a person's app or AI connection broke. Don't edit the expectation to match: put the old
 * path back, or retire it on purpose (a 1.0 change, with its notice) and say so in the PR.
 */

const BOTH_ACCEPT = "application/json, text/event-stream";
const APEX = "https://u.parachute.computer";

async function rpcAt(url: string, method: string, params: unknown, token = OP): Promise<any> {
  const res = await SELF.fetch(url, {
    method: "POST",
    headers: { Accept: BOTH_ACCEPT, "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status, `${method} at ${url}`).toBe(200);
  return res.json();
}

/** A tools/call through a vault's own door. A refusal comes back as {ok:false} with its structured fields. */
async function call(vault: string, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; out: any }> {
  const msg = await rpcAt(`${base(vault)}/mcp`, "tools/call", { name, arguments: args });
  if (msg.error) return { ok: false, out: msg.error };
  const text = msg.result.content[0].text as string;
  if (msg.result.isError) return { ok: false, out: msg.result.structuredContent ?? text };
  return { ok: true, out: JSON.parse(text) };
}

const NOTE_ALIASES = ["query-notes", "create-note", "update-note", "delete-note", "list-tags"];

describe("backwards compat: MCP doors", () => {
  it("a vault's own door (/vault/<name>/mcp) and the root door (/mcp, vault from the token) answer the same list", async () => {
    const v = freshVault("bcroot");
    const token = await mintToken({ vault: v, scopes: `vault:${v}:write`, vaultScope: [v] });
    const own = (await rpcAt(`${base(v)}/mcp`, "tools/list", {}, token)).result.tools.map((t: any) => t.name);
    const root = (await rpcAt(`${APEX}/mcp`, "tools/list", {}, token)).result.tools.map((t: any) => t.name);
    expect(root).toEqual(own);
    expect(own).toContain("query-records");
    // Prism's agents still find it by its old name (core OLD_NAMES_PRISM_LISTS).
    expect(own).toContain("query-notes");
  });

  // Aaron's Decision 2 (T-700 Pass 2, 2026-12-11; core K-8 #279): the old names leave tools/list, but for the seven
  // Prism's agent allowlists name (core OLD_NAMES_PRISM_LISTS), and every one still answers a call until 1.0, with its
  // deprecation note and its use counted (test/names.test.ts counts them). Retiring a call is still a 1.0 decision.
  it("old names leave tools/list but for Prism's seven, each of those marked deprecated; every old name still answers", async () => {
    const v = freshVault("bclist");
    const tools = (await rpcAt(`${base(v)}/mcp`, "tools/list", {})).result.tools as { name: string; description: string }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    // manage-token is the box's key tool's old name: Cloud's keys come from the identity worker, so it was never here.
    const oldNames = Object.keys(OLD_TOOL_NAMES).filter((n) => n !== "manage-token");
    for (const name of oldNames) {
      const t = byName.get(name);
      if (OLD_NAMES_PRISM_LISTS.has(name)) {
        expect(t, `${name} stays listed for Prism`).toBeTruthy();
        // The engine's exact words are door-parity's to compare; here only that a client is told it is leaving.
        expect(t!.description, name).toMatch(/Deprecated|deprecated/);
      } else {
        expect(t, `${name} is no longer listed`).toBeUndefined();
      }
    }
    expect(byName.has("manage-token")).toBe(false);
    // Unlisted is not uncallable: each old name reaches its tool (a call without its arguments is refused for the
    // arguments, or answered, never as an unknown tool).
    for (const name of oldNames) {
      const msg = await rpcAt(`${base(v)}/mcp`, "tools/call", { name, arguments: {} });
      expect(msg.error, name).toBeUndefined();
      expect(msg.result.structuredContent?.error_type, `${name}: ${JSON.stringify(msg.result)}`).not.toBe("unknown_tool");
    }
    // An object answer under an old name carries the deprecation note.
    const made = await rpcAt(`${base(v)}/mcp`, "tools/call", { name: "create-note", arguments: { content: "old name, new note" } });
    expect(made.result.isError, JSON.stringify(made.result)).toBeFalsy();
    expect(made.result.content[1]?.text ?? "", "create-note's answer tells the client to move").toContain("create-record");
  });

  it("create-note, query-notes, update-note, list-tags and delete-note round-trip a note as they did", async () => {
    const v = freshVault("bcnote");
    const made = await call(v, "create-note", { content: "first words", path: "Old/Client", tags: ["kept"] });
    expect(made.ok, JSON.stringify(made.out)).toBe(true);
    const id = made.out.id as string;
    expect(typeof id).toBe("string");

    const got = await call(v, "query-notes", { id });
    expect(got.ok, JSON.stringify(got.out)).toBe(true);
    expect(got.out.content).toBe("first words");
    expect(got.out.tags).toContain("kept");

    const listed = await call(v, "query-notes", { tag: "kept" });
    expect(listed.ok, JSON.stringify(listed.out)).toBe(true);
    const rows = Array.isArray(listed.out) ? listed.out : listed.out.notes;
    expect(rows.map((n: any) => n.id)).toContain(id);

    // An old client re-reads and sends the time it read (a blind write is refused, as it has been since 0.8).
    const changed = await call(v, "update-note", { id, content: "second words", if_updated_at: got.out.updatedAt });
    expect(changed.ok, JSON.stringify(changed.out)).toBe(true);
    expect((await call(v, "query-notes", { id })).out.content).toBe("second words");

    const tags = await call(v, "list-tags", {});
    expect(tags.ok, JSON.stringify(tags.out)).toBe(true);
    expect(JSON.stringify(tags.out)).toContain("kept");

    const gone = await call(v, "delete-note", { id });
    expect(gone.ok, JSON.stringify(gone.out)).toBe(true);
    const after = await call(v, "query-notes", { id });
    expect(after.ok).toBe(false);
  });

  it("the tag and path aliases still run their old calls", async () => {
    const v = freshVault("bctag");
    const a = await call(v, "create-note", { content: "links to [[B]]", path: "A", tags: ["draft"] });
    expect(a.ok, JSON.stringify(a.out)).toBe(true);
    expect((await call(v, "create-note", { content: "b", path: "B" })).ok).toBe(true);

    const described = await call(v, "update-tag", { tag: "draft", description: "not done yet" });
    expect(described.ok, JSON.stringify(described.out)).toBe(true);
    const path = await call(v, "find-path", { source: "A", target: "B" });
    expect(path.ok, JSON.stringify(path.out)).toBe(true);
    const renamed = await call(v, "rename-tag", { old_name: "draft", new_name: "wip" });
    expect(renamed.ok, JSON.stringify(renamed.out)).toBe(true);
    expect((await call(v, "query-notes", { id: a.out.id })).out.tags).toContain("wip");
    const merged = await call(v, "merge-tags", { sources: ["wip"], target: "later" });
    expect(merged.ok, JSON.stringify(merged.out)).toBe(true);
    const dropped = await call(v, "delete-tag", { tag: "later" });
    expect(dropped.ok, JSON.stringify(dropped.out)).toBe(true);
    const pruned = await call(v, "prune-schema", {});
    expect(pruned.ok, JSON.stringify(pruned.out)).toBe(true);
  });

  it("the attachment aliases are still tools (a call without its arguments is refused for the arguments, not the name)", async () => {
    const v = freshVault("bcatt");
    for (const name of ["request-attachment-upload", "request-attachment-download"]) {
      const r = await call(v, name, {});
      expect(r.ok, name).toBe(false);
      expect(r.out.error_type, `${name}: ${JSON.stringify(r.out)}`).toBe("missing_required_field");
    }
  });
});

describe("backwards compat: REST", () => {
  it("/api/notes still creates, reads, changes, lists and deletes, and names /api/records as its successor", async () => {
    const v = freshVault("bcrest");
    const made = await createNote(v, { content: "rest words", path: "Rest/One", tags: ["r"] });
    const id = made.id as string;

    const got = await op(v, `/api/notes/${id}`);
    expect(got.status).toBe(200);
    expect(got.headers.get("Deprecation")).toBe("true");
    expect(got.headers.get("Link") ?? "").toContain("/api/records");
    expect(((await got.json()) as any).content).toBe("rest words");

    const patched = await op(v, `/api/notes/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "rest changed", if_updated_at: made.updatedAt }),
    });
    expect(patched.status, await patched.clone().text()).toBe(200);

    const list = await op(v, "/api/notes?tag=r");
    expect(list.status).toBe(200);
    const listed = (await list.json()) as any;
    const rows = Array.isArray(listed) ? listed : listed.notes;
    expect(rows.map((n: any) => n.id)).toContain(id);

    const tags = await op(v, "/api/tags");
    expect(tags.status).toBe(200);

    const del = await op(v, `/api/notes/${id}`, { method: "DELETE" });
    expect([200, 204]).toContain(del.status);
    expect((await op(v, `/api/notes/${id}`)).status).toBe(404);
  });

  it("/api/records reads the same records /api/notes wrote", async () => {
    const v = freshVault("bcrec");
    const made = await createNote(v, { content: "both doors", path: "Both" });
    const one = await op(v, `/api/records/${made.id}`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as any).body).toBe("both doors");
    const list = await op(v, "/api/records");
    expect(list.status).toBe(200);
    expect(JSON.stringify(await list.json())).toContain(made.id);
  });
});

describe("backwards compat: public routes", () => {
  it("/health answers ok with no credential", async () => {
    const res = await SELF.fetch("https://vault.test/health");
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).status).toBe("ok");
  });

  // The issuer's own /.well-known/oauth-authorization-server is the identity worker's (its conformance suite).
  it("OAuth discovery answers at the root and at a vault, in both RFC shapes, with no credential", async () => {
    const v = freshVault("bcdisc");
    for (const url of [
      `${APEX}/.well-known/oauth-protected-resource/mcp`,
      `https://vault.test/.well-known/oauth-protected-resource/vault/${v}/mcp`,
      `${base(v)}/.well-known/oauth-protected-resource`,
      `https://vault.test/.well-known/oauth-authorization-server/vault/${v}`,
    ]) {
      const res = await SELF.fetch(url);
      expect(res.status, url).toBe(200);
      const doc = (await res.json()) as any;
      expect(doc.resource ?? doc.issuer, url).toBeTruthy();
    }
  });

  it("an unauthenticated MCP call is told where to sign in (401 naming the protected-resource document)", async () => {
    const v = freshVault("bc401");
    for (const url of [`${base(v)}/mcp`, `${APEX}/mcp`]) {
      const res = await SELF.fetch(url, {
        method: "POST",
        headers: { Accept: BOTH_ACCEPT, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status, url).toBe(401);
      expect(res.headers.get("WWW-Authenticate") ?? "", url).toContain("/.well-known/oauth-protected-resource");
    }
  });

  it("/view/<path> shows a published note to anyone, and hides an unpublished one", async () => {
    const v = freshVault("bcview");
    await createNote(v, { content: "for everyone", path: "Shared/Page", tags: ["publish"] });
    await createNote(v, { content: "just mine", path: "Private/Page" });
    const pub = await SELF.fetch(`${base(v)}/view/Shared/Page`);
    expect(pub.status).toBe(200);
    expect(await pub.text()).toContain("for everyone");
    expect((await SELF.fetch(`${base(v)}/view/Private/Page`)).status).toBe(404);
  });
});
