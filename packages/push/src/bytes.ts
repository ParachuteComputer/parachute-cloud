// Bytes without Node: base64url both ways, joining, and the text codec. Runs the same in Workers, Bun, Node and browsers.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));

/** base64url without padding (RFC 4648 §5), as Web Push and JWTs write bytes. `decode` throws on anything else. */
export const b64u = {
  encode(b: Uint8Array): string {
    let out = "";
    for (let i = 0; i < b.length; i += 3) {
      const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
      out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63];
      if (i + 1 < b.length) out += ALPHABET[(n >> 6) & 63];
      if (i + 2 < b.length) out += ALPHABET[n & 63];
    }
    return out;
  },
  decode(s: string): Uint8Array<ArrayBuffer> {
    if (s.length % 4 === 1) throw new TypeError("not base64url");
    const out = new Uint8Array(Math.floor((s.length * 3) / 4));
    let bits = 0, acc = 0, j = 0;
    for (const c of s) {
      const v = INDEX.get(c);
      if (v === undefined) throw new TypeError("not base64url");
      acc = (acc << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[j++] = (acc >> bits) & 255;
      }
    }
    return out;
  },
};

export const utf8 = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A copy on its own ArrayBuffer, as Web Crypto takes them. */
export const own = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
