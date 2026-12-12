/**
 * `http` — OpenAI-compatible HTTP transcription provider for Cloudflare Workers (T-701 Slice P2).
 *
 * Matches Core C3's `/v1/audio/transcriptions` contract:
 *   - Sends raw audio bytes in `multipart/form-data` (`file`, `response_format=verbose_json`,
 *     optional `model`, `language`, `prompt`) — ZERO base64 encoding, keeping Cloudflare
 *     Workers Free-plan 10 ms CPU budget comfortable.
 *   - Optional `Authorization: Bearer <TRANSCRIPTION_TOKEN>` when configured.
 *   - Optional Parachute extension parts (`diarize`, `context`) gated on
 *     `TRANSCRIPTION_HTTP_EXTENSIONS` (default `true`; `"false"` disables for strict
 *     OpenAI/Groq APIs).
 *   - Parses `verbose_json` (`text`, `duration`, `language`, `segments` with optional
 *     `speaker`, `speakers`) and falls back gracefully to plain `{ text }`.
 *   - Validates URL (`http://` or `https://`), honors AbortSignal / timeout, and maps
 *     failures to clear codes (`provider_auth`, `provider_rate_limit`, `provider_timeout`,
 *     `provider_error`) while scrubbing `TRANSCRIPTION_TOKEN` from every error message.
 */

import {
  TranscriptionError,
  type TranscriptionProvider,
  type TranscribeInput,
  type TranscribeResult,
  type TranscriptSegment,
  type ProviderAvailability,
} from "@openparachute/core/src/transcription/provider.js";

/** Minimum request timeout (120 s) when audio duration is short or unknown. */
export const MIN_HTTP_TIMEOUT_MS = 120_000;
/** Upper bound (60 min) so hung connections still fail. */
export const MAX_HTTP_TIMEOUT_MS = 3_600_000;
/** Max characters of raw upstream error body retained in error messages. */
const MAX_ERROR_BODY_CHARS = 300;

/**
 * Compute the per-request HTTP transcription timeout in milliseconds.
 * Scales to `Math.max(120_000, Math.ceil(audioDurationSec * 2 * 1000))` when
 * duration is known, capped at `maxMs`.
 */
export function computeHttpTimeoutMs(
  audioDurationSec?: number,
  opts: { minMs?: number; maxMs?: number } = {},
): number {
  const minMs = opts.minMs ?? MIN_HTTP_TIMEOUT_MS;
  const maxMs = opts.maxMs ?? MAX_HTTP_TIMEOUT_MS;
  if (typeof audioDurationSec !== "number" || !Number.isFinite(audioDurationSec) || audioDurationSec <= 0) {
    return minMs;
  }
  const scaled = Math.ceil(audioDurationSec * 2 * 1000);
  return Math.min(maxMs, Math.max(minMs, scaled));
}

/**
 * `TRANSCRIPTION_URL` → the POST endpoint, by the box's own rule (parachute-core
 * `transcription/providers/http.ts`): the URL is a base; a trailing `/` and a trailing `/v1` (the OpenAI SDK
 * `base_url` convention) are dropped, and `/v1/audio/transcriptions` is always appended. The same setting reaches the
 * same endpoint on a box and on a door. (The door strips `/v1` from the path only, so a host named `v1` survives.)
 *
 * Refused (`undefined`, so the engine reports itself unavailable instead of failing every memo): missing, not
 * http(s), malformed, any `?` or `#` (the appended path can't follow one), and a full endpoint ending in
 * `/audio/transcriptions` (it would be doubled).
 */
