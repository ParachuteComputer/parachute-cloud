/**
 * WorkersAiProvider + pipeline body-transform unit tests (cloud#56).
 *
 * These need no DO/R2/AI binding — the provider takes an injected
 * `WorkersAiLike` stub, and the body transforms are pure. They pin the
 * spike's hard-won constraints (base64-STRING input, duration metering, the
 * 25 MB ceiling incl. its exact boundary (cloud#67), the 4002/too-long
 * terminal mapping) and the "never destroy content" marker policy.
 */
import { describe, expect, it, vi } from "vitest";
import {
  WorkersAiProvider,
  WHISPER_MODEL,
  MAX_TRANSCRIBE_BYTES,
  offEngineState,
  resolveTranscriptionEngine,
  resolveTranscriptionProvider,
  type WorkersAiLike,
} from "../src/transcription/workers-ai.ts";
import {
  HttpTranscriptionProvider,
  MIN_HTTP_TIMEOUT_MS,
  MAX_HTTP_TIMEOUT_MS,
  computeHttpTimeoutMs,
  resolveHttpTranscriptionEndpoint,
  resolveTranscriptionHttpExtensions,
  parseVerboseJsonResponse,
  type FetchLike,
} from "../src/transcription/http.ts";
import {
  bodyWithTranscript,
  bodyWithFailureMarker,
  bodyWithPendingRestored,
  hasTranscriptionMarker,
  collectSpeakers,
  formatSpeakerTurns,
  joinNoteRawTranscript,
  resolveEffectiveDiarize,
  resolveWorkerDiarize,
  segmentIndex,
  segmentPart,
  pendingMarker,
  unavailableMarker,
  TRANSCRIPT_UNAVAILABLE,
  TRANSCRIPT_LIMIT_REACHED,
} from "../src/transcription/pipeline.ts";
import { TranscriptionError } from "@openparachute/core/src/transcription/provider.ts";

/** A stub AI binding that records the last call and returns a scripted result. */
function stubAi(
  impl: (model: string, inputs: { audio: string } & Record<string, unknown>) => unknown,
): WorkersAiLike & { calls: { model: string; audio: string }[] } {
  const calls: { model: string; audio: string }[] = [];
  return {
    calls,
    async run(model, inputs) {
      calls.push({ model, audio: inputs.audio });
      return impl(model, inputs) as any;
    },
  };
}

