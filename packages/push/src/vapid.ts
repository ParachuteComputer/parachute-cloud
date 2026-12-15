// VAPID (RFC 8292): the sender says who it is to a push service with an ES256 JWT (RFC 7515: the signature is the raw
// 64-byte r||s, which is what Web Crypto's ECDSA gives) and its public key: `Authorization: vapid t=<jwt>, k=<key>`.
import { b64u, own, utf8 } from "./bytes.ts";
import { importP256 } from "./seal.ts";

/** A sender's VAPID keys, base64url: the raw public point (65 bytes, what browsers take as applicationServerKey) and the
 *  private scalar (32 bytes). */
export type VapidKeys = { publicKey: string; privateKey: string };
export type VapidClaims = { aud: string; exp: number; sub: string };

const ES256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
/** The longest a token may live (RFC 8292 §2: no more than 24 hours); the default is half that. */
export const VAPID_MAX_S = 24 * 3600;
export const VAPID_DEFAULT_S = 12 * 3600;

const subtle = () => globalThis.crypto.subtle;
const json = (x: unknown) => b64u.encode(utf8(JSON.stringify(x)));

/** `mailto:` an address, or an https URL: how the push service reaches the sender. */
export function subjectOk(sub: unknown): sub is string {
  if (typeof sub !== "string" || sub.length > 512 || /\s/.test(sub)) return false;
  if (/^mailto:[^@]+@[^@]+$/.test(sub)) return true;
  try { return new URL(sub).protocol === "https:"; } catch { return false; }
}

/** The audience: the push service's origin, from an endpoint on https (http only to this machine, for tests). */
function audience(endpoint: string): string {
  let u: URL;
  try { u = new URL(endpoint); } catch { throw new TypeError("endpoint is an address"); }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (!(u.protocol === "https:" || (u.protocol === "http:" && local))) throw new TypeError("endpoint must be https");
  return u.origin;
}

export async function newVapidKeys(): Promise<VapidKeys> {
  const pair = (await subtle().generateKey(ES256, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  const jwk = await subtle().exportKey("jwk", pair.privateKey);
  return { publicKey: b64u.encode(pub), privateKey: jwk.d! };
}

/**
 * The VAPID header for one push service: `aud` its origin, `exp` at most 24 hours ahead (default 12), `sub` a mailto: or
 * https: contact. `now` and `exp` are Unix seconds.
 */
export async function vapid(o: { endpoint: string; subject: string; keys: VapidKeys; now?: number; exp?: number }): Promise<{ token: string; header: string }> {
  const aud = audience(o.endpoint);
  if (!subjectOk(o.subject)) throw new TypeError("sub is mailto: an address or an https URL");
  const now = o.now ?? Math.floor(Date.now() / 1000);
  const exp = o.exp ?? now + VAPID_DEFAULT_S;
  if (!Number.isSafeInteger(exp) || exp <= now || exp > now + VAPID_MAX_S) throw new RangeError("exp is a whole second within the next 24 hours");
  const key = await importP256(b64u.decode(o.keys.privateKey), b64u.decode(o.keys.publicKey), ES256, ["sign"]);
  const input = `${json({ typ: "JWT", alg: "ES256" })}.${json({ aud, exp, sub: o.subject })}`;
  const sig = new Uint8Array(await subtle().sign(SIGN, key, utf8(input)));
  const token = `${input}.${b64u.encode(sig)}`;
  return { token, header: `vapid t=${token}, k=${o.keys.publicKey}` };
}

/** Check a VAPID header as a push service would: the signature against its own key, ES256, and its claims (`aud` the
 *  endpoint's origin when one is given, `exp` ahead and within 24 hours, `sub` a contact). */
export async function verifyVapid(header: string, o: { endpoint?: string; now?: number } = {}): Promise<{ ok: true; claims: VapidClaims; publicKey: string } | { ok: false; error: string }> {
  const no = (error: string) => ({ ok: false as const, error });
  const m = /^vapid t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+), ?k=([A-Za-z0-9_-]+)$/.exec(header);
  if (!m) return no("not a vapid header");
  try {
    const head = JSON.parse(new TextDecoder().decode(b64u.decode(m[1])));
    if (head?.alg !== "ES256") return no("alg is ES256");
    const sig = b64u.decode(m[3]), pub = b64u.decode(m[4]);
    if (sig.length !== 64 || pub.length !== 65) return no("signature or key the wrong length");
    const key = await subtle().importKey("raw", own(pub), ES256, false, ["verify"]);
    if (!(await subtle().verify(SIGN, key, sig, utf8(`${m[1]}.${m[2]}`)))) return no("signature doesn't verify");
    const claims = JSON.parse(new TextDecoder().decode(b64u.decode(m[2]))) as VapidClaims;
    const now = o.now ?? Math.floor(Date.now() / 1000);
    if (typeof claims?.aud !== "string" || (o.endpoint !== undefined && claims.aud !== audience(o.endpoint))) return no("aud isn't this push service");
    if (!Number.isSafeInteger(claims.exp) || claims.exp <= now || claims.exp > now + VAPID_MAX_S) return no("exp is past or more than 24 hours ahead");
    if (!subjectOk(claims.sub)) return no("sub isn't a contact");
    return { ok: true, claims, publicKey: m[4] };
  } catch (e) {
    return no(`not a vapid token (${(e as Error).message})`);
  }
}