export function resolveHttpTranscriptionEndpoint(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || /[?#]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (!parsed.hostname) return undefined;
  const path = parsed.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  if (path.endsWith("/audio/transcriptions")) return undefined;
  return `${parsed.origin}${path}/v1/audio/transcriptions`;
}

/**
 * Whether the `http` engine sends Parachute extension multipart fields
 * (`diarize`, `context`). Defaults to `true`; `"false"` / `"0"` / `"no"` / `"off"`
 * disables them for strict OpenAI-compatible third-party APIs (OpenAI, Groq).
 */
export function resolveTranscriptionHttpExtensions(env: {
  TRANSCRIPTION_HTTP_EXTENSIONS?: string;
}): boolean {
  const raw = env.TRANSCRIPTION_HTTP_EXTENSIONS?.trim().toLowerCase();
  if (raw === "false" || raw === "0" || raw === "no" || raw === "off") return false;
  return true;
}

/** Scrub any accidental echo of a configured secret from error details. */
function redactSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

function sanitizeDetail(text: string, secret: string | undefined): string {
  const scrubbed = redactSecret(text, secret).trim();
  if (scrubbed.length <= MAX_ERROR_BODY_CHARS) return scrubbed;
  return `${scrubbed.slice(0, MAX_ERROR_BODY_CHARS)}...`;
}

/**
 * Parse a transcription response (`verbose_json` or plain `{ text }`) into a
 * normalized `TranscribeResult`.
 */
export function parseVerboseJsonResponse(raw: unknown): TranscribeResult {
  if (!raw || typeof raw !== "object" || typeof (raw as { text?: unknown }).text !== "string") {
    throw new TranscriptionError("transcription response missing text field", {
      code: "provider_error",
      retriable: true,
    });
  }
  const body = raw as {
    text: string;
    duration?: unknown;
    language?: unknown;
    segments?: unknown;
    speakers?: unknown;
  };

  const result: TranscribeResult = { text: body.text };

  if (typeof body.duration === "number" && Number.isFinite(body.duration) && body.duration >= 0) {
    result.duration = body.duration;
    result.audioSeconds = body.duration;
  }

  if (typeof body.language === "string" && body.language.trim().length > 0) {
    result.language = body.language.trim();
  }

  if (Array.isArray(body.segments)) {
    const segments: TranscriptSegment[] = [];
    for (const item of body.segments) {
      if (!item || typeof item !== "object") continue;
      const seg = item as { start?: unknown; end?: unknown; text?: unknown; speaker?: unknown };
      if (
        typeof seg.start !== "number" ||
        !Number.isFinite(seg.start) ||
        typeof seg.end !== "number" ||
        !Number.isFinite(seg.end) ||
        typeof seg.text !== "string"
      ) {
        continue;
      }
      const entry: TranscriptSegment = { start: seg.start, end: seg.end, text: seg.text };
      if (typeof seg.speaker === "string" && seg.speaker.trim().length > 0) {
        entry.speaker = seg.speaker.trim();
      }
      segments.push(entry);
    }
    result.segments = segments;
  }

  if (Array.isArray(body.speakers)) {
    const speakers = body.speakers
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .map((s) => s.trim());
    if (speakers.length > 0) {
      result.speakers = speakers;
    }
  }

  return result;
}

/** Narrow fetch signature accepted by `HttpTranscriptionProvider` (avoids Bun-only `typeof fetch` extras like `preconnect`). */
export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface HttpTranscriptionProviderOpts {
  /** External HTTP transcription URL (http:// or https://). */
  url?: string;
  /** Optional bearer token secret (`TRANSCRIPTION_TOKEN`). Never logged or returned. */
  token?: string;
  /** Optional model name forwarded as the `model` multipart field when set. */
  model?: string;
  /**
   * Whether to send Parachute extension form parts (`diarize`, `context`).
   * Default `true`; set `false` for strict OpenAI/Groq APIs.
   */
  httpExtensions?: boolean;
  /** Explicit per-request timeout override (ms). Defaults to `computeHttpTimeoutMs`. */
  timeoutMs?: number;
  /** Upper cap for duration-scaled timeouts (ms). Default 60 minutes. */
  maxTimeoutMs?: number;
  /** Optional external AbortSignal to cancel in-flight requests. */
  signal?: AbortSignal;
  /** Injection seam for tests; production uses global `fetch`. */
  fetchImpl?: FetchLike;
}

export class HttpTranscriptionProvider implements TranscriptionProvider {
  readonly name = "http";
  /** Configured model id forwarded on multipart uploads, or null when the endpoint chooses its own default. */
  readonly model: string | null;

  private readonly rawUrl: string | undefined;
  private readonly endpoint: string | undefined;
  private readonly token: string | undefined;
  private readonly httpExtensions: boolean;
  private readonly timeoutMs: number | undefined;
  private readonly maxTimeoutMs: number | undefined;
  private readonly signal: AbortSignal | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(opts: HttpTranscriptionProviderOpts = {}) {
    this.rawUrl = opts.url?.trim() || undefined;
    this.endpoint = resolveHttpTranscriptionEndpoint(this.rawUrl);
    this.token = opts.token?.trim() || undefined;
    this.model = opts.model?.trim() || null;
    this.httpExtensions = opts.httpExtensions ?? true;
    this.timeoutMs = opts.timeoutMs;
    this.maxTimeoutMs = opts.maxTimeoutMs;
    this.signal = opts.signal;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /**
   * Cheap, side-effect-free readiness check: true iff `TRANSCRIPTION_URL` is a
   * valid `http://` or `https://` URL. No network round-trip.
   */
  async available(): Promise<ProviderAvailability> {
    if (!this.rawUrl) {
      return {
        ok: false,
        code: "missing_provider",
        reason: "no transcription URL configured (set TRANSCRIPTION_URL)",
      };
    }
    if (!this.endpoint) {
      return {
        ok: false,
        code: "missing_provider",
        reason: "invalid TRANSCRIPTION_URL (must be an http:// or https:// base URL such as https://whisper.example.com, without a query or the /audio/transcriptions path)",
      };
    }
    return { ok: true };
  }

  async transcribe(input: TranscribeInput, opts?: { signal?: AbortSignal }): Promise<TranscribeResult> {
    if (!this.endpoint) {
      const avail = await this.available();
      throw new TranscriptionError(avail.reason ?? "no transcription URL configured", {
        code: "missing_provider",
        retriable: false,
      });
    }

    const effectiveTimeoutMs =
      this.timeoutMs ?? computeHttpTimeoutMs(input.audioDurationSec, { maxMs: this.maxTimeoutMs });
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeoutMs);

    const externalSignal = opts?.signal ?? this.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      // Zero-base64 multipart upload: wrap the exact Uint8Array window in a File.
      const audioView = new Uint8Array(
        input.audio.buffer as ArrayBuffer,
        input.audio.byteOffset,
        input.audio.byteLength,
      );
      const file = new File([audioView], input.filename || "audio", {
        type: input.mimeType || "application/octet-stream",
      });
      const form = new FormData();
      form.append("file", file);
      form.append("response_format", "verbose_json");

      const model = input.model?.trim() || this.model || undefined;
      if (model) form.append("model", model);

      const language = input.language?.trim();
      if (language) form.append("language", language);

      const prompt = input.prompt?.trim();
      if (prompt) form.append("prompt", prompt);

      if (this.httpExtensions) {
        if (input.diarize !== undefined) {
          form.append("diarize", input.diarize ? "true" : "false");
        }
        if (input.context && input.context.entries.length > 0) {
          form.append(
            "context",
            new Blob([JSON.stringify(input.context)], { type: "application/json" }),
            "context.json",
          );
        }
      }

      const headers: Record<string, string> = {};
      if (this.token) headers["Authorization"] = `Bearer ${this.token}`;

      let resp: Response;
      try {
        resp = await this.fetchImpl(this.endpoint, {
          method: "POST",
          headers,
          body: form,
          signal: controller.signal,
        });
      } catch (err) {
        const isAbort =
          timedOut ||
          controller.signal.aborted ||
          (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
        if (isAbort) {
          throw new TranscriptionError(
            timedOut ? `transcription request timed out after ${effectiveTimeoutMs}ms` : "transcription request aborted",
            { code: "provider_timeout", retriable: true },
          );
        }
        const detail = sanitizeDetail(err instanceof Error ? err.message : String(err), this.token);
        throw new TranscriptionError(`transcription request failed: ${detail}`, {
          code: "provider_error",
          retriable: true,
        });
      }

      if (!resp.ok) {
        const rawBody = await resp.text().catch(() => "");
        let parsedErrorMessage: string | undefined;
        try {
          const parsed = JSON.parse(rawBody) as {
            error?: string | { message?: string };
            message?: string;
          };
          if (typeof parsed.error === "string" && parsed.error.trim()) {
            parsedErrorMessage = parsed.error;
          } else if (parsed.error && typeof parsed.error === "object") {
            if (typeof parsed.error.message === "string" && parsed.error.message.trim()) {
              parsedErrorMessage = parsed.error.message;
            }
          } else if (typeof parsed.message === "string" && parsed.message.trim()) {
            parsedErrorMessage = parsed.message;
          }
        } catch {
          // Non-JSON error body — fall back to sanitized raw body below.
        }

        const safeMessage = parsedErrorMessage
          ? sanitizeDetail(parsedErrorMessage, this.token)
          : sanitizeDetail(rawBody, this.token);

        if (resp.status === 401 || resp.status === 403) {
          throw new TranscriptionError(
            safeMessage || `transcription server authentication failed (${resp.status})`,
            { code: "provider_auth", httpStatus: resp.status, retriable: false },
          );
        }
        if (resp.status === 429 || resp.status === 408 || resp.status === 425) {
          throw new TranscriptionError(
            safeMessage || `transcription server asked to retry later (${resp.status})`,
            { code: resp.status === 429 ? "provider_rate_limit" : "provider_error", httpStatus: resp.status, retriable: true },
          );
        }
        if (resp.status >= 500) {
          throw new TranscriptionError(
            safeMessage || `transcription server returned ${resp.status}`,
            { code: "provider_error", httpStatus: resp.status, retriable: true },
          );
        }
        throw new TranscriptionError(
          safeMessage || `transcription server returned ${resp.status}`,
          // The code is always ours: an upstream's own code string never reaches the attachment's metadata.
          { code: "provider_error", httpStatus: resp.status, retriable: false },
        );
      }

      let raw: unknown;
      try {
        raw = await resp.json();
      } catch {
        if (timedOut || controller.signal.aborted) {
          throw new TranscriptionError(
            timedOut ? `transcription request timed out after ${effectiveTimeoutMs}ms` : "transcription request aborted",
            { code: "provider_timeout", retriable: true },
          );
        }
        throw new TranscriptionError("transcription server returned invalid JSON", {
          code: "provider_error",
          retriable: true,
        });
      }
      return parseVerboseJsonResponse(raw);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