describe("WorkersAiProvider", () => {
  const input = (bytes: Uint8Array) => ({
    audio: bytes,
    filename: "memo.webm",
    mimeType: "audio/webm",
  });

  it("passes audio as a base64 STRING and returns text + duration (metered)", async () => {
    const raw = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const ai = stubAi(() => ({ text: "hello world", transcription_info: { duration: 42.5 } }));
    const provider = new WorkersAiProvider(ai);

    const result = await provider.transcribe(input(raw));

    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]!.model).toBe(WHISPER_MODEL);
    // The audio must be a base64 STRING that decodes back to the exact bytes.
    expect(typeof ai.calls[0]!.audio).toBe("string");
    expect([...Buffer.from(ai.calls[0]!.audio, "base64")]).toEqual([...raw]);
    // Metering rides `transcription_info.duration` (the usage field is zeros).
    expect(result).toEqual({ text: "hello world", audioSeconds: 42.5 });
  });

  it("zero-copy encode uses the exact view window (subarray with a non-zero byteOffset)", async () => {
    // A Uint8Array that is a VIEW into a larger buffer — the encode must send
    // ONLY the view's bytes, not the whole underlying ArrayBuffer. Guards the
    // `Buffer.from(buffer, byteOffset, byteLength)` zero-copy path.
    const backing = new Uint8Array([9, 9, 10, 20, 30, 40, 99, 99]);
    const view = backing.subarray(2, 6); // [10,20,30,40], byteOffset 2, length 4
    const ai = stubAi(() => ({ text: "ok" }));
    await new WorkersAiProvider(ai).transcribe({ audio: view, filename: "m.webm", mimeType: "audio/webm" });
    expect([...Buffer.from(ai.calls[0]!.audio, "base64")]).toEqual([10, 20, 30, 40]);
  });

  it("omits audioSeconds when the model reports no duration", async () => {
    const ai = stubAi(() => ({ text: "no duration here" }));
    const result = await new WorkersAiProvider(ai).transcribe(input(new Uint8Array([1, 2, 3])));
    expect(result).toEqual({ text: "no duration here" });
    expect("audioSeconds" in result).toBe(false);
  });

  it("rejects oversized audio non-retriably BEFORE calling the model", async () => {
    const ai = stubAi(() => ({ text: "should not be reached" }));
    const provider = new WorkersAiProvider(ai, { maxBytes: 8 });
    await expect(provider.transcribe(input(new Uint8Array(9)))).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "audio_too_large",
      retriable: false,
    });
    expect(ai.calls).toHaveLength(0); // never touched the model
  });

  it("cloud#67: near-ceiling boundary at the REAL constant — exactly MAX_TRANSCRIBE_BYTES passes, one byte over is gated", async () => {
    // The committed version of the manual live-staging boundary check
    // (24 MB passed / 26 MB gated): the ceiling is a strict `>` against the
    // exported constant, so drifting it (or flipping `>` to `>=`) fails here.
    // Memory note: at-ceiling is the DESIGNED production peak (~25 MB raw +
    // ~33 MB base64 — see the constant's memory math), safe in the test isolate.
    const ai = stubAi(() => ({ text: "at the ceiling" }));
    const provider = new WorkersAiProvider(ai); // default ceiling — no override

    const atCeiling = await provider.transcribe(input(new Uint8Array(MAX_TRANSCRIBE_BYTES)));
    expect(atCeiling.text).toBe("at the ceiling");
    expect(ai.calls).toHaveLength(1);

    await expect(provider.transcribe(input(new Uint8Array(MAX_TRANSCRIBE_BYTES + 1)))).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "audio_too_large",
      retriable: false,
    });
    expect(ai.calls).toHaveLength(1); // the model never saw the oversized one
  });

  it("maps a 4002 / too-long inference error to a non-retriable audio_too_long", async () => {
    const ai = stubAi(() => {
      throw new Error("InferenceUpstreamError: code 4002 request too long");
    });
    await expect(new WorkersAiProvider(ai).transcribe(input(new Uint8Array([1])))).rejects.toMatchObject({
      code: "audio_too_long",
      retriable: false,
    });
  });

  it("maps a 3030 / decode failure to a non-retriable audio_decode_failed", async () => {
    const ai = stubAi(() => {
      throw new Error("3030: Failed to decode audio file. Ensure it is a valid audio file.");
    });
    await expect(new WorkersAiProvider(ai).transcribe(input(new Uint8Array([1])))).rejects.toMatchObject({
      code: "audio_decode_failed",
      retriable: false,
    });
  });

  it("propagates a generic model error as a plain Error (worker treats it retriable)", async () => {
    const ai = stubAi(() => {
      throw new Error("transient upstream 503");
    });
    const err = await new WorkersAiProvider(ai).transcribe(input(new Uint8Array([1]))).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TranscriptionError);
  });

  it("throws a retriable plain Error when the response has no text field", async () => {
    const ai = stubAi(() => ({ transcription_info: { duration: 1 } }));
    const err = await new WorkersAiProvider(ai).transcribe(input(new Uint8Array([1]))).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TranscriptionError);
  });

  it("is unavailable + terminally fails when the AI binding is unbound", async () => {
    const provider = new WorkersAiProvider(undefined);
    expect((await provider.available()).ok).toBe(false);
    await expect(provider.transcribe(input(new Uint8Array([1])))).rejects.toMatchObject({
      code: "missing_provider",
      retriable: false,
    });
  });

  it("resolveTranscriptionProvider selects workers-ai, http, or off cleanly (T-701 W1/P2)", async () => {
    const ai = stubAi(() => ({ text: "ok" }));

    // Hosted Cloud default: AI bound, no explicit TRANSCRIPTION_ENGINE → workers-ai.
    expect(resolveTranscriptionEngine({ AI: ai })).toBe("workers-ai");
    const wai = resolveTranscriptionProvider({ AI: ai });
    expect(wai.name).toBe("workers-ai");
    expect(await wai.available()).toEqual({ ok: true });

    // Personal VOICE=off default: neither AI nor TRANSCRIPTION_URL → off.
    expect(resolveTranscriptionEngine({})).toBe("off");
    const off = resolveTranscriptionProvider({});
    expect(off.name).toBe("off");
    expect((await off.available()).ok).toBe(false);
    // Core #285's transcription.state: only an engine turned off on purpose says "off"; none configured, or an
    // unknown name, is "unavailable".
    expect(offEngineState({ TRANSCRIPTION_ENGINE: "off" })).toBe("off");
    expect(offEngineState({ TRANSCRIPTION_ENGINE: " OFF " })).toBe("off");
    expect(offEngineState({})).toBe("unavailable");
    expect(offEngineState({ TRANSCRIPTION_ENGINE: "whisper" })).toBe("unavailable");

    // Auto-selected http when TRANSCRIPTION_URL is configured and AI is unbound.
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_URL: "https://whisper.example.com" })).toBe("http");
    const autoHttp = resolveTranscriptionProvider({ TRANSCRIPTION_URL: "https://whisper.example.com" });
    expect(autoHttp.name).toBe("http");
    expect(await autoHttp.available()).toEqual({ ok: true });

    // Explicit TRANSCRIPTION_ENGINE=http overrides a bound AI binding.
    const explicitHttp = resolveTranscriptionProvider({
      AI: ai,
      TRANSCRIPTION_ENGINE: "http",
      TRANSCRIPTION_URL: "https://api.openai.com/v1",
    });
    expect(explicitHttp.name).toBe("http");
    expect(await explicitHttp.available()).toEqual({ ok: true });

    // Explicit TRANSCRIPTION_ENGINE=http without URL (or with invalid URL) reports unavailable honestly.
    expect((await resolveTranscriptionProvider({ TRANSCRIPTION_ENGINE: "http" }).available()).ok).toBe(false);
    expect(
      (await resolveTranscriptionProvider({ TRANSCRIPTION_ENGINE: "http", TRANSCRIPTION_URL: "ftp://bad.example" }).available()).ok,
    ).toBe(false);

    // Explicit TRANSCRIPTION_ENGINE=off disables even when AI and TRANSCRIPTION_URL are present.
    const forcedOff = resolveTranscriptionProvider({
      AI: ai,
      TRANSCRIPTION_ENGINE: "off",
      TRANSCRIPTION_URL: "https://whisper.example.com",
    });
    expect(forcedOff.name).toBe("off");
    expect((await forcedOff.available()).ok).toBe(false);

    // Unknown TRANSCRIPTION_ENGINE fails closed.
    const bogus = resolveTranscriptionProvider({ AI: ai, TRANSCRIPTION_ENGINE: "bogus" });
    expect(bogus.name).toBe("off");
    const bogusAvail = await bogus.available();
    expect(bogusAvail.ok).toBe(false);
    expect(bogusAvail.reason).toContain("bogus");
  });
});

