/**
 * Voice-transcription DO pipeline (cloud#56) — the eternal-spinner fix,
 * end-to-end through the DO alarm.
 *
 * The bug: a `transcribe:true` attachment link against a cloud vault used to
 * no-op, so the note kept `_Transcript pending._` and Notes' "Transcribing…"
 * chip spun forever. Here the flag arms the DO alarm, which drains pending
 * attachments through an INJECTED stub provider (no live Workers AI binding)
 * and surgically resolves the note to text or a terminal marker — proving the
 * spinner always terminates.
 *
 * Pins: plan gating (free = disabled = honest unavailable; voice = enabled +
 * metered), the monthly soft cap, placeholder replacement, duration metering,
 * and `until_transcribed` retention (R2 audio dropped + storage meter freed).
 */
import { SELF, env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { base, freshVault, mintToken, op, OP } from "./helpers.ts";
import { r2Key } from "../src/rest/storage-constants.ts";
import type { TranscriptionProvider, TranscribeInput, TranscribeResult } from "@openparachute/core/src/transcription/provider.ts";
import { TranscriptionError } from "@openparachute/core/src/transcription/provider.ts";
import { MAX_TRANSCRIBE_BYTES, WorkersAiProvider } from "../src/transcription/workers-ai.ts";
import { HttpTranscriptionProvider } from "../src/transcription/http.ts";
import type { TextGeneratorLike } from "../src/transcription/cleanup.ts";
import { WorkersAiEmbeddingProvider } from "../src/embedding/workers-ai.ts";

/** First-party admin token — exactly what identity's plan push mints. */
function firstPartyToken(vault: string): Promise<string> {
  return mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID });
}

/** Push the voice entitlement the way the Identity Worker's plan apply does. */
async function pushEntitlement(vault: string, enabled: boolean, minutesLimit: number): Promise<void> {
  const res = await SELF.fetch(`${base(vault)}/api/internal/config`, {
    method: "PUT",
    headers: { authorization: `Bearer ${await firstPartyToken(vault)}`, "content-type": "application/json" },
    body: JSON.stringify({ transcription: { enabled, minutes_limit: minutesLimit } }),
  });
  if (res.status !== 200) throw new Error(`pushEntitlement → ${res.status}: ${await res.text()}`);
}

/** Upload audio bytes; returns the vault-relative storage path. */
async function uploadAudio(vault: string, bytes: Uint8Array): Promise<string> {
  const form = new FormData();
  form.set("file", new File([bytes], "memo.webm", { type: "audio/webm" }));
  const up = await op(vault, "/api/storage/upload", { method: "POST", body: form });
  if (up.status !== 201) throw new Error(`uploadAudio → ${up.status}: ${await up.text()}`);
  return ((await up.json()) as { path: string }).path;
}

/** A voice-memo note (placeholder body) + its uploaded audio, linked with
 *  transcribe:true (which stamps pending + arms the alarm). Returns ids. */
