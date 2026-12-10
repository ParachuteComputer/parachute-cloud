/**
 * Every URL the vault worker gives out names the origin the request arrived on, and nothing a caller can send
 * changes that (T-672).
 *
 * The account door at my.parachute.computer/mcp reaches a vault over its service binding at
 * `https://my.parachute.computer/vault/<name>/mcp` (identity vault-call.ts `vaultHopUrl`), and a client calling
 * `my.parachute.computer/vault/<name>/mcp` arrives here on my. through the zone route. Either way attachment-url
 * tickets, vault-info coordinates, discovery and the 401 challenge name my.: Claude's network allows my., not u.
 * A client that still connects to u. keeps working on u. (the legacy host).
 *
 * `X-Forwarded-Host`/`-Proto` were honored before T-672, and Cloudflare passes a caller's own through, so anyone could
 * name the host in a ticket URL, vault-info or discovery. They are ignored now.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createNote, freshVault, OP } from "./helpers.ts";

const MY = "https://my.parachute.computer";
const U = "https://u.parachute.computer";
const SPOOF = { "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" };
const ACCEPT = "application/json, text/event-stream";

async function call(origin: string, vault: string, name: string, args: Record<string, unknown>, extra: Record<string, string> = {}) {
  const res = await SELF.fetch(`${origin}/vault/${vault}/mcp`, {
    method: "POST",
    headers: { Accept: ACCEPT, "Content-Type": "application/json", Authorization: `Bearer ${OP}`, ...extra },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const msg = (await res.json()) as any;
  expect(msg.result?.isError, JSON.stringify(msg)).not.toBe(true);
  return { text: JSON.stringify(msg), result: JSON.parse(msg.result.content[0].text) };
}

/** Every absolute http(s) origin named anywhere in `text`. */
function origins(text: string): Set<string> {
  return new Set([...text.matchAll(/https?:\/\/[a-z0-9.-]+(?::\d+)?/gi)].map((m) => m[0]!.toLowerCase()));
}

/** Upload a small file through an upload ticket minted on `origin`; returns the attachment id and the ticket. */
async function upload(origin: string, vault: string, record: string, extra: Record<string, string> = {}) {
  const bytes = new Uint8Array([1, 2, 3]);
  const up = await call(origin, vault, "attachment-url", { action: "upload", record, filename: "a.bin", size_bytes: bytes.byteLength }, extra);
  const spent = await SELF.fetch(up.result.url, { method: "PUT", headers: { "content-length": String(bytes.byteLength) }, body: bytes });
  expect(spent.status).toBe(201);
  return { id: ((await spent.json()) as { id: string }).id, up };
}

describe("my.parachute.computer: every URL a vault gives out names my.", () => {
  it("attachment-url upload and download tickets are on my. and spend there", async () => {
    const v = freshVault("po");
    const note = await createNote(v, { content: "has a file" });
    const { id, up } = await upload(MY, v, note.id);
    expect(up.result.url.startsWith(`${MY}/vault/${v}/tickets/`)).toBe(true);
    expect([...origins(up.text)].filter((o) => o !== MY && !o.startsWith("https://parachute.computer"))).toEqual([]);

    const down = await call(MY, v, "attachment-url", { action: "download", attachment_id: id });
    expect(down.result.url.startsWith(`${MY}/vault/${v}/tickets/`)).toBe(true);
    const got = await SELF.fetch(down.result.url);
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("vault-info's coordinates are on my.", async () => {
    const v = freshVault("po");
    const info = await call(MY, v, "vault-info", {});
    expect(info.result.coordinates).toMatchObject({
      base_url: `${MY}/vault/${v}`,
      rest_api: `${MY}/vault/${v}/api`,
      mcp: `${MY}/vault/${v}/mcp`,
    });
  });

  it("discovery and the 401 challenge are on my.", async () => {
    const v = freshVault("po");
    const prm = (await (await SELF.fetch(`${MY}/.well-known/oauth-protected-resource/vault/${v}/mcp`)).json()) as { resource: string };
    expect(prm.resource).toBe(`${MY}/vault/${v}/mcp`);
    const res = await SELF.fetch(`${MY}/vault/${v}/mcp`, { method: "POST", headers: { Accept: ACCEPT, "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(`Bearer resource_metadata="${MY}/.well-known/oauth-protected-resource/vault/${v}/mcp"`);
  });
});

describe("u.parachute.computer: a client still connecting there keeps working there", () => {
  it("tickets, vault-info and discovery answer on u., and the ticket spends", async () => {
    const v = freshVault("po");
    const note = await createNote(v, { content: "legacy" });
    const { up } = await upload(U, v, note.id);
    expect(up.result.url.startsWith(`${U}/vault/${v}/tickets/`)).toBe(true);
    expect((await call(U, v, "vault-info", {})).result.coordinates.mcp).toBe(`${U}/vault/${v}/mcp`);
    const prm = (await (await SELF.fetch(`${U}/.well-known/oauth-protected-resource/vault/${v}/mcp`)).json()) as { resource: string };
    expect(prm.resource).toBe(`${U}/vault/${v}/mcp`);
  });
});

describe("a caller's X-Forwarded-Host names nothing", () => {
  it("not in attachment-url tickets", async () => {
    const v = freshVault("po");
    const note = await createNote(v, { content: "spoof" });
    const { id, up } = await upload(MY, v, note.id, SPOOF);
    expect(up.text).not.toContain("evil.example");
    expect(up.result.url.startsWith(`${MY}/vault/${v}/tickets/`)).toBe(true);
    const down = await call(MY, v, "attachment-url", { action: "download", attachment_id: id }, SPOOF);
    expect(down.text).not.toContain("evil.example");
    expect(down.result.url.startsWith(`${MY}/vault/${v}/tickets/`)).toBe(true);
  });

  it("not in vault-info", async () => {
    const v = freshVault("po");
    const info = await call(MY, v, "vault-info", {}, SPOOF);
    expect(info.text).not.toContain("evil.example");
    expect(info.result.coordinates.base_url).toBe(`${MY}/vault/${v}`);
  });

  it("not in discovery or a 401 challenge, per vault or at the root", async () => {
    const v = freshVault("po");
    for (const path of [`/.well-known/oauth-protected-resource/vault/${v}/mcp`, `/vault/${v}/.well-known/oauth-protected-resource`, "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await SELF.fetch(`${MY}${path}`, { headers: SPOOF });
      expect(res.status, path).toBe(200);
      const text = await res.text();
      expect(text, path).not.toContain("evil.example");
      expect(text, path).toContain(MY);
    }
    for (const path of [`/vault/${v}/mcp`, "/mcp"]) {
      const res = await SELF.fetch(`${MY}${path}`, { method: "POST", headers: { Accept: ACCEPT, "Content-Type": "application/json", ...SPOOF }, body: "{}" });
      expect(res.status, path).toBe(401);
      const challenge = res.headers.get("WWW-Authenticate") ?? "";
      expect(challenge, path).not.toContain("evil.example");
      expect(challenge, path).toContain(`resource_metadata="${MY}/`);
    }
  });
});
