// Delivering a sealed push (RFC 8030): POST the bytes with aes128gcm, TTL, Urgency, an optional Topic and VAPID header;
// never follow a redirect (fetch's redirect: "manual", then refused) (a push service that redirects is not where the person registered); sort the answer.
import { validateEndpoint, type EndpointOptions } from "./endpoint.ts";

export const URGENCIES = ["very-low", "low", "normal", "high"] as const;
export type Urgency = (typeof URGENCIES)[number];
/** delivered: 2xx. gone: 404 or 410, unregister it. retryable: 429, 5xx or no answer. rejected: any other answer, a
 *  redirect, or an endpoint refused before sending. */
export type Outcome = "delivered" | "gone" | "retryable" | "rejected";
/** The longest a push service is asked to keep a push: four weeks. */
export const MAX_TTL = 28 * 24 * 3600;
const TOPIC = /^[A-Za-z0-9_-]{1,32}$/;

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

export function classify(status: number): Outcome {
  if (status >= 200 && status < 300) return "delivered";
  if (status === 404 || status === 410) return "gone";
  if (status === 0 || status === 429 || status >= 500) return "retryable";
  return "rejected";
}

/** Send one sealed push. Throws on options that are wrong in code (TTL, urgency, topic); answers everything else. */
export async function postPush(o: PostOptions): Promise<{ outcome: Outcome; status: number; error?: string }> {
  const ttl = o.ttl ?? 86400, urgency = o.urgency ?? "normal";
  if (!Number.isSafeInteger(ttl) || ttl < 0 || ttl > MAX_TTL) throw new RangeError(`ttl is whole seconds from 0 to ${MAX_TTL}`);
  if (!URGENCIES.includes(urgency)) throw new RangeError(`urgency is ${URGENCIES.join(", ")}`);
  if (o.topic !== undefined && !TOPIC.test(o.topic)) throw new RangeError("topic is 1 to 32 of A-Z a-z 0-9 _ -");
  const e = validateEndpoint(o.endpoint, o);
  if (!e.ok) return { outcome: "rejected", status: 0, error: e.error };
  const headers: Record<string, string> = { "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: String(ttl), urgency };
  if (o.topic) headers.topic = o.topic;
  if (o.vapid) headers.authorization = o.vapid;
  try {
    // "manual", not "error": Workers take only follow and manual; either way the redirect's target is never asked
    const res = await (o.fetch ?? globalThis.fetch)(e.value, { method: "POST", headers, body: new Uint8Array(o.body), redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) });
    await res.body?.cancel().catch(() => {});
    // a redirect (a 3xx, or a browser's opaque one) is refused, and not worth retrying: the push service isn't where the
    // person registered
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) return { outcome: "rejected", status: res.status, error: "redirected" };
    return { outcome: classify(res.status), status: res.status };
  } catch {
    // no answer, or a timeout
    return { outcome: "retryable", status: 0 };
  }
}
