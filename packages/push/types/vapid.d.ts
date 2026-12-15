/** A sender's VAPID keys, base64url: the raw public point (65 bytes, what browsers take as applicationServerKey) and the
 *  private scalar (32 bytes). */
export type VapidKeys = {
    publicKey: string;
    privateKey: string;
};
export type VapidClaims = {
    aud: string;
    exp: number;
    sub: string;
};
/** The longest a token may live (RFC 8292 §2: no more than 24 hours); the default is half that. */
export declare const VAPID_MAX_S: number;
export declare const VAPID_DEFAULT_S: number;
/** `mailto:` an address, or an https URL: how the push service reaches the sender. */
export declare function subjectOk(sub: unknown): sub is string;
export declare function newVapidKeys(): Promise<VapidKeys>;
/**
 * The VAPID header for one push service: `aud` its origin, `exp` at most 24 hours ahead (default 12), `sub` a mailto: or
 * https: contact. `now` and `exp` are Unix seconds.
 */
export declare function vapid(o: {
    endpoint: string;
    subject: string;
    keys: VapidKeys;
    now?: number;
    exp?: number;
}): Promise<{
    token: string;
    header: string;
}>;
/** Check a VAPID header as a push service would: the signature against its own key, ES256, and its claims (`aud` the
 *  endpoint's origin when one is given, `exp` ahead and within 24 hours, `sub` a contact). */
export declare function verifyVapid(header: string, o?: {
    endpoint?: string;
    now?: number;
}): Promise<{
    ok: true;
    claims: VapidClaims;
    publicKey: string;
} | {
    ok: false;
    error: string;
}>;