async function setupVoiceNote(
  vault: string,
  audioBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
): Promise<{ noteId: string; audioPath: string }> {
  const path = await uploadAudio(vault, audioBytes);
  // Body mirrors notes-ui memoNoteContent (parachute-surface): the embed is a
  // BARE filename, never the slashed storage path — the pipeline reads the
  // attachment's R2 path, not the embed.
  const noteRes = await op(vault, "/api/notes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: `# 🎙️ Voice memo\n\n_Transcript pending._\n\n![[memo.webm]]\n` }),
  });
  const note = (await noteRes.json()) as { id: string };
  const link = await op(vault, `/api/notes/${note.id}/attachments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, mimeType: "audio/webm", transcribe: true }),
  });
  if (link.status !== 201) throw new Error(`link → ${link.status}: ${await link.text()}`);
  return { noteId: note.id, audioPath: path };
}

/** A stub provider — returns a scripted result, or throws a scripted error. */
function stubProvider(script: (input: TranscribeInput) => TranscribeResult): TranscriptionProvider {
  return {
    name: "test-stub",
    async available() {
      return { ok: true };
    },
    async transcribe(input) {
      return script(input);
    },
  };
}

/** The vault's DO stub (base-typed to avoid deep VaultDO type instantiation). */
function doStub(vault: string): DurableObjectStub {
  return env.VAULT.get(env.VAULT.idFromName(vault)) as unknown as DurableObjectStub;
}

/**
 * Inject a stub provider and run ONE alarm pass deterministically through
 * `runDurableObjectAlarm` (cloud#171 de-flake) — NOT a direct `inst.alarm()`
 * call. The setup calls above this (uploadAudio, the note POST, the
 * attachment link) each arm the DO's real alarm via `ctx.storage.setAlarm`;
 * under FULL-suite `vitest-pool-workers` concurrency the pool can deliver
 * that armed alarm on its OWN, opportunistically, genuinely CONCURRENTLY
 * with a direct method call on the same live instance (`runInDurableObject`
 * bypasses the runtime's own alarm-dispatch bookkeeping entirely, so a
 * direct `inst.alarm()` call is a SEPARATE path into the same method,
 * raceable against the runtime-delivered one) — two overlapping `alarm()`
 * invocations both reading `transcribe_status: "pending"` before either
 * writes back, double-metering the one audio sample (cloud#171: 596 vs 598
 * minutes). `runDurableObjectAlarm(stub)` is the harness's OWN sanctioned
 * mechanism for triggering a DO's alarm — "immediately runs AND REMOVES" the
 * scheduled alarm as one operation, the same single-flight delivery the
 * runtime's opportunistic firing itself uses, so driving it explicitly here
 * doesn't open a SECOND competing path the way a direct call does. Setting
 * the stub and a FRESH `setAlarm(now)` immediately before calling it
 * (re-arming defensively, in case an earlier opportunistic delivery already
 * consumed whatever setup armed) keeps this deterministic even if a prior
 * wake already ran with stale state. (`VaultDO.alarm()` ALSO gained its own
 * synchronous reentrancy guard as defense in depth — see `alarmRunning`'s doc
 * in vault-do.ts.)
 */
async function runAlarmWith(vault: string, provider: TranscriptionProvider): Promise<void> {
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    inst.__setTestProvider(provider);
    await inst.ctx.storage.setAlarm(Date.now());
  });
  await runDurableObjectAlarm(doStub(vault));
}

/** A stub cleanup text generator — returns a scripted `{ response }` (or throws). */
function stubCleanup(script: (raw: string) => { response?: unknown }): TextGeneratorLike {
  return {
    async run(_model, inputs) {
      const raw = inputs.messages.find((m) => m.role === "user")?.content ?? "";
      return script(raw) as { response?: unknown } & Record<string, unknown>;
    },
  };
}

/** Run one alarm pass with BOTH a stub provider and a stub cleanup generator
 *  injected (the cleanup pass otherwise soft-fails to raw under the test env).
 *  Same opportunistic-firing race as `runAlarmWith` (cloud#171), same fix
 *  (drive via `runDurableObjectAlarm`, not a direct `inst.alarm()` call). */
async function runAlarmWithCleanup(
  vault: string,
  provider: TranscriptionProvider,
  cleanup: TextGeneratorLike,
): Promise<void> {
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    inst.__setTestProvider(provider);
    inst.__setTestCleanup(cleanup);
    await inst.ctx.storage.setAlarm(Date.now());
  });
  await runDurableObjectAlarm(doStub(vault));
}

/** Read a note's stored metadata straight from the DO store (bypasses REST
 *  metadata filtering) so we can assert `raw_transcript` is preserved. */
async function noteMetaViaStore(vault: string, id: string): Promise<Record<string, unknown>> {
  let meta: Record<string, unknown> = {};
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    const note = await inst.store.getNote(id);
    meta = (note?.metadata as Record<string, unknown>) ?? {};
  });
  return meta;
}

async function noteBody(vault: string, id: string): Promise<string> {
  const res = await op(vault, `/api/notes/${id}`);
  return ((await res.json()) as { content: string }).content;
}

async function attachments(vault: string, noteId: string): Promise<any[]> {
  return (await (await op(vault, `/api/notes/${noteId}/attachments`)).json()) as any[];
}

/** Clear a pending attachment's backoff so the next alarm treats it as due
 *  (fast-forwards past the exponential backoff the retry path sets). */
async function clearBackoff(vault: string, attId: string): Promise<void> {
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    const att = await inst.store.getAttachment(attId);
    const meta = { ...(att.metadata ?? {}) };
    delete meta.transcribe_backoff_until;
    await inst.store.setAttachmentMetadata(attId, meta);
  });
}

async function landing(vault: string): Promise<any> {
  return (await op(vault, "")).json();
}

describe("voice transcription pipeline (cloud#56)", () => {
  // Scheduling-on-flag is proven by contrast: every transcribe:true test below
  // lands a transcript (so the alarm WAS armed + ran for TRANSCRIPTION), while
  // the final transcribe:false test asserts the attachment never carries
  // `transcribe_status` at all — a precise, transcription-specific check (an
  // alarm may still be armed for the embedding drain, C2, independent of
  // transcription — see that test's note).

  it("voice tier: transcribes, replaces the placeholder, meters minutes, drops the spinner", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);

    await runAlarmWith(v, stubProvider(() => ({ text: "hello from whisper", audioSeconds: 120 })));

    const body = await noteBody(v, noteId);
    expect(body).toContain("hello from whisper");
    expect(body).not.toContain("_Transcript pending._"); // spinner is GONE
    // Metered by the audio duration → 120s = 2 minutes; 600 − 2 = 598 left.
    const land = await landing(v);
    expect(land.transcription).toEqual({ enabled: true, state: "ready", diarize: false, minutes_remaining: 598 });
  });

  it("free (no entitlement): resolves to an honest 'unavailable' marker, never eternal pending", async () => {
    const v = freshVault("tx");
    // No entitlement pushed → disabled by default.
    const { noteId } = await setupVoiceNote(v);

    await runAlarmWith(v, stubProvider(() => ({ text: "should not be used", audioSeconds: 10 })));

    const body = await noteBody(v, noteId);
    expect(body).toContain("_Transcription unavailable._");
    expect(body).not.toContain("_Transcript pending._");
    expect((await landing(v)).transcription).toEqual({ enabled: false, state: "off", diarize: false, minutes_remaining: 0 });
  });

  it("monthly soft cap: over-budget transcriptions get the limit marker, text is never blocked", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 1); // 1-minute budget

    // First memo (2 min) is allowed through (cap stops NEW ones once over) and
    // pushes the meter to 2 minutes — over the 1-minute budget.
    const first = await setupVoiceNote(v);
    await runAlarmWith(v, stubProvider(() => ({ text: "first transcript", audioSeconds: 120 })));
    expect(await noteBody(v, first.noteId)).toContain("first transcript");
    expect((await landing(v)).transcription.minutes_remaining).toBe(0);

    // Second memo is refused at the cap — the limit marker, no provider call.
    const second = await setupVoiceNote(v);
    let called = false;
    await runAlarmWith(v, stubProvider(() => { called = true; return { text: "nope", audioSeconds: 1 }; }));
    const body = await noteBody(v, second.noteId);
    expect(body).toContain("Monthly voice limit reached");
    expect(body).not.toContain("_Transcript pending._");
    expect(called).toBe(false);
  });

  it("retriable failures back off (still pending, spinner honest), then go terminal after 3 attempts", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);
    // A plain Error is retriable (the worker contract): the worker backs off.
    const retriable = stubProvider(() => {
      throw new Error("transient upstream 503");
    });

    // Attempt 1 → still PENDING with a backoff, note still shows the spinner
    // (honest — it IS still being retried, not failed). No REST call happens
    // between `setupVoiceNote` (which arms the alarm) and `runAlarmWith`
    // (which cancels + drives it) — cloud#171: an intervening `SELF.fetch`
    // dispatch here (the old code fetched `attId` via a separate `GET
    // /attachments` before this point) gives the vitest pool's own
    // opportunistic alarm delivery an extra window to fire before our
    // controlled call takes over, racing it. `attId` is derived below from
    // the SAME response this call's own assertions already fetch, instead.
    await runAlarmWith(v, retriable);
    let att = (await attachments(v, noteId))[0];
    const attId = att.id;
    expect(att.metadata.transcribe_status).toBe("pending");
    expect(att.metadata.transcribe_attempts).toBe(1);
    expect(att.metadata.transcribe_backoff_until).toBeTruthy();
    expect(await noteBody(v, noteId)).toContain("_Transcript pending._");

    // Attempt 2 (past the backoff) → still pending, attempts=2.
    await clearBackoff(v, attId);
    await runAlarmWith(v, retriable);
    att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_status).toBe("pending");
    expect(att.metadata.transcribe_attempts).toBe(2);

    // Attempt 3 → exhausted → TERMINAL: failed + the unavailable marker.
    await clearBackoff(v, attId);
    await runAlarmWith(v, retriable);
    att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_status).toBe("failed");
    const body = await noteBody(v, noteId);
    expect(body).toContain("_Transcription unavailable._");
    expect(body).not.toContain("_Transcript pending._");
  });

  it("terminal provider failure writes the unavailable marker + fails the attachment", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);

    await runAlarmWith(v, stubProvider(() => {
      throw new TranscriptionError("bad audio", { code: "audio_too_long", retriable: false });
    }));

    const body = await noteBody(v, noteId);
    expect(body).toContain("_Transcription unavailable._");
    expect(body).not.toContain("_Transcript pending._");
    // Attachment recorded failed (not pending forever).
    const atts = (await (await op(v, `/api/notes/${noteId}/attachments`)).json()) as any[];
    expect(atts[0].metadata.transcribe_status).toBe("failed");
  });

  it("cloud#67: over-ceiling audio is HEAD-gated terminal BEFORE the R2 read — the provider never runs", async () => {
    // The uncatchable-OOM guard: an oversized file must fail on `head.size >
    // MAX_TRANSCRIBE_BYTES` before its bytes ever land in DO memory (the
    // base64 encode OOM tears the isolate down uncatchably — workers-ai.ts).
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    const { noteId, audioPath } = await setupVoiceNote(v);
    // Swap the stored object for one just over the ceiling, straight into R2
    // (skips a 25 MB multipart upload; the gate only reads head.size).
    await env.ATTACHMENTS.put(r2Key(v, audioPath), new Uint8Array(MAX_TRANSCRIBE_BYTES + 1));

    let providerCalls = 0;
    await runAlarmWith(
      v,
      stubProvider(() => {
        providerCalls++;
        return { text: "must never be reached" };
      }),
    );

    expect(providerCalls).toBe(0); // gated before the read, encode, and provider
    const body = await noteBody(v, noteId);
    expect(body).toContain("_Transcription unavailable._");
    expect(body).not.toContain("_Transcript pending._");
    const atts = (await (await op(v, `/api/notes/${noteId}/attachments`)).json()) as any[];
    expect(atts[0].metadata.transcribe_status).toBe("failed"); // terminal, not a retry loop
  });

  it("retention=until_transcribed drops the R2 audio + frees the storage meter on success", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    // Set retention BEFORE the transcription.
    const patch = await op(v, "/api/vault", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: { audio_retention: "until_transcribed" } }),
    });
    expect(patch.status).toBe(200);

    const { noteId, audioPath } = await setupVoiceNote(v, new Uint8Array(1024).fill(7));
    // The audio object exists in R2 before transcription.
    expect(await env.ATTACHMENTS.head(r2Key(v, audioPath))).not.toBeNull();

    await runAlarmWith(v, stubProvider(() => ({ text: "kept the text", audioSeconds: 30 })));

    expect(await noteBody(v, noteId)).toContain("kept the text");
    // R2 audio is gone (retention), but the transcript survives on the note.
    expect(await env.ATTACHMENTS.head(r2Key(v, audioPath))).toBeNull();
    // The row stays, marked as having let its file go (T-700 F2: a restore counts it released, not missing).
    expect((await attachments(v, noteId))[0].metadata.file_released).toBe(true);
  });

  it("cleanup (default ON): tidied text lands in the body; RAW preserved in metadata", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);

    const rawTranscript = "um I went to the uh store and it was fine";
    const cleanedView = "I went to the store and it was fine.";
    // whisper returns the raw; the cleanup model returns a faithful tidy → the
    // guard accepts it (only disfluencies dropped, punctuation/casing added).
    await runAlarmWithCleanup(
      v,
      stubProvider(() => ({ text: rawTranscript, audioSeconds: 60 })),
      stubCleanup(() => ({ response: cleanedView })),
    );

    const body = await noteBody(v, noteId);
    expect(body).toContain(cleanedView); // note CONTENT = the cleaned (readable) view
    expect(body).not.toContain("_Transcript pending._");
    expect(body).not.toContain(rawTranscript); // the raw filler-laden text is NOT in the body

    // RAW IS SACRED: preserved on the note metadata + the attachment.
    const nMeta = await noteMetaViaStore(v, noteId);
    expect(nMeta.raw_transcript).toBe(rawTranscript);
    const att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_cleaned).toBe(true);
    expect(att.metadata.raw_transcript).toBe(rawTranscript);
    expect(att.metadata.transcript).toBe(rawTranscript); // transcript field stays RAW
  });

  it("cleanup guard REJECTS a hallucination → RAW text is shown, raw preserved", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);

    const rawTranscript = "i really enjoy algorithms";
    // The cleanup model hallucinates a changed phrase — the guard MUST discard it.
    await runAlarmWithCleanup(
      v,
      stubProvider(() => ({ text: rawTranscript, audioSeconds: 30 })),
      stubCleanup(() => ({ response: "I really enjoy Al Gore's ideas." })),
    );

    const body = await noteBody(v, noteId);
    expect(body).toContain(rawTranscript); // the RAW is what's shown
    expect(body).not.toContain("Al Gore"); // the hallucination never reaches the note
    expect(body).not.toContain("_Transcript pending._");

    const nMeta = await noteMetaViaStore(v, noteId);
    expect(nMeta.raw_transcript).toBe(rawTranscript);
    const att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_cleaned).toBe(false);
  });

  it("cleanup soft-fail (model throws): RAW lands, note is never stuck", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);

    const rawTranscript = "the transcript must still land even if cleanup breaks";
    await runAlarmWithCleanup(
      v,
      stubProvider(() => ({ text: rawTranscript, audioSeconds: 45 })),
      stubCleanup(() => {
        throw new Error("cleanup model 500");
      }),
    );

    const body = await noteBody(v, noteId);
    expect(body).toContain(rawTranscript);
    expect(body).not.toContain("_Transcript pending._");
    const att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_status).toBe("done"); // resolved, not stuck
    expect(att.metadata.transcribe_cleaned).toBe(false);
    expect(att.metadata.raw_transcript).toBe(rawTranscript);
  });

  it("without an injected cleanup generator, the pipeline soft-fails to raw (unbound = default)", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);

    // The existing runAlarmWith injects NO cleanup gen → env.AI is unbound in
    // the test env → cleanup soft-fails → the raw whisper text lands unchanged.
    await runAlarmWith(v, stubProvider(() => ({ text: "plain whisper output here", audioSeconds: 12 })));

    expect(await noteBody(v, noteId)).toContain("plain whisper output here");
    const att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_cleaned).toBe(false);
    expect(att.metadata.raw_transcript).toBe("plain whisper output here");
  });

  it("transcribe:false attachments are plain data — never queued for TRANSCRIPTION", async () => {
    const v = freshVault("tx");
    const path = await uploadAudio(v, new Uint8Array([9, 9, 9]));
    const note = (await (await op(v, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "a doc with a file" }),
    })).json()) as { id: string };
    const link = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, mimeType: "application/octet-stream" }),
    });
    expect(link.status).toBe(201);
    const attachment = (await link.json()) as { metadata?: Record<string, unknown> };
    // No transcribe_status at all — never stamped pending, contrast
    // setupVoiceNote's transcribe:true assertions elsewhere in this file.
    // NOTE (C2): this no longer means "no alarm was armed at all" — ANY note
    // write (this test's own POST /api/notes) now also arms the embedding
    // drain's alarm (semantic search MVP), independent of transcription; the
    // transcribe_status check below is the precise, transcription-specific
    // assertion this test actually cares about.
    expect(attachment.metadata?.transcribe_status).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Per-segment slots + retry endpoint (voice W2)