describe("HttpTranscriptionProvider (T-701 P2)", () => {
  function jsonResp(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function recordingFetch(
    handler: Response | ((url: string, init?: RequestInit) => Response | Promise<Response>),
  ): { fetchImpl: FetchLike; calls: Array<{ url: string; init: RequestInit | undefined }> } {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const s = String(url);
      calls.push({ url: s, init });
      return typeof handler === "function" ? await handler(s, init) : handler;
    };
    return { fetchImpl, calls };
  }

  it("normalizes a base URL by the box's rule (trailing / and /v1 dropped; query, fragment and full endpoint refused; non-http refused)", () => {
    // The box's rule: a base URL; a trailing "/" or "/v1" is dropped, "/v1/audio/transcriptions" always appended.
    const cases: [string, string][] = [
      ["https://api.openai.com", "https://api.openai.com/v1/audio/transcriptions"],
      ["https://api.openai.com/v1/", "https://api.openai.com/v1/audio/transcriptions"],
      ["https://api.groq.com/openai/v1", "https://api.groq.com/openai/v1/audio/transcriptions"],
      ["https://scribe.example.com/scribe", "https://scribe.example.com/scribe/v1/audio/transcriptions"],
      ["http://127.0.0.1:8080/asr/", "http://127.0.0.1:8080/asr/v1/audio/transcriptions"],
    ];
    for (const [given, endpoint] of cases) expect(resolveHttpTranscriptionEndpoint(given), given).toBe(endpoint);
    expect(resolveHttpTranscriptionEndpoint("http://v1/")).toBe("http://v1/v1/audio/transcriptions");
    // Refused, never mangled: a query or fragment (even empty) can't take the appended path, and a full endpoint
    // would be doubled.
    for (const bad of [
      "https://whisper.example.com?lang=en",
      "https://scribe.example.com/scribe?",
      "https://h.example#",
      "https://whisper.example.com/v1/audio/transcriptions",
      "https://whisper.example.com/audio/transcriptions/",
    ]) {
      expect(resolveHttpTranscriptionEndpoint(bad), bad).toBeUndefined();
    }
    expect(resolveHttpTranscriptionEndpoint(undefined)).toBeUndefined();
    expect(resolveHttpTranscriptionEndpoint("   ")).toBeUndefined();
    expect(resolveHttpTranscriptionEndpoint("ftp://whisper.example.com")).toBeUndefined();
    expect(resolveHttpTranscriptionEndpoint("not-a-url")).toBeUndefined();
  });

  it("resolveTranscriptionHttpExtensions defaults true and disables on false/0/no/off", () => {
    expect(resolveTranscriptionHttpExtensions({})).toBe(true);
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "true" })).toBe(true);
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "false" })).toBe(false);
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "FALSE" })).toBe(false);
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "0" })).toBe(false);
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "no" })).toBe(false);
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "off" })).toBe(false);
  });

  it("computeHttpTimeoutMs scales with duration and caps at MAX_HTTP_TIMEOUT_MS", () => {
    expect(computeHttpTimeoutMs(undefined)).toBe(MIN_HTTP_TIMEOUT_MS);
    expect(computeHttpTimeoutMs(30)).toBe(MIN_HTTP_TIMEOUT_MS);
    expect(computeHttpTimeoutMs(120)).toBe(240_000);
    expect(computeHttpTimeoutMs(10_000)).toBe(MAX_HTTP_TIMEOUT_MS);
  });

  it("sends raw multipart audio (exact subarray bytes, no base64), bearer token, verbose_json, and parses full response", async () => {
    const backing = new Uint8Array([9, 9, 10, 20, 30, 40, 99, 99]);
    const view = backing.subarray(2, 6); // [10, 20, 30, 40]
    const { fetchImpl, calls } = recordingFetch(
      jsonResp({
        text: "Hello from HTTP whisper.",
        duration: 12.5,
        language: "en",
        segments: [
          { start: 0, end: 6.2, text: "Hello from", speaker: "SPEAKER_00" },
          { start: 6.2, end: 12.5, text: " HTTP whisper.", speaker: "SPEAKER_01" },
          { start: "bad", end: 1, text: "ignored" },
        ],
        speakers: ["SPEAKER_00", "SPEAKER_01"],
      }),
    );

    const provider = new HttpTranscriptionProvider({
      url: "https://whisper.example.com/v1",
      token: "sk-secret-token-123",
      model: "whisper-large-v3",
      fetchImpl,
    });
    expect(await provider.available()).toEqual({ ok: true });

    const res = await provider.transcribe({
      audio: view,
      filename: "memo.webm",
      mimeType: "audio/webm",
      language: "en",
      prompt: "Parachute",
      diarize: true,
      context: { entries: [{ name: "Aaron", summary: "founder" }] },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://whisper.example.com/v1/audio/transcriptions");
    expect(calls[0]!.init?.method).toBe("POST");
    expect((calls[0]!.init?.headers as Record<string, string>)["Authorization"]).toBe("Bearer sk-secret-token-123");

    const form = calls[0]!.init?.body as FormData;
    const file = form.get("file") as File;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe("memo.webm");
    expect(file.type).toBe("audio/webm");
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([10, 20, 30, 40]);
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("model")).toBe("whisper-large-v3");
    expect(form.get("language")).toBe("en");
    expect(form.get("prompt")).toBe("Parachute");
    expect(form.get("diarize")).toBe("true");
    expect(form.get("context")).toBeInstanceOf(Blob);

    expect(res).toEqual({
      text: "Hello from HTTP whisper.",
      duration: 12.5,
      audioSeconds: 12.5,
      language: "en",
      segments: [
        { start: 0, end: 6.2, text: "Hello from", speaker: "SPEAKER_00" },
        { start: 6.2, end: 12.5, text: " HTTP whisper.", speaker: "SPEAKER_01" },
      ],
      speakers: ["SPEAKER_00", "SPEAKER_01"],
    });
  });

  it("falls back gracefully to plain { text } and omits Authorization when token is unset", async () => {
    const { fetchImpl, calls } = recordingFetch(jsonResp({ text: "just plain text" }));
    const provider = new HttpTranscriptionProvider({ url: "https://whisper.example.com", fetchImpl });
    const res = await provider.transcribe({
      audio: new Uint8Array([1, 2, 3]),
      filename: "a.webm",
      mimeType: "audio/webm",
    });
    expect(res).toEqual({ text: "just plain text" });
    expect("duration" in res).toBe(false);
    expect("segments" in res).toBe(false);
    expect((calls[0]!.init?.headers as Record<string, string>)["Authorization"]).toBeUndefined();
    expect((calls[0]!.init?.body as FormData).get("model")).toBeNull();
  });

  it("omits diarize and context when TRANSCRIPTION_HTTP_EXTENSIONS=false (strict OpenAI/Groq APIs)", async () => {
    const { fetchImpl, calls } = recordingFetch(jsonResp({ text: "openai ok" }));
    const provider = resolveTranscriptionProvider(
      {
        TRANSCRIPTION_ENGINE: "http",
        TRANSCRIPTION_URL: "https://api.openai.com/v1",
        TRANSCRIPTION_MODEL: "whisper-1",
        TRANSCRIPTION_HTTP_EXTENSIONS: "false",
      },
      { fetchImpl },
    );

    const res = await provider.transcribe({
      audio: new Uint8Array([1, 2, 3]),
      filename: "memo.webm",
      mimeType: "audio/webm",
      diarize: true,
      context: { entries: [{ name: "Aaron" }] },
    });
    expect(res).toEqual({ text: "openai ok" });
    const form = calls[0]!.init?.body as FormData;
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("diarize")).toBeNull();
    expect(form.get("context")).toBeNull();
  });

  it("maps 401/403 → provider_auth (non-retriable), 429 → provider_rate_limit (retriable), 5xx → provider_error (retriable)", async () => {
    for (const status of [401, 403]) {
      const { fetchImpl } = recordingFetch(jsonResp({ error: { message: "bad key" } }, status));
      const p = new HttpTranscriptionProvider({ url: "https://asr.example", fetchImpl });
      await expect(
        p.transcribe({ audio: new Uint8Array([1]), filename: "a.webm", mimeType: "audio/webm" }),
      ).rejects.toMatchObject({
        name: "TranscriptionError",
        code: "provider_auth",
        httpStatus: status,
        retriable: false,
      });
    }

    const rate = recordingFetch(jsonResp({ error: { message: "slow down" } }, 429));
    await expect(
      new HttpTranscriptionProvider({ url: "https://asr.example", fetchImpl: rate.fetchImpl }).transcribe({
        audio: new Uint8Array([1]),
        filename: "a.webm",
        mimeType: "audio/webm",
      }),
    ).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "provider_rate_limit",
      httpStatus: 429,
      retriable: true,
    });

    // A busy proxy's 408 and a 425 are worth another try; any other 4xx is not.
    for (const [status, retriable] of [[408, true], [425, true], [400, false], [404, false]] as const) {
      const r = recordingFetch(new Response("nope", { status }));
      await expect(
        new HttpTranscriptionProvider({ url: "https://asr.example", fetchImpl: r.fetchImpl }).transcribe({
          audio: new Uint8Array([1]),
          filename: "a.webm",
          mimeType: "audio/webm",
        }),
      ).rejects.toMatchObject({ code: "provider_error", httpStatus: status, retriable });
    }

    const srv = recordingFetch(new Response("upstream unavailable", { status: 503 }));
    await expect(
      new HttpTranscriptionProvider({ url: "https://asr.example", fetchImpl: srv.fetchImpl }).transcribe({
        audio: new Uint8Array([1]),
        filename: "a.webm",
        mimeType: "audio/webm",
      }),
    ).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "provider_error",
      httpStatus: 503,
      retriable: true,
    });
  });

  it("a timeout while the body is still arriving is provider_timeout, not invalid JSON", async () => {
    const slowBody: FetchLike = async (_url, init) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"text":"par'));
            init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const p = new HttpTranscriptionProvider({ url: "https://asr.example", timeoutMs: 30, fetchImpl: slowBody });
    await expect(
      p.transcribe({ audio: new Uint8Array([1]), filename: "a.webm", mimeType: "audio/webm" }),
    ).rejects.toMatchObject({ code: "provider_timeout", retriable: true });
  });

  it("maps timeout and external AbortSignal to retriable provider_timeout", async () => {
    const hangingFetch: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const e = new Error("The operation was aborted");
          e.name = "AbortError";
          reject(e);
        });
      });

    const timedOut = new HttpTranscriptionProvider({
      url: "https://asr.example",
      timeoutMs: 25,
      fetchImpl: hangingFetch,
    });
    await expect(
      timedOut.transcribe({ audio: new Uint8Array([1]), filename: "a.webm", mimeType: "audio/webm" }),
    ).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "provider_timeout",
      retriable: true,
    });

    const ext = new AbortController();
    const aborted = new HttpTranscriptionProvider({
      url: "https://asr.example",
      timeoutMs: 60_000,
      signal: ext.signal,
      fetchImpl: hangingFetch,
    });
    setTimeout(() => ext.abort(), 15);
    await expect(
      aborted.transcribe({ audio: new Uint8Array([1]), filename: "a.webm", mimeType: "audio/webm" }),
    ).rejects.toMatchObject({
      name: "TranscriptionError",
      code: "provider_timeout",
      retriable: true,
    });
  });

  it("never leaks TRANSCRIPTION_TOKEN in error messages (even if upstream echoes it)", async () => {
    const secret = "sk-super-secret-bearer-token-xyz";
    const echoed = recordingFetch(
      jsonResp({ error: { message: `Invalid API key provided: ${secret}` } }, 401),
    );
    const p1 = new HttpTranscriptionProvider({
      url: "https://asr.example",
      token: secret,
      fetchImpl: echoed.fetchImpl,
    });
    const err1 = await p1
      .transcribe({ audio: new Uint8Array([1]), filename: "a.webm", mimeType: "audio/webm" })
      .catch((e) => e);
    expect(err1).toBeInstanceOf(TranscriptionError);
    expect(err1.code).toBe("provider_auth");
    expect(err1.message).not.toContain(secret);
    expect(err1.message).toContain("[redacted]");

    const networkLeak: FetchLike = async () => {
      throw new Error(`request failed with token=${secret}`);
    };
    const p2 = new HttpTranscriptionProvider({
      url: "https://asr.example",
      token: secret,
      fetchImpl: networkLeak,
    });
    const err2 = await p2
      .transcribe({ audio: new Uint8Array([1]), filename: "a.webm", mimeType: "audio/webm" })
      .catch((e) => e);
    expect(err2).toBeInstanceOf(TranscriptionError);
    expect(err2.code).toBe("provider_error");
    expect(err2.message).not.toContain(secret);
    expect(err2.message).toContain("[redacted]");
  });

  it("rejects missing/invalid URL without fetching and rejects malformed 200 JSON as provider_error", async () => {
    const { fetchImpl, calls } = recordingFetch(jsonResp({ text: "never" }));
    const missing = new HttpTranscriptionProvider({ url: undefined, fetchImpl });
    expect((await missing.available()).ok).toBe(false);
    await expect(
      missing.transcribe({ audio: new Uint8Array([1]), filename: "a.webm", mimeType: "audio/webm" }),
    ).rejects.toMatchObject({ code: "missing_provider", retriable: false });
    expect(calls).toHaveLength(0);

    const badJson = recordingFetch(new Response("not json", { status: 200 }));
    await expect(
      new HttpTranscriptionProvider({ url: "https://asr.example", fetchImpl: badJson.fetchImpl }).transcribe({
        audio: new Uint8Array([1]),
        filename: "a.webm",
        mimeType: "audio/webm",
      }),
    ).rejects.toMatchObject({ code: "provider_error", retriable: true });

    expect(() => parseVerboseJsonResponse({ nope: true })).toThrow(TranscriptionError);
  });
});

