// The retired Fly control plane (root src/, its wrangler.toml and drizzle config) was removed in T-592: nothing
// imported it and its D1 never existed. This keeps it, or a stray copy of a worker, from coming back.
// The live code is workers/vault and workers/identity; root migrations/ is the old schema, left for a decision.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const tracked = Bun.spawnSync(["git", "-C", ROOT, "ls-files"]).stdout.toString().split("\n").filter(Boolean);
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

describe("repo shape", () => {
  test("git ls-files works here (the checks below read it)", () => {
    expect(tracked).toContain("package.json");
  });

  test("no root control plane: no src/, no root wrangler config, no drizzle", () => {
    expect(tracked.filter((f) => f.startsWith("src/"))).toEqual([]);
    expect(tracked.filter((f) => /^wrangler(\..+)?\.toml$|^drizzle\.config\./.test(f))).toEqual([]);
    expect(pkg.main).toBeUndefined();
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(Object.keys(deps).filter((d) => d.startsWith("drizzle"))).toEqual([]);
    expect(Object.values(pkg.scripts as Record<string, string>).filter((s) => /\bsrc\b|parachute-cloud-control|drizzle/.test(s))).toEqual([]);
  });

  test("the root test and typecheck cover test-bun/ and nothing else", () => {
    expect(pkg.scripts.test).toBe("bun test test-bun");
    const tsconfig = JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8"));
    expect(tsconfig.include).toEqual(["test-bun/**/*"]);
  });

  test("the vault's REST handlers are the engine's: Cloud's old copies stay deleted (T-700 C-2)", () => {
    // /api/notes, /api/tags, /api/find-path, /api/applets/check, /api/vault, /api/records and /api/types run through the engine's
    // core/src/rest/ (the code a box runs) behind workers/vault/src/cloud-door-host.ts. A second copy here is how the
    // two doors drifted apart; a Cloud-only need goes behind the DoorHost instead.
    const gone = ["notes", "tags", "vault", "records", "parse", "tag-scope", "find-path", "scope", "json", "helpers", "applets"];
    const rest = tracked.filter((f) => f.startsWith("workers/vault/src/rest/"));
    expect(rest.filter((f) => gone.some((n) => f === `workers/vault/src/rest/${n}.ts`))).toEqual([]);
    for (const n of gone) expect(existsSync(join(ROOT, `workers/vault/src/rest/${n}.ts`)), n).toBe(false);
    // And nothing imports the engine's handlers from anywhere but core/src/rest/.
    const doDispatch = readFileSync(join(ROOT, "workers/vault/src/vault-do.ts"), "utf8");
    for (const h of ["handleNotes", "handleTags", "handleFindPath", "handleAppletCheck", "handleVault", "handleRecordsRest"]) {
      expect(doDispatch, h).toMatch(new RegExp(`import \\{[^}]*\\b${h}\\b[^}]*\\} from "@openparachute/core/src/rest/`));
    }
  });

  test("MCP's one tool list and tag scope are the engine's: Cloud's old copies stay deleted (T-700 C-6/C-7)", () => {
    // core mcp-surface.ts (OLD_TOOL_NAMES, listedTools, callableTool) and core mcp-scope.ts (the tag-scope wrappers,
    // deny by default) decide what a key lists and calls, on the vault door and the account door alike. A Cloud copy
    // of the wrappers is how a tool reached a typed key that the box refuses.
    expect(tracked).not.toContain("workers/vault/src/mcp-tag-scope.ts");
    expect(existsSync(join(ROOT, "workers/vault/src/mcp-tag-scope.ts"))).toBe(false);
    const vaultMcp = readFileSync(join(ROOT, "workers/vault/src/mcp.ts"), "utf8");
    expect(vaultMcp).toMatch(/import \{[^}]*\bapplyTagScopeWrappers\b[^}]*\} from "@openparachute\/core\/src\/mcp-scope\.js"/);
    for (const f of ["listedTools", "callableTool"]) {
      expect(vaultMcp, f).toMatch(new RegExp(`import \\{[^}]*\\b${f}\\b[^}]*\\} from "@openparachute/core/src/mcp-surface\\.js"`));
    }
    // No hand-kept list of old names anywhere in the workers: the engine's OLD_TOOL_NAMES is the one list.
    const sources = tracked.filter((f) => /^workers\/(vault|identity)\/src\/.*\.ts$/.test(f));
    for (const f of sources) {
      const text = readFileSync(join(ROOT, f), "utf8");
      expect(/\b(ACCOUNT_OLD_NAMES|NARROWED_TOOLS|applyScopeWrappers)\b/.test(text), f).toBe(false);
    }
  });

  test("live queries are the engine's: Cloud keeps no copy of the query check, snapshot framing or fan-out (T-700 C-4)", () => {
    // core live/ (validateWsSubscribeQuery, prepareLiveSubscription, buildSnapshotFrames, LiveHub / decideNoteEvent)
    // decides what a subscriber is sent; Cloud's live/ only wires the DO and renders SSE.
    const live = tracked.filter((f) => /^workers\/vault\/src\/(live\/.*|vault-do)\.ts$/.test(f));
    for (const f of live) {
      const text = readFileSync(join(ROOT, f), "utf8");
      expect(
        /\bfunction (validateWsSubscribeQuery|buildSnapshotFrames|parseClientMessage|decideNoteEvent|urlFromQuery)\b|\bclass (WsSink|SseSink)\b/.test(text),
        f,
      ).toBe(false);
    }
    const manager = readFileSync(join(ROOT, "workers/vault/src/live/subscriptions.ts"), "utf8");
    expect(manager).toMatch(/import \{[^}]*\bLiveHub\b[^}]*\} from "@openparachute\/core\/src\/live\/index\.js"/);
    const sse = readFileSync(join(ROOT, "workers/vault/src/live/subscribe.ts"), "utf8");
    expect(sse).toMatch(/import \{[^}]*\bprepareLiveSubscription\b[^}]*\} from "@openparachute\/core\/src\/live\/index\.js"/);
    const vaultDo = readFileSync(join(ROOT, "workers/vault/src/vault-do.ts"), "utf8");
    expect(vaultDo).toMatch(/\bprepareLiveSubscription\b[^;]*from "@openparachute\/core\/src\/live\/index\.js"/s);
  });

  test("workers/ tracks the four workers, and no folder there, tracked or not, is a copy of one", () => {
    const trackedWorkers = [...new Set(tracked.filter((f) => f.startsWith("workers/")).map((f) => f.split("/")[1]))].sort();
    expect(trackedWorkers).toEqual(["app-redirect", "identity", "notes-redirect", "vault"]);
    // A copy is what could be deployed by mistake: a second folder whose wrangler.toml names the same worker.
    const byName = new Map<string, string[]>();
    for (const d of readdirSync(join(ROOT, "workers"), { withFileTypes: true }).filter((e) => e.isDirectory())) {
      const conf = join(ROOT, "workers", d.name, "wrangler.toml");
      if (!existsSync(conf)) continue;
      const name = String((Bun.TOML.parse(readFileSync(conf, "utf8")) as { name?: string }).name);
      byName.set(name, [...(byName.get(name) ?? []), d.name]);
    }
    expect([...byName.values()].filter((dirs) => dirs.length > 1)).toEqual([]);
    // Rendered configs (deploy/personal, door-parity, the identity test pool) are generated, never committed.
    expect(tracked.filter((f) => /\.gen\.toml$/.test(f))).toEqual([]);
  });
});