// ---------------------------------------------------------------------------

/** A multi-part voice-memo note: ONE note carrying a `_Transcript pending
 *  (part N)._` marker per segment, plus one audio attachment per segment linked
 *  with `segment_index` (0-based) + distinct audio bytes (byte = N, so a
 *  byte-keyed stub can return the right transcript for whichever part wakes
 *  first — race-robust regardless of completion order). */
async function setupSegmentedVoiceNote(
  vault: string,
  count = 3,
): Promise<{ noteId: string; attIds: string[] }> {
  const markers = Array.from({ length: count }, (_, i) => `_Transcript pending (part ${i + 1})._`);
  const content = `# 🎙️ Voice memo\n\n${markers.join("\n\n")}\n\n![[memo.webm]]\n`;
  const noteRes = await op(vault, "/api/notes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
  const note = (await noteRes.json()) as { id: string };
  const attIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const path = await uploadAudio(vault, new Uint8Array([i + 1])); // byte = part number N
    const link = await op(vault, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, mimeType: "audio/webm", transcribe: true, segment_index: i }),
    });
    if (link.status !== 201) throw new Error(`segment ${i} link → ${link.status}: ${await link.text()}`);
    attIds.push(((await link.json()) as { id: string }).id);
  }
  return { noteId: note.id, attIds };
}

/** A byte-keyed stub: returns "transcript for part <firstByte>" — so whichever
 *  segment the alarm happens to pick resolves to ITS OWN transcript (the byte we
 *  uploaded equals the part number N), making slot-targeting assertions
 *  independent of completion order + any opportunistic-alarm race. */
const bytePartStub = stubProvider((input: TranscribeInput) => ({
  text: `transcript for part ${input.audio?.[0] ?? 0}`,
  audioSeconds: 60,
}));

/** Push a pending attachment's backoff into the future so the next alarm skips
 *  it (only the un-backed-off segment is "due"), giving deterministic control
 *  over completion ORDER. */
async function setBackoffFuture(vault: string, attId: string): Promise<void> {
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    const att = await inst.store.getAttachment(attId);
    const meta = { ...(att.metadata ?? {}) };
    meta.transcribe_backoff_until = new Date(Date.now() + 120_000).toISOString();
    await inst.store.setAttachmentMetadata(attId, meta);
  });
}

/**
 * Put a linked memo into a `failed` TERMINAL state exactly as the pipeline's
 * own `markTerminal` + `patchNoteBody` do — attachment `failed` (+ attempts
 * bookkeeping, optional non-retriable `errorCode`), the note body flipped to
 * the unavailable marker, `transcribe_stub` cleared. Doing it directly (rather
 * than through a throwing stub) leaves NO test provider on the warm instance,
 * so an opportunistic alarm wake can't re-run + re-dirty the row mid-test.
 */
async function forceFailedTerminal(
  vault: string,
  noteId: string,
  attId: string,
  opts: { errorCode?: string } = {},
): Promise<void> {
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    const att = await inst.store.getAttachment(attId);
    await inst.store.setAttachmentMetadata(attId, {
      ...(att.metadata ?? {}),
      transcribe_status: "failed",
      transcribe_attempts: 3,
      transcribe_error: "transient upstream 503",
      ...(opts.errorCode ? { transcribe_error_code: opts.errorCode } : {}),
    });
    const note = await inst.store.getNote(noteId);
    const meta = { ...(note.metadata ?? {}) };
    delete meta.transcribe_stub;
    await inst.store.updateNote(noteId, {
      content: note.content.replace("_Transcript pending._", "_Transcription unavailable._"),
      metadata: meta,
      skipUpdatedAt: true,
    });
  });
}

/** POST the retry endpoint. `token` overrides the operator bearer (for the
 *  read-scope 403 test). */
