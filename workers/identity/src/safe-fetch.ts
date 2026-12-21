/**
 * SSRF-safe streaming HTTP fetch for ChatGPT `_meta["openai/fileParams"]` `download_url` transfers (T-646).
 *
 * Security invariants:
 *   - HTTPS only (`https:`), default port (443) only, no embedded userinfo (`user:pass@`).
 *   - Rejects loopback, unspecified, private (RFC 1918), CGNAT (RFC 6598), link-local / cloud metadata
 *     (169.254.0.0/16, fe80::/10, metadata.google.internal), IPv6 unique-local/multicast/6to4/NAT64,
 *     IPv4-mapped IPv6 (`::ffff:127.0.0.1` / `::ffff:7f00:1`), single-label hostnames, and `.local`/`.internal` suffixes.
 *   - Manual redirect handling (`redirect: "manual"`), max 3 hops, re-validating EVERY redirect target before fetching.
 *   - `download_url` is treated as a short-lived bearer secret: NEVER logged and NEVER echoed in errors or results.
 *   - Streaming byte-cap enforcement: checks `Content-Length` up front AND enforces `maxBytes` chunk-by-chunk via a
 *     `TransformStream`, aborting the upstream response immediately if exceeded (never buffers unbounded bodies).
 */

const MAX_REDIRECTS = 3;
/** The whole transfer (headers and body) must finish in this time: up to 100 MiB, so longer than a tool call's 30 s. */
export const DOWNLOAD_STREAM_TIMEOUT_MS = 120_000;
const DEFAULT_FETCH_TIMEOUT_MS = DOWNLOAD_STREAM_TIMEOUT_MS;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".lan",
  ".corp",
  ".intranet",
  ".private",
];

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

/**
 * True when a hostname names something internal: a loopback or cloud-metadata name, or a suffix only a private network
 * resolves (`.internal`, `.local`, `.localhost`, …). Trailing dots don't hide one. Names only: IP literals are checked by
 * the callers. Shared with the cross-door calls (door-statements.ts doorOrigin).
 */
export function isInternalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return BLOCKED_EXACT_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s));
}

export class SafeDownloadError extends Error {
  constructor(
    public readonly errorType: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SafeDownloadError";
  }
}

export class DownloadTooLargeError extends SafeDownloadError {
  constructor(
    public readonly limit: number,
    public readonly got?: number,
  ) {
    super(
      "file_too_large",
      `Remote file exceeds the maximum allowed upload size (${limit} bytes).`,
      { limit, ...(got !== undefined ? { got } : {}) },
    );
    this.name = "DownloadTooLargeError";
  }
}

/** True when an IPv4 address (4 octets 0..255) is loopback, private, link-local, metadata, CGNAT, multicast, or reserved. */
export function isBlockedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local + cloud metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255 broadcast
  void d;
  return false;
}

function parseIpv4Dotted(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number];
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

