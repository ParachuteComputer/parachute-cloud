/**
 * T-701 Slice C7 (B21) — Cloud `POST /api/notes/:id/retry-transcription` and
 * `/api/records/:id/retry-transcription` per-attachment (`{ attachment_id, diarize? }`)
 * and multi-failure parity tests under workerd.
 */
import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TranscribeInput, TranscribeResult, TranscriptionProvider } from "@openparachute/core/src/transcription/provider.js";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { r2Key } from "../src/rest/storage-constants.ts";
import { HttpTranscriptionProvider } from "../src/transcription/http.ts";
import { TRANSCRIPT_LIMIT_REACHED } from "../src/transcription/pipeline.ts";
import { WorkersAiProvider } from "../src/transcription/workers-ai.ts";
import { base, createNote, freshVault, mintToken, op, OP } from "./helpers.ts";

function doStub(vault: string): DurableObjectStub {
  return env.VAULT.get(env.VAULT.idFromName(vault)) as unknown as DurableObjectStub;
}

function firstPartyToken(vault: string): Promise<string> {
  return mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID });
}

async function pushEntitlement(vault: string, enabled: boolean, minutesLimit: number): Promise<void> {
  const res = await SELF.fetch(`${base(vault)}/api/internal/config`, {
    method: "PUT",
    headers: { authorization: `Bearer ${await firstPartyToken(vault)}`, "content-type": "application/json" },
    body: JSON.stringify({ transcription: { enabled, minutes_limit: minutesLimit } }),
  });
  expect(res.status).toBe(200);
}