function retryTranscription(vault: string, noteId: string, token?: string): Promise<Response> {
  return SELF.fetch(`${base(vault)}/api/notes/${noteId}/retry-transcription`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token ?? OP}` },
  });
}

describe("per-segment transcript slots (voice W2)", () => {
  it("three-part OUT-OF-ORDER completion — each transcript lands in its own slot", async () => {
    const v = freshVault("seg");
    await pushEntitlement(v, true, 600);
    const { noteId, attIds } = await setupSegmentedVoiceNote(v, 3);
    const [p1, p2, p3] = attIds as [string, string, string];

    // Force completion order [part3, part1, part2] via backoff: only the
    // un-backed-off segment is due on each wake.
    await setBackoffFuture(v, p1);
    await setBackoffFuture(v, p2);
    await runAlarmWith(v, bytePartStub); // part 3
    let body = await noteBody(v, noteId);
    expect(body).toContain("transcript for part 3");
    expect(body).toContain("_Transcript pending (part 1)._"); // others untouched
    expect(body).toContain("_Transcript pending (part 2)._");

    await clearBackoff(v, p1);
    await runAlarmWith(v, bytePartStub); // part 1 (p2 still backed off)
    body = await noteBody(v, noteId);
    expect(body).toContain("transcript for part 1");
    expect(body).toContain("_Transcript pending (part 2)._");

    await clearBackoff(v, p2);
    await runAlarmWith(v, bytePartStub); // part 2 (last)
    body = await noteBody(v, noteId);

    // Every slot resolved to ITS OWN transcript; no pending markers linger.
    expect(body).toContain("transcript for part 1");
    expect(body).toContain("transcript for part 2");
    expect(body).toContain("transcript for part 3");
    expect(body).not.toContain("_Transcript pending");
    // All three attachments done.
    const atts = await attachments(v, noteId);
    expect(atts.map((a) => a.metadata.transcribe_status).sort()).toEqual(["done", "done", "done"]);
    // The stub cleared only after the LAST segment resolved (multi-part stub
    // persistence): the note is no longer a transcribe stub.
    const nMeta = await noteMetaViaStore(v, noteId);
    expect(nMeta.transcribe_stub).toBeUndefined();
  });

  it("un-segmented regression: a plain memo keeps the BARE markers, no (part N)", async () => {
    const v = freshVault("seg");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v); // no segment_index

    await runAlarmWith(v, stubProvider(() => ({ text: "bare transcript", audioSeconds: 30 })));

    const body = await noteBody(v, noteId);
    expect(body).toContain("bare transcript");
    expect(body).not.toContain("(part "); // never parts a single-segment memo
    expect(body).not.toContain("_Transcript pending._");
    const att = (await attachments(v, noteId))[0];
    expect(att.metadata.segment_index).toBeUndefined();
  });

  it("malformed segment_index at link time DEGRADES TO BARE — the attach route drops it", async () => {
    const v = freshVault("seg");
    await pushEntitlement(v, true, 600);
    // A bare pending marker (not a parted one) — a malformed segment_index must
    // resolve through the bare path, never fabricate a `(part 3)` slot.
    const path = await uploadAudio(v, new Uint8Array([1, 2, 3]));
    const note = (await (await op(v, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "# memo\n\n_Transcript pending._\n\n![[memo.webm]]\n" }),
    })).json()) as { id: string };
    const link = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, mimeType: "audio/webm", transcribe: true, segment_index: "2" }), // string → malformed
    });
    expect(link.status).toBe(201);
    // The malformed value was dropped — the stored attachment carries none.
    expect(((await link.json()) as { metadata?: Record<string, unknown> }).metadata?.segment_index).toBeUndefined();

    await runAlarmWith(v, stubProvider(() => ({ text: "bare not parted", audioSeconds: 20 })));
    const body = await noteBody(v, note.id);
    expect(body).toContain("bare not parted");
    expect(body).not.toContain("(part "); // never fabricated a part number
    expect(body).not.toContain("_Transcript pending._");
  });

  it("limit-terminal on ONE segment writes the un-parted limit marker into that slot only", async () => {
    const v = freshVault("seg");
    await pushEntitlement(v, true, 1); // 1-minute budget
    const { noteId, attIds } = await setupSegmentedVoiceNote(v, 3);
    const [, p2, p3] = attIds as [string, string, string];

    // Part 1 succeeds (60s = 1 min) → pushes the meter to the cap.
    await setBackoffFuture(v, p2);
    await setBackoffFuture(v, p3);
    await runAlarmWith(v, bytePartStub);
    expect(await noteBody(v, noteId)).toContain("transcript for part 1");

    // Part 2 is now over budget → the UN-PARTED limit marker lands in slot 2,
    // and slot 3's pending marker is undisturbed.
    await clearBackoff(v, p2);
    await runAlarmWith(v, bytePartStub);
    const body = await noteBody(v, noteId);
    expect(body).toContain("transcript for part 1");
    expect(body).toContain("Monthly voice limit reached");
    expect(body).not.toContain("_Transcript pending (part 2)._"); // slot 2 → limit
    expect(body).toContain("_Transcript pending (part 3)._"); // slot 3 untouched
  });
});

describe("retry-transcription endpoint (voice W2)", () => {
  it("retries a failed attachment → pending + marker restored + succeeds on the next wake", async () => {
    const v = freshVault("retry");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);
    const attId = (await attachments(v, noteId))[0].id;

    // A RETRIABLE terminal (exhausted attempts, no error_code) — the class a
    // retry SHOULD recover. Set up directly so no throwing stub lingers.
    await forceFailedTerminal(v, noteId, attId);
    let att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_status).toBe("failed");
    expect(att.metadata.transcribe_error_code).toBeUndefined(); // retriable class
    expect(await noteBody(v, noteId)).toContain("_Transcription unavailable._");

    // Retry: 202 + wire-compatible shape, attachment back to pending, spinner
    // restored, alarm armed.
    const res = await retryTranscription(v, noteId);
    expect(res.status).toBe(202);
    const payload = (await res.json()) as Record<string, unknown>;
    expect(payload.status).toBe("queued");
    expect(payload.attachment_id).toBe(attId);
    expect(payload.transcript_note_id).toBe(noteId);
    expect(payload.retried).toBe(1);
    att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_status).toBe("pending");
    expect(att.metadata.transcribe_attempts).toBeUndefined(); // bookkeeping cleared
    expect(await noteBody(v, noteId)).toContain("_Transcript pending._"); // spinner restored

    // Next wake succeeds — the transcript lands where the marker was.
    await runAlarmWith(v, stubProvider(() => ({ text: "recovered on retry", audioSeconds: 30 })));
    const body = await noteBody(v, noteId);
    expect(body).toContain("recovered on retry");
    expect(body).not.toContain("_Transcript pending._");
    expect(body).not.toContain("_Transcription unavailable._");
  });

  it("respects a non-retriable size terminal — audio_too_large stays terminal on retry", async () => {
    const v = freshVault("retry");
    await pushEntitlement(v, true, 600);
    const { noteId, audioPath } = await setupVoiceNote(v);

    // Swap the R2 object for one just over the ceiling → HEAD-gate terminal with
    // the audio_too_large code (a retry can't shrink the file).
    await env.ATTACHMENTS.put(r2Key(v, audioPath), new Uint8Array(MAX_TRANSCRIBE_BYTES + 1));
    await runAlarmWith(v, stubProvider(() => ({ text: "never", audioSeconds: 1 })));
    let att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_status).toBe("failed");
    expect(att.metadata.transcribe_error_code).toBe("audio_too_large");

    // Retry refuses (nothing retriable) and leaves the attachment terminal.
    const res = await retryTranscription(v, noteId);
    expect(res.status).toBe(400);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("no_failed_attachment");
    att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_status).toBe("failed");
  });

  it("refuses honestly when nothing is failed", async () => {
    const v = freshVault("retry");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);
    // Resolve it successfully first.
    await runAlarmWith(v, stubProvider(() => ({ text: "all good", audioSeconds: 20 })));
    expect(await noteBody(v, noteId)).toContain("all good");

    const res = await retryTranscription(v, noteId);
    expect(res.status).toBe(400);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("no_failed_attachment");
  });

  it("enforces write scope — a read token gets 403", async () => {
    const v = freshVault("retry");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);
    const readToken = await mintToken({ vault: v, scopes: `vault:${v}:read`, vaultScope: [v] });

    const res = await retryTranscription(v, noteId, readToken);
    expect(res.status).toBe(403);
  });
});

describe("transcription during an embedding backoff (T-318 day review 2)", () => {
  // The embedding drain now waits (30 s doubling to 10 min) after a wake whose
  // Workers AI calls all failed. The upload armer only arms when NO alarm is
  // set, on the assumption that any armed alarm is sooner. A voice memo
  // uploaded during that wait sat untranscribed until the embedding backoff
  // ran out, up to 10 minutes, though nothing about transcription had failed.
  it("a voice memo linked while the embedding drain backs off is still transcribed at once", async () => {
    const v = freshVault("tvemb");
    await pushEntitlement(v, true, 600);
    await op(v, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "a note to embed while Workers AI is out of capacity" }),
    });
    const outage = new WorkersAiEmbeddingProvider({
      run: async () => {
        throw new Error("3040: Capacity temporarily exceeded, please try again.");
      },
    });
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.__setTestEmbeddingProvider(outage);
      inst.__setTestProvider(stubProvider(() => ({ text: "transcribed during the outage", audioSeconds: 20 })));
      await inst.ctx.storage.deleteAlarm();
      await inst.alarm();
      // Precondition: the embedding drain is backing off.
      expect((await inst.ctx.storage.getAlarm()) - Date.now()).toBeGreaterThan(10_000);
    });
    const { noteId } = await setupVoiceNote(v);
    // The armed alarm fires on its own in the pool, as it does in production.
    let body = "";
    for (let i = 0; i < 50 && !body.includes("transcribed during the outage"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      body = await noteBody(v, noteId);
    }
    expect(body).toContain("transcribed during the outage");
  });

  // The backoff used to live only in the alarm TIME. Any earlier wake (a due
  // transcription, or a new memo pulling the alarm in) still ran the
  // embedding drain, so Workers AI was called again before the backoff ran
  // out. A wake inside the backoff must transcribe and leave embedding alone.
  it("a wake brought forward during the embedding backoff transcribes without calling Workers AI", async () => {
    const v = freshVault("tvembw");
    await pushEntitlement(v, true, 600);
    await op(v, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "a note to embed while Workers AI is out of capacity" }),
    });
    let embedCalls = 0;
    const outage = new WorkersAiEmbeddingProvider({
      run: async () => {
        embedCalls++;
        throw new Error("3040: Capacity temporarily exceeded, please try again.");
      },
    });
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.__setTestEmbeddingProvider(outage);
      inst.__setTestProvider(stubProvider(() => ({ text: "transcribed inside the backoff", audioSeconds: 20 })));
      await inst.ctx.storage.deleteAlarm();
      await inst.alarm();
      expect((await inst.ctx.storage.getAlarm()) - Date.now()).toBeGreaterThan(10_000);
    });
    expect(embedCalls).toBeGreaterThan(0); // the backoff has started
    const callsAtBackoff = embedCalls;

    // A memo lands: its link pulls the alarm in to now, and that wake runs.
    const { noteId } = await setupVoiceNote(v);
    await runAlarmWith(v, stubProvider(() => ({ text: "transcribed inside the backoff", audioSeconds: 20 })));
    let body = "";
    for (let i = 0; i < 50 && !body.includes("transcribed inside the backoff"); i++) {
      body = await noteBody(v, noteId);
      if (!body.includes("transcribed inside the backoff")) await new Promise((r) => setTimeout(r, 100));
    }
    expect(body).toContain("transcribed inside the backoff");
    expect(embedCalls).toBe(callsAtBackoff); // no Workers AI call before the backoff ran out

    // The chunks are still stale, so the alarm stays armed for the retry.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      expect((await inst.ctx.storage.getAlarm()) - Date.now()).toBeGreaterThan(10_000);
      // Let the backoff run out, then wake: embedding is retried.
      await inst.ctx.storage.put("embedding_retry_at", Date.now() - 1);
      await inst.alarm();
    });
    expect(embedCalls).toBeGreaterThan(callsAtBackoff);
  });
});

describe("a line edit sees the transcript write (core #200)", () => {
  // Core #200: patchNoteBody writes the transcript with skipUpdatedAt: true so updatedAt keeps its meaning for people.
  // A line edit read before the transcript landed must be refused 409 conflict because body_rev moved.
  it("a line edit read before patchNoteBody's skipUpdatedAt transcript write is refused 409 conflict", async () => {
    const v = freshVault("tx");
    await pushEntitlement(v, true, 600);
    const { noteId } = await setupVoiceNote(v);
    const readRes = await op(v, `/api/notes/${noteId}?lines=1-10`);
    expect(readRes.status).toBe(200);
    const read = (await readRes.json()) as any;
    expect(typeof read.body_rev).toBe("string");

    await runAlarmWith(v, stubProvider(() => ({ text: "transcript line 1\ntranscript line 2\ntranscript line 3", audioSeconds: 5 })));
    const after = (await (await op(v, `/api/notes/${noteId}`)).json()) as any;
    expect(after.content).toContain("transcript line 1");
    // updatedAt stayed untouched for people
    expect(after.updatedAt).toBe(read.updatedAt);

    // Line edit with the pre-transcript tokens (even with current updatedAt) conflicts 409
    const staleRes = await op(v, `/api/notes/${noteId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        if_updated_at: read.updatedAt,
        if_body_rev: read.body_rev,
        content_edit: [{ from: 1, to: 1, text: "clobbered" }],
      }),
    });
    expect(staleRes.status).toBe(409);
    const staleBody = (await staleRes.json()) as any;
    expect(staleBody.error_type).toBe("conflict");
    expect(await noteBody(v, noteId)).toBe(after.content);

    // Re-reading lines gives the fresh body_rev and the edit succeeds
    const fresh = (await (await op(v, `/api/notes/${noteId}?lines=1-10`)).json()) as any;
    expect(fresh.body_rev).not.toBe(read.body_rev);
    const okRes = await op(v, `/api/notes/${noteId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        if_body_rev: fresh.body_rev,
        content_edit: [{ from: 1, to: 1, text: "updated first line" }],
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await noteBody(v, noteId)).toContain("updated first line");
  });
});

describe("T-701 W1: voice capability checks engine availability alongside plan entitlement", () => {
  async function apiVault(vault: string): Promise<any> {
    return (await op(vault, "/api/vault")).json();
  }

  async function setUnboundEngine(vault: string): Promise<void> {
    await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
      inst.__setTestProvider(new WorkersAiProvider(undefined));
    });
  }

  it("with env.AI bound and plan allowing voice: both landing and /api/vault report transcription ready (even with auto_transcribe off)", async () => {
    const v = freshVault("cap-on");
    await pushEntitlement(v, true, 600);

    const land = await landing(v);
    const av = await apiVault(v);
    expect(av.config.auto_transcribe.enabled).toBe(false);
    expect(land.transcription).toEqual({ enabled: true, state: "ready", diarize: false, minutes_remaining: 600 });
    expect(av.transcription).toEqual({ enabled: true, state: "ready", diarize: false, minutes_remaining: 600 });
  });

  it("without a bound engine when plan allows voice: capability reports state unavailable", async () => {
    const v = freshVault("cap-unavail");
    await pushEntitlement(v, true, 1200);
    await setUnboundEngine(v);

    const land = await landing(v);
    const av = await apiVault(v);
    expect(land.transcription).toEqual({ enabled: false, state: "unavailable", diarize: false, minutes_remaining: 0 });
    expect(av.transcription).toEqual({ enabled: false, state: "unavailable", diarize: false, minutes_remaining: 0 });
  });

  it("with TRANSCRIPTION_ENGINE=off (provider.name === 'off'): reports state off without probing available()", async () => {
    const v = freshVault("cap-explicit-off");
    await pushEntitlement(v, true, 1200);
    let probed = false;
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.__setTestProvider({
        name: "off",
        async available() {
          probed = true;
          return { ok: false, code: "missing_provider", reason: "off" };
        },
        async transcribe() {
          throw new Error("should not run");
        },
      });
    });

    const land = await landing(v);
    const av = await apiVault(v);
    expect(land.transcription).toEqual({ enabled: false, state: "off", diarize: false, minutes_remaining: 0 });
    expect(av.transcription).toEqual({ enabled: false, state: "off", diarize: false, minutes_remaining: 0 });
    expect(probed).toBe(false);
  });

  it("without a bound engine: REST transcribe:true upload marks unavailable at once (never sticks pending or burns retries)", async () => {
    const v = freshVault("cap-rest");
    await pushEntitlement(v, true, 1200);
    await setUnboundEngine(v);

    const path = await uploadAudio(v, new Uint8Array([1, 2, 3, 4]));
    const noteRes = await op(v, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "# 🎙️ Voice memo\n\n_Transcript pending._\n\n![[memo.webm]]\n" }),
    });
    const note = (await noteRes.json()) as { id: string };
    const linkRes = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, mimeType: "audio/webm", transcribe: true }),
    });
    expect(linkRes.status).toBe(201);
    const linked = (await linkRes.json()) as { metadata?: Record<string, unknown> };
    // Immediately failed with missing_provider — never pending, zero retry attempts burned.
    expect(linked.metadata?.transcribe_status).toBe("failed");
    expect(linked.metadata?.transcribe_error_code).toBe("missing_provider");
    expect(linked.metadata?.transcribe_attempts).toBeUndefined();

    // Note body already replaced the pending spinner with the unavailable marker (no alarm needed).
    const body = await noteBody(v, note.id);
    expect(body).toContain("_Transcription unavailable._");
    expect(body).not.toContain("_Transcript pending._");
    const nMeta = await noteMetaViaStore(v, note.id);
    expect(nMeta.transcribe_stub).toBeUndefined();
  });

  it("without a bound engine: upload-ticket spend with transcribe:true marks unavailable at once", async () => {
    const v = freshVault("cap-tkt");
    await pushEntitlement(v, true, 1200);
    await setUnboundEngine(v);

    const noteRes = await op(v, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "# 🎙️ Voice memo\n\n_Transcript pending._\n" }),
    });
    const note = (await noteRes.json()) as { id: string };

    const mintRes = await SELF.fetch(`${base(v)}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        Authorization: `Bearer ${OP}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "request-attachment-upload",
          arguments: { note: note.id, filename: "memo.webm", size_bytes: 4, mime_type: "audio/webm", transcribe: true },
        },
      }),
    });
    const mintMsg = (await mintRes.json()) as any;
    const mint = JSON.parse(mintMsg.result.content[0].text);
    const ticketPath = new URL(mint.url).pathname;

    const spend = await SELF.fetch(`https://vault.test${ticketPath}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(spend.status).toBe(201);
    const att = (await spend.json()) as { metadata?: Record<string, unknown> };
    expect(att.metadata?.transcribe_status).toBe("failed");
    expect(att.metadata?.transcribe_error_code).toBe("missing_provider");
    expect(att.metadata?.transcribe_attempts).toBeUndefined();

    const body = await noteBody(v, note.id);
    expect(body).toContain("_Transcription unavailable._");
    expect(body).not.toContain("_Transcript pending._");
  });

  it("without a bound engine: an already-pending attachment terminates on the first alarm wake without retrying", async () => {
    const v = freshVault("cap-alarm");
    await pushEntitlement(v, true, 1200);
    // Linked while an engine was present (simulating a pre-redeploy pending row).
    const { noteId } = await setupVoiceNote(v);
    const before = (await attachments(v, noteId))[0];
    expect(before.metadata.transcribe_status).toBe("pending");

    // Engine becomes unbound before the alarm drains it.
    await runAlarmWith(v, new WorkersAiProvider(undefined));

    const after = (await attachments(v, noteId))[0];
    expect(after.metadata.transcribe_status).toBe("failed");
    expect(after.metadata.transcribe_error_code).toBe("missing_provider");
    expect(after.metadata.transcribe_attempts).toBeUndefined();
    expect(after.metadata.transcribe_backoff_until).toBeUndefined();
    const body = await noteBody(v, noteId);
    expect(body).toContain("_Transcription unavailable._");
    expect(body).not.toContain("_Transcript pending._");
  });
});

