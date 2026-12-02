import { SELF, env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { base, freshVault, mintToken, op } from "./helpers.ts";
import {
  CAPTURE_ANYTHING_PATH,
  CONNECT_AI_PATH,
  GETTING_STARTED_PATH,
  TAGS_GRAPH_PATH,
  WELCOME_PATH,
  YOURS_TO_KEEP_PATH,
  CLOUD_GUIDE_EDITS,
  withCloudGuideText,
} from "../src/welcome.ts";
import { GETTING_STARTED_PACK, welcomePack } from "@openparachute/core/src/seed-packs.js";

/**
 * T-476 (Aaron, Nov; 12-01: "i thought we did away with those in favor of our docs"): a new vault starts empty. No
 * welcome guides, no Getting Started note, no tags: the welcome lives in the app's empty state, and the connect-time
 * brief and vault-info's `getting_started` point at the live docs. The packs stay available on request
 * (POST /api/packs/<name>), with the cloud's guide-text corrections.
 */

const WELCOME_GUIDES = [WELCOME_PATH, CAPTURE_ANYTHING_PATH, TAGS_GRAPH_PATH, CONNECT_AI_PATH, YOURS_TO_KEEP_PATH];
const DOCS = "https://parachute.computer/docs/";
// This door's own docs origin in the test pool (vitest.config.ts PARACHUTE_DOCS_URL): the pointer follows it.
const DOOR_DOCS = "http://127.0.0.1:9/docs/";

async function listNotes(v: string): Promise<any[]> {
  const res = await op(v, "/api/notes?include_content=true");
  expect(res.status).toBe(200);
  return (await res.json()) as any[];
}

function mcpPost(vault: string, token: string, body: unknown): Promise<Response> {
  return SELF.fetch(`${base(vault)}/mcp`, {
    method: "POST",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

describe("a new vault starts empty (T-476)", () => {
  it("has no notes and no tags", async () => {
    const v = freshVault("w");
    expect(await listNotes(v)).toEqual([]);
    const tags = await op(v, "/api/tags");
    expect(tags.status).toBe(200);
    expect((await tags.json()) as any[]).toEqual([]);
  });

  it("points an AI at the live docs: vault-info's getting_started and the brief's Start here", async () => {
    const v = freshVault("w");
    const tok = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write` });
    const init = (await (
      await mcpPost(v, tok, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      })
    ).json()) as any;
    const brief = init.result.instructions as string;
    const startHere = brief.split("## Start here")[1]?.split("\n## ")[0] ?? "";
    expect(startHere).toContain(DOOR_DOCS);
    expect(startHere).not.toMatch(/getting started|query-notes/i);

    const call = (await (
      await mcpPost(v, tok, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "vault-info", arguments: {} } })
    ).json()) as any;
    const info = JSON.parse(call.result.content[0].text);
    expect(info.getting_started).toBe(DOOR_DOCS);
    expect(info.map.total_notes).toBe(0);
    // The starter description sends an AI to the docs, not to a seeded note.
    expect(info.description).toContain(DOCS);
    expect(info.description).not.toContain('"Getting Started" note');
  });
});

/**
 * The packs on request. T-318: the Notes app tags what you write `#capture` only when you turn on "Tag new notes as an
 * inbox"; core's guide text still says it always does, so the cloud corrects those sentences on apply.
 */
describe("the welcome and getting-started packs, on request", () => {
  const AUTO_TAG_CLAIMS = [/puts it on whatever you write/i, /`capture` tag the Notes surface uses/i, /starts with just two/i];

  it("POST /api/packs/welcome writes the five guides, core's text plus the cloud corrections, linked to each other", async () => {
    const v = freshVault("w");
    const res = await op(v, "/api/packs/welcome", { method: "POST" });
    expect(res.status).toBe(200);
    const notes = await listNotes(v);
    expect(notes.map((n) => n.path).sort()).toEqual([...WELCOME_GUIDES].sort());
    for (const { path, content } of withCloudGuideText(welcomePack({ consoleOrigin: env.CONSOLE_PUBLIC_ORIGIN as string })).notes) {
      expect(notes.find((n) => n.path === path)?.content, path).toBe(content);
    }
    const connect = notes.find((n) => n.path === CONNECT_AI_PATH)!;
    // A person is sent to the front door they use (CONSOLE_PUBLIC_ORIGIN), and the AI to the docs.
    expect(connect.content).toContain(env.CONSOLE_PUBLIC_ORIGIN);
    expect(connect.content).not.toContain(env.ISSUER_ORIGIN);
    expect(connect.content).toContain(DOCS);
    expect(connect.content).not.toContain(`[[${GETTING_STARTED_PATH}]]`);
    for (const note of notes) {
      expect(note.tags, `${note.path} tagged #guide`).toContain("guide");
      for (const claim of AUTO_TAG_CLAIMS) expect(note.content, `${note.path} must not claim ${claim}`).not.toMatch(claim);
    }
    // The ring resolves into real link rows: every guide links somewhere in the pack, nothing dangles.
    for (const [source, target] of [
      [WELCOME_PATH, CAPTURE_ANYTHING_PATH],
      [CONNECT_AI_PATH, YOURS_TO_KEEP_PATH],
      [YOURS_TO_KEEP_PATH, WELCOME_PATH],
    ] as const) {
      const found = await op(v, `/api/find-path?source=${encodeURIComponent(source)}&target=${encodeURIComponent(target)}`);
      expect(found.status).toBe(200);
      expect(((await found.json()) as any)?.path, `${source} → ${target}`).toHaveLength(2);
    }
    // A second apply changes nothing.
    const again = (await (await op(v, "/api/packs/welcome", { method: "POST" })).json()) as any;
    expect(again.applied).toEqual([]);
    expect(await listNotes(v)).toHaveLength(5);
  });

  it("POST /api/packs/getting-started writes the AI-facing guide with the corrected #capture text", async () => {
    const v = freshVault("w");
    expect((await op(v, "/api/packs/getting-started", { method: "POST" })).status).toBe(200);
    const notes = await listNotes(v);
    expect(notes.map((n) => n.path)).toEqual([GETTING_STARTED_PATH]);
    expect(notes[0].content).toContain("only if the person turns on its inbox option");
    for (const claim of AUTO_TAG_CLAIMS) expect(notes[0].content).not.toMatch(claim);
  });

  it("every cloud correction still matches core's text (a core bump that fixes it upstream trips this)", () => {
    const core = [...welcomePack({ consoleOrigin: env.CONSOLE_PUBLIC_ORIGIN as string }).notes, ...GETTING_STARTED_PACK.notes];
    expect(CLOUD_GUIDE_EDITS.length).toBeGreaterThan(0);
    for (const edit of CLOUD_GUIDE_EDITS) {
      const note = core.find((n) => n.path === edit.path);
      expect(note, edit.path).toBeTruthy();
      expect(note!.content, `${edit.path}: core text the edit replaces`).toContain(edit.from);
    }
  });
});
