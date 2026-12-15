// What a push says (the v2 envelope), and how much: each device's `detail` decides whether words ride at all, and any
// words are cut to fit one record (RECORD - 1 bytes of JSON) by their UTF-8 bytes, whole characters only. Words are cut,
// never refused; a push that breaks the envelope's shape is.
import { utf8, type Parsed } from "./bytes.ts";
import { RECORD } from "./seal.ts";

export const KINDS = ["notice", "read", "signal", "test"] as const;
export type Kind = (typeof KINDS)[number];
export const DETAILS = ["none", "sender", "preview"] as const;
/** How much a push to this device says: nothing, who sent it (and its title), or a preview of the body. */
export type Detail = (typeof DETAILS)[number];
/** Silent kinds: they change state on the device (a read, a count) and show nothing. */
export const SILENT: readonly Kind[] = ["read", "signal"];

export type Envelope = {
  v: 2;
  kind: Kind;
  /** what it is about: an opaque id (an applet's, a mailbox's), never words */
  subject: string;
  /** the key it is for: a device whose key changed drops it */
  to: string;
  thread: string;
  id: string;
  ts: number;
  /** where in the thread to open (opaque) */
  at?: string;
  from?: { name: string; vault?: string };
  title?: string;
  body?: string;
  signal?: string;
  count?: number;
  badge?: number;
};

/** Caps on words, in characters (code points), before the byte fit: a title, a body preview, a sender's name. */
export const WORD_LIMITS = { title: 80, body: 200, name: 64 };
/** The most JSON one record carries (the delimiter takes the last byte). */
export const MAX_JSON = RECORD - 1;

export type ShapeOptions = { detail: Detail; limits?: Partial<typeof WORD_LIMITS> };

const TOKEN = /^[A-Za-z0-9_-]{1,64}$/;
const AT = /^[A-Za-z0-9_-]{1,200}$/;
const SUBJECT = /^[A-Za-z0-9_-]{1,128}$/;
const KEYS = ["v", "kind", "subject", "to", "thread", "id", "ts", "at", "from", "title", "body", "signal", "count", "badge"];
const plain = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const line = (x: unknown, max: number): x is string => typeof x === "string" && x.length > 0 && x.length <= max && !/[\u0000-\u001f\u007f]/.test(x);
const counter = (x: unknown) => x === undefined || (Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) <= 1e9);
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** Words as they may travel: well-formed (a lone surrogate becomes U+FFFD), empty as none. */
const words = (s: unknown): string | undefined => (typeof s === "string" && s ? s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd") : undefined);

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
/** The characters a person sees (grapheme clusters; code points where Intl.Segmenter is missing). */
const graphemes = (s: string): string[] => (segmenter ? Array.from(segmenter.segment(s), (g) => g.segment) : Array.from(s));

/** At most `max` code points, whole characters only, with an ellipsis when cut. */
function cap(s: string, max: number): string {
  if (Array.from(s).length <= max) return s;
  let out = "", n = 1;
  for (const g of graphemes(s)) {
    const len = Array.from(g).length;
    if (n + len > max) break;
    out += g;
    n += len;
  }
  return out ? `${out}…` : "";
}

/**
 * Cut words until `render()` fits `max` bytes: each field in order (the first is cut first, to nothing if need be, before
 * the next is touched), by whole characters, with an ellipsis; a field cut to nothing is dropped. Null when even with
 * every field dropped it doesn't fit.
 */
export function fitWords<F extends string>(fields: Record<F, string | undefined>, order: readonly F[], render: (f: Record<F, string | undefined>) => Uint8Array, max = MAX_JSON): Uint8Array | null {
  let out = render(fields);
  for (const f of order) {
    if (out.length <= max) return out;
    const value = fields[f];
    if (value === undefined) continue;
    const gs = graphemes(value);
    // the most characters that fit, with the ellipsis (none: the field goes)
    let lo = 0, hi = gs.length - 1, best: Uint8Array | null = null, kept = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      fields[f] = mid === 0 ? undefined : `${gs.slice(0, mid).join("")}…`;
      const r = render(fields);
      if (r.length <= max) { best = r; kept = mid; lo = mid + 1; } else hi = mid - 1;
    }
    fields[f] = kept === 0 ? undefined : `${gs.slice(0, kept).join("")}…`;
    out = best ?? render(fields);
  }
  return out.length <= max ? out : null;
}

/** Hold an envelope to its shape. */
function check(x: unknown): Parsed<Envelope> {
  if (!plain(x)) return fail("a push is an object");
  const extra = Object.keys(x).find((k) => !KEYS.includes(k));
  if (extra) return fail(`a push has no ${extra}`);
  if (x.v !== 2) return fail("v is 2");
  if (!(KINDS as readonly unknown[]).includes(x.kind)) return fail(`kind is ${KINDS.join(", ")}`);
  // opaque ids, never words: they ride whatever the detail
  if (typeof x.subject !== "string" || !SUBJECT.test(x.subject)) return fail("subject is an opaque id: 1 to 128 of A-Z a-z 0-9 _ -");
  if (typeof x.to !== "string" || !SUBJECT.test(x.to)) return fail("to is the key it is for: 1 to 128 of A-Z a-z 0-9 _ -");
  if (typeof x.thread !== "string" || !TOKEN.test(x.thread)) return fail("thread is 1 to 64 of A-Z a-z 0-9 _ -");
  if (typeof x.id !== "string" || !TOKEN.test(x.id)) return fail("id is 1 to 64 of A-Z a-z 0-9 _ -");
  if (!Number.isSafeInteger(x.ts) || (x.ts as number) < 0) return fail("ts is a whole number of seconds");
  if (x.at !== undefined && (typeof x.at !== "string" || !AT.test(x.at))) return fail("at is 1 to 200 of A-Z a-z 0-9 _ -");
  if (x.from !== undefined) {
    const f = x.from;
    if (!plain(f) || Object.keys(f).some((k) => k !== "name" && k !== "vault") || typeof f.name !== "string" || (f.vault !== undefined && !line(f.vault, 128))) return fail("from is {name, vault?}");
  }
  if (x.title !== undefined && typeof x.title !== "string") return fail("title is text");
  if (x.body !== undefined && typeof x.body !== "string") return fail("body is text");
  if (x.signal !== undefined && (typeof x.signal !== "string" || !TOKEN.test(x.signal))) return fail("signal is 1 to 64 of A-Z a-z 0-9 _ -");
  if (!counter(x.count) || !counter(x.badge)) return fail("count and badge are whole numbers from 0");
  if (x.kind === "signal" && (x.signal === undefined || x.count === undefined)) return fail("a signal push names its signal and count");
  return { ok: true, value: x as Envelope };
}

