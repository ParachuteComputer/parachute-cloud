/** base64url without padding (RFC 4648 §5), as Web Push and JWTs write bytes. `decode` throws on anything else. */
export declare const b64u: {
    encode(b: Uint8Array): string;
    decode(s: string): Uint8Array<ArrayBuffer>;
};
export declare const utf8: (s: string) => Uint8Array<ArrayBuffer>;
export declare function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer>;
/** A copy on its own ArrayBuffer, as Web Crypto takes them. */
export declare const own: (b: Uint8Array) => Uint8Array<ArrayBuffer>;
export type Parsed<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: string;
};
