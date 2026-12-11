/**
 * Personal Cloudflare deploy `VOICE` setting (deploy/personal/render.sh + vault.toml.tmpl, T-701 P1).
 *
 * Pins the three valid modes (`off` default, `workers-ai`, `http`) and loud refusals on
 * unknown values or missing/invalid `TRANSCRIPTION_URL`.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface RenderedVault {
  ai?: { binding: string };
  limits?: { cpu_ms: number };
  vars: Record<string, string>;
}

const ROOT = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "personal-voice-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const OWNER = "a".repeat(64);
const ADMIN = "b".repeat(64);
const D1 = "00000000-0000-0000-0000-000000000000";

function render(extra: string): { code: number; err: string; out: string; raw?: string; vault?: RenderedVault } {
  const profile = join(dir, `p-${Math.random().toString(36).slice(2)}.env`);
  writeFileSync(profile, `PREFIX=aaron-parachute\nOWNER_PUBKEY=${OWNER}\nADMIN_PUBKEYS=${ADMIN}\nOWNER_PLAN=power\n${extra}\n`);
  const r = Bun.spawnSync(["bash", join(ROOT, "deploy/personal/render.sh"), profile, D1, "unforced"], {
    stderr: "pipe",
    stdout: "pipe",
  });
  const err = r.stderr.toString();
  const out = r.stdout.toString();
  if (r.exitCode !== 0) return { code: r.exitCode ?? -1, err, out };
  const raw = readFileSync(join(ROOT, "workers/vault/wrangler.personal.gen.toml"), "utf8");
  const vault = Bun.TOML.parse(raw) as RenderedVault;
  return { code: 0, err, out, raw, vault };
}

describe("deploy/personal VOICE setting (T-701 P1)", () => {
  it("defaults to VOICE=off when unset: no [ai], no [limits], no TRANSCRIPTION_URL (Free plan safe)", () => {
    const r = render("");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.vault!.ai).toBeUndefined();
    expect(r.vault!.limits).toBeUndefined();
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBeUndefined();
    expect(r.out).toContain("voice off");
  });

  it("VOICE=off binds neither [ai] nor [limits] and omits TRANSCRIPTION_URL even if set in profile", () => {
    const r = render("VOICE=off\nTRANSCRIPTION_URL=https://whisper.example.com/transcribe");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.vault!.ai).toBeUndefined();
    expect(r.vault!.limits).toBeUndefined();
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBeUndefined();
  });

  it("VOICE=workers-ai renders [ai] binding and [limits] cpu_ms = 300000", () => {
    const r = render("VOICE=workers-ai");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.vault!.ai).toEqual({ binding: "AI" });
    expect(r.vault!.limits).toEqual({ cpu_ms: 300000 });
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBeUndefined();
    expect(r.out).toContain("voice workers-ai");
  });

  it("VOICE=http renders TRANSCRIPTION_URL under [vars] with neither [ai] nor [limits]", () => {
    const url = "https://whisper.example.com/v1/audio/transcriptions";
    const r = render(`VOICE=http\nTRANSCRIPTION_URL=${url}`);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.vault!.ai).toBeUndefined();
    expect(r.vault!.limits).toBeUndefined();
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBe(url);
    expect(r.raw).toContain("TRANSCRIPTION_TOKEN");
    expect(r.out).toContain("voice http");
  });

  it("VOICE=http keeps a query string (an endpoint that takes its model as a parameter)", () => {
    const url = "https://whisper.example.com/v1/audio?model=large-v3&lang=en";
    const r = render(`VOICE=http\nTRANSCRIPTION_URL='${url}'`);
    expect(r.code).toBe(0);
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBe(url);
  });

  it("VOICE=http refuses when TRANSCRIPTION_URL is unset or empty", () => {
    for (const extra of ["VOICE=http", "VOICE=http\nTRANSCRIPTION_URL="]) {
      const r = render(extra);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("refused");
      expect(r.err).toContain("TRANSCRIPTION_URL");
    }
  });

  it("VOICE=http refuses non-http(s) or malformed TRANSCRIPTION_URL values", () => {
    for (const bad of [
      "ftp://whisper.example.com/transcribe",
      "whisper.example.com/transcribe",
      'https://whisper.example.com"\\nFOO="bar',
      "https://whisper.example.com/a b",
    ]) {
      const r = render(`VOICE=http\nTRANSCRIPTION_URL='${bad}'`);
      expect(r.code, bad).not.toBe(0);
      expect(r.err, bad).toContain("refused");
    }
  });

  it("rejects unknown VOICE values loudly with a non-zero exit", () => {
    const r = render("VOICE=bogus");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("refused");
    expect(r.err).toContain("VOICE");
    expect(r.err).toContain("bogus");
  });
});