/** In the envelope's own order, without empty keys: the same push is the same bytes. */
function ordered(e: Envelope): Envelope {
  const out: Record<string, unknown> = {};
  for (const k of KEYS) if ((e as Record<string, unknown>)[k] !== undefined) out[k] = (e as Record<string, unknown>)[k];
  return out as Envelope;
}

/**
 * Shape a v2 push for one device: held to its shape, words let through as its `detail` says (`none`: no from, title or
 * body at all; `sender`: from and title; `preview`: from, title and body), capped (WORD_LIMITS), then cut by UTF-8 bytes
 * until its JSON fits one record: the body first, then the title, then the sender's name. `json` is what to seal.
 */
export function shape(env: unknown, opts: ShapeOptions): Parsed<{ envelope: Envelope; json: Uint8Array }> {
  if (!(DETAILS as readonly unknown[]).includes(opts?.detail)) return fail(`detail is ${DETAILS.join(", ")}`);
  const c = check(env);
  if (!c.ok) return c;
  const limits = { ...WORD_LIMITS, ...opts.limits };
  const { from, title, body, ...rest } = c.value;
  const say = opts.detail !== "none", preview = opts.detail === "preview";
  const w = {
    name: say ? words(from?.name) && cap(words(from?.name)!, limits.name) : undefined,
    title: say ? words(title) && cap(words(title)!, limits.title) : undefined,
    body: preview ? words(body) && cap(words(body)!, limits.body) : undefined,
  };
  const vault = from?.vault;
  const build = (f: typeof w): Envelope => ordered({ ...rest, ...(f.name ? { from: { name: f.name, ...(vault !== undefined ? { vault } : {}) } } : {}), ...(f.title ? { title: f.title } : {}), ...(f.body ? { body: f.body } : {}) });
  const json = fitWords(w, ["body", "title", "name"], (f) => utf8(JSON.stringify(build(f))));
  if (!json) return fail(`the push doesn't fit one record (${MAX_JSON} bytes of JSON) even without words`);
  return { ok: true, value: { envelope: build(w), json } };
}

/** Declarative Web Push (RFC 8030 with WebKit's declarative format): what a browser shows without a service worker. */
export type WebPushMessage = {
  web_push: 8030;
  notification: { title: string; body?: string; navigate: string; tag: string; silent?: true };
  app_badge?: number;
};

export type WebPushOptions = ShapeOptions & {
  /** the notification's title: the app or applet it comes from (never the writer's words) */
  frame: string;
  /** where a tap opens: https (http only to this machine) */
  navigate: string;
  /** browsers that must show every push they get (Safari, Chrome without a service worker): no silent kinds at all */
  visibleOnly?: boolean;
};

/**
 * A push for a browser, as declarative Web Push JSON: the frame is the title; the writer's title (or, without one, the
 * sender's name) is the body's first line, then the body, as `detail` lets them through; cut to one record. With
 * `visibleOnly`, a silent kind (read, signal) gives null: nothing is sent.
 */
export function shapeWebPush(env: unknown, opts: WebPushOptions): Parsed<{ message: WebPushMessage; json: Uint8Array } | null> {
  const s = shape(env, opts);
  if (!s.ok) return s;
  const e = s.value.envelope;
  if (!line(opts.frame, 64)) return fail("frame is one line of up to 64 characters");
  let nav: URL;
  try { nav = new URL(opts.navigate); } catch { return fail("navigate is an address"); }
  const local = nav.hostname === "localhost" || nav.hostname === "127.0.0.1" || nav.hostname === "[::1]";
  if (!(nav.protocol === "https:" || (nav.protocol === "http:" && local)) || nav.username || nav.password) return fail("navigate is an https address");
  const silent = SILENT.includes(e.kind);
  if (silent && opts.visibleOnly) return { ok: true, value: null };
  const text = [e.title ?? e.from?.name, e.body].filter(Boolean).join("\n") || undefined;
  const build = (f: { text: string | undefined }): WebPushMessage => ({
    web_push: 8030,
    notification: { title: opts.frame, ...(f.text ? { body: f.text } : {}), navigate: nav.href, tag: e.thread, ...(silent ? { silent: true as const } : {}) },
    ...(e.badge !== undefined ? { app_badge: e.badge } : {}),
  });
  const f = { text };
  const json = fitWords(f, ["text"], (x) => utf8(JSON.stringify(build(x))));
  if (!json) return fail(`the push doesn't fit one record (${MAX_JSON} bytes of JSON)`);
  return { ok: true, value: { message: build(f), json } };
}