describe("pipeline body transforms (never destroy content)", () => {
  const memo = (marker: string) =>
    `# 🎙️ Voice memo\n\n_Recorded sometime._\n\n${marker}\n\n![[memo.webm]]\n`;

  it("replaces the pending placeholder with the transcript in place", () => {
    expect(bodyWithTranscript(memo("_Transcript pending._"), "the words")).toBe(memo("the words"));
  });

  it("a retried success replaces a prior unavailable marker in the same spot", () => {
    expect(bodyWithTranscript(memo(TRANSCRIPT_UNAVAILABLE), "recovered")).toBe(memo("recovered"));
  });

  it("a success after a cap reset replaces the limit marker", () => {
    expect(bodyWithTranscript(memo(TRANSCRIPT_LIMIT_REACHED), "back on")).toBe(memo("back on"));
  });

  it("inserts transcript text verbatim even when it contains $& / $1", () => {
    const tricky = "cost $5 and $&{ and $1 dollar";
    expect(bodyWithTranscript("x _Transcript pending._ y", tricky)).toBe(`x ${tricky} y`);
  });

  it("appends (never overwrites) when the user edited the marker away", () => {
    expect(bodyWithTranscript("my own notes", "transcript")).toBe("my own notes\n\ntranscript");
  });

  it("failure marker replaces the placeholder", () => {
    expect(bodyWithFailureMarker(memo("_Transcript pending._"), TRANSCRIPT_UNAVAILABLE)).toBe(
      memo(TRANSCRIPT_UNAVAILABLE),
    );
  });

  it("failure marker is idempotent — never stacks", () => {
    const once = memo(TRANSCRIPT_UNAVAILABLE);
    expect(bodyWithFailureMarker(once, TRANSCRIPT_UNAVAILABLE)).toBe(once);
  });

  it("limit marker appends when the placeholder is gone", () => {
    expect(bodyWithFailureMarker("edited body", TRANSCRIPT_LIMIT_REACHED)).toBe(
      `edited body\n\n${TRANSCRIPT_LIMIT_REACHED}`,
    );
  });
});

