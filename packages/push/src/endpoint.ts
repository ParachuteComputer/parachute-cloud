// Where a push may be sent (the gateway's rules, services/push-gateway/src/urls.ts `endpointOk`): https to a public host,
// at most 1024 characters, no name, password or fragment; plain http only to this machine, and only when asked (tests).
// An address written as the host is checked against private ranges here; a name is the caller's to resolve and check
// (the gateway checks again after DNS), or its `guard` hook's.
import type { Parsed } from "./bytes.ts";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

// [first address, prefix length]: this machine, private networks, link-local, CGNAT, unspecified, multicast and reserved
const V4: [number, number][] = [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]].map(([a, p]) => [v4(a as string)!, p as number]);
// and the IPv6 forms that carry an IPv4 address (compatible, NAT64, 6to4, Teredo), discard, unique local, link- and site-local, multicast
const V6: [bigint, number][] = [["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["::1", 128]].map(([a, p]) => [v6(a as string)!, p as number]);

function v4(s: string): number | null {
  // no leading zeros (as Node's isIP): 012 is octal to some parsers
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return parts.reduce((n, p) => n * 256 + p, 0);
}

function v6(s: string): bigint | null {
  if (!s.includes(":") || /[^0-9a-fA-F:.]/.test(s)) return null;
  // an IPv4 tail (::ffff:10.0.0.1) as its two groups
  const dot = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dot) {
    const n = v4(dot[1]);
    if (n === null || !s.slice(0, dot.index).endsWith(":")) return null;
    s = `${s.slice(0, dot.index)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (h: string) => (h === "" ? [] : h.split(":").map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const head = parse(halves[0]), back = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - back.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array<number>(halves.length === 2 ? fill : 0).fill(0), ...back];
  if (groups.some((g) => Number.isNaN(g))) return null;
  return groups.reduce((n: bigint, g: number) => (n << 16n) | BigInt(g), 0n);
}

const inV4 = (n: number) => V4.some(([a, p]) => p === 0 || Math.floor(n / 2 ** (32 - p)) === Math.floor(a / 2 ** (32 - p)));
const inV6 = (n: bigint) => V6.some(([a, p]) => n >> BigInt(128 - p) === a >> BigInt(128 - p));

/** Is this IP address one no push should go to? An IPv4-mapped IPv6 address is checked as its IPv4 address. Anything
 *  that isn't an IP address counts as private (refused). */
export function isPrivateIp(ip: string): boolean {
  const a = v4(ip);
  if (a !== null) return inV4(a);
  const b = v6(ip.replace(/^\[|\]$/g, ""));
  if (b === null) return true;
  if (b >> 32n === 0xffffn) return inV4(Number(b & 0xffffffffn));
  return inV6(b);
}

/** Is this host written as an IP address (as URL leaves it: dotted IPv4, bracketed IPv6)? */
export const isIpLiteral = (host: string) => v4(host) !== null || v6(host.replace(/^\[|\]$/g, "")) !== null;

export type EndpointOptions = {
  /** plain http to this machine, and loopback addresses: for tests only */
  allowLoopback?: boolean;
  /** the caller's own rules, checked after the scheme and before the private-address check: "allow" (a push server
   *  the operator trusts on a private network), "refuse" (a host it must never reach), or undefined (no opinion) */
  guard?: (u: URL) => "allow" | "refuse" | undefined;
};

/** A push endpoint, normalised (URL's href), or why it isn't one. */
export function validateEndpoint(raw: unknown, o: EndpointOptions = {}): Parsed<string> {
  const no = (error: string) => ({ ok: false as const, error });
  if (typeof raw !== "string" || raw.length > 1024 || /[\s\u0000-\u001f\u007f]/.test(raw)) return no("endpoint is one URL");
  let u: URL;
  try { u = new URL(raw); } catch { return no("endpoint is one URL"); }
  if (u.username || u.password || u.hash) return no("endpoint can't carry a name, password or fragment");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const loop = LOOPBACK.has(u.hostname) || LOOPBACK.has(host);
  if (u.protocol === "http:" && !(o.allowLoopback && loop)) return no("endpoint must be https");
  if (u.protocol !== "https:" && u.protocol !== "http:") return no("endpoint must be https");
  const g = o.guard?.(u);
  if (g === "refuse") return no("endpoint refused");
  if (g === "allow") return { ok: true, value: u.href };
  if (!(o.allowLoopback && loop) && (loop || (isIpLiteral(host) && isPrivateIp(host)))) return no("endpoint can't be on a private network");
  return { ok: true, value: u.href };
}
