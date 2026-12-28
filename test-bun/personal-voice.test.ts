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
  // Into a scratch folder, never the checkout: a rendered profile there makes the personal door contracts refuse it.
  const outDir = join(dir, `out-${Math.random().toString(36).slice(2)}`);
  const r = Bun.spawnSync(["bash", join(ROOT, "deploy/personal/render.sh"), "--out-dir", outDir, profile, D1, "unforced"], {
    stderr: "pipe",
    stdout: "pipe",
  });
  const err = r.stderr.toString();
  const out = r.stdout.toString();
  if (r.exitCode !== 0) return { code: r.exitCode ?? -1, err, out };
  const raw = readFileSync(join(outDir, "workers/vault/wrangler.personal.gen.toml"), "utf8");
  const vault = Bun.TOML.parse(raw) as RenderedVault;
  return { code: 0, err, out, raw, vault };
}

describe("deploy/personal VOICE setting (T-701 P1/P2)", () => {
  it("defaults to VOICE=off when unset: TRANSCRIPTION_ENGINE=off, no [ai], no [limits], no TRANSCRIPTION_URL (Free plan safe)", () => {
    const r = render("");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.vault!.ai).toBeUndefined();
    expect(r.vault!.limits).toBeUndefined();
    expect(r.vault!.vars.TRANSCRIPTION_ENGINE).toBe("off");
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBeUndefined();
    expect(r.out).toContain("voice off");
  });

  it("VOICE=off sets TRANSCRIPTION_ENGINE=off, binds neither [ai] nor [limits], and omits HTTP vars even if set in profile", () => {
    const r = render(
      "VOICE=off\nTRANSCRIPTION_URL=https://whisper.example.com/transcribe\nTRANSCRIPTION_MODEL=whisper-1\nTRANSCRIPTION_HTTP_EXTENSIONS=false",
    );
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.vault!.ai).toBeUndefined();
    expect(r.vault!.limits).toBeUndefined();
    expect(r.vault!.vars.TRANSCRIPTION_ENGINE).toBe("off");
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBeUndefined();
    expect(r.vault!.vars.TRANSCRIPTION_MODEL).toBeUndefined();
    expect(r.vault!.vars.TRANSCRIPTION_HTTP_EXTENSIONS).toBeUndefined();
  });

  it("VOICE=workers-ai renders TRANSCRIPTION_ENGINE=workers-ai, [ai] binding, and [limits] cpu_ms = 300000", () => {
    const r = render("VOICE=workers-ai");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.vault!.ai).toEqual({ binding: "AI" });
    expect(r.vault!.limits).toEqual({ cpu_ms: 300000 });
    expect(r.vault!.vars.TRANSCRIPTION_ENGINE).toBe("workers-ai");
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBeUndefined();
    expect(r.out).toContain("voice workers-ai");
  });

  it("VOICE=http renders TRANSCRIPTION_ENGINE=http and TRANSCRIPTION_URL under [vars] with neither [ai] nor [limits]", () => {
    const url = "https://whisper.example.com";
    const r = render(`VOICE=http\nTRANSCRIPTION_URL=${url}`);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.vault!.ai).toBeUndefined();
    expect(r.vault!.limits).toBeUndefined();
    expect(r.vault!.vars.TRANSCRIPTION_ENGINE).toBe("http");
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBe(url);
    expect(r.vault!.vars.TRANSCRIPTION_MODEL).toBeUndefined();
    expect(r.vault!.vars.TRANSCRIPTION_HTTP_EXTENSIONS).toBeUndefined();
    expect(r.raw).toContain("wrangler secret put TRANSCRIPTION_TOKEN");
    expect(r.out).toContain("voice http");
  });

  it("VOICE=http renders optional TRANSCRIPTION_MODEL and TRANSCRIPTION_HTTP_EXTENSIONS and never writes TRANSCRIPTION_TOKEN to wrangler.toml", () => {
    const secret = "sk-must-stay-secret-999";
    const r = render(
      `VOICE=http\nTRANSCRIPTION_URL=https://api.openai.com/v1\nTRANSCRIPTION_MODEL=whisper-1\nTRANSCRIPTION_HTTP_EXTENSIONS=false\nTRANSCRIPTION_TOKEN=${secret}`,
    );
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.vault!.vars.TRANSCRIPTION_ENGINE).toBe("http");
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBe("https://api.openai.com/v1");
    expect(r.vault!.vars.TRANSCRIPTION_MODEL).toBe("whisper-1");
    expect(r.vault!.vars.TRANSCRIPTION_HTTP_EXTENSIONS).toBe("false");
    expect(r.vault!.vars.TRANSCRIPTION_TOKEN).toBeUndefined();
    expect(r.raw).not.toContain(secret);
  });

  it("VOICE=http takes a base URL, as a box does: a query or a backslash is refused (the model goes in TRANSCRIPTION_MODEL)", () => {
    for (const url of [
      "https://whisper.example.com/v1/audio?model=large-v3&lang=en",
      "https://h.example/x\\u0041",
      "https://whisper.example.com/v1/audio/transcriptions",
    ]) {
      const r = render(`VOICE=http\nTRANSCRIPTION_URL='${url}'`);
      expect(r.code, url).not.toBe(0);
      expect(r.err).toContain("refused: TRANSCRIPTION_URL");
    }
    const r = render("VOICE=http\nTRANSCRIPTION_URL='https://scribe.example.com/scribe'");
    expect(r.code).toBe(0);
    expect(r.vault!.vars.TRANSCRIPTION_URL).toBe("https://scribe.example.com/scribe");
  });

  it("VOICE=http refuses when TRANSCRIPTION_URL is unset or empty", () => {
    for (const extra of ["VOICE=http", "VOICE=http\nTRANSCRIPTION_URL="]) {
      const r = render(extra);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("refused");
      expect(r.err).toContain("TRANSCRIPTION_URL");
    }
  });

  it("VOICE=http refuses non-http(s) or malformed TRANSCRIPTION_URL, model, or extensions values", () => {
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

    const badModel = render(`VOICE=http\nTRANSCRIPTION_URL=https://api.openai.com\nTRANSCRIPTION_MODEL='bad"model'`);
    expect(badModel.code).not.toBe(0);
    expect(badModel.err).toContain("TRANSCRIPTION_MODEL");

    const badExt = render(`VOICE=http\nTRANSCRIPTION_URL=https://api.openai.com\nTRANSCRIPTION_HTTP_EXTENSIONS=maybe`);
    expect(badExt.code).not.toBe(0);
    expect(badExt.err).toContain("TRANSCRIPTION_HTTP_EXTENSIONS");
  });

  it("rejects unknown VOICE values loudly with a non-zero exit", () => {
    const r = render("VOICE=bogus");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("refused");
    expect(r.err).toContain("VOICE");
    expect(r.err).toContain("bogus");
  });
});

describe("hosted Cloud keeps Workers AI (T-701 P2)", () => {
  // The http engine skips the plan's voice entitlement and the minute meter (the owner runs the endpoint), so a
  // hosted config that selected it would give every tenant unmetered voice. Production and staging stay on [ai].
  it("no hosted scope (production or any named env) selects the http engine or sets a transcription URL", () => {
    const toml = Bun.TOML.parse(readFileSync(join(ROOT, "workers/vault/wrangler.toml"), "utf8")) as any;
    const scopes: [string, any][] = [["production", toml], ...Object.entries(toml.env ?? {})];
    expect(scopes.map(([s]) => s)).toContain("staging");
    for (const [scope, cfg] of scopes) {
      expect(cfg.ai?.binding, scope).toBe("AI");
      for (const key of ["TRANSCRIPTION_URL", "TRANSCRIPTION_ENGINE"]) expect(cfg.vars?.[key], `${scope} ${key}`).toBeUndefined();
    }
  });
});