async function uploadFile(
  vault: string,
  bytes = new Uint8Array([1, 2, 3, 4, 5, 6]),
  name = "memo.webm",
  type = "audio/webm",
): Promise<string> {
  const form = new FormData();
  form.append("file", new File([bytes], name, { type }));
  const res = await op(vault, "/api/storage/upload", { method: "POST", body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { path: string }).path;
}

async function attach(
  vault: string,
  noteId: string,
  body: Record<string, unknown>,
): Promise<any> {
  const res = await op(vault, `/api/notes/${noteId}/attachments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return await res.json();
}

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

async function setProvider(vault: string, provider: TranscriptionProvider | undefined): Promise<void> {
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    inst.__setTestProvider(provider);
  });
}

async function runAlarmWith(vault: string, provider: TranscriptionProvider): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
      inst.__setTestProvider(provider);
      await inst.ctx.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(doStub(vault));
    const due = await runInDurableObject<DurableObject, number>(doStub(vault), async (inst: any) => {
      const now = new Date().toISOString();
      return inst.ctx.storage.sql
        .exec(
          `SELECT count(*) AS n FROM attachments
           WHERE json_extract(metadata, '$.transcribe_status') = 'pending'
             AND (json_extract(metadata, '$.transcribe_backoff_until') IS NULL
                  OR json_extract(metadata, '$.transcribe_backoff_until') <= ?)`,
          now,
        )
        .one().n as number;
    });
    if (due === 0) return;
  }
  throw new Error("transcription still pending after 20 alarm runs");
}

async function setAttachmentMeta(vault: string, attId: string, patch: Record<string, unknown>): Promise<void> {
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    const att = await inst.store.getAttachment(attId);
    await inst.store.setAttachmentMetadata(
      attId,
      { ...(att?.metadata ?? {}), ...patch },
      { skillAuthority: "caller-may" },
    );
  });
}

async function getAttachments(vault: string, noteId: string, includeDerived = false): Promise<any[]> {
  const qs = includeDerived ? "?include=derived" : "";
  const res = await op(vault, `/api/notes/${noteId}/attachments${qs}`);
  expect(res.status).toBe(200);
  return (await res.json()) as any[];
}

async function getNote(vault: string, noteId: string): Promise<any> {
  const res = await op(vault, `/api/notes/${noteId}`);
  expect(res.status).toBe(200);
  return await res.json();
}

function retryPost(
  vault: string,
  noteId: string,
  opts: { prefix?: "/api/notes" | "/api/records"; body?: unknown; rawBody?: string; token?: string } = {},
): Promise<Response> {
  const prefix = opts.prefix ?? "/api/notes";
  const headers: Record<string, string> = { Authorization: `Bearer ${opts.token ?? OP}` };
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    headers["Content-Type"] = "application/json";
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  return SELF.fetch(`${base(vault)}${prefix}/${noteId}/retry-transcription`, {
    method: "POST",
    headers,
    ...(body !== undefined ? { body } : {}),
  });
}

async function connectWs(vault: string, token: string): Promise<{ nextMessage: (ms?: number) => Promise<any>; close: () => void }> {
  const res = await SELF.fetch(`${base(vault)}/api/subscribe`, { headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const queue: any[] = [];
  const waiters: Array<(m: any) => void> = [];
  ws.addEventListener("message", (e: any) => {
    const m = JSON.parse(String(e.data));
    const w = waiters.shift();
    if (w) w(m);
    else queue.push(m);
  });
  const nextMessage = (timeoutMs = 10_000): Promise<any> => {
    const q = queue.shift();
    if (q !== undefined) return Promise.resolve(q);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("ws timeout")), timeoutMs);
      waiters.push((m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };
  ws.send(JSON.stringify({ type: "auth", token }));
  for (;;) {
    const m = await nextMessage();
    expect(m.type).toBe("snapshot");
    if (m.done) break;
  }
  return {
    nextMessage,
    close() {
      try {
        ws.close();
      } catch {}
    },
  };
}

describe("T-701 C7: per-attachment on-demand & targeted retry-transcription parity", () => {
  for (const prefix of ["/api/notes", "/api/records"] as const) {
    it(`${prefix}: on-demand transcription of a never-transcribed audio/video attachment via { attachment_id } leaves plain body untouched and writes transcript + segments + WS event`, async () => {
      const v = freshVault("c7-ondemand");
      await pushEntitlement(v, true, 600);
      const plainBody = "# Meeting notes\n\nManual bullet points stay untouched.";
      const note = await createNote(v, { content: plainBody, path: "rec/plain" });
      const audioPath = await uploadFile(v, new Uint8Array([1, 2, 3, 4]), "memo.webm", "audio/webm");
      const videoPath = await uploadFile(v, new Uint8Array([5, 6, 7, 8]), "clip.mp4", "video/mp4");
      const audioAtt = await attach(v, note.id, { path: audioPath, mimeType: "audio/webm", transcribe: false });
      const videoAtt = await attach(v, note.id, { path: videoPath, mimeType: "video/mp4", transcribe: false });
      expect(audioAtt.metadata?.transcribe_status).toBeUndefined();

      const memoProvider = stubProvider(() => ({
        text: "On-demand voice memo words.",
        audioSeconds: 4.2,
        segments: [{ start: 0, end: 4.2, text: "On-demand voice memo words." }],
      }));
      const ws = await connectWs(v, OP);
      try {
        const res = await retryPost(v, note.id, { prefix, body: { attachment_id: audioAtt.id } });
        expect(res.status, await res.clone().text()).toBe(202);
        const payload = (await res.json()) as any;
        expect(payload).toMatchObject({
          status: "queued",
          attachment_id: audioAtt.id,
          attachment_path: audioPath,
          attachment_ids: [audioAtt.id],
          queued: 1,
          retried: 1,
          transcript_note_id: note.id,
          worker: "alarm-armed",
        });

        // Plain note: transcribe_origin is "auto", note body and transcribe_stub untouched.
        const queuedAtt = (await getAttachments(v, note.id)).find((a) => a.id === audioAtt.id);
        expect(queuedAtt.metadata.transcribe_status).toBe("pending");
        expect(queuedAtt.metadata.transcribe_origin).toBe("auto");
        const beforeNote = await getNote(v, note.id);
        expect(beforeNote.content).toBe(plainBody);
        expect(beforeNote.metadata?.transcribe_stub).toBeUndefined();

        // Run alarm: transcript + derived segments land on attachment, WS event fires, body untouched.
        await runAlarmWith(v, memoProvider);

        const doneAtt = (await getAttachments(v, note.id)).find((a) => a.id === audioAtt.id);
        expect(doneAtt.metadata.transcribe_status).toBe("done");
        expect(doneAtt.metadata.transcript).toBe("On-demand voice memo words.");
        expect(doneAtt.metadata.transcript_segments).toMatchObject({ count: 1 });
        const allWithDerived = await getAttachments(v, note.id, true);
        expect(allWithDerived.some((a) => a.metadata?.role === "transcript-segments")).toBe(true);

        const afterNote = await getNote(v, note.id);
        expect(afterNote.content).toBe(plainBody);
        expect(afterNote.metadata?.transcribe_stub).toBeUndefined();

        // Confirm `attachment.transcribed` event arrived on live WS.
        let sawEvent = false;
        for (let i = 0; i < 5; i++) {
          const msg = await ws.nextMessage(3000);
          if (msg.type === "attachment.transcribed" && msg.attachment_id === audioAtt.id) {
            expect(msg.status).toBe("done");
            expect(msg.note_id).toBe(note.id);
            sawEvent = true;
            break;
          }
        }
        expect(sawEvent).toBe(true);

        // Video attachment is also transcribable media.
        const videoProvider = stubProvider(() => ({ text: "Video clip words.", audioSeconds: 2 }));
        // The retry arms the DO alarm, which can fire on its own before runAlarmWith: never with the memo's stub.
        await setProvider(v, undefined);
        const vRes = await retryPost(v, note.id, { prefix, body: { attachment_id: videoAtt.id } });
        expect(vRes.status).toBe(202);
        await runAlarmWith(v, videoProvider);
        const vAtt = (await getAttachments(v, note.id)).find((a) => a.id === videoAtt.id);
        expect(vAtt.metadata.transcribe_status).toBe("done");
        expect(vAtt.metadata.transcribe_origin).toBe("auto");
        expect(vAtt.metadata.transcript).toBe("Video clip words.");
        expect((await getNote(v, note.id)).content).toBe(plainBody);
      } finally {
        ws.close();
      }
    });
  }

  it("retries one specific failed attachment on a multi-attachment note without disturbing siblings", async () => {
    const v = freshVault("c7-single-fail");
    await pushEntitlement(v, true, 600);
    const note = await createNote(v, {
      content: "# Multi\n\n_Transcription unavailable (part 1)._\n\n_Transcription unavailable (part 2)._\n",
    });
    const p1 = await uploadFile(v, new Uint8Array([1, 1]), "p1.webm");
    const p2 = await uploadFile(v, new Uint8Array([2, 2]), "p2.webm");
    const a1 = await attach(v, note.id, { path: p1, mimeType: "audio/webm", transcribe: false });
    const a2 = await attach(v, note.id, { path: p2, mimeType: "audio/webm", transcribe: false });
    await setAttachmentMeta(v, a1.id, {
      transcribe_status: "failed",
      transcribe_origin: "legacy",
      transcribe_error: "upstream 503",
      segment_index: 0,
    });
    await setAttachmentMeta(v, a2.id, {
      transcribe_status: "failed",
      transcribe_origin: "legacy",
      transcribe_error: "upstream 503",
      segment_index: 1,
    });

    // Retry ONLY part 1 via attachment_id.
    const partOne = stubProvider(() => ({ text: "Recovered part one.", audioSeconds: 10 }));
    const res = await retryPost(v, note.id, { body: { attachment_id: a1.id } });
    expect(res.status).toBe(202);
    const payload = (await res.json()) as any;
    expect(payload.attachment_ids).toEqual([a1.id]);
    expect(payload.queued).toBe(1);

    const atts = await getAttachments(v, note.id);
    const row1 = atts.find((a) => a.id === a1.id);
    const row2 = atts.find((a) => a.id === a2.id);
    expect(row1.metadata.transcribe_status).toBe("pending");
    expect(row1.metadata.transcribe_origin).toBe("legacy");
    expect(row2.metadata.transcribe_status).toBe("failed");

    // Part 1's marker restored to pending; part 2's unavailable marker untouched.
    const midNote = await getNote(v, note.id);
    expect(midNote.content).toContain("_Transcript pending (part 1)._");
    expect(midNote.content).toContain("_Transcription unavailable (part 2)._");

    await runAlarmWith(v, partOne);
    const doneNote = await getNote(v, note.id);
    expect(doneNote.content).toContain("Recovered part one.");
    expect(doneNote.content).toContain("_Transcription unavailable (part 2)._");
    const finalAtts = await getAttachments(v, note.id);
    expect(finalAtts.find((a) => a.id === a1.id).metadata.transcribe_status).toBe("done");
    expect(finalAtts.find((a) => a.id === a2.id).metadata.transcribe_status).toBe("failed");
  });

  it("enforces 404 wrong/unknown attachment_id, 400 non-audio/derived/bad-shape, 404 audio_missing, and 409 in-flight vs backoff re-arm", async () => {
    const v = freshVault("c7-val");
    await pushEntitlement(v, true, 600);
    const noteA = await createNote(v, { content: "Note A" });
    const noteB = await createNote(v, { content: "Note B" });
    const audioAPath = await uploadFile(v, new Uint8Array([1, 2]), "a.webm");
    const audioBPath = await uploadFile(v, new Uint8Array([3, 4]), "b.webm");
    const imgPath = await uploadFile(v, new Uint8Array([5, 6]), "pic.png", "image/png");
    const gonePath = await uploadFile(v, new Uint8Array([7, 8]), "gone.webm");

    const audioA = await attach(v, noteA.id, { path: audioAPath, mimeType: "audio/webm", transcribe: false });
    const audioB = await attach(v, noteB.id, { path: audioBPath, mimeType: "audio/webm", transcribe: false });
    const imageA = await attach(v, noteA.id, { path: imgPath, mimeType: "image/png" });
    const goneA = await attach(v, noteA.id, { path: gonePath, mimeType: "audio/webm", transcribe: false });
    const derivedPath = await uploadFile(v, new Uint8Array([123, 125]), "a.webm.transcript.json", "application/json");
    const derivedA = await attach(v, noteA.id, { path: derivedPath, mimeType: "application/json" });
    await setAttachmentMeta(v, derivedA.id, { role: "transcript-segments", transcript_of: audioA.id });
    // Remove gonePath from R2 (simulates retention discard).
    await env.ATTACHMENTS.delete(r2Key(v, gonePath));

    for (const prefix of ["/api/notes", "/api/records"] as const) {
      // 404 unknown attachment_id
      const rMissing = await retryPost(v, noteA.id, { prefix, body: { attachment_id: "no-such-attachment" } });
      expect(rMissing.status).toBe(404);
      expect(((await rMissing.json()) as any).error_type).toBe("not_found");

      // 404 attachment belonging to a different note
      const rWrong = await retryPost(v, noteA.id, { prefix, body: { attachment_id: audioB.id } });
      expect(rWrong.status).toBe(404);
      expect(((await rWrong.json()) as any).error_type).toBe("not_found");

      // 400 non-string / empty attachment_id
      for (const badId of ["", "   ", 42, null, {}]) {
        const rBad = await retryPost(v, noteA.id, { prefix, body: { attachment_id: badId } });
        expect(rBad.status).toBe(400);
        expect(((await rBad.json()) as any).error_type).toBe("invalid_query");
      }

      // 400 non-audio (image) and derived segments attachment
      for (const nonAudioId of [imageA.id, derivedA.id]) {
        const rNonAudio = await retryPost(v, noteA.id, { prefix, body: { attachment_id: nonAudioId } });
        expect(rNonAudio.status).toBe(400);
        expect(((await rNonAudio.json()) as any).error_type).toBe("invalid_query");
      }

      // 400 malformed JSON body
      const rMalformed = await retryPost(v, noteA.id, { prefix, rawBody: "{not-json" });
      expect(rMalformed.status).toBe(400);
      expect(((await rMalformed.json()) as any).error_type).toBe("invalid_json");

      // 400 conflicting diarize vs transcription.diarize
      const rConflictDiarize = await retryPost(v, noteA.id, {
        prefix,
        body: { attachment_id: audioA.id, diarize: true, transcription: { diarize: false } },
      });
      expect(rConflictDiarize.status).toBe(400);
      expect(((await rConflictDiarize.json()) as any).error_type).toBe("invalid_query");

      // 404 audio_missing when R2 bytes are gone
      const rGone = await retryPost(v, noteA.id, { prefix, body: { attachment_id: goneA.id } });
      expect(rGone.status).toBe(404);
      expect(((await rGone.json()) as any).error_type).toBe("audio_missing");
    }

    // 409 transcription_pending when already pending (no future backoff) or processing
    await setAttachmentMeta(v, audioA.id, { transcribe_status: "pending" });
    const rPending = await retryPost(v, noteA.id, { body: { attachment_id: audioA.id } });
    expect(rPending.status).toBe(409);
    expect(((await rPending.json()) as any).error_type).toBe("transcription_pending");

    await setAttachmentMeta(v, audioA.id, { transcribe_status: "processing" });
    const rProcessing = await retryPost(v, noteA.id, { body: { attachment_id: audioA.id } });
    expect(rProcessing.status).toBe(409);
    expect(((await rProcessing.json()) as any).error_type).toBe("transcription_pending");

    // A pending row waiting out a FUTURE backoff IS re-armed immediately (202) and its backoff cleared.
    await setAttachmentMeta(v, audioA.id, {
      transcribe_status: "pending",
      transcribe_attempts: 2,
      transcribe_backoff_until: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    const rBackoff = await retryPost(v, noteA.id, { body: { attachment_id: audioA.id } });
    expect(rBackoff.status).toBe(202);
    const rearmed = (await getAttachments(v, noteA.id)).find((a) => a.id === audioA.id);
    expect(rearmed.metadata.transcribe_status).toBe("pending");
    expect(rearmed.metadata.transcribe_backoff_until).toBeUndefined();
    expect(rearmed.metadata.transcribe_attempts).toBeUndefined();
  });

  it("enforces 409 readiness refusals when engine is unavailable/off or voice plan is disabled, leaving rows untouched", async () => {
    const v = freshVault("c7-ready");
    const note = await createNote(v, { content: "Plain note" });
    const audioPath = await uploadFile(v, new Uint8Array([1, 2, 3]), "clip.webm");
    const att = await attach(v, note.id, { path: audioPath, mimeType: "audio/webm", transcribe: false });

    // 1. Workers AI bound, but vault has NO voice entitlement pushed → 409 voice_not_enabled, row untouched.
    const rNoPlan = await retryPost(v, note.id, { body: { attachment_id: att.id } });
    expect(rNoPlan.status).toBe(409);
    const bNoPlan = (await rNoPlan.json()) as any;
    expect(bNoPlan.code).toBe("voice_not_enabled");
    expect(bNoPlan.error_type).toBe("voice_not_enabled");
    expect((await getAttachments(v, note.id))[0].metadata?.transcribe_status).toBeUndefined();

    // 2. Engine unavailable (e.g. personal VOICE=off / unbound AI) → 409 missing_provider, row untouched.
    await pushEntitlement(v, true, 600);
    await setProvider(v, new WorkersAiProvider(undefined));
    const rDown = await retryPost(v, note.id, { body: { attachment_id: att.id } });
    expect(rDown.status).toBe(409);
    const bDown = (await rDown.json()) as any;
    expect(bDown.code).toBe("missing_provider");
    expect(bDown.error_type).toBe("missing_provider");
    expect((await getAttachments(v, note.id))[0].metadata?.transcribe_status).toBeUndefined();

    // Note-level retry also checks readiness (409 missing_provider) without mutating failed rows.
    await setAttachmentMeta(v, att.id, { transcribe_status: "failed", transcribe_error: "old err" });
    const rNoteDown = await retryPost(v, note.id);
    expect(rNoteDown.status).toBe(409);
    expect(((await rNoteDown.json()) as any).code).toBe("missing_provider");
    expect((await getAttachments(v, note.id))[0].metadata?.transcribe_status).toBe("failed");

    // 3. Unmetered HTTP engine succeeds even when vault has NO Workers AI plan entitlement.
    await pushEntitlement(v, false, 0);
    // A stub fetch: the alarm this 202 arms may fire, and must never reach the network.
    await setProvider(
      v,
      new HttpTranscriptionProvider({
        url: "https://asr.example",
        fetchImpl: async () => new Response(JSON.stringify({ text: "ok", duration: 1 }), { status: 200, headers: { "content-type": "application/json" } }),
      }),
    );
    const rHttp = await retryPost(v, note.id, { body: { attachment_id: att.id } });
    expect(rHttp.status).toBe(202);
    // Queued; the alarm it armed may already have run it.
    expect(["pending", "processing", "done"]).toContain((await getAttachments(v, note.id))[0].metadata?.transcribe_status);
  });

  it("forwards diarize hints ({ diarize } and { transcription: { diarize } }), preserves stored diarize when omitted, and passes diarize=true to HTTP provider", async () => {
    const v = freshVault("c7-diarize");
    const note = await createNote(v, { content: "Plain meeting record" });
    const audioPath = await uploadFile(v, new Uint8Array([9, 8, 7]), "call.webm");
    const att = await attach(v, note.id, { path: audioPath, mimeType: "audio/webm", transcribe: false });

    const seenDiarize: Array<string | null> = [];
    const httpProvider = new HttpTranscriptionProvider({
      url: "https://asr.example",
      httpExtensions: true,
      fetchImpl: async (_url, init) => {
        const form = init?.body as FormData;
        seenDiarize.push((form.get("diarize") as string | null) ?? null);
        return new Response(
          JSON.stringify({
            text: "Hello Alice. Hi Bob.",
            duration: 3,
            segments: [
              { start: 0, end: 1.5, text: "Hello Alice.", speaker: "SPEAKER_00" },
              { start: 1.5, end: 3, text: "Hi Bob.", speaker: "SPEAKER_01" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await setProvider(v, httpProvider);

    // 1. Top-level `{ diarize: true }` forwards `diarize=true` and lands `transcribe_diarize: "done"` with speakers.
    const r1 = await retryPost(v, note.id, {
      prefix: "/api/records",
      body: { attachment_id: att.id, diarize: true },
    });
    expect(r1.status).toBe(202);
    await runAlarmWith(v, httpProvider);
    expect(seenDiarize).toEqual(["true"]);
    const after1 = (await getAttachments(v, note.id))[0];
    expect(after1.metadata.transcribe_status).toBe("done");
    expect(after1.metadata.transcribe_diarize).toBe("done");
    expect(after1.metadata.transcript_segments.speakers).toEqual(["SPEAKER_00", "SPEAKER_01"]);
    // Plain note body stays untouched.
    expect((await getNote(v, note.id)).content).toBe("Plain meeting record");

    // 2. Re-requesting with omitted diarize preserves stored `transcribe_diarize: "done"` (still asks capable engine).
    const r2 = await retryPost(v, note.id, { body: { attachment_id: att.id } });
    expect(r2.status).toBe(202);
    await runAlarmWith(v, httpProvider);
    expect(seenDiarize).toEqual(["true", "true"]);
    expect((await getAttachments(v, note.id))[0].metadata.transcribe_diarize).toBe("done");

    // 3. Explicit `{ transcription: { diarize: "auto" } }` asks capable engine (`diarize=true`).
    const r3 = await retryPost(v, note.id, {
      body: { attachment_id: att.id, transcription: { diarize: "auto" } },
    });
    expect(r3.status).toBe(202);
    await runAlarmWith(v, httpProvider);
    expect(seenDiarize).toEqual(["true", "true", "true"]);

    // 4. Explicit `{ diarize: false }` overrides to `"off"` and does NOT send `diarize=true`.
    const r4 = await retryPost(v, note.id, { body: { attachment_id: att.id, diarize: false } });
    expect(r4.status).toBe(202);
    await runAlarmWith(v, httpProvider);
    expect(seenDiarize).toEqual(["true", "true", "true", null]);
    expect((await getAttachments(v, note.id))[0].metadata.transcribe_diarize).toBe("off");

    // 5. On an engine that cannot diarize (httpExtensions: false), `{ diarize: true }` keeps `"wanted"` for an enricher.
    const noExtProvider = new HttpTranscriptionProvider({
      url: "https://asr.example",
      httpExtensions: false,
      fetchImpl: async () =>
        new Response(JSON.stringify({ text: "Plain text without speakers.", duration: 2 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    await setProvider(v, noExtProvider);
    const r5 = await retryPost(v, note.id, { body: { attachment_id: att.id, diarize: true } });
    expect(r5.status).toBe(202);
    await runAlarmWith(v, noExtProvider);
    expect((await getAttachments(v, note.id))[0].metadata.transcribe_diarize).toBe("wanted");
  });

  it("note-level retry (omitted attachment_id) re-queues all retriable failed attachments, reports skipped missing-R2 rows, and respects edited-out markers", async () => {
    const v = freshVault("c7-multi");
    await pushEntitlement(v, true, 600);
    // Marker was edited out by the user — retry must land transcripts on attachments without corrupting body.
    const editedBody = "User rewrote this note and removed the placeholder.";
    const note = await createNote(v, { content: editedBody });
    const p1 = await uploadFile(v, new Uint8Array([1]), "f1.webm");
    const p2 = await uploadFile(v, new Uint8Array([2]), "f2.webm");
    const pGone = await uploadFile(v, new Uint8Array([3]), "gone.webm");
    const pDone = await uploadFile(v, new Uint8Array([4]), "done.webm");
    const pImg = await uploadFile(v, new Uint8Array([5]), "pic.png", "image/png");

    const f1 = await attach(v, note.id, { path: p1, mimeType: "audio/webm", transcribe: false });
    const f2 = await attach(v, note.id, { path: p2, mimeType: "audio/webm", transcribe: false });
    const fGone = await attach(v, note.id, { path: pGone, mimeType: "audio/webm", transcribe: false });
    const aDone = await attach(v, note.id, { path: pDone, mimeType: "audio/webm", transcribe: false });
    const aImg = await attach(v, note.id, { path: pImg, mimeType: "image/png" });

    await setAttachmentMeta(v, f1.id, { transcribe_status: "failed", transcribe_origin: "legacy", transcribe_error: "e1" });
    await setAttachmentMeta(v, f2.id, { transcribe_status: "failed", transcribe_origin: "legacy", transcribe_error: "e2" });
    await setAttachmentMeta(v, fGone.id, { transcribe_status: "failed", transcribe_origin: "legacy", transcribe_error: "e3" });
    await setAttachmentMeta(v, aDone.id, { transcribe_status: "done", transcript: "already done" });
    await env.ATTACHMENTS.delete(r2Key(v, pGone));

    const byName = stubProvider((inp) => ({ text: `words for ${inp.filename}`, audioSeconds: 5 }));
    const res = await retryPost(v, note.id, { prefix: "/api/records" });
    expect(res.status).toBe(202);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({
      status: "queued",
      attachment_id: f1.id,
      attachment_path: p1,
      attachment_ids: [f1.id, f2.id],
      queued: 2,
      retried: 2,
      skipped: [{ attachment_id: fGone.id, reason: "audio_missing" }],
      transcript_note_id: note.id,
      worker: "alarm-armed",
    });

    const atts = await getAttachments(v, note.id);
    expect(atts.find((a) => a.id === f1.id).metadata.transcribe_status).toBe("pending");
    expect(atts.find((a) => a.id === f2.id).metadata.transcribe_status).toBe("pending");
    expect(atts.find((a) => a.id === fGone.id).metadata.transcribe_status).toBe("failed");
    expect(atts.find((a) => a.id === aDone.id).metadata.transcribe_status).toBe("done");
    expect(atts.find((a) => a.id === aImg.id).metadata?.transcribe_status).toBeUndefined();

    // Since the marker was edited out, transcribe_stub was NOT re-armed and body stays untouched after alarm!
    await runAlarmWith(v, byName);
    const afterNote = await getNote(v, note.id);
    expect(afterNote.content).toBe(editedBody);
    expect(afterNote.metadata?.transcribe_stub).toBeUndefined();
    const afterAtts = await getAttachments(v, note.id);
    expect(afterAtts.find((a) => a.id === f1.id).metadata.transcribe_status).toBe("done");
    expect(afterAtts.find((a) => a.id === f2.id).metadata.transcribe_status).toBe("done");

    // Retrying again when only the missing-R2 attachment remains failed → 404 audio_missing.
    const rGone = await retryPost(v, note.id, { prefix: "/api/records" });
    expect(rGone.status).toBe(404);
    expect(((await rGone.json()) as any).error_type).toBe("audio_missing");
  });

  it("allows typed keys to retry-transcription on in-scope records and hides out-of-scope records with 404", async () => {
    const v = freshVault("c7-typed");
    await pushEntitlement(v, true, 600);
    expect(
      (
        await op(v, "/api/types/meeting", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ description: "meeting records" }),
        })
      ).status,
    ).toBeLessThan(300);
    expect(
      (
        await op(v, "/api/grants/k1", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            grantee: "key:k1",
            types: { meeting: ["read", "create", "update", "delete"] },
            expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          }),
        })
      ).status,
    ).toBe(201);
    const key = await mintToken({
      vault: v,
      scopes: `vault:${v}:read vault:${v}:write`,
      clientId: "parachute-app-key",
      key: { name: "k1", kind: "agent" },
      permissions: { app_key: "k1", grant: "k1" },
    });

    const inScope = await createNote(v, { content: "In-scope meeting", types: ["meeting"] });
    const outOfScope = await createNote(v, { content: "Private note" });
    const pIn = await uploadFile(v, new Uint8Array([1, 2]), "in.webm");
    const pOut = await uploadFile(v, new Uint8Array([3, 4]), "out.webm");
    const attIn = await attach(v, inScope.id, { path: pIn, mimeType: "audio/webm", transcribe: false });
    const attOut = await attach(v, outOfScope.id, { path: pOut, mimeType: "audio/webm", transcribe: false });

    const ok = await retryPost(v, inScope.id, {
      prefix: "/api/records",
      token: key,
      body: { attachment_id: attIn.id },
    });
    expect(ok.status, await ok.clone().text()).toBe(202);

    const hidden = await retryPost(v, outOfScope.id, {
      prefix: "/api/records",
      token: key,
      body: { attachment_id: attOut.id },
    });
    expect(hidden.status).toBe(404);
  });

  it("a never-sent recording queued by id leaves a sibling's bare marker alone", async () => {
    const v = freshVault("c7-sibling-marker");
    await pushEntitlement(v, true, 600);
    const body = "# Memo\n\n_Transcription unavailable._\n";
    const note = await createNote(v, { content: body });
    const pA = await uploadFile(v, new Uint8Array([7, 1]), "a.webm");
    const pB = await uploadFile(v, new Uint8Array([7, 2]), "b.webm");
    const a = await attach(v, note.id, { path: pA, mimeType: "audio/webm", transcribe: false });
    const b = await attach(v, note.id, { path: pB, mimeType: "audio/webm", transcribe: false });
    await setAttachmentMeta(v, a.id, { transcribe_status: "failed", transcribe_origin: "legacy", transcribe_error: "upstream 503" });

    const wordsOfB = stubProvider(() => ({ text: "Words of B.", audioSeconds: 4 }));
    const res = await retryPost(v, note.id, { body: { attachment_id: b.id } });
    expect(res.status, await res.clone().text()).toBe(202);
    const rowB = (await getAttachments(v, note.id)).find((x) => x.id === b.id);
    expect(rowB.metadata.transcribe_origin).toBe("auto");
    expect((await getNote(v, note.id)).content).toBe(body);

    await runAlarmWith(v, wordsOfB);
    expect((await getNote(v, note.id)).content).toBe(body);
    const after = await getAttachments(v, note.id);
    expect(after.find((x) => x.id === a.id).metadata.transcribe_status).toBe("failed");
    expect(after.find((x) => x.id === b.id).metadata.transcribe_status).toBe("done");
  });

  it("a failed recording sent with transcribe: true under a non-audio MIME type stays retriable", async () => {
    const v = freshVault("c7-ogg");
    await pushEntitlement(v, true, 600);
    const editedBody = "Marker edited away.";
    const note = await createNote(v, { content: editedBody });
    const p = await uploadFile(v, new Uint8Array([9, 9]), "memo.ogg", "application/ogg");
    const att = await attach(v, note.id, { path: p, mimeType: "application/ogg", transcribe: false });
    await setAttachmentMeta(v, att.id, { transcribe_status: "failed", transcribe_origin: "legacy", transcribe_error: "upstream 503" });

    const all = await retryPost(v, note.id);
    expect(all.status, await all.clone().text()).toBe(202);
    expect(((await all.json()) as any).attachment_ids).toEqual([att.id]);
    const row = (await getAttachments(v, note.id)).find((x) => x.id === att.id);
    expect(row.metadata.transcribe_status).toBe("pending");
    // Its marker was edited away: it runs as auto (words on the attachment, body never appended to), and no stub.
    expect(row.metadata.transcribe_origin).toBe("auto");
    expect((await getNote(v, note.id)).metadata?.transcribe_stub).toBeUndefined();

    await setAttachmentMeta(v, att.id, { transcribe_status: "failed" });
    const one = await retryPost(v, note.id, { body: { attachment_id: att.id } });
    expect(one.status, await one.clone().text()).toBe(202);
  });

  it("a never-sent recording whose own pending marker is in the body fills it in (legacy, as a box does)", async () => {
    const v = freshVault("c7-own-marker");
    await pushEntitlement(v, true, 600);
    const note = await createNote(v, { content: "# Memo\n\n_Transcript pending._\n" });
    const p = await uploadFile(v, new Uint8Array([3, 3]), "memo.webm");
    const att = await attach(v, note.id, { path: p, mimeType: "audio/webm", transcribe: false });

    const res = await retryPost(v, note.id, { body: { attachment_id: att.id } });
    expect(res.status, await res.clone().text()).toBe(202);
    expect((await getAttachments(v, note.id))[0].metadata.transcribe_origin).toBe("legacy");
    expect((await getNote(v, note.id)).metadata?.transcribe_stub).toBe(true);

    await runAlarmWith(v, stubProvider(() => ({ text: "Filled in.", audioSeconds: 2 })));
    const after = await getNote(v, note.id);
    expect(after.content).toContain("Filled in.");
    expect(after.content).not.toContain("_Transcript pending._");
  });

  it("asking again for a finished part while a sibling part keeps the stub live never appends its words to the body", async () => {
    const v = freshVault("c7-redo-done");
    await pushEntitlement(v, true, 600);
    const body = "# Memo\n\nPart one words.\n\n_Transcript pending (part 2)._\n";
    const note = await createNote(v, { content: body });
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      const n = await inst.store.getNote(note.id);
      await inst.store.updateNote(note.id, { metadata: { ...(n.metadata ?? {}), transcribe_stub: true }, skipUpdatedAt: true });
    });
    const p1 = await uploadFile(v, new Uint8Array([4, 1]), "p1.webm");
    const p2 = await uploadFile(v, new Uint8Array([4, 2]), "p2.webm");
    const a1 = await attach(v, note.id, { path: p1, mimeType: "audio/webm", transcribe: false });
    const a2 = await attach(v, note.id, { path: p2, mimeType: "audio/webm", transcribe: false });
    await setAttachmentMeta(v, a1.id, { transcribe_status: "done", transcribe_origin: "legacy", segment_index: 0, transcript: "Part one words." });
    // Part 2 waits out a backoff, so it holds the stub but the alarm leaves it alone during this test.
    await setAttachmentMeta(v, a2.id, {
      transcribe_status: "pending",
      transcribe_origin: "legacy",
      segment_index: 1,
      transcribe_backoff_until: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const res = await retryPost(v, note.id, { body: { attachment_id: a1.id } });
    expect(res.status, await res.clone().text()).toBe(202);
    expect((await getAttachments(v, note.id)).find((x) => x.id === a1.id).metadata.transcribe_origin).toBe("auto");

    await runAlarmWith(v, stubProvider(() => ({ text: "Part one again.", audioSeconds: 2 })));
    expect((await getNote(v, note.id)).content).toBe(body);
    const row1 = (await getAttachments(v, note.id)).find((x) => x.id === a1.id);
    expect(row1.metadata.transcribe_status).toBe("done");
    expect(row1.metadata.transcript).toBe("Part one again.");
  });

  it("a finished sibling never blocks a failed recording from its own bare marker", async () => {
    const v = freshVault("c7-done-sibling");
    await pushEntitlement(v, true, 600);
    const note = await createNote(v, { content: "# Memo\n\nFirst words.\n\n_Transcription unavailable._\n" });
    const pA = await uploadFile(v, new Uint8Array([5, 1]), "a.webm");
    const pB = await uploadFile(v, new Uint8Array([5, 2]), "b.webm");
    const a = await attach(v, note.id, { path: pA, mimeType: "audio/webm", transcribe: false });
    const b = await attach(v, note.id, { path: pB, mimeType: "audio/webm", transcribe: false });
    await setAttachmentMeta(v, a.id, { transcribe_status: "done", transcribe_origin: "legacy", transcript: "First words." });
    await setAttachmentMeta(v, b.id, { transcribe_status: "failed", transcribe_origin: "legacy", transcribe_error: "upstream 503" });

    const res = await retryPost(v, note.id);
    expect(res.status, await res.clone().text()).toBe(202);
    expect((await getAttachments(v, note.id)).find((x) => x.id === b.id).metadata.transcribe_origin).toBe("legacy");
    await runAlarmWith(v, stubProvider(() => ({ text: "Second words.", audioSeconds: 2 })));
    const after = (await getNote(v, note.id)).content;
    expect(after).toContain("Second words.");
    expect(after).not.toContain("_Transcription unavailable._");
  });

  it("a part stopped by the monthly limit keeps its bare marker when another recording is asked for by id", async () => {
    const v = freshVault("c7-limit-sibling");
    await pushEntitlement(v, true, 600);
    const body = `# Memo\n\nPart one.\n\n${TRANSCRIPT_LIMIT_REACHED}\n`;
    const note = await createNote(v, { content: body });
    const pSeg = await uploadFile(v, new Uint8Array([6, 1]), "seg.webm");
    const pNew = await uploadFile(v, new Uint8Array([6, 2]), "new.webm");
    const seg = await attach(v, note.id, { path: pSeg, mimeType: "audio/webm", transcribe: false });
    const fresh = await attach(v, note.id, { path: pNew, mimeType: "audio/webm", transcribe: false });
    await setAttachmentMeta(v, seg.id, {
      transcribe_status: "failed",
      transcribe_origin: "legacy",
      segment_index: 1,
      transcribe_error_code: "monthly_limit_reached",
    });

    const res = await retryPost(v, note.id, { body: { attachment_id: fresh.id } });
    expect(res.status, await res.clone().text()).toBe(202);
    expect((await getAttachments(v, note.id)).find((x) => x.id === fresh.id).metadata.transcribe_origin).toBe("auto");
    expect((await getNote(v, note.id)).content).toBe(body);
  });

  it("asking again for a finished recording keeps its words and engine until the new run succeeds", async () => {
    const v = freshVault("c7-keep-engine");
    await pushEntitlement(v, true, 600);
    const note = await createNote(v, { content: "Plain." });
    const p = await uploadFile(v, new Uint8Array([8, 8]), "m.webm");
    const att = await attach(v, note.id, { path: p, mimeType: "audio/webm", transcribe: false });
    await setAttachmentMeta(v, att.id, {
      transcribe_status: "done",
      transcribe_origin: "auto",
      transcript: "Corrected by a person.",
      transcribe_engine: "external",
      transcribe_done_at: "2026-12-01T00:00:00.000Z",
    });
    const res = await retryPost(v, note.id, { body: { attachment_id: att.id } });
    expect(res.status, await res.clone().text()).toBe(202);
    const row = (await getAttachments(v, note.id))[0];
    expect(row.metadata.transcribe_status).toBe("pending");
    expect(row.metadata.transcript).toBe("Corrected by a person.");
    expect(row.metadata.transcribe_engine).toBe("external");
  });
});
