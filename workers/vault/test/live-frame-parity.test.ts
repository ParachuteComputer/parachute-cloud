/**
 * Live-query frame PARITY + the pure WS helpers (WS-hibernation migration).
 *
 * The load-bearing assertion: for the shared frame corpus, the WS payload and
 * the SSE `data:` body carry a byte-IDENTICAL serialization of the inner payload
 * (`notes` / `note` / `id`) — the ONLY difference is the `type` discriminator the
 * WS message folds in (and the snapshot `done` chunk flag). Plus unit coverage
 * of Cloud's own helpers: the versioned attachment guards and the revocation
 * tracker. Snapshot chunking and first-message parsing are the engine's
 * (core `live/`, tested there).
 */
import { describe, it, expect } from "vitest";
import { wsFrame } from "@openparachute/core/src/live/index.js";
import { sseFrame } from "../src/live/subscriptions.ts";
import {
  buildPendingAttachment,
  parseAttachment,
  attachmentBytes,
  RevocationTracker,
  WS_ATTACHMENT_VERSION,
  type WsAttachment,
} from "../src/live/ws-subscribe.ts";
import { vaultVerbRank } from "../src/auth.ts";
import { FRAME_CORPUS } from "./fixtures/live-frame-corpus.ts";
import type { RevocationListBody } from "@openparachute/scope-guard";

/** Strip the SSE `data:` body out of a single-event SSE frame. */
function sseDataBody(frame: string): string {
  const line = frame.split("\n").find((l) => l.startsWith("data:"))!;
  return line.slice("data:".length).replace(/^ /, "");
}

describe("live-frame parity — WS payload === SSE data body (+ type discriminator)", () => {
  for (const c of FRAME_CORPUS) {
    it(`${c.name}: identical inner payload across transports`, () => {
      const sse = sseFrame(c.event, c.data);
      const ws = wsFrame(c.event, c.data);

      // SSE frame shape.
      expect(sse).toBe(`event: ${c.event}\ndata: ${JSON.stringify(c.data)}\n\n`);
      // SSE data body parses back to exactly the payload.
      expect(JSON.parse(sseDataBody(sse))).toEqual(c.data);

      // WS message is `{ type, ...data }`.
      const parsedWs = JSON.parse(ws) as Record<string, unknown>;
      expect(parsedWs.type).toBe(c.event);
      const { type, ...rest } = parsedWs;
      void type;
      expect(rest).toEqual(c.data);

      // BYTE parity of the inner payload: whatever value the event carries
      // (`notes` / `note` / `id`) serializes identically in both frames.
      const innerKey = c.event === "snapshot" ? "notes" : c.event === "upsert" ? "note" : "id";
      const innerBytes = JSON.stringify((c.data as Record<string, unknown>)[innerKey]);
      expect(sse.includes(innerBytes)).toBe(true);
      expect(ws.includes(innerBytes)).toBe(true);
    });
  }
});

describe("attachment guards", () => {
  it("buildPendingAttachment stores the raw query + a fresh subId, under the size cap", () => {
    const built = buildPendingAttachment("?tag=watch&path_prefix=meetings/");
    expect("attachment" in built).toBe(true);
    if ("attachment" in built) {
      expect(built.attachment.v).toBe(WS_ATTACHMENT_VERSION);
      expect(built.attachment.state).toBe("pending");
      expect(built.attachment.q).toBe("?tag=watch&path_prefix=meetings/");
      expect(built.attachment.subId.length).toBeGreaterThan(0);
      expect(attachmentBytes(built.attachment)).toBeLessThan(16_384);
    }
  });

  it("a query too large to serialize → tooLarge", () => {
    const huge = "?tag=" + "x".repeat(20_000);
    expect("tooLarge" in buildPendingAttachment(huge)).toBe(true);
  });

  it("parseAttachment rejects absent / wrong-shape / version-mismatch", () => {
    expect(parseAttachment(null)).toBeNull();
    expect(parseAttachment({ state: "ready", q: "?", connectedAt: 1 })).toBeNull(); // no v
    expect(parseAttachment({ v: 999, state: "ready", q: "?", connectedAt: 1 })).toBeNull(); // wrong v
    expect(parseAttachment({ v: WS_ATTACHMENT_VERSION, state: "bogus", q: "?", connectedAt: 1 })).toBeNull();
    expect(parseAttachment({ v: WS_ATTACHMENT_VERSION, state: "ready", q: 5, connectedAt: 1 })).toBeNull();
    const ok: WsAttachment = {
      v: WS_ATTACHMENT_VERSION, state: "ready", q: "?tag=x", scopeRaw: ["vault:v:read"], exp: 123, jti: "j",
      actor: "u", via: "api", clientId: null, connectedAt: 42, subId: "s",
    };
    expect(parseAttachment(ok)).toEqual(ok);
  });
});

describe("vaultVerbRank — re-auth narrow/widen detection", () => {
  it("ranks read < write < admin, and -1 for none", () => {
    expect(vaultVerbRank(["vault:v:read"], "v")).toBe(0);
    expect(vaultVerbRank(["vault:v:write"], "v")).toBe(1);
    expect(vaultVerbRank(["vault:v:admin"], "v")).toBe(2);
    expect(vaultVerbRank(["vault:other:read"], "v")).toBe(-1);
  });
  it("write→read is a narrow (allowed); read→write is a widen (rejected)", () => {
    expect(vaultVerbRank(["vault:v:read"], "v") <= vaultVerbRank(["vault:v:write"], "v")).toBe(true);
    expect(vaultVerbRank(["vault:v:write"], "v") > vaultVerbRank(["vault:v:read"], "v")).toBe(true);
  });
});

describe("RevocationTracker — best-effort, fail-open for authed sockets", () => {
  const listWith = (jtis: string[]): RevocationListBody => ({ generated_at: new Date().toISOString(), jtis });

  it("confirmed-revoked jti → true; clear jti → false", async () => {
    const tracker = new RevocationTracker(async () => listWith(["revoked-1"]));
    expect(await tracker.isRevoked("https://id", "revoked-1")).toBe(true);
    expect(await tracker.isRevoked("https://id", "fine-2")).toBe(false);
  });

  it("fetch failure with no last-good → fail-OPEN (never reports revoked)", async () => {
    const tracker = new RevocationTracker(async () => {
      throw new Error("hub down");
    });
    expect(await tracker.isRevoked("https://id", "anything")).toBe(false);
  });

  it("keeps last-good across a later failure (revoked stays revoked ~1 TTL)", async () => {
    let mode: "good" | "fail" = "good";
    let t = 0;
    const tracker = new RevocationTracker(
      async () => {
        if (mode === "fail") throw new Error("blip");
        return listWith(["revoked-1"]);
      },
      1000,
      () => t,
    );
    expect(await tracker.isRevoked("https://id", "revoked-1")).toBe(true); // good fetch
    mode = "fail";
    t = 2000; // past TTL → refresh attempted, fails → last-good retained
    expect(await tracker.isRevoked("https://id", "revoked-1")).toBe(true);
  });
});
