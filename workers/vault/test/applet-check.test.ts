/**
 * T-721: `POST /api/applets/check` REST route + `check-applet` MCP tool + non-blocking applet write warnings
 * on the Cloud Vault DO (under real workerd with sucrase bundled via @openparachute/core).
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { base, freshVault, mintToken, op, refused } from "./helpers.ts";

const GOOD_TSX = [
  'import { useState } from "react";',
  'import { Page, Button } from "parachute";',
  "export default function Seeds() {",
  "  const [n, setN] = useState(0);",
  '  return <Page title="Seeds"><Button onClick={() => setN(n + 1)}>{n}</Button></Page>;',
  "}",
  "",
].join("\n");

const BROKEN_JSX = [
  'import { Page, Modal } from "parachute";',
  'import { Plus } from "lucide-react";',
  "export function Seeds() {",
  '  return <Page title="Seeds"><Modal><Plus /></Page>;',
  "}",
  "",
].join("\n");

const UNKNOWN_PART_TSX = [
  'import { Page, Modal } from "parachute";',
  'import { Plus } from "lucide-react";',
  "export default function Seeds() {",
  '  return <Page title="Seeds"><Modal><Plus /></Modal></Page>;',
  "}",
  "",
].join("\n");

const MANIFEST = (slug: string) => ({ contract: 2, slug, name: "Seeds" });

function rest(vault: string, token: string | null, path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(init.body ? { "Content-Type": "application/json" } : {}),
    ...((init.headers as Record<string, string>) ?? {}),
  };
  return SELF.fetch(`${base(vault)}${path}`, { ...init, headers });
}

async function mcpRpc(vault: string, token: string, method: string, params: unknown = {}): Promise<any> {
  const res = await SELF.fetch(`${base(vault)}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function fileGrant(vault: string, name: string, types: Record<string, string[]>) {
  const r = await op(vault, `/api/grants/${name}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grantee: `key:${name}`, types, expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
  });
  expect(r.status, await r.clone().text()).toBe(201);
}

function scopedReadToken(vault: string, name: string) {
  return mintToken({
    vault,
    scopes: `vault:${vault}:read`,
    clientId: "parachute-app-key",
    key: { name, kind: "agent" },
    permissions: { app_key: name, grant: name },
  });
}

function decodeWarningsHeader(res: Response): any[] {
  const raw = res.headers.get("X-Parachute-Warnings");
  return raw ? JSON.parse(decodeURIComponent(raw)) : [];
}

describe("POST /api/applets/check (REST)", () => {
  it("requires authentication (401), allows read tokens on dry-runs, and checks valid/broken/unknown-part TSX", async () => {
    const v = freshVault("applet-rest");
    const read = await mintToken({ vault: v, scopes: `vault:${v}:read` });

    // Unauthenticated → 401
    const unauth = await rest(v, null, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ body: GOOD_TSX, extension: "tsx" }),
    });
    expect(unauth.status).toBe(401);

    // Non-POST → 405
    const badMethod = await rest(v, read, "/api/applets/check", { method: "GET" });
    expect(badMethod.status).toBe(405);
    expect(((await badMethod.json()) as any).error_type).toBe("method_not_allowed");

    // Valid TSX dry-run → ok: true, writes nothing
    const okRes = await rest(v, read, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ body: GOOD_TSX, extension: "tsx", fields: MANIFEST("seeds") }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      errors: [],
      warnings: [],
      imports: ["react/jsx-runtime", "react", "parachute"],
      bytes: new TextEncoder().encode(GOOD_TSX).byteLength,
    });

    // Broken JSX syntax → ok: false with compiler location + unknown part Modal
    const brokenRes = await rest(v, read, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ body: BROKEN_JSX, extension: "tsx" }),
    });
    expect(brokenRes.status).toBe(200);
    const broken = (await brokenRes.json()) as any;
    expect(broken.ok).toBe(false);
    expect(broken.errors.join(" | ")).toMatch(/doesn't compile: .* at line \d+, column \d+/);
    expect(broken.errors.join(" | ")).toMatch(/"Modal" from "parachute".*`Drawer`/);

    // Unknown part Modal + disallowed npm import lucide-react
    const unknownRes = await rest(v, read, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ body: UNKNOWN_PART_TSX, extension: "tsx" }),
    });
    expect(unknownRes.status).toBe(200);
    const unknown = (await unknownRes.json()) as any;
    expect(unknown.ok).toBe(false);
    expect(unknown.errors).toHaveLength(2);
    expect(unknown.errors.join(" | ")).toMatch(/imports "lucide-react", which no applet has/);
    expect(unknown.errors.join(" | ")).toMatch(/"Modal" from "parachute"/);
    expect(unknown.imports).toContain("lucide-react");

    // Invalid input shape → 400
    const badInput = await rest(v, read, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ code: GOOD_TSX }),
    });
    expect(badInput.status).toBe(400);
    expect(((await badInput.json()) as any).error_type).toBe("invalid_request");

    // Missing record → 404
    const missing = await rest(v, read, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ id: "Applets/no-such-applet" }),
    });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as any).error_type).toBe("not_found");

    // Dry-runs wrote nothing
    const listRes = await rest(v, read, "/api/notes");
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual([]);
  });

  it("checks stored records by { id } and respects tagScope visibility for scoped read tokens", async () => {
    const v = freshVault("applet-scope");
    for (const t of ["visible-app", "hidden-app"]) {
      const putType = await op(v, `/api/types/${t}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: t }),
      });
      expect(putType.status).toBe(200);
    }

    const visibleRes = await op(v, "/api/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "Applets/visible",
        extension: "tsx",
        tags: ["parachute/applet", "visible-app"],
        metadata: MANIFEST("visible"),
        content: GOOD_TSX,
      }),
    });
    expect(visibleRes.status).toBe(201);
    const visibleApplet = (await visibleRes.json()) as any;

    const hiddenRes = await op(v, "/api/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "Applets/hidden",
        extension: "tsx",
        tags: ["parachute/applet", "hidden-app"],
        metadata: MANIFEST("hidden"),
        content: UNKNOWN_PART_TSX,
      }),
    });
    expect(hiddenRes.status).toBe(201);
    const hiddenApplet = (await hiddenRes.json()) as any;

    await fileGrant(v, "scoped-reader", { "visible-app": ["read"] });
    const scopedRead = await scopedReadToken(v, "scoped-reader");
    const unscopedRead = await mintToken({ vault: v, scopes: `vault:${v}:read` });

    // Unscoped read token can check both records by id
    const unscopedVisible = await rest(v, unscopedRead, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ id: visibleApplet.id }),
    });
    expect(unscopedVisible.status).toBe(200);
    expect(((await unscopedVisible.json()) as any).ok).toBe(true);

    const unscopedHidden = await rest(v, unscopedRead, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ id: hiddenApplet.id }),
    });
    expect(unscopedHidden.status).toBe(200);
    expect(((await unscopedHidden.json()) as any).ok).toBe(false);

    // Scoped read token can run a dry-run
    const scopedDry = await rest(v, scopedRead, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ body: GOOD_TSX, extension: "tsx" }),
    });
    expect(scopedDry.status).toBe(200);
    expect(((await scopedDry.json()) as any).ok).toBe(true);

    // Scoped read token sees the in-scope record, but without `parachute/applet` in its grant
    // it never learns the hidden `parachute/applet` type (matches Box routing.test.ts).
    const scopedIn = await rest(v, scopedRead, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ id: visibleApplet.id }),
    });
    expect(scopedIn.status).toBe(200);
    const scopedInBody = (await scopedIn.json()) as any;
    expect(scopedInBody.ok).toBe(false);
    expect(scopedInBody.errors[0]).toMatch(/isn't typed `parachute\/applet`/);

    // A scoped read token whose grant includes `parachute/applet` checks the in-scope applet as ok: true
    await fileGrant(v, "applet-reader", { "parachute/applet": ["read"] });
    const appletScopedRead = await scopedReadToken(v, "applet-reader");
    const scopedAppletOk = await rest(v, appletScopedRead, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ id: visibleApplet.id }),
    });
    expect(scopedAppletOk.status).toBe(200);
    expect(((await scopedAppletOk.json()) as any).ok).toBe(true);

    // Scoped read token CANNOT check the out-of-scope record (404, leaks nothing)
    const scopedOutById = await rest(v, scopedRead, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ id: hiddenApplet.id }),
    });
    expect(scopedOutById.status).toBe(404);
    expect(((await scopedOutById.json()) as any).error_type).toBe("not_found");

    const scopedOutByPath = await rest(v, scopedRead, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ id: "Applets/hidden" }),
    });
    expect(scopedOutByPath.status).toBe(404);
  });

  it("stays open on a frozen vault (read-only POST carve-out)", async () => {
    const v = freshVault("applet-frozen");
    const firstParty = await mintToken({
      vault: v,
      scopes: `vault:${v}:admin`,
      vaultScope: [v],
      clientId: FIRST_PARTY_CLIENT_ID,
    });
    const freezeRes = await rest(v, firstParty, "/api/internal/config", {
      method: "PUT",
      body: JSON.stringify({ frozen: true }),
    });
    expect(freezeRes.status).toBe(200);

    const read = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const res = await rest(v, read, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ body: GOOD_TSX, extension: "tsx" }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).ok).toBe(true);
  });
});

describe("check-applet (MCP endpoint)", () => {
  it("is listed for read tokens, checks dry-runs and stored records, and respects tagScope", async () => {
    const v = freshVault("applet-mcp");
    for (const t of ["visible-app", "hidden-app"]) {
      expect(
        (
          await op(v, `/api/types/${t}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ description: t }),
          })
        ).status,
      ).toBe(200);
    }

    const visibleRes = await op(v, "/api/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "Applets/mcp-visible",
        extension: "tsx",
        tags: ["parachute/applet", "visible-app"],
        metadata: MANIFEST("mcp-visible"),
        content: GOOD_TSX,
      }),
    });
    expect(visibleRes.status).toBe(201);
    const visibleApplet = (await visibleRes.json()) as any;

    const hiddenRes = await op(v, "/api/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "Applets/mcp-hidden",
        extension: "tsx",
        tags: ["parachute/applet", "hidden-app"],
        metadata: MANIFEST("mcp-hidden"),
        content: UNKNOWN_PART_TSX,
      }),
    });
    expect(hiddenRes.status).toBe(201);
    const hiddenApplet = (await hiddenRes.json()) as any;

    const read = await mintToken({ vault: v, scopes: `vault:${v}:read` });

    // Listed on tools/list for read tokens with read-only annotations
    const listed = await mcpRpc(v, read, "tools/list");
    const checkTool = (listed.result.tools as any[]).find((t) => t.name === "check-applet");
    expect(checkTool).toBeDefined();
    expect(checkTool.annotations?.readOnlyHint).toBe(true);

    // Dry-run valid
    const okCall = await mcpRpc(v, read, "tools/call", {
      name: "check-applet",
      arguments: { body: GOOD_TSX, extension: "tsx", fields: MANIFEST("seeds") },
    });
    expect(okCall.result.isError).not.toBe(true);
    expect(JSON.parse(okCall.result.content[0].text).ok).toBe(true);

    // Dry-run broken
    const badCall = await mcpRpc(v, read, "tools/call", {
      name: "check-applet",
      arguments: { body: UNKNOWN_PART_TSX, extension: "tsx" },
    });
    expect(badCall.result.isError).not.toBe(true);
    const badOut = JSON.parse(badCall.result.content[0].text);
    expect(badOut.ok).toBe(false);
    expect(badOut.errors.join(" | ")).toMatch(/"Modal" from "parachute"/);

    // Refuses mutually exclusive { id, body }
    const bothCall = await mcpRpc(v, read, "tools/call", {
      name: "check-applet",
      arguments: { id: visibleApplet.id, body: GOOD_TSX },
    });
    refused(bothCall, "invalid_request");

    // Stored record check via scoped read token
    await fileGrant(v, "mcp-scoped", { "visible-app": ["read"] });
    const scopedRead = await scopedReadToken(v, "mcp-scoped");

    const inScope = await mcpRpc(v, scopedRead, "tools/call", {
      name: "check-applet",
      arguments: { id: visibleApplet.id },
    });
    expect(inScope.result.isError).not.toBe(true);
    const inScopeOut = JSON.parse(inScope.result.content[0].text);
    expect(inScopeOut.ok).toBe(false);
    expect(inScopeOut.errors[0]).toMatch(/isn't typed `parachute\/applet`/);

    const outScope = await mcpRpc(v, scopedRead, "tools/call", {
      name: "check-applet",
      arguments: { id: hiddenApplet.id },
    });
    refused(outScope, "not_found");
  });
});

describe("REST writes of parachute/applet records surface non-blocking warnings", () => {
  it("POST /api/notes and PATCH /api/notes/:id land and emit applet_manifest warnings until fixed", async () => {
    const v = freshVault("applet-warn");
    const write = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write` });
    const admin = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write vault:${v}:admin` });

    // Core #317: non-admin write keys cannot create parachute/applet records (403 applet_needs_admin)
    const refusedWrite = await rest(v, write, "/api/notes", {
      method: "POST",
      body: JSON.stringify({
        path: "Applets/broken-post",
        extension: "tsx",
        tags: ["parachute/applet"],
        metadata: MANIFEST("broken-post"),
        content: UNKNOWN_PART_TSX,
      }),
    });
    expect(refusedWrite.status).toBe(403);
    expect(((await refusedWrite.json()) as any).error_type).toBe("applet_needs_admin");

    // Admin POST /api/notes with broken applet code lands (201) and surfaces applet_manifest warning
    const createdRes = await rest(v, admin, "/api/notes", {
      method: "POST",
      body: JSON.stringify({
        path: "Applets/broken-post",
        extension: "tsx",
        tags: ["parachute/applet"],
        metadata: MANIFEST("broken-post"),
        content: UNKNOWN_PART_TSX,
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as any;
    const postWarnings = created.warnings ?? decodeWarningsHeader(createdRes);
    const postAppletWarn = postWarnings.find((w: any) => w.code === "applet_manifest");
    expect(postAppletWarn, JSON.stringify({ body: created.warnings, header: decodeWarningsHeader(createdRes) })).toBeDefined();
    expect(postAppletWarn.problems.join(" | ")).toMatch(/"Modal" from "parachute"/);
    expect(postAppletWarn.problems.join(" | ")).toMatch(/"lucide-react"/);

    // POST /api/applets/check { id } matches the same findings (write/read keys still check applets)
    const checkedBroken = await rest(v, write, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ id: created.id }),
    });
    expect(checkedBroken.status).toBe(200);
    const checkedBrokenBody = (await checkedBroken.json()) as any;
    expect(checkedBrokenBody.ok).toBe(false);
    expect(checkedBrokenBody.errors).toEqual(postAppletWarn.problems);

    // Admin PATCH /api/notes/:id with still-broken JSX lands (200) and surfaces updated warnings
    const patchedBrokenRes = await rest(v, admin, `/api/notes/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        if_updated_at: created.updatedAt,
        content: BROKEN_JSX,
      }),
    });
    expect(patchedBrokenRes.status).toBe(200);
    const patchedBroken = (await patchedBrokenRes.json()) as any;
    const patchWarnings = patchedBroken.warnings ?? decodeWarningsHeader(patchedBrokenRes);
    const patchAppletWarn = patchWarnings.find((w: any) => w.code === "applet_manifest");
    expect(patchAppletWarn).toBeDefined();
    expect(patchAppletWarn.problems.join(" | ")).toMatch(/doesn't compile:/);

    // Admin PATCH /api/notes/:id fixing the code clears applet_manifest warnings
    const patchedFixedRes = await rest(v, admin, `/api/notes/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        if_updated_at: patchedBroken.updatedAt,
        content: GOOD_TSX,
      }),
    });
    expect(patchedFixedRes.status).toBe(200);
    const patchedFixed = (await patchedFixedRes.json()) as any;
    const fixedWarnings = patchedFixed.warnings ?? decodeWarningsHeader(patchedFixedRes);
    expect(fixedWarnings.find((w: any) => w.code === "applet_manifest")).toBeUndefined();

    // And POST /api/applets/check { id } now returns ok: true
    const checkedFixed = await rest(v, write, "/api/applets/check", {
      method: "POST",
      body: JSON.stringify({ id: created.id }),
    });
    expect(checkedFixed.status).toBe(200);
    expect(((await checkedFixed.json()) as any).ok).toBe(true);
  });
});