describe("per-segment slots (voice W2 — byte-exact cross-door markers)", () => {
  // A three-part memo body: one pending marker per segment, N = index + 1.
  const threePartBody = (p1: string, p2: string, p3: string) =>
    `# 🎙️ Voice memo\n\n${p1}\n\n${p2}\n\n${p3}\n\n![[memo.webm]]\n`;

  it("segmentPart maps a valid segment_index to N = index + 1, else undefined", () => {
    expect(segmentPart({ segment_index: 0 })).toBe(1);
    expect(segmentPart({ segment_index: 2 })).toBe(3);
    expect(segmentPart({})).toBeUndefined();
    expect(segmentPart(undefined)).toBeUndefined();
  });

  it("malformed segment_index DEGRADES TO BARE — never fabricates a part (cross-door contract)", () => {
    // Byte-identical acceptance predicate to the bun door's `segmentIndexOf`:
    // ONLY a real non-negative integer opts into parted markers. Every other
    // shape falls back to `undefined` → the bare `_Transcript pending._` path,
    // so a malformed client can never coerce a wrong part number.
    expect(segmentPart({ segment_index: -1 })).toBeUndefined();
    expect(segmentPart({ segment_index: 1.5 })).toBeUndefined();
    expect(segmentPart({ segment_index: Number.NaN })).toBeUndefined();
    expect(segmentPart({ segment_index: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(segmentPart({ segment_index: "2" })).toBeUndefined(); // string, not number
    expect(segmentPart({ segment_index: null })).toBeUndefined();
    expect(segmentPart({ segment_index: true })).toBeUndefined();
    // End-to-end: a malformed index routes bodyWithTranscript through the BARE
    // success target (replaces `_Transcript pending._`), never a `(part …)` slot.
    const bareBody = "# memo\n\n_Transcript pending._\n\n![[memo.webm]]\n";
    const part = segmentPart({ segment_index: "2" });
    expect(part).toBeUndefined();
    const after = bodyWithTranscript(bareBody, "words", part);
    expect(after).toBe("# memo\n\nwords\n\n![[memo.webm]]\n");
    expect(after).not.toContain("part");
  });

  it("the exact parted marker strings (the contract the bun vault ships identically)", () => {
    expect(pendingMarker(1)).toBe("_Transcript pending (part 1)._");
    expect(pendingMarker(3)).toBe("_Transcript pending (part 3)._");
    expect(unavailableMarker(2)).toBe("_Transcription unavailable (part 2)._");
    // Un-parted (bare) fallbacks are byte-identical to pre-W2.
    expect(pendingMarker()).toBe("_Transcript pending._");
    expect(unavailableMarker()).toBe(TRANSCRIPT_UNAVAILABLE);
  });

  it("a segment success replaces ONLY its own part slot, leaving the others", () => {
    const body = threePartBody(
      "_Transcript pending (part 1)._",
      "_Transcript pending (part 2)._",
      "_Transcript pending (part 3)._",
    );
    const after = bodyWithTranscript(body, "hello from part two", 2);
    expect(after).toBe(
      threePartBody("_Transcript pending (part 1)._", "hello from part two", "_Transcript pending (part 3)._"),
    );
  });

  it("part 1 vs part 12 — the number is anchored, no false slot match", () => {
    const body = "_Transcript pending (part 1)._ and _Transcript pending (part 12)._";
    // Replacing part 1 must not touch part 12's marker.
    expect(bodyWithTranscript(body, "ONE", 1)).toBe("ONE and _Transcript pending (part 12)._");
  });

  it("a parted failure marker replaces only its own pending slot", () => {
    const body = threePartBody(
      "_Transcript pending (part 1)._",
      "_Transcript pending (part 2)._",
      "_Transcript pending (part 3)._",
    );
    const after = bodyWithFailureMarker(body, unavailableMarker(2), 2);
    expect(after).toBe(
      threePartBody(
        "_Transcript pending (part 1)._",
        "_Transcription unavailable (part 2)._",
        "_Transcript pending (part 3)._",
      ),
    );
  });

  it("limit-terminal on a segment writes the UN-PARTED limit marker into that slot only", () => {
    const body = threePartBody(
      "_Transcript pending (part 1)._",
      "_Transcript pending (part 2)._",
      "_Transcript pending (part 3)._",
    );
    const after = bodyWithFailureMarker(body, TRANSCRIPT_LIMIT_REACHED, 2);
    expect(after).toBe(
      threePartBody("_Transcript pending (part 1)._", TRANSCRIPT_LIMIT_REACHED, "_Transcript pending (part 3)._"),
    );
  });

  it("a retried success replaces a prior parted unavailable marker in its slot", () => {
    const body = threePartBody(
      "already part one text",
      "_Transcription unavailable (part 2)._",
      "_Transcript pending (part 3)._",
    );
    expect(bodyWithTranscript(body, "recovered part two", 2)).toBe(
      threePartBody("already part one text", "recovered part two", "_Transcript pending (part 3)._"),
    );
  });

  it("bodyWithPendingRestored restores a part's pending marker over its unavailable marker", () => {
    const body = threePartBody(
      "_Transcript pending (part 1)._",
      "_Transcription unavailable (part 2)._",
      "done part three",
    );
    expect(bodyWithPendingRestored(body, 2)).toBe(
      threePartBody("_Transcript pending (part 1)._", "_Transcript pending (part 2)._", "done part three"),
    );
  });

  it("bodyWithPendingRestored (bare) restores the pending marker over unavailable OR limit", () => {
    const memo = (m: string) => `# 🎙️ Voice memo\n\n${m}\n\n![[memo.webm]]\n`;
    expect(bodyWithPendingRestored(memo(TRANSCRIPT_UNAVAILABLE))).toBe(memo("_Transcript pending._"));
    expect(bodyWithPendingRestored(memo(TRANSCRIPT_LIMIT_REACHED))).toBe(memo("_Transcript pending._"));
    // Nothing terminal to restore → untouched (never inject a spurious spinner).
    expect(bodyWithPendingRestored(memo("user wrote this"))).toBe(memo("user wrote this"));
  });

  it("a segment success appends (never destroys) when its slot marker is gone", () => {
    const body = "# memo\n\nuser rewrote everything\n";
    expect(bodyWithTranscript(body, "part two text", 2)).toBe(`${body}\n\npart two text`);
  });
});

describe("T-701 P2: the vault's http engine waits for a long recording", () => {
  it("doesn't abort at the 120 s floor: the DO never knows the duration, so the engine waits up to its fixed timeout", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const provider = resolveTranscriptionProvider(
        { TRANSCRIPTION_ENGINE: "http", TRANSCRIPTION_URL: "https://whisper.example.com" },
        {
          fetchImpl: (_url, init) =>
            new Promise<Response>((resolve, reject) => {
              signal = init?.signal ?? undefined;
              signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
            }),
        },
      );
      const pending = provider.transcribe({ audio: new Uint8Array([1, 2, 3]), filename: "memo.webm", mimeType: "audio/webm" });
      pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(MIN_HTTP_TIMEOUT_MS + 60_000);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(signal?.aborted).toBe(true);
      await expect(pending).rejects.toMatchObject({ code: "provider_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("T-701 W2: provider model identity & multi-part joinNoteRawTranscript", () => {
  it("exposes actual model id on WorkersAiProvider and configured model (or null) on HttpTranscriptionProvider", () => {
    expect(new WorkersAiProvider(undefined).model).toBe(WHISPER_MODEL);
    expect(new HttpTranscriptionProvider({ url: "https://whisper.example.com", model: "whisper-large-v3" }).model).toBe("whisper-large-v3");
    expect(new HttpTranscriptionProvider({ url: "https://whisper.example.com", model: "  " }).model).toBeUndefined();
    expect(new HttpTranscriptionProvider({ url: "https://whisper.example.com" }).model).toBeUndefined();
  });

  it("segmentIndex returns 0-based non-negative integer or undefined", () => {
    expect(segmentIndex({ segment_index: 0 })).toBe(0);
    expect(segmentIndex({ segment_index: 2 })).toBe(2);
    expect(segmentIndex({ segment_index: -1 })).toBeUndefined();
    expect(segmentIndex({ segment_index: "1" })).toBeUndefined();
    expect(segmentIndex({})).toBeUndefined();
  });

  it("joinNoteRawTranscript returns single text for un-segmented attachments and joins multi-part recordings in segment_index order", () => {
    expect(joinNoteRawTranscript([], { id: "a1", text: "solo memo" })).toBe("solo memo");

    const atts = [
      { id: "a3", createdAt: "2026-12-12T00:00:03Z", metadata: { segment_index: 2, transcribe_status: "done", transcript: "part three" } },
      { id: "a1", createdAt: "2026-12-12T00:00:01Z", metadata: { segment_index: 0, transcribe_status: "done", transcript: "part one" } },
      { id: "a2", createdAt: "2026-12-12T00:00:02Z", metadata: { segment_index: 1, transcribe_status: "pending" } },
      { id: "a-other", createdAt: "2026-12-12T00:00:04Z", metadata: { transcribe_status: "done", transcript: "unrelated unsegmented" } },
    ];
    expect(joinNoteRawTranscript(atts, { id: "a2", text: "part two", segmentIndex: 1 })).toBe(
      "part one\n\npart two\n\npart three",
    );
  });
});

describe("T-701 W5: Workers AI K12 segments, speaker-turn formatting, and diarize resolution", () => {
  it("WorkersAiProvider preserves timed segments, duration, and language from whisper-large-v3-turbo (K12)", async () => {
    const ai = stubAi(() => ({
      text: "Hello world. Second line.",
      transcription_info: { duration: 6.4, language: "en" },
      segments: [
        { start: 0, end: 2.5, text: "Hello world." },
        { start: 2.5, end: 6.4, text: "Second line." },
        { start: "bad", end: 7, text: "ignored malformed" },
      ],
    }));
    const out = await new WorkersAiProvider(ai).transcribe({
      audio: new Uint8Array([1, 2, 3, 4]),
      filename: "memo.webm",
      mimeType: "audio/webm",
    });
    expect(out.text).toBe("Hello world. Second line.");
    expect(out.audioSeconds).toBe(6.4);
    expect(out.language).toBe("en");
    expect(out.segments).toEqual([
      { start: 0, end: 2.5, text: "Hello world." },
      { start: 2.5, end: 6.4, text: "Second line." },
    ]);
  });

  it("formatSpeakerTurns merges consecutive same-speaker segments and labels unnamed/0-indexed speakers as Speaker 1/2", () => {
    // Plain segments without speaker labels → null (fall back to plain/cleanup path)
    expect(formatSpeakerTurns([{ start: 0, end: 1, text: "just me" }])).toBeNull();

    // Named speakers with consecutive segments merged into one paragraph per turn
    expect(
      formatSpeakerTurns([
        { start: 0, end: 2, text: "Hey Bob.", speaker: "Alice" },
        { start: 2, end: 4, text: "How is the launch?", speaker: "Alice" },
        { start: 4, end: 6, text: "Going well!", speaker: "Bob" },
      ]),
    ).toBe("**Alice:** Hey Bob. How is the launch?\n\n**Bob:** Going well!");

    // Generic 0-indexed pyannote labels → Speaker 1, Speaker 2
    expect(
      formatSpeakerTurns([
        { start: 0, end: 1, text: "First.", speaker: "SPEAKER_00" },
        { start: 1, end: 2, text: "Second.", speaker: "SPEAKER_01" },
      ]),
    ).toBe("**Speaker 1:** First.\n\n**Speaker 2:** Second.");

    // Mixed named + unnamed segment → unnamed defaults to Speaker 1
    expect(
      formatSpeakerTurns([
        { start: 0, end: 1, text: "Unnamed turn." },
        { start: 1, end: 2, text: "Named turn.", speaker: "Alice" },
      ]),
    ).toBe("**Speaker 1:** Unnamed turn.\n\n**Alice:** Named turn.");
  });

  it("collectSpeakers deduplicates speakers across explicit list and segments", () => {
    expect(
      collectSpeakers(
        [
          { start: 0, end: 1, text: "a", speaker: "Alice" },
          { start: 1, end: 2, text: "b", speaker: "Bob" },
          { start: 2, end: 3, text: "c", speaker: "Alice" },
        ],
        ["Alice"],
      ),
    ).toEqual(["Alice", "Bob"]);
  });

  it("resolveEffectiveDiarize: an upload is stamped \"wanted\" for true, or omitted on a vault set to true", () => {
    expect(resolveEffectiveDiarize(true, false)).toBe(true);
    expect(resolveEffectiveDiarize(false, true)).toBe(false);
    // "auto" is stamped "auto" and resolved by the worker against the engine (R3-P2-06), never "wanted".
    expect(resolveEffectiveDiarize("auto", true)).toBe(false);
    expect(resolveEffectiveDiarize("auto", false)).toBe(false);
    expect(resolveEffectiveDiarize(undefined, true)).toBe(true);
    expect(resolveEffectiveDiarize(undefined, "auto")).toBe(false);
    expect(resolveEffectiveDiarize(undefined, undefined)).toBe(false);
  });

  it("resolveWorkerDiarize decides as a box's worker: \"auto\" follows the engine, whatever the vault says (R3-P2-06)", () => {
    const pass = (stamp: unknown, vault: boolean | "auto" | undefined, can: boolean) => resolveWorkerDiarize(stamp, vault, can).pass;
    expect(pass("auto", false, true)).toBe(true);
    expect(pass("auto", undefined, true)).toBe(true);
    expect(pass("auto", true, false)).toBe(false);
    expect(pass("off", true, true)).toBe(false);
    expect(pass("wanted", false, true)).toBe(true);
    expect(pass(undefined, true, true)).toBe(true);
    expect(pass(undefined, "auto", true)).toBe(true);
    expect(pass(undefined, false, true)).toBe(false);
    expect(pass(undefined, undefined, true)).toBe(false);
    expect(pass("done", undefined, true)).toBe(true); // a retry of a row that got speakers asks again
    expect(pass("done", false, true)).toBe(false);
    expect(resolveWorkerDiarize("wanted", undefined, false)).toEqual({ wanted: true, explicit: true, pass: false });
    expect(resolveWorkerDiarize("auto", undefined, false)).toEqual({ wanted: false, explicit: false, pass: false });
  });

  it("hasTranscriptionMarker detects bare, parted, and limit markers without matching plain notes", () => {
    expect(hasTranscriptionMarker("Plain note with no markers.")).toBe(false);
    expect(hasTranscriptionMarker("# Memo\n\n_Transcript pending._\n")).toBe(true);
    expect(hasTranscriptionMarker("# Memo\n\n_Transcription unavailable._\n")).toBe(true);
    expect(hasTranscriptionMarker(`# Memo\n\n${TRANSCRIPT_LIMIT_REACHED}\n`)).toBe(true);
    expect(hasTranscriptionMarker("# Memo\n\n_Transcription unavailable (part 2)._\n", 2)).toBe(true);
    expect(hasTranscriptionMarker("# Memo\n\n_Transcription unavailable (part 2)._\n", 1)).toBe(false);
    // Un-parted limit marker counts for a segmented part only when that part failed with monthly_limit_reached.
    expect(hasTranscriptionMarker(`# Memo\n\n${TRANSCRIPT_LIMIT_REACHED}\n`, 1)).toBe(false);
    expect(hasTranscriptionMarker(`# Memo\n\n${TRANSCRIPT_LIMIT_REACHED}\n`, 1, "monthly_limit_reached")).toBe(true);
  });

});
