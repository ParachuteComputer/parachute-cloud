import { type Parsed } from "./bytes.ts";
import { type Keys, type SealOptions } from "./seal.ts";
import { type Envelope, type ShapeOptions, type WebPushMessage, type WebPushOptions } from "./shape.ts";
import { type VapidKeys } from "./vapid.ts";
type MaybeAsync<T> = T | Promise<T>;
export type Implementation = {
    seal?: (plaintext: Uint8Array, keys: Keys, opts?: SealOptions) => Promise<Uint8Array>;
    shape?: (env: unknown, opts: ShapeOptions) => MaybeAsync<Parsed<{
        envelope: Envelope;
        json: Uint8Array;
    }>>;
    shapeWebPush?: (env: unknown, opts: WebPushOptions) => MaybeAsync<Parsed<{
        message: WebPushMessage;
        json: Uint8Array;
    } | null>>;
    vapid?: (o: {
        endpoint: string;
        subject: string;
        keys: VapidKeys;
        now?: number;
        exp?: number;
    }) => Promise<{
        token: string;
        header: string;
    }>;
};
export type Check = {
    name: string;
    ok: boolean;
    detail?: string;
};
/** Run every check. `ok` is true only when all of them pass. */
export declare function conformance(impl?: Implementation): Promise<{
    ok: boolean;
    checks: Check[];
}>;
export {};
