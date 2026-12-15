import { type Parsed } from "./bytes.ts";
export declare const KINDS: readonly ["notice", "read", "signal", "test"];
export type Kind = (typeof KINDS)[number];
export declare const DETAILS: readonly ["none", "sender", "preview"];
/** How much a push to this device says: nothing, who sent it (and its title), or a preview of the body. */
export type Detail = (typeof DETAILS)[number];
/** Silent kinds: they change state on the device (a read, a count) and show nothing. */
export declare const SILENT: readonly Kind[];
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
    from?: {
        name: string;
        vault?: string;
    };
    title?: string;
    body?: string;
    signal?: string;
    count?: number;
    badge?: number;
};
/** Caps on words, in characters (code points), before the byte fit: a title, a body preview, a sender's name. */
export declare const WORD_LIMITS: {
    title: number;
    body: number;
    name: number;
};
/** The most JSON one record carries (the delimiter takes the last byte). */
export declare const MAX_JSON: number;
export type ShapeOptions = {
    detail: Detail;
    limits?: Partial<typeof WORD_LIMITS>;
};
/**
 * Cut words until `render()` fits `max` bytes: each field in order (the first is cut first, to nothing if need be, before
 * the next is touched), by whole characters, with an ellipsis; a field cut to nothing is dropped. Null when even with
 * every field dropped it doesn't fit.
 */
export declare function fitWords<F extends string>(fields: Record<F, string | undefined>, order: readonly F[], render: (f: Record<F, string | undefined>) => Uint8Array, max?: number): Uint8Array | null;
/**
 * Shape a v2 push for one device: held to its shape, words let through as its `detail` says (`none`: no from, title or
 * body at all; `sender`: from and title; `preview`: from, title and body), capped (WORD_LIMITS), then cut by UTF-8 bytes
 * until its JSON fits one record: the body first, then the title, then the sender's name. `json` is what to seal.
 */
export declare function shape(env: unknown, opts: ShapeOptions): Parsed<{
    envelope: Envelope;
    json: Uint8Array;
}>;
/** Declarative Web Push (RFC 8030 with WebKit's declarative format): what a browser shows without a service worker. */
export type WebPushMessage = {
    web_push: 8030;
    notification: {
        title: string;
        body?: string;
        navigate: string;
        tag: string;
        silent?: true;
    };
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
export declare function shapeWebPush(env: unknown, opts: WebPushOptions): Parsed<{
    message: WebPushMessage;
    json: Uint8Array;
} | null>;
