// Sealing a push (RFC 8291, with RFC 8188's aes128gcm): one record, to the receiver's P-256 key and 16-byte auth secret,
// so a push service sees only its size and time. By default every push is padded to one size (SEALED_BYTES), so even
// its size says nothing about what it carries. Web Crypto only.
import { b64u, concat, own, utf8 } from "./bytes.ts";

/** The header: 16-byte salt, 4-byte record size, 1-byte key id length, the sender's 65-byte P-256 public key. */
export const HEADER = 86;
/** One record's plaintext: the message, the 0x02 delimiter, then zeros. */
export const RECORD = 1536;
/** AES-GCM's tag. */
export const TAG = 16;
/** Every push sealed with the default padding is exactly this long: 86 + 1536 + 16 = 1638 bytes. */
export const SEALED_BYTES = HEADER + RECORD + TAG;
/** The record size the header states (as the gateway always sent): the one record fits well inside it. */
export const RS = 4096;
/** The most a push service must take (RFC 8030 §7.2, RFC 8291 §4): 4,096 bytes of payload, header and tag included. */
export const MAX_SEALED = 4096;

/** A receiver's keys as a registration (a browser's PushSubscription, the UnifiedPush connector) carries them: an
 *  uncompressed P-256 point and a 16-byte secret, base64url. */
export type Keys = { p256dh: string; auth: string };
/** The receiver's own side, for opening: its private key (a CryptoKey, or the 32-byte scalar), public point and secret. */
export type Receiver = { privateKey: CryptoKey | Uint8Array; publicKey: Uint8Array; auth: Uint8Array };

export type SealOptions = {
  /** The record's length, plaintext + delimiter + zeros (default RECORD, giving SEALED_BYTES); null for none (RFC 8291's
   *  example has none). A message too long for it is refused, never sealed to another size. */
  pad?: number | null;
  /** Fixed salt and sender key: for test vectors only. */
  salt?: Uint8Array;
  sender?: { privateKey: Uint8Array; publicKey: Uint8Array };
};

const subtle = () => globalThis.crypto.subtle;
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

/** A P-256 private key from its scalar and public point (Web Crypto imports private EC keys as JWK, not raw). */
export function importP256(d: Uint8Array, pub: Uint8Array, alg: EcKeyImportParams, usages: KeyUsage[]): Promise<CryptoKey> {
  if (d.length !== 32 || pub.length !== 65 || pub[0] !== 4) throw new TypeError("a P-256 key is a 32-byte scalar and a 65-byte point");
  return subtle().importKey("jwk", { kty: "EC", crv: "P-256", d: b64u.encode(d), x: b64u.encode(pub.slice(1, 33)), y: b64u.encode(pub.slice(33)), ext: true }, alg, true, usages);
}

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await subtle().importKey("raw", own(ikm), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt: own(salt), info: own(info) }, key, bytes * 8));
}

async function derive(secret: Uint8Array, auth: Uint8Array, uaPublic: Uint8Array, asPublic: Uint8Array, salt: Uint8Array) {
  const ikm = await hkdf(secret, auth, concat(utf8("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hkdf(ikm, salt, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, utf8("Content-Encoding: nonce\0"), 12);
  return { key: await subtle().importKey("raw", cek, "AES-GCM", false, ["encrypt", "decrypt"]), nonce };
}

const asBytes = (x: string | Uint8Array) => (typeof x === "string" ? b64u.decode(x) : own(x));

/** Seal one push to a receiver's keys. Default: padded to RECORD, so the result is exactly SEALED_BYTES. */
export async function seal(plaintext: Uint8Array, keys: Keys | { p256dh: Uint8Array; auth: Uint8Array }, opts: SealOptions = {}): Promise<Uint8Array> {
  const uaPublic = asBytes(keys.p256dh), auth = asBytes(keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || auth.length !== 16) throw new TypeError("keys are a 65-byte P-256 point and a 16-byte secret");
  const pad = opts.pad === undefined ? RECORD : opts.pad;
  if (pad !== null && (!Number.isInteger(pad) || pad < 1 || HEADER + pad + TAG > MAX_SEALED)) throw new RangeError(`pad is a record length from 1 to ${MAX_SEALED - HEADER - TAG}`);
  if (pad !== null && plaintext.length + 1 > pad) throw new RangeError(`plaintext too long for one record of ${pad} bytes (at most ${pad - 1})`);
  if (pad === null && HEADER + plaintext.length + 1 + TAG > MAX_SEALED) throw new RangeError(`plaintext too long for one push (at most ${MAX_SEALED - HEADER - TAG - 1} bytes)`);
  const record = new Uint8Array(pad ?? plaintext.length + 1);
  record.set(plaintext);
  record[plaintext.length] = 2;

  const ua = await subtle().importKey("raw", uaPublic, ECDH, false, []);
  let senderKey: CryptoKey, asPublic: Uint8Array;
  if (opts.sender) {
    senderKey = await importP256(opts.sender.privateKey, opts.sender.publicKey, ECDH, ["deriveBits"]);
    asPublic = own(opts.sender.publicKey);
  } else {
    const pair = (await subtle().generateKey(ECDH, true, ["deriveBits"])) as CryptoKeyPair;
    senderKey = pair.privateKey;
    asPublic = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  }
  const salt = opts.salt ? own(opts.salt) : globalThis.crypto.getRandomValues(new Uint8Array(16));
  if (salt.length !== 16) throw new TypeError("salt is 16 bytes");
  const secret = new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: ua }, senderKey, 256));
  const { key, nonce } = await derive(secret, auth, uaPublic, asPublic, salt);
  const body = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, key, record));
  const header = new Uint8Array(21 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RS);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, body);
}

