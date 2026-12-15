/** The header: 16-byte salt, 4-byte record size, 1-byte key id length, the sender's 65-byte P-256 public key. */
export declare const HEADER = 86;
/** One record's plaintext: the message, the 0x02 delimiter, then zeros. */
export declare const RECORD = 1536;
/** AES-GCM's tag. */
export declare const TAG = 16;
/** Every push sealed with the default padding is exactly this long: 86 + 1536 + 16 = 1638 bytes. */
export declare const SEALED_BYTES: number;
/** The record size the header states (as the gateway always sent): the one record fits well inside it. */
export declare const RS = 4096;
/** The most a push service must take (RFC 8030 §7.2, RFC 8291 §4): 4,096 bytes of payload, header and tag included. */
export declare const MAX_SEALED = 4096;
/** A receiver's keys as a registration (a browser's PushSubscription, the UnifiedPush connector) carries them: an
 *  uncompressed P-256 point and a 16-byte secret, base64url. */
export type Keys = {
    p256dh: string;
    auth: string;
};
/** The receiver's own side, for opening: its private key (a CryptoKey, or the 32-byte scalar), public point and secret. */
export type Receiver = {
    privateKey: CryptoKey | Uint8Array;
    publicKey: Uint8Array;
    auth: Uint8Array;
};
export type SealOptions = {
    /** The record's length, plaintext + delimiter + zeros (default RECORD, giving SEALED_BYTES); null for none (RFC 8291's
     *  example has none). A message too long for it is refused, never sealed to another size. */
    pad?: number | null;
    /** Fixed salt and sender key: for test vectors only. */
    salt?: Uint8Array;
    sender?: {
        privateKey: Uint8Array;
        publicKey: Uint8Array;
    };
};
/** A P-256 private key from its scalar and public point (Web Crypto imports private EC keys as JWK, not raw). */
export declare function importP256(d: Uint8Array, pub: Uint8Array, alg: EcKeyImportParams, usages: KeyUsage[]): Promise<CryptoKey>;
/** Seal one push to a receiver's keys. Default: padded to RECORD, so the result is exactly SEALED_BYTES. */
export declare function seal(plaintext: Uint8Array, keys: Keys | {
    p256dh: Uint8Array;
    auth: Uint8Array;
}, opts?: SealOptions): Promise<Uint8Array>;
/** The receiver's side: for tests, conformance, and anyone checking what a push carries. Throws when it doesn't open. */
export declare function open(sealed: Uint8Array, receiver: Receiver): Promise<Uint8Array>;
/** A fresh receiver (as a browser or the connector makes one): its keys to register, its side to open, and the raw
 *  private scalar (for checking with another implementation). */
export declare function newReceiver(): Promise<{
    keys: Keys;
    receiver: Receiver;
    privateRaw: Uint8Array;
}>;
/** Is this an uncompressed P-256 point on the curve? Synchronous, so a registration can be checked as it is parsed. */
export declare function onP256(pub: Uint8Array): boolean;
/** The receiver's keys as a registration carries them: an uncompressed P-256 point on the curve and a 16-byte secret. */
export declare function keysOk(k: unknown): k is Keys;
