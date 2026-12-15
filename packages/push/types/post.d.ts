import { type EndpointOptions } from "./endpoint.ts";
export declare const URGENCIES: readonly ["very-low", "low", "normal", "high"];
export type Urgency = (typeof URGENCIES)[number];
/** delivered: 2xx. gone: 404 or 410, unregister it. retryable: 429, 5xx or no answer. rejected: any other answer, a
 *  redirect, or an endpoint refused before sending. */
export type Outcome = "delivered" | "gone" | "retryable" | "rejected";
/** The longest a push service is asked to keep a push: four weeks. */
export declare const MAX_TTL: number;
export type PostOptions = EndpointOptions & {
    endpoint: string;
    /** sealed bytes (seal) */
    body: Uint8Array;
    /** seconds the push service keeps it for a device that's away (default a day) */
    ttl?: number;
    urgency?: Urgency;
    /** replaces an undelivered push with the same topic: an opaque thread id, never words (1 to 32 of A-Z a-z 0-9 _ -) */
    topic?: string;
    /** the whole Authorization value (vapid().header) */
    vapid?: string;
    /** a fetch to use (default globalThis.fetch) */
    fetch?: typeof fetch;
    timeoutMs?: number;
};
export declare function classify(status: number): Outcome;
/** Send one sealed push. Throws on options that are wrong in code (TTL, urgency, topic); answers everything else. */
export declare function postPush(o: PostOptions): Promise<{
    outcome: Outcome;
    status: number;
    error?: string;
}>;