/** The receiver's side: for tests, conformance, and anyone checking what a push carries. Throws when it doesn't open. */
export async function open(sealed: Uint8Array, receiver: Receiver): Promise<Uint8Array> {
  if (sealed.length < 21) throw new TypeError("too short for a header");
  const rs = new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength).getUint32(16), idlen = sealed[20];
  if (idlen !== 65 || sealed.length < 21 + idlen + TAG + 1) throw new TypeError("too short for a sealed push");
  const salt = sealed.slice(0, 16), asPublic = sealed.slice(21, 21 + idlen), body = sealed.slice(21 + idlen);
  if (rs < 18 || body.length > rs) throw new TypeError("more than one record");
  const priv = receiver.privateKey instanceof Uint8Array ? await importP256(receiver.privateKey, receiver.publicKey, ECDH, ["deriveBits"]) : receiver.privateKey;
  const as = await subtle().importKey("raw", asPublic, ECDH, false, []);
  const secret = new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: as }, priv, 256));
  const { key, nonce } = await derive(secret, receiver.auth, receiver.publicKey, asPublic, salt);
  const padded = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, key, body));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (padded[end] !== 2) throw new TypeError("not a last record");
  return padded.slice(0, end);
}

/** A fresh receiver (as a browser or the connector makes one): its keys to register, its side to open, and the raw
 *  private scalar (for checking with another implementation). */
export async function newReceiver(): Promise<{ keys: Keys; receiver: Receiver; privateRaw: Uint8Array }> {
  const pair = (await subtle().generateKey(ECDH, true, ["deriveBits"])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  const jwk = await subtle().exportKey("jwk", pair.privateKey);
  const auth = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return { keys: { p256dh: b64u.encode(publicKey), auth: b64u.encode(auth) }, receiver: { privateKey: pair.privateKey, publicKey, auth }, privateRaw: b64u.decode(jwk.d!) };
}

// P-256 (SEC 2): y² = x³ − 3x + b over the prime p
const P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const big = (b: Uint8Array) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);

/** Is this an uncompressed P-256 point on the curve? Synchronous, so a registration can be checked as it is parsed. */
export function onP256(pub: Uint8Array): boolean {
  if (pub.length !== 65 || pub[0] !== 4) return false;
  const x = big(pub.subarray(1, 33)), y = big(pub.subarray(33));
  if (x >= P || y >= P) return false;
  return (y * y) % P === (((x * x * x - 3n * x + B) % P) + P) % P;
}

/** The receiver's keys as a registration carries them: an uncompressed P-256 point on the curve and a 16-byte secret. */
export function keysOk(k: unknown): k is Keys {
  if (!k || typeof k !== "object") return false;
  const { p256dh, auth } = k as Record<string, unknown>;
  if (typeof p256dh !== "string" || typeof auth !== "string" || !/^[A-Za-z0-9_-]+$/.test(p256dh) || !/^[A-Za-z0-9_-]+$/.test(auth)) return false;
  try {
    return b64u.decode(auth).length === 16 && onP256(b64u.decode(p256dh));
  } catch {
    return false;
  }
}