/** Parse a bare IPv6 literal (without `[` `]`) into 8 16-bit groups, or null if malformed. */
function parseIpv6Groups(raw: string): number[] | null {
  // Strip any zone id (%eth0) — reject zone ids outright by failing parse.
  if (raw.includes("%")) return null;
  let addr = raw.toLowerCase();
  // Handle embedded dotted IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Dotted(addr.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const items = part.split(":");
    const out: number[] = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      out.push(parseInt(item, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(raw: string): boolean {
  const g = parseIpv6Groups(raw);
  if (!g) return true; // fail closed on unparseable IPv6
  const allZeroPrefix5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix5 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  // ::ffff:0:0/96 (IPv4-mapped IPv6) and ::0:0/96 (IPv4-compatible)
  if (allZeroPrefix5 && (g[5] === 0xffff || g[5] === 0x0000)) {
    const a = (g[6]! >> 8) & 0xff;
    const b = g[6]! & 0xff;
    const c = (g[7]! >> 8) & 0xff;
    const d = g[7]! & 0xff;
    return isBlockedIpv4(a, b, c, d);
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true;
  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // 2001::/23 (IETF protocol assignments / Teredo / benchmarking) & 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && (g[1]! <= 0x01ff || g[1] === 0x0db8)) return true;
  // 2002::/16 (6to4 — can embed arbitrary IPv4)
  if (g[0] === 0x2002) return true;
  // fc00::/7 (unique local addresses fc00::/8, fd00::/8)
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local) and fec0::/10 (site-local)
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((g[0]! & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Validate a remote download URL against SSRF rules.
 * Throws {@link SafeDownloadError} without ever echoing the URL.
 */
export function validateSafeDownloadUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "" || rawUrl.length > 8192) {
    throw new SafeDownloadError("invalid_download_url", "The file download URL is missing or malformed.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SafeDownloadError("invalid_download_url", "The file download URL is malformed.");
  }
  if (parsed.protocol !== "https:") {
    throw new SafeDownloadError("invalid_download_url", "Only HTTPS download URLs are permitted.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new SafeDownloadError("invalid_download_url", "Download URLs must not contain embedded credentials.");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new SafeDownloadError("invalid_download_url", "Download URLs must use the standard HTTPS port (443).");
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost) {
    throw new SafeDownloadError("invalid_download_url", "The file download URL has no host.");
  }

  // IPv6 literal (`[...]`)
  if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
    if (isBlockedIpv6(rawHost.slice(1, -1))) {
      throw new SafeDownloadError("invalid_download_url", "Download URL points to a disallowed private or internal address.");
    }
    return parsed;
  }

  const host = rawHost.replace(/\.+$/, "");
  if (!host || /[\s\x00-\x1f]/.test(host)) {
    throw new SafeDownloadError("invalid_download_url", "The file download URL host is invalid.");
  }

  if (isInternalHost(host)) {
    throw new SafeDownloadError("invalid_download_url", "Download URL points to a disallowed internal host.");
  }

  const ipv4 = parseIpv4Dotted(host);
  if (ipv4) {
    if (isBlockedIpv4(ipv4[0], ipv4[1], ipv4[2], ipv4[3])) {
      throw new SafeDownloadError("invalid_download_url", "Download URL points to a disallowed private or internal address.");
    }
    return parsed;
  }

  // Reject bare single-label hostnames (e.g. `redis`, `internal-api`) that lack a public domain dot.
  if (!host.includes(".")) {
    throw new SafeDownloadError("invalid_download_url", "Download URL must use a fully qualified public domain name.");
  }

  return parsed;
}

/** Extract a safe basename from a `Content-Disposition` header if present. */
function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (star?.[1]) {
    try {
      const decoded = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
      const base = decoded.replace(/^.*[/\\]/, "").trim();
      if (base && base !== "." && base !== "..") return base;
    } catch {
      // fall through to plain filename
    }
  }
  const plain = /filename\s*=\s*"([^"\r\n]+)"|filename\s*=\s*([^;\s\r\n]+)/i.exec(header);
  const raw = (plain?.[1] ?? plain?.[2] ?? "").trim();
  const base = raw.replace(/^.*[/\\]/, "").trim();
  return base && base !== "." && base !== ".." ? base : null;
}

export interface SafeFetchedStream {
  stream: ReadableStream<Uint8Array>;
  contentLength: number | null;
  contentType: string | null;
  filename: string | null;
  abort: () => void;
  /** The size error, when the body went over `maxBytes` while streaming (the reader saw only a broken stream). */
  exceeded: () => DownloadTooLargeError | null;
}

/**
 * Fetch a remote file URL with SSRF protection, manual redirect validation, and a streaming byte cap.
 * Never logs or includes the download URL in any thrown error.
 */
export async function safeFetchStream(
  rawUrl: string,
  opts: {
    maxBytes: number;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  },
): Promise<SafeFetchedStream> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  let current = validateSafeDownloadUrl(rawUrl);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new SafeDownloadError("download_timeout", "Downloading the remote file timed out.")), timeoutMs);
  const cleanupTimer = () => clearTimeout(timer);

  let response: Response | null = null;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let res: Response;
      try {
        res = await fetchFn(current.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        cleanupTimer();
        if (err instanceof SafeDownloadError) throw err;
        throw new SafeDownloadError("download_failed", "Could not download the file from the provided host.");
      }

      if (REDIRECT_STATUSES.has(res.status)) {
        await res.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) {
          cleanupTimer();
          throw new SafeDownloadError("invalid_download_url", "Download URL redirected too many times.");
        }
        const loc = res.headers.get("location");
        if (!loc) {
          cleanupTimer();
          throw new SafeDownloadError("download_failed", "Remote file redirect was missing a destination.");
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(loc, current).toString();
        } catch {
          cleanupTimer();
          throw new SafeDownloadError("invalid_download_url", "Remote file redirect destination was invalid.");
        }
        current = validateSafeDownloadUrl(nextUrl);
        continue;
      }

      response = res;
      break;
    }
  } catch (err) {
    cleanupTimer();
    throw err;
  }

  if (!response) {
    cleanupTimer();
    throw new SafeDownloadError("download_failed", "Could not download the file from the provided host.");
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    cleanupTimer();
    throw new SafeDownloadError(
      "download_failed",
      `Remote file host returned HTTP ${response.status}; the link may have expired.`,
      { upstream_status: response.status },
    );
  }

  let contentLength: number | null = null;
  // A content-encoded body is decoded by fetch, so its Content-Length counts the encoded bytes, not what arrives:
  // trust it only for an identity body (the streaming cap below still holds either way).
  const encoding = (response.headers.get("content-encoding") ?? "").trim().toLowerCase();
  const clRaw = encoding === "" || encoding === "identity" ? response.headers.get("content-length") : null;
  if (clRaw !== null && clRaw.trim() !== "") {
    const parsed = Number(clRaw);
    if (Number.isInteger(parsed) && parsed >= 0) {
      if (parsed === 0) {
        await response.body?.cancel().catch(() => {});
        cleanupTimer();
        throw new SafeDownloadError("invalid_query", "The remote file is empty; there is nothing to store.");
      }
      if (parsed > opts.maxBytes) {
        await response.body?.cancel().catch(() => {});
        cleanupTimer();
        throw new DownloadTooLargeError(opts.maxBytes, parsed);
      }
      contentLength = parsed;
    }
  }

  if (!response.body) {
    cleanupTimer();
    throw new SafeDownloadError("download_failed", "Remote file response contained no body.");
  }

  let seen = 0;
  let tooLarge: DownloadTooLargeError | null = null;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      seen += chunk.byteLength;
      if (seen > opts.maxBytes) {
        cleanupTimer();
        const err = new DownloadTooLargeError(opts.maxBytes, seen);
        tooLarge = err;
        controller.abort(err);
        ctrl.error(err);
        return;
      }
      ctrl.enqueue(chunk);
    },
    flush() {
      cleanupTimer();
    },
  });

  const stream = response.body.pipeThrough(limiter);
  return {
    stream,
    contentLength,
    contentType: response.headers.get("content-type"),
    filename: filenameFromContentDisposition(response.headers.get("content-disposition")),
    abort: () => {
      cleanupTimer();
      controller.abort();
    },
    exceeded: () => tooLarge,
  };
}
