/**
 * T-668 3.1: Cloud carries the app repository's `packages/push` byte for byte (packages/push/VENDORED.md). A copy
 * edited here would seal or shape pushes differently from the app that opens them, so every file is held to the
 * hash VENDORED.md records, and the generated type declarations identity compiles against are held to the source.
 */
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = join(import.meta.dir, "..", "packages", "push");
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

describe("vendored @openparachute/push", () => {
  const table = new Map<string, string>();
  for (const m of readFileSync(join(DIR, "VENDORED.md"), "utf8").matchAll(/^\| (\w+\.ts) \| ([0-9a-f]{64}) \|$/gm)) table.set(m[1]!, m[2]!);

  it("every source file is the one VENDORED.md names, and no other file is there", () => {
    const files = readdirSync(join(DIR, "src")).sort();
    expect(files).toEqual([...table.keys()].sort());
    for (const f of files) expect(sha(join(DIR, "src", f)), f).toBe(table.get(f)!);
  });

  it("types/ is what tsc generates from src/", () => {
    const out = mkdtempSync(join(tmpdir(), "push-types-"));
    const r = Bun.spawnSync(["bun", "x", "tsc", "-p", DIR, "--declaration", "--emitDeclarationOnly", "--noEmit", "false", "--outDir", out], { cwd: join(import.meta.dir, "..") });
    expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(0);
    const gen = readdirSync(out).sort();
    expect(readdirSync(join(DIR, "types")).sort()).toEqual(gen);
    for (const f of gen) expect(readFileSync(join(DIR, "types", f), "utf8"), f).toBe(readFileSync(join(out, f), "utf8"));
  }, 60_000);
});