describe("T-701 P2: HTTP transcription engine in VaultDO", () => {
  /** The pool may deliver the armed alarm itself; then `runDurableObjectAlarm` returns at once while that run is
   *  still transcribing, so wait for the attachment's outcome rather than assume the drive finished it. */
  async function settled(vault: string, noteId: string, ok: (meta: any) => boolean): Promise<any> {
    return vi.waitFor(async () => {
      const att = (await attachments(vault, noteId))[0];
      if (!ok(att.metadata)) throw new Error(`not settled: ${att.metadata.transcribe_status}`);
      return att;
    }, { timeout: 5_000, interval: 50 });
  }
  async function apiVault(vault: string): Promise<any> {
    return (await op(vault, "/api/vault")).json();
  }

  async function setProvider(vault: string, provider: TranscriptionProvider): Promise<void> {
    await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
      inst.__setTestProvider(provider);
    });
  }

  it("capability probe reports http ready with valid TRANSCRIPTION_URL (even without a Workers AI plan entitlement) and off when URL is missing/invalid", async () => {
    const vReady = freshVault("http-cap-ok");
    // Deliberately NO pushEntitlement: personal VOICE=http runs against the owner's own endpoint.
    await setProvider(vReady, new HttpTranscriptionProvider({ url: "https://whisper.example.com" }));

    expect((await landing(vReady)).transcription).toEqual({ enabled: true, state: "ready", provider: "http", diarize: true });
    expect((await apiVault(vReady)).transcription).toEqual({ enabled: true, state: "ready", provider: "http", diarize: true });

    // Missing URL → unavailable on both landing and /api/vault, and REST attach refuses at once.
    const vMissing = freshVault("http-cap-miss");
    await pushEntitlement(vMissing, true, 1200);
    await setProvider(vMissing, new HttpTranscriptionProvider({ url: "" }));
    expect((await landing(vMissing)).transcription).toEqual({ enabled: false, state: "unavailable", diarize: false, minutes_remaining: 0 });
    expect((await apiVault(vMissing)).transcription).toEqual({ enabled: false, state: "unavailable", diarize: false, minutes_remaining: 0 });

    // Invalid URL → unavailable on both landing and /api/vault.
    const vInvalid = freshVault("http-cap-bad");
    await pushEntitlement(vInvalid, true, 1200);
    await setProvider(vInvalid, new HttpTranscriptionProvider({ url: "ftp://bad.example" }));
    expect((await landing(vInvalid)).transcription).toEqual({ enabled: false, state: "unavailable", diarize: false, minutes_remaining: 0 });
    expect((await apiVault(vInvalid)).transcription).toEqual({ enabled: false, state: "unavailable", diarize: false, minutes_remaining: 0 });
  });

  it("end-to-end DO alarm with HttpTranscriptionProvider: posts multipart audio, lands transcript, preserves verbose_json metadata, skips Workers AI metering", async () => {
    const v = freshVault("http-e2e");
    // No Workers AI plan entitlement is pushed: the http engine passes without one and isn't metered.
    const audioPayload = new Uint8Array([11, 22, 33, 44, 55, 66]);
    const calls: Array<{ url: string; auth: string | null; fileBytes: number[]; responseFormat: string | File | null; model: string | File | null }> = [];
    const fetchImpl = async (url: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData;
      const file = form.get("file") as File;
      calls.push({
        url: String(url),
        auth: (init?.headers as Record<string, string>)["Authorization"] ?? null,
        fileBytes: [...new Uint8Array(await file.arrayBuffer())],
        responseFormat: form.get("response_format"),
        model: form.get("model"),
      });
      return new Response(
        JSON.stringify({
          text: "transcribed over external HTTP",
          duration: 180,
          language: "en",
          segments: [{ start: 0, end: 180, text: "transcribed over external HTTP", speaker: "SPEAKER_00" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider = new HttpTranscriptionProvider({
      url: "https://whisper.example.com/v1",
      token: "tok-personal-secret",
      model: "whisper-large-v3",
      fetchImpl,
    });
    // Set up before injecting testProvider so the pool's opportunistic alarm guard
    // (vault-do.ts line 5281, cloud#171) holds transcription until runAlarmWith drives it.
    const { noteId } = await setupVoiceNote(v, audioPayload);

    await runAlarmWith(v, provider);
    await settled(v, noteId, (m) => m.transcribe_status === "done");

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      url: "https://whisper.example.com/v1/audio/transcriptions",
      auth: "Bearer tok-personal-secret",
      fileBytes: [...audioPayload],
      responseFormat: "verbose_json",
      model: "whisper-large-v3",
    });

    const body = await noteBody(v, noteId);
    expect(body).toContain("transcribed over external HTTP");
    expect(body).not.toContain("_Transcript pending._");

    const att = (await attachments(v, noteId))[0];
    expect(att.metadata.transcribe_status).toBe("done");
    expect(att.metadata.raw_transcript).toBe("transcribed over external HTTP");
    expect(att.metadata.transcribe_audio_seconds).toBe(180);

    // Workers AI monthly minute meter MUST NOT be incremented by external HTTP transcription.
    let usedMinutes = -1;
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      usedMinutes = inst.usedMinutesThisMonth();
    });
    expect(usedMinutes).toBe(0);
  });

  it("DO alarm handles HTTP provider errors cleanly: 401 is terminal provider_auth (no secret leak), 429 backs off as retriable", async () => {
    const vAuth = freshVault("http-401");
    const secret = "sk-never-leak-this-token";
    const authProvider = new HttpTranscriptionProvider({
      url: "https://whisper.example.com",
      token: secret,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: `unauthorized: ${secret}` } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });
    const { noteId: authNoteId } = await setupVoiceNote(vAuth);
    await runAlarmWith(vAuth, authProvider);
    await settled(vAuth, authNoteId, (m) => m.transcribe_status === "failed");

    const authAtt = (await attachments(vAuth, authNoteId))[0];
    expect(authAtt.metadata.transcribe_status).toBe("failed");
    expect(authAtt.metadata.transcribe_error_code).toBe("provider_auth");
    expect(authAtt.metadata.transcribe_attempts).toBe(1); // terminal immediately, no retry burn
    expect(String(authAtt.metadata.transcribe_error)).not.toContain(secret);
    expect(await noteBody(vAuth, authNoteId)).toContain("_Transcription unavailable._");

    // 429 rate limit is retriable: stays pending with backoff on first attempt, then recovers.
    const vRate = freshVault("http-429");
    let attempt = 0;
    const rateProvider = new HttpTranscriptionProvider({
      url: "https://whisper.example.com",
      fetchImpl: async () => {
        attempt++;
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ text: "recovered after 429" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const { noteId: rateNoteId } = await setupVoiceNote(vRate);
    await runAlarmWith(vRate, rateProvider);
    await settled(vRate, rateNoteId, (m) => m.transcribe_status === "pending" && m.transcribe_attempts === 1);
    expect(attempt).toBe(1);

    const afterFirst = (await attachments(vRate, rateNoteId))[0];
    expect(afterFirst.metadata.transcribe_status).toBe("pending");
    expect(afterFirst.metadata.transcribe_attempts).toBe(1);
    expect(afterFirst.metadata.transcribe_backoff_until).toBeTruthy();

    await clearBackoff(vRate, afterFirst.id);
    await runAlarmWith(vRate, rateProvider);
    await settled(vRate, rateNoteId, (m) => m.transcribe_status === "done");
    expect(attempt).toBe(2);
    expect(await noteBody(vRate, rateNoteId)).toContain("recovered after 429");
  });
});

describe("T-701 W2: canonical attachment metadata (K8), multi-part raw_transcript (K7), and auto_transcribe (K4)", () => {
  async function setProvider(vault: string, provider: TranscriptionProvider): Promise<void> {
    await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
      inst.__setTestProvider(provider);
    });
  }

  async function enableAutoTranscribe(vault: string, enabled = true): Promise<void> {
    const res = await op(vault, "/api/vault", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: { auto_transcribe: { enabled } } }),
    });
    expect(res.status).toBe(200);
  }

  async function settled(vault: string, noteId: string, ok: (meta: any) => boolean): Promise<any> {
    return vi.waitFor(async () => {
      const att = (await attachments(vault, noteId))[0];
      if (!att || !ok(att.metadata)) throw new Error(`not settled: ${att?.metadata?.transcribe_status}`);
      return att;
    }, { timeout: 5_000, interval: 50 });
  }

  it("K8: workers-ai writes all canonical metadata fields (with duration and without duration -> null)", async () => {
    const v1 = freshVault("k8-wai");
    await pushEntitlement(v1, true, 600);
    const { noteId: n1 } = await setupVoiceNote(v1);
    const aiWithDuration = new WorkersAiProvider({
      async run() {
        return { text: "um workers ai raw words", transcription_info: { duration: 42.5 } };
      },
    });
    await runAlarmWithCleanup(v1, aiWithDuration, stubCleanup(() => ({ response: "Workers AI raw words." })));
    const att1 = await settled(v1, n1, (m) => m.transcribe_status === "done");
    expect(att1.metadata.transcript).toBe("um workers ai raw words");
    expect(att1.metadata.raw_transcript).toBe("um workers ai raw words");
    expect(att1.metadata.transcribe_cleaned).toBe(true);
    expect(att1.metadata.transcribe_audio_seconds).toBe(42.5);
    expect(typeof att1.metadata.transcribe_duration_ms).toBe("number");
    expect(att1.metadata.transcribe_duration_ms).toBeGreaterThanOrEqual(0);
    expect(att1.metadata.transcribe_engine).toBe("workers-ai");
    expect(att1.metadata.transcribe_model).toBe("@cf/openai/whisper-large-v3-turbo");
    expect(att1.metadata.transcribe_error_code).toBeUndefined();

    // When duration is absent, transcribe_audio_seconds is explicitly null (not undefined).
    const v2 = freshVault("k8-wai-nodur");
    await pushEntitlement(v2, true, 600);
    const { noteId: n2 } = await setupVoiceNote(v2);
    const aiNoDuration = new WorkersAiProvider({
      async run() {
        return { text: "no duration reported" };
      },
    });
    await runAlarmWith(v2, aiNoDuration);
    const att2 = await settled(v2, n2, (m) => m.transcribe_status === "done");
    expect(att2.metadata.transcript).toBe("no duration reported");
    expect(att2.metadata.transcribe_cleaned).toBe(false);
    expect(att2.metadata.transcribe_audio_seconds).toBeNull();
    expect(typeof att2.metadata.transcribe_duration_ms).toBe("number");
    expect(att2.metadata.transcribe_engine).toBe("workers-ai");
    expect(att2.metadata.transcribe_model).toBe("@cf/openai/whisper-large-v3-turbo");
  });

  it("K8: http engine writes all canonical metadata fields (configured model vs null model, duration vs null)", async () => {
    const v1 = freshVault("k8-http-mod");
    const { noteId: n1 } = await setupVoiceNote(v1);
    const httpWithModel = new HttpTranscriptionProvider({
      url: "https://whisper.example.com",
      model: "whisper-large-v3",
      fetchImpl: async () =>
        new Response(JSON.stringify({ text: "http with model", duration: 95 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    await runAlarmWith(v1, httpWithModel);
    const att1 = await settled(v1, n1, (m) => m.transcribe_status === "done");
    expect(att1.metadata.transcript).toBe("http with model");
    expect(att1.metadata.transcribe_cleaned).toBe(false);
    expect(att1.metadata.transcribe_audio_seconds).toBe(95);
    expect(typeof att1.metadata.transcribe_duration_ms).toBe("number");
    expect(att1.metadata.transcribe_duration_ms).toBeGreaterThanOrEqual(0);
    expect(att1.metadata.transcribe_engine).toBe("http");
    expect(att1.metadata.transcribe_model).toBe("whisper-large-v3");
    expect(att1.metadata.transcribe_error_code).toBeUndefined();

    // No model configured + plain { text } response (no duration) → both null.
    const v2 = freshVault("k8-http-nomod");
    const { noteId: n2 } = await setupVoiceNote(v2);
    const httpPlain = new HttpTranscriptionProvider({
      url: "https://whisper.example.com",
      fetchImpl: async () =>
        new Response(JSON.stringify({ text: "plain http text" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    await runAlarmWith(v2, httpPlain);
    const att2 = await settled(v2, n2, (m) => m.transcribe_status === "done");
    expect(att2.metadata.transcript).toBe("plain http text");
    expect(att2.metadata.transcribe_cleaned).toBe(false);
    expect(att2.metadata.transcribe_audio_seconds).toBeNull();
    expect(typeof att2.metadata.transcribe_duration_ms).toBe("number");
    expect(att2.metadata.transcribe_engine).toBe("http");
    expect(att2.metadata.transcribe_model).toBeNull();
  });

  it("K8: terminal failures always record a machine-readable transcribe_error_code", async () => {
    // Free plan (no entitlement)
    const vFree = freshVault("k8-err-free");
    const { noteId: nFree } = await setupVoiceNote(vFree);
    await runAlarmWith(vFree, stubProvider(() => ({ text: "unused", audioSeconds: 5 })));
    const aFree = await settled(vFree, nFree, (m) => m.transcribe_status === "failed");
    expect(aFree.metadata.transcribe_error_code).toBe("voice_not_enabled");

    // Monthly limit reached
    const vCap = freshVault("k8-err-cap");
    await pushEntitlement(vCap, true, 1);
    const { noteId: nCap1 } = await setupVoiceNote(vCap);
    await runAlarmWith(vCap, stubProvider(() => ({ text: "first", audioSeconds: 120 })));
    await settled(vCap, nCap1, (m) => m.transcribe_status === "done");
    const { noteId: nCap2 } = await setupVoiceNote(vCap);
    await runAlarmWith(vCap, stubProvider(() => ({ text: "nope", audioSeconds: 1 })));
    const aCap = await settled(vCap, nCap2, (m) => m.transcribe_status === "failed");
    expect(aCap.metadata.transcribe_error_code).toBe("monthly_limit_reached");

    // Missing audio bytes in R2
    const vMiss = freshVault("k8-err-miss");
    await pushEntitlement(vMiss, true, 600);
    const { noteId: nMiss, audioPath: pMiss } = await setupVoiceNote(vMiss);
    await env.ATTACHMENTS.delete(r2Key(vMiss, pMiss));
    await runAlarmWith(vMiss, stubProvider(() => ({ text: "unused", audioSeconds: 1 })));
    const aMiss = await settled(vMiss, nMiss, (m) => m.transcribe_status === "failed");
    expect(aMiss.metadata.transcribe_error_code).toBe("audio_not_found");

    // Exhausted generic provider error
    const vGen = freshVault("k8-err-gen");
    await pushEntitlement(vGen, true, 600);
    const { noteId: nGen } = await setupVoiceNote(vGen);
    const failer = stubProvider(() => {
      throw new Error("boom 502");
    });
    await runAlarmWith(vGen, failer);
    const a1 = await settled(vGen, nGen, (m) => m.transcribe_attempts === 1);
    await clearBackoff(vGen, a1.id);
    await runAlarmWith(vGen, failer);
    await settled(vGen, nGen, (m) => m.transcribe_attempts === 2);
    await clearBackoff(vGen, a1.id);
    await runAlarmWith(vGen, failer);
    const aGen = await settled(vGen, nGen, (m) => m.transcribe_status === "failed");
    expect(aGen.metadata.transcribe_error_code).toBe("provider_error");
  });

  it("K7: multi-part out-of-order transcription preserves every part's raw transcript and joins note-level raw_transcript in segment_index order", async () => {
    const v = freshVault("k7-multi");
    await pushEntitlement(v, true, 600);
    const { noteId, attIds } = await setupSegmentedVoiceNote(v, 3);
    const [p1, p2, p3] = attIds as [string, string, string];
    const waitDone = (attId: string) =>
      vi.waitFor(async () => {
        const a = (await attachments(v, noteId)).find((x) => x.id === attId);
        if (a?.metadata?.transcribe_status !== "done") throw new Error(`part ${attId} not done yet`);
      }, { timeout: 5_000, interval: 50 });

    // Complete out of order: part 3 (index 2), then part 1 (index 0), then part 2 (index 1).
    await setBackoffFuture(v, p1);
    await setBackoffFuture(v, p2);
    await runAlarmWith(v, bytePartStub); // part 3
    await waitDone(p3);
    expect((await noteMetaViaStore(v, noteId)).raw_transcript).toBe("transcript for part 3");

    await clearBackoff(v, p1);
    await runAlarmWith(v, bytePartStub); // part 1
    await waitDone(p1);
    expect((await noteMetaViaStore(v, noteId)).raw_transcript).toBe("transcript for part 1\n\ntranscript for part 3");

    await clearBackoff(v, p2);
    await runAlarmWith(v, bytePartStub); // part 2 (last to finish, middle index!)
    await waitDone(p2);
    expect((await noteMetaViaStore(v, noteId)).raw_transcript).toBe(
      "transcript for part 1\n\ntranscript for part 2\n\ntranscript for part 3",
    );

    // Every individual attachment kept its own raw transcript too.
    const atts = await attachments(v, noteId);
    const byIdx = new Map(atts.map((a) => [a.metadata.segment_index, a.metadata.transcript]));
    expect(byIdx.get(0)).toBe("transcript for part 1");
    expect(byIdx.get(1)).toBe("transcript for part 2");
    expect(byIdx.get(2)).toBe("transcript for part 3");
  });

  it("K7: a ticket minted with segment_index keeps its part through the spend", async () => {
    const v = freshVault("k7-ticket");
    await pushEntitlement(v, true, 600);
    const note = (await (await op(v, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "ticket parts" }),
    })).json()) as { id: string };
    const spent: Array<Record<string, unknown>> = [];
    for (const idx of [1, 0]) {
      const minted = (await (await SELF.fetch(`${base(v)}/mcp`, {
        method: "POST",
        headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", Authorization: `Bearer ${OP}` },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "request-attachment-upload", arguments: { note: note.id, filename: `p${idx}.webm`, size_bytes: 4, mime_type: "audio/webm", transcribe: true, segment_index: idx } },
        }),
      })).json()) as any;
      const url = JSON.parse(minted.result.content[0].text).url as string;
      const res = await SELF.fetch(`https://vault.test${new URL(url).pathname}`, {
        method: "PUT",
        headers: { "content-length": "4" },
        body: new Uint8Array([1, 2, 3, 4]),
      });
      expect(res.status).toBe(201);
      spent.push(((await res.json()) as any).metadata);
    }
    expect(spent.map((m) => m.segment_index)).toEqual([1, 0]);
    expect(spent.every((m) => m.transcribe_status === "pending")).toBe(true);
  });

  it("K4: REST attach honors auto_transcribe decision ladder (omitted -> auto enqueue, transcribe:false -> skip, off/unavailable -> quiet save)", async () => {
    const v = freshVault("k4-rest");
    await pushEntitlement(v, true, 600);
    await enableAutoTranscribe(v, true);

    // 1. Omitted transcribe + audio MIME + auto_transcribe:true + engine & plan ready -> enqueued with origin "auto"
    const note = (await (await op(v, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "# Meeting notes\n\nExisting user text." }),
    })).json()) as { id: string };
    const audioPath = await uploadAudio(v, new Uint8Array([1, 2, 3, 4]));
    const linkAuto = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: audioPath, mimeType: "audio/webm" }),
    });
    expect(linkAuto.status).toBe(201);
    const attAuto = (await linkAuto.json()) as any;
    expect(attAuto.metadata.transcribe_status).toBe("pending");
    expect(attAuto.metadata.transcribe_origin).toBe("auto");
    // Auto origin does NOT stamp transcribe_stub onto a normal note.
    expect((await noteMetaViaStore(v, note.id)).transcribe_stub).toBeUndefined();

    // Alarm transcribes the auto attachment onto canonical attachment metadata without clobbering the note body!
    const aiProvider = new WorkersAiProvider({
      async run() {
        return { text: "auto transcribed meeting audio", transcription_info: { duration: 15 } };
      },
    });
    await runAlarmWithCleanup(v, aiProvider, stubCleanup(() => ({ response: "Auto transcribed meeting audio." })));
    const doneAuto = await settled(v, note.id, (m) => m.transcribe_status === "done");
    expect(doneAuto.metadata.transcript).toBe("auto transcribed meeting audio");
    expect(doneAuto.metadata.transcribe_cleaned).toBe(false); // not written to note body
    expect(doneAuto.metadata.transcribe_engine).toBe("workers-ai");
    expect(doneAuto.metadata.transcribe_model).toBe("@cf/openai/whisper-large-v3-turbo");
    expect(doneAuto.metadata.transcribe_audio_seconds).toBe(15);
    expect(typeof doneAuto.metadata.transcribe_duration_ms).toBe("number");
    expect(await noteBody(v, note.id)).toBe("# Meeting notes\n\nExisting user text.");

    // 2. Explicit transcribe:false -> NEVER transcribes even with auto_transcribe:true
    const audioPath2 = await uploadAudio(v, new Uint8Array([5, 6, 7]));
    const linkOptOut = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: audioPath2, mimeType: "audio/webm", transcribe: false }),
    });
    expect(linkOptOut.status).toBe(201);
    expect(((await linkOptOut.json()) as any).metadata?.transcribe_status).toBeUndefined();

    // 3. Non-audio MIME -> skipped quietly even with auto_transcribe:true
    const imgForm = new FormData();
    imgForm.set("file", new File([new Uint8Array([1, 2])], "pic.png", { type: "image/png" }));
    const imgPath = ((await (await op(v, "/api/storage/upload", { method: "POST", body: imgForm })).json()) as any).path;
    const linkImg = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: imgPath, mimeType: "image/png" }),
    });
    expect(linkImg.status).toBe(201);
    expect(((await linkImg.json()) as any).metadata?.transcribe_status).toBeUndefined();

    // 4. Engine unavailable -> quiet save with NO error when transcribe is omitted
    await setProvider(v, new WorkersAiProvider(undefined));
    const audioPath3 = await uploadAudio(v, new Uint8Array([8, 9]));
    const linkUnavail = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: audioPath3, mimeType: "audio/webm" }),
    });
    expect(linkUnavail.status).toBe(201);
    expect(((await linkUnavail.json()) as any).metadata?.transcribe_status).toBeUndefined();

    // 5. auto_transcribe:false (default) -> quiet save with NO error even when engine & plan are ready
    const vDefault = freshVault("k4-rest-off");
    await pushEntitlement(vDefault, true, 600);
    const nDef = (await (await op(vDefault, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "default off" }),
    })).json()) as { id: string };
    const pDef = await uploadAudio(vDefault, new Uint8Array([1, 2]));
    const linkOff = await op(vDefault, `/api/notes/${nDef.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: pDef, mimeType: "audio/webm" }),
    });
    expect(linkOff.status).toBe(201);
    expect(((await linkOff.json()) as any).metadata?.transcribe_status).toBeUndefined();

    // 6. HTTP engine with auto_transcribe:true needs NO Workers AI plan entitlement
    const vHttp = freshVault("k4-rest-http");
    await enableAutoTranscribe(vHttp, true);
    const nHttp = (await (await op(vHttp, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "http auto" }),
    })).json()) as { id: string };
    const pHttp = await uploadAudio(vHttp, new Uint8Array([3, 4]));
    await setProvider(
      vHttp,
      new HttpTranscriptionProvider({
        url: "https://whisper.example.com",
        fetchImpl: async () => new Response(JSON.stringify({ text: "http auto ok", duration: 7 }), { status: 200 }),
      }),
    );
    const linkHttp = await op(vHttp, `/api/notes/${nHttp.id}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: pHttp, mimeType: "audio/webm" }),
    });
    expect(linkHttp.status).toBe(201);
    const attHttp = (await linkHttp.json()) as any;
    expect(attHttp.metadata.transcribe_status).toBe("pending");
    expect(attHttp.metadata.transcribe_origin).toBe("auto");
  });

  it("K4: upload ticket, inline add-attachment, staged upload, and stream upload all honor auto_transcribe and respect transcribe:false", async () => {
    const v = freshVault("k4-paths");
    await pushEntitlement(v, true, 600);
    await enableAutoTranscribe(v, true);

    const note = (await (await op(v, "/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "multi-path auto note" }),
    })).json()) as { id: string };

    const mcp = (name: string, args: Record<string, unknown>) =>
      SELF.fetch(`${base(v)}/mcp`, {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          Authorization: `Bearer ${OP}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });

    // 1. Upload ticket with transcribe omitted -> auto enqueued
    const mintAuto = JSON.parse(
      ((await (await mcp("request-attachment-upload", { note: note.id, filename: "t1.webm", size_bytes: 4, mime_type: "audio/webm" })).json()) as any)
        .result.content[0].text,
    );
    const spendAuto = await SELF.fetch(`https://vault.test${new URL(mintAuto.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(spendAuto.status).toBe(201);
    const tAuto = (await spendAuto.json()) as any;
    expect(tAuto.metadata.transcribe_status).toBe("pending");
    expect(tAuto.metadata.transcribe_origin).toBe("auto");

    // 2. Upload ticket with explicit transcribe:false -> skipped
    const mintOptOut = JSON.parse(
      ((await (await mcp("request-attachment-upload", { note: note.id, filename: "t2.webm", size_bytes: 4, mime_type: "audio/webm", transcribe: false })).json()) as any)
        .result.content[0].text,
    );
    const spendOptOut = await SELF.fetch(`https://vault.test${new URL(mintOptOut.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(spendOptOut.status).toBe(201);
    expect(((await spendOptOut.json()) as any).metadata?.transcribe_status).toBeUndefined();

    // 2b. Inline MCP add-attachment with transcribe omitted -> auto enqueued; transcribe:false -> skipped
    const inlineBytes = new Uint8Array([10, 20, 30, 40]);
    const inlineB64 = btoa(String.fromCharCode(...inlineBytes));
    const digestBuf = new Uint8Array(await crypto.subtle.digest("SHA-256", inlineBytes));
    const inlineDigest = btoa(String.fromCharCode(...digestBuf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const addAutoRes = (await (await mcp("add-attachment", {
      record: note.id,
      file: { id: "f1", name: "i1.webm", mimeType: "audio/webm", size: inlineBytes.byteLength, digest: { algorithm: "sha-256", value: inlineDigest }, data: inlineB64 },
    })).json()) as any;
    expect(addAutoRes.result.isError).toBeFalsy();
    const addAuto = JSON.parse(addAutoRes.result.content[0].text);

    const addOptOutRes = (await (await mcp("add-attachment", {
      record: note.id,
      file: { id: "f2", name: "i2.webm", mimeType: "audio/webm", size: inlineBytes.byteLength, digest: { algorithm: "sha-256", value: inlineDigest }, data: inlineB64 },
      transcribe: false,
    })).json()) as any;
    expect(addOptOutRes.result.isError).toBeFalsy();
    const addOptOut = JSON.parse(addOptOutRes.result.content[0].text);

    // 3. Staged upload with transcribe omitted -> auto enqueued; transcribe:false -> skipped
    const stageAuto = (await (await op(v, "/api/attachments/staged", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ record: note.id, filename: "s1.webm", mime_type: "audio/webm", size_bytes: 4 }),
    })).json()) as { ticket_id: string; upload_path: string };
    expect((await SELF.fetch(`https://vault.test${stageAuto.upload_path}`, { method: "PUT", headers: { "content-length": "4" }, body: new Uint8Array([1, 2, 3, 4]) })).status).toBe(200);
    const finAuto = (await (await op(v, `/api/attachments/staged/${stageAuto.ticket_id}/finalize`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as any;

    const stageOptOut = (await (await op(v, "/api/attachments/staged", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ record: note.id, filename: "s2.webm", mime_type: "audio/webm", size_bytes: 4, transcribe: false }),
    })).json()) as { ticket_id: string; upload_path: string };
    expect((await SELF.fetch(`https://vault.test${stageOptOut.upload_path}`, { method: "PUT", headers: { "content-length": "4" }, body: new Uint8Array([1, 2, 3, 4]) })).status).toBe(200);
    const finOptOut = (await (await op(v, `/api/attachments/staged/${stageOptOut.ticket_id}/finalize`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as any;

    // 4. Stream upload with header omitted -> auto enqueued; x-parachute-transcribe:false -> skipped
    const streamAutoRes = await op(v, "/api/attachments/stream", {
      method: "POST",
      headers: {
        "x-parachute-record": encodeURIComponent(note.id),
        "x-parachute-filename": encodeURIComponent("st1.mp3"),
        "x-parachute-mime-type": "audio/mpeg",
        "content-length": "4",
      },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(streamAutoRes.status).toBe(201);
    const streamAuto = (await streamAutoRes.json()) as any;

    const streamOptOutRes = await op(v, "/api/attachments/stream", {
      method: "POST",
      headers: {
        "x-parachute-record": encodeURIComponent(note.id),
        "x-parachute-filename": encodeURIComponent("st2.mp3"),
        "x-parachute-mime-type": "audio/mpeg",
        "x-parachute-transcribe": "false",
        "content-length": "4",
      },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(streamOptOutRes.status).toBe(201);
    const streamOptOut = (await streamOptOutRes.json()) as any;

    const all = await attachments(v, note.id);
    const byId = new Map(all.map((a) => [a.id, a.metadata]));
    expect(byId.get(addAuto.attachment.id)).toMatchObject({ transcribe_status: "pending", transcribe_origin: "auto" });
    expect(byId.get(addOptOut.attachment.id)?.transcribe_status).toBeUndefined();
    expect(byId.get(finAuto.attachment.id)).toMatchObject({ transcribe_status: "pending", transcribe_origin: "auto" });
    expect(byId.get(finOptOut.attachment.id)?.transcribe_status).toBeUndefined();
    expect(byId.get(streamAuto.attachment.id)).toMatchObject({ transcribe_status: "pending", transcribe_origin: "auto" });
    expect(byId.get(streamOptOut.attachment.id)?.transcribe_status).toBeUndefined();
  });
});
