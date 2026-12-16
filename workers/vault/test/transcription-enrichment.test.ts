/**
 * T-701 Slice W5 — Cloud Transcription Enrichment Seam end-to-end workerd tests:
 *   1. `transcription.diarize` hint across REST attach (`/api/notes` & `/api/records`),
 *      upload tickets (MCP `request-attachment-upload` / `attachment-url` / staged),
 *      stream upload (`X-Parachute-Transcribe-Diarize`), vault setting (`PATCH /api/vault`),
 *      capability advertising (`diarize: boolean`), forwarding to `http` (extensions on),
 *      and `transcribe_diarize: "wanted"` fallback on `workers-ai` / `http` extensions off.
 *   2. Segments attachment (`<audio path>.transcript.json`) from both `http` `verbose_json`
 *      and Workers AI (K12), compact pointer (`transcript_segments`), speaker-turn body
 *      formatting, and `?include=derived` hiding on REST list & note endpoints (while
 *      storage fetch, accounting, and delete cleanup still include derived rows).
 *   3. `attachment.transcribed` live WebSocket event delivered on terminal `done` & `failed`
 *      (from DO alarm and write-back route), respecting tag-scope & read permissions.
 *   4. `PUT /api/notes/:id/attachments/:attachmentId/transcript` (and `/api/records/...`)
 *      write-back route: validation, write/tag-scope enforcement, R2+SQLite replacement
 *      without duplicate rows, `transcribe_diarize: "wanted"` → `"done"`, note body update,
 *      and live WS broadcast.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base, createNote, freshVault, mintToken, op } from "./helpers.ts";
import { r2Key } from "../src/rest/storage-constants.ts";
import { HttpTranscriptionProvider } from "../src/transcription/http.ts";
import { WorkersAiProvider, type WorkersAiLike } from "../src/transcription/workers-ai.ts";
import type { TranscriptionProvider } from "@openparachute/core/src/transcription/provider.js";

function doStub(vault: string): DurableObjectStub {
  return env.VAULT.get(env.VAULT.idFromName(vault)) as unknown as DurableObjectStub;
}

async function setProvider(vault: string, provider: TranscriptionProvider): Promise<void> {
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    inst.__setTestProvider(provider);
  });
}

/**
 * Run the transcription alarm until nothing is left pending. The vault arms its own alarm on attach, and the two can
 * overlap (one returns at once while the other is still transcribing), so one call alone can come back too early.
 */
async function runAlarm(vault: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const pending = await runInDurableObject<DurableObject, number>(doStub(vault), async (inst: any) => {
      await inst.alarm();
      return inst.ctx.storage.sql
        .exec("SELECT count(*) AS n FROM attachments WHERE json_extract(metadata, '$.transcribe_status') = 'pending'")
        .one().n as number;
    });
    if (pending === 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("transcription still pending after 100 alarm runs");
}

async function pushEntitlement(vault: string, enabled: boolean, minutes_limit: number): Promise<void> {
  const res = await op(vault, "/api/internal/config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transcription: { enabled, minutes_limit } }),
  });
  expect(res.status).toBe(200);
}

async function uploadAudio(vault: string, bytes = new Uint8Array([1, 2, 3, 4, 5, 6])): Promise<string> {
  const form = new FormData();
  form.append("file", new File([bytes], "memo.webm", { type: "audio/webm" }));
  const res = await op(vault, "/api/storage/upload", { method: "POST", body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { path: string }).path;
}

async function fileGrant(vault: string, name: string, types: Record<string, string[]>): Promise<void> {
  const res = await op(vault, `/api/grants/${name}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grantee: `key:${name}`,
      types,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
}

function typedKey(vault: string, name: string, write = true): Promise<string> {
  return mintToken({
    vault,
    scopes: write ? `vault:${vault}:read vault:${vault}:write` : `vault:${vault}:read`,
    clientId: "parachute-app-key",
    key: { name, kind: "agent" },
    permissions: { app_key: name, grant: name },
  });
}

interface WsClient {
  nextMessage(timeoutMs?: number): Promise<any>;
  readSnapshot(): Promise<any[]>;
  expectSilence(ms: number): Promise<void>;
  close(): void;
}

async function connectWs(vault: string, token: string, query = ""): Promise<WsClient> {
  const res = await SELF.fetch(`${base(vault)}/api/subscribe${query}`, {
    headers: { Upgrade: "websocket" },
  });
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
      const t = setTimeout(() => reject(new Error("ws message timeout")), timeoutMs);
      waiters.push((m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };
  ws.send(JSON.stringify({ type: "auth", token }));
  const client: WsClient = {
    nextMessage,
    async readSnapshot() {
      const notes: any[] = [];
      for (;;) {
        const m = await nextMessage();
        expect(m.type).toBe("snapshot");
        notes.push(...(m.notes ?? []));
        if (m.done) return notes;
      }
    },
    async expectSilence(ms: number) {
      if (queue.length > 0) throw new Error(`unexpected ws message: ${JSON.stringify(queue[0])}`);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          const idx = waiters.indexOf(onMsg);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve();
        }, ms);
        const onMsg = (m: any) => {
          clearTimeout(t);
          reject(new Error(`unexpected ws message during silence: ${JSON.stringify(m)}`));
        };
        waiters.push(onMsg);
      });
    },
    close() {
      try {
        ws.close();
      } catch {}
    },
  };
  await client.readSnapshot();
  return client;
}

describe("T-701 W5 §4.1: transcription.diarize hint, vault setting & capability", () => {
  it("advertises diarize:true only when http engine has extensions enabled, and false otherwise", async () => {
    const vHttpOn = freshVault("w5-cap-on");
    await setProvider(vHttpOn, new HttpTranscriptionProvider({ url: "https://asr.example", httpExtensions: true }));
    expect(((await (await op(vHttpOn, "/api/vault")).json()) as any).transcription).toEqual({
      enabled: true,
      state: "ready",
      provider: "http",
      diarize: true,
    });

    const vHttpOff = freshVault("w5-cap-off");
    await setProvider(vHttpOff, new HttpTranscriptionProvider({ url: "https://asr.example", httpExtensions: false }));
    expect(((await (await op(vHttpOff, "/api/vault")).json()) as any).transcription).toEqual({
      enabled: true,
      state: "ready",
      provider: "http",
      diarize: false,
    });

    const vWai = freshVault("w5-cap-wai");
    await pushEntitlement(vWai, true, 600);
    expect(((await (await op(vWai, "/api/vault")).json()) as any).transcription).toEqual({
      enabled: true,
      state: "ready",
      diarize: false,
      minutes_remaining: 600,
    });
  });

  it("supports vault setting config.transcription.diarize and per-request precedence across REST, ticket, and stream routes", async () => {
    const v = freshVault("w5-hints");
    await pushEntitlement(v, true, 600);

    // Invalid vault setting → 400
    const badPatch = await op(v, "/api/vault", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: { transcription: { diarize: "yes" } } }),
    });
    expect(badPatch.status).toBe(400);

    // Set vault default diarize: true
    const okPatch = await op(v, "/api/vault", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: { transcription: { diarize: true } } }),
    });
    expect(okPatch.status).toBe(200);
    expect(((await okPatch.json()) as any).config.transcription).toEqual({ diarize: true });
    expect(((await (await op(v, "/api/vault")).json()) as any).config.transcription).toEqual({ diarize: true });

    const note = await createNote(v, { content: "_Transcript pending._", path: "voice/hints" });
    const p1 = await uploadAudio(v);
    const p2 = await uploadAudio(v);
    const p3 = await uploadAudio(v);

    // 1. REST /api/notes/:id/attachments with omitted hint inherits vault diarize:true → transcribe_diarize:"wanted"
    const a1Res = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: p1, mimeType: "audio/webm", transcribe: true }),
    });
    expect(a1Res.status).toBe(201);
    const a1 = (await a1Res.json()) as any;
    expect(a1.metadata.transcribe_diarize).toBe("wanted");

    // 2. REST /api/records/:id/attachments with explicit diarize:false overrides vault default
    const a2Res = await op(v, `/api/records/${note.id}/attachments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: p2, mimeType: "audio/webm", transcribe: true, transcription: { diarize: false } }),
    });
    expect(a2Res.status).toBe(201);
    const a2 = (await a2Res.json()) as any;
    // The engine records an explicit decline as "off" (core 17cc92b, rest/notes.ts), so the vault setting cannot turn it on.
    expect((a2.fields ?? a2.metadata)?.transcribe_diarize).toBe("off");

    // 3. Invalid REST transcription.diarize → 400
    const badAttach = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: p3, mimeType: "audio/webm", transcribe: true, transcription: { diarize: 123 } }),
    });
    expect(badAttach.status).toBe(400);

    // Flip vault default back to false, then test explicit diarize:true on ticket, staged, and stream routes.
    expect(
      (
        await op(v, "/api/vault", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ config: { transcription: { diarize: false } } }),
        })
      ).status,
    ).toBe(200);

    // 4. Upload ticket via MCP attachment-url { action: "upload", transcription: { diarize: true } }
    const mcpRes = await op(v, "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "attachment-url",
          arguments: {
            action: "upload",
            record: note.id,
            filename: "ticket.webm",
            mime_type: "audio/webm",
            size_bytes: 4,
            transcribe: true,
            transcription: { diarize: true },
          },
        },
      }),
    });
    const mcpJson = (await mcpRes.json()) as any;
    expect(mcpJson.result.isError).toBeFalsy();
    const ticketOut = JSON.parse(mcpJson.result.content[0].text);
    const spendRes = await SELF.fetch(`https://vault.test${new URL(ticketOut.url).pathname}`, {
      method: "PUT",
      headers: { "content-length": "4" },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(spendRes.status).toBe(201);
    expect(((await spendRes.json()) as any).metadata.transcribe_diarize).toBe("wanted");

    // 5. Stream upload with X-Parachute-Transcribe-Diarize: true
    const streamRes = await op(v, "/api/attachments/stream", {
      method: "POST",
      headers: {
        "x-parachute-record": encodeURIComponent(note.id),
        "x-parachute-filename": encodeURIComponent("stream.mp3"),
        "x-parachute-mime-type": "audio/mpeg",
        "x-parachute-transcribe": "true",
        "x-parachute-transcribe-diarize": "true",
        "content-length": "4",
      },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(streamRes.status).toBe(201);
    const streamOut = (await streamRes.json()) as { attachment: { id: string } };
    const noteAttsAfterStream = (await (await op(v, `/api/notes/${note.id}/attachments`)).json()) as any[];
    const streamAtt = noteAttsAfterStream.find((a) => a.id === streamOut.attachment.id);
    expect(streamAtt?.metadata?.transcribe_diarize).toBe("wanted");

    // Invalid stream diarize header → 400
    const badStream = await op(v, "/api/attachments/stream", {
      method: "POST",
      headers: {
        "x-parachute-record": encodeURIComponent(note.id),
        "x-parachute-filename": encodeURIComponent("bad.mp3"),
        "x-parachute-mime-type": "audio/mpeg",
        "x-parachute-transcribe": "true",
        "x-parachute-transcribe-diarize": "bogus",
        "content-length": "4",
      },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(badStream.status).toBe(400);
  });

  it("forwards diarize:true to http provider (extensions on), stores segments + speaker turns; keeps transcribe_diarize:wanted when engine cannot diarize", async () => {
    // Part A: http engine WITH extensions enabled → forwards diarize=true, stores .transcript.json, formats speaker turns, sets transcribe_diarize:"done"
    const vHttp = freshVault("w5-http-diar");
    const recordedDiarize: Array<string | File | null> = [];
    await setProvider(
      vHttp,
      new HttpTranscriptionProvider({
        url: "https://asr.example",
        model: "whisper-diarize-v1",
        httpExtensions: true,
        fetchImpl: async (_url, init) => {
          const form = init?.body as FormData;
          recordedDiarize.push(form.get("diarize"));
          return Response.json({
            text: "Hello Bob. Hi Alice.",
            duration: 9.5,
            language: "en",
            speakers: ["Alice", "Bob"],
            segments: [
              { start: 0, end: 3, text: "Hello Bob.", speaker: "Alice" },
              { start: 3, end: 6, text: "Nice to see you.", speaker: "Alice" },
              { start: 6, end: 9.5, text: "Hi Alice.", speaker: "Bob" },
            ],
          });
        },
      }),
    );

    const noteA = await createNote(vHttp, { content: "# Standup\n\n_Transcript pending._", path: "voice/standup" });
    const audioPathA = await uploadAudio(vHttp);
    const attachA = (await (
      await op(vHttp, `/api/notes/${noteA.id}/attachments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: audioPathA,
          mimeType: "audio/webm",
          transcribe: true,
          transcription: { diarize: true },
        }),
      })
    ).json()) as any;

    await runAlarm(vHttp);
    expect(recordedDiarize).toEqual(["true"]);

    // Note body formatted with one paragraph per speaker turn
    const noteBodyA = ((await (await op(vHttp, `/api/notes/${noteA.id}`)).json()) as any).content;
    expect(noteBodyA).toBe("# Standup\n\n**Alice:** Hello Bob. Nice to see you.\n\n**Bob:** Hi Alice.");

    // Default attachment list hides derived .transcript.json; ?include=derived shows it!
    const defaultAtts = (await (await op(vHttp, `/api/notes/${noteA.id}/attachments`)).json()) as any[];
    expect(defaultAtts).toHaveLength(1);
    expect(defaultAtts[0].id).toBe(attachA.id);
    expect(defaultAtts[0].metadata.transcribe_diarize).toBe("done");
    expect(defaultAtts[0].metadata.transcript_segments).toEqual({
      path: `${audioPathA}.transcript.json`,
      count: 3,
      speakers: ["Alice", "Bob"],
    });

    const withDerived = (await (await op(vHttp, `/api/notes/${noteA.id}/attachments?include=derived`)).json()) as any[];
    expect(withDerived).toHaveLength(2);
    const derivedRow = withDerived.find((a) => a.path === `${audioPathA}.transcript.json`);
    expect(derivedRow).toBeDefined();
    expect(derivedRow.mimeType).toBe("application/json");
    expect(derivedRow.metadata.role).toBe("transcript-segments");
    expect(derivedRow.metadata.transcript_of).toBe(attachA.id);

    // Note GET ?include_attachments=true hides derived by default and reveals them with ?include=derived
    const noteDefault = (await (await op(vHttp, `/api/notes/${noteA.id}?include_attachments=true`)).json()) as any;
    expect(noteDefault.attachments).toHaveLength(1);
    const noteDerived = (await (
      await op(vHttp, `/api/notes/${noteA.id}?include_attachments=true&include=derived`)
    ).json()) as any;
    expect(noteDerived.attachments).toHaveLength(2);

    // Segments JSON stored in R2 is readable via /api/storage/<path>
    const storedSegRes = await op(vHttp, `/api/storage/${audioPathA}.transcript.json`);
    expect(storedSegRes.status).toBe(200);
    const storedSegDoc = (await storedSegRes.json()) as any;
    expect(storedSegDoc).toEqual({
      version: 1,
      engine: "http",
      model: "whisper-diarize-v1",
      text: "Hello Bob. Hi Alice.",
      duration: 9.5,
      language: "en",
      segments: [
        { start: 0, end: 3, text: "Hello Bob.", speaker: "Alice" },
        { start: 3, end: 6, text: "Nice to see you.", speaker: "Alice" },
        { start: 6, end: 9.5, text: "Hi Alice.", speaker: "Bob" },
      ],
      speakers: ["Alice", "Bob"],
    });

    // Part B: Workers AI (cannot diarize) transcribes plainly, keeps K12 segments, records transcribe_diarize:"wanted"
    const vWai = freshVault("w5-wai-wanted");
    await pushEntitlement(vWai, true, 600);
    const aiStub: WorkersAiLike = {
      async run() {
        return {
          text: "Plain transcript from workers ai.",
          transcription_info: { duration: 4.2, language: "en" },
          segments: [
            { start: 0, end: 2.1, text: "Plain transcript" },
            { start: 2.1, end: 4.2, text: "from workers ai." },
          ],
        };
      },
    };
    await setProvider(vWai, new WorkersAiProvider(aiStub));

    const noteB = await createNote(vWai, { content: "_Transcript pending._", path: "voice/wai" });
    const audioPathB = await uploadAudio(vWai);
    await op(vWai, `/api/notes/${noteB.id}/attachments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: audioPathB,
        mimeType: "audio/webm",
        transcribe: true,
        transcription: { diarize: true },
      }),
    });

    await runAlarm(vWai);

    const waiAtts = (await (await op(vWai, `/api/notes/${noteB.id}/attachments`)).json()) as any[];
    expect(waiAtts).toHaveLength(1);
    expect(waiAtts[0].metadata.transcribe_status).toBe("done");
    expect(waiAtts[0].metadata.transcribe_diarize).toBe("wanted");
    expect(waiAtts[0].metadata.transcript_segments).toEqual({
      path: `${audioPathB}.transcript.json`,
      count: 2,
      speakers: [],
    });

    const waiSegDoc = (await (await op(vWai, `/api/storage/${audioPathB}.transcript.json`)).json()) as any;
    expect(waiSegDoc.version).toBe(1);
    expect(waiSegDoc.engine).toBe("workers-ai");
    expect(waiSegDoc.segments).toHaveLength(2);
    expect(waiSegDoc.speakers).toEqual([]);
  });
});

describe("diarize: true, false, \"auto\" and omitted decide as a box decides (R3-P2-06)", () => {
  /** A real http provider against a faked engine that names speakers only when asked to. */
  async function vaultWithEngine(name: string, httpExtensions: boolean): Promise<{ v: string; asked: Array<string | null> }> {
    const v = freshVault(name);
    const asked: Array<string | null> = [];
    await setProvider(
      v,
      new HttpTranscriptionProvider({
        url: "https://asr.example",
        model: "m",
        httpExtensions,
        fetchImpl: async (_url, init) => {
          const diarize = (init?.body as FormData).get("diarize") as string | null;
          asked.push(diarize);
          return Response.json(
            diarize === "true"
              ? { text: "Hi. Hello.", segments: [{ start: 0, end: 1, text: "Hi.", speaker: "Ann" }, { start: 1, end: 2, text: "Hello.", speaker: "Ben" }] }
              : { text: "Hi. Hello.", segments: [{ start: 0, end: 2, text: "Hi. Hello." }] },
          );
        },
      }),
    );
    return { v, asked };
  }
  /** Attach one recording with this hint, transcribe it, and say what the engine was asked and what the row records. */
  async function run(v: string, asked: Array<string | null>, transcription?: Record<string, unknown>) {
    const note = await createNote(v, { content: "_Transcript pending._", path: `memo/${crypto.randomUUID()}`, metadata: { transcribe_stub: true } });
    const path = await uploadAudio(v, crypto.getRandomValues(new Uint8Array(8)));
    const made = await op(v, `/api/notes/${note.id}/attachments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, mimeType: "audio/webm", transcribe: true, ...(transcription ? { transcription } : {}) }),
    });
    expect(made.status).toBe(201);
    const before = asked.length;
    await runAlarm(v);
    const [att] = (await (await op(v, `/api/notes/${note.id}/attachments`)).json()) as any[];
    const body = ((await (await op(v, `/api/notes/${note.id}`)).json()) as any).content as string;
    return { asked: asked.slice(before), diarize: att.metadata.transcribe_diarize, speakerBody: body.includes("**Ann:**") };
  }

  it("a capable engine, vault setting unset: auto diarizes; true diarizes; false and omitted don't", async () => {
    const { v, asked } = await vaultWithEngine("r3-diar-capable", true);
    expect(await run(v, asked, { diarize: "auto" })).toEqual({ asked: ["true"], diarize: "done", speakerBody: true });
    expect(await run(v, asked, { diarize: true })).toEqual({ asked: ["true"], diarize: "done", speakerBody: true });
    expect(await run(v, asked, { diarize: false })).toEqual({ asked: [null], diarize: "off", speakerBody: false });
    expect(await run(v, asked)).toEqual({ asked: [null], diarize: undefined, speakerBody: false });
  });

  it("a capable engine, vault setting false: auto still diarizes; vault \"auto\" diarizes an upload that names nothing", async () => {
    const { v, asked } = await vaultWithEngine("r3-diar-vault", true);
    const setVault = async (diarize: unknown) =>
      expect(
        (await op(v, "/api/vault", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ config: { transcription: { diarize } } }) })).status,
      ).toBe(200);
    await setVault(false);
    expect(await run(v, asked, { diarize: "auto" })).toEqual({ asked: ["true"], diarize: "done", speakerBody: true });
    expect(await run(v, asked)).toEqual({ asked: [null], diarize: undefined, speakerBody: false });
    await setVault("auto");
    expect(await run(v, asked)).toEqual({ asked: ["true"], diarize: "done", speakerBody: true });
  });

  it("an engine that can't diarize: auto transcribes plainly and keeps \"auto\"; true leaves \"wanted\" for an enricher", async () => {
    const { v, asked } = await vaultWithEngine("r3-diar-plain", false);
    expect(await run(v, asked, { diarize: "auto" })).toEqual({ asked: [null], diarize: "auto", speakerBody: false });
    expect(await run(v, asked, { diarize: true })).toEqual({ asked: [null], diarize: "wanted", speakerBody: false });
  });
});

describe("T-701 W5 §4.3: attachment.transcribed WS event & PUT .../transcript write-back (with tag-scope safety)", () => {
  it("broadcasts attachment.transcribed on alarm done/failed and PUT write-back, strictly respecting tag-scope", async () => {
    const v = freshVault("w5-ws-wb");
    await pushEntitlement(v, true, 600);
    for (const t of ["work", "private"]) {
      expect(
        (
          await op(v, `/api/types/${t}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ description: t }),
          })
        ).status,
      ).toBe(200);
    }
    await fileGrant(v, "work-agent", { work: ["read", "create", "update", "delete"] });
    const workWriteTok = await typedKey(v, "work-agent", true);
    const workReadTok = await typedKey(v, "work-agent", false);
    const fullReadTok = await mintToken({ vault: v, scopes: `vault:${v}:read` });
    const fullWriteTok = await mintToken({ vault: v, scopes: `vault:${v}:read vault:${v}:write` });

    const workNote = await createNote(v, {
      content: "_Transcript pending._",
      path: "work/memo",
      tags: ["work"],
      metadata: { transcribe_stub: true },
    });
    const privateNote = await createNote(v, { content: "_Transcript pending._", path: "private/diary", tags: ["private"] });

    // Open two live WebSockets: one full-access, one tag-scoped to `work` only
    const wsFull = await connectWs(v, fullReadTok);
    const wsWork = await connectWs(v, workReadTok);

    try {
      // Workers AI stub (cannot diarize → records transcribe_diarize: "wanted")
      await setProvider(
        v,
        new WorkersAiProvider({
          async run() {
            return {
              text: "Initial plain text.",
              transcription_info: { duration: 12.0, language: "en" },
              segments: [{ start: 0, end: 12.0, text: "Initial plain text." }],
            };
          },
        }),
      );

      // 1. Private note transcription via alarm → wsFull sees attachment.transcribed, wsWork stays SILENT
      const privAudio = await uploadAudio(v);
      const privAtt = (await (
        await op(v, `/api/notes/${privateNote.id}/attachments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            path: privAudio,
            mimeType: "audio/webm",
            transcribe: true,
            transcription: { diarize: true },
          }),
        })
      ).json()) as any;
      // Drain the note metadata upsert from transcribe_stub on wsFull
      let msg = await wsFull.nextMessage();
      while (msg.type === "upsert") msg = await wsFull.nextMessage().catch(() => null);
      // Run alarm for private note
      await runAlarm(v);
      let privEvent: any = msg;
      while (privEvent && privEvent.type !== "attachment.transcribed") {
        privEvent = await wsFull.nextMessage();
      }
      if (!privEvent) {
        for (;;) {
          const m = await wsFull.nextMessage();
          if (m.type === "attachment.transcribed") {
            privEvent = m;
            break;
          }
        }
      }
      expect(privEvent).toEqual({
        type: "attachment.transcribed",
        vault: v,
        note_id: privateNote.id,
        note_path: "private/diary",
        attachment_id: privAtt.id,
        path: privAudio,
        mime_type: "audio/webm",
        status: "done",
        transcribe_diarize: "wanted",
        audio_seconds: 12,
        source: "worker",
      });
      // Tag-scoped `work` socket MUST NEVER receive events for `private` note!
      await wsWork.expectSilence(150);

      // 2. Write-back permission & validation checks on PUT /api/notes/:id/attachments/:attId/transcript
      // Read-only token → 403 insufficient_scope
      const roRes = await SELF.fetch(`${base(v)}/api/notes/${privateNote.id}/attachments/${privAtt.id}/transcript`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${fullReadTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "nope" }),
      });
      expect(roRes.status).toBe(403);

      // Tag-scoped `work` write key targeting `private` note → 404, exactly as a note that doesn't exist (no leak).
      const oosRes = await SELF.fetch(`${base(v)}/api/notes/${privateNote.id}/attachments/${privAtt.id}/transcript`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${workWriteTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "should not write" }),
      });
      expect(oosRes.status).toBe(404);
      expect(((await oosRes.json()) as any).error_type).toBe("not_found");

      // Unknown note / unknown attachment → 404
      expect(
        (
          await SELF.fetch(`${base(v)}/api/notes/nonexistent-id/attachments/${privAtt.id}/transcript`, {
            method: "PUT",
            headers: { Authorization: `Bearer ${fullWriteTok}`, "Content-Type": "application/json" },
            body: JSON.stringify({ text: "hi" }),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await SELF.fetch(`${base(v)}/api/notes/${privateNote.id}/attachments/nonexistent-att/transcript`, {
            method: "PUT",
            headers: { Authorization: `Bearer ${fullWriteTok}`, "Content-Type": "application/json" },
            body: JSON.stringify({ text: "hi" }),
          })
        ).status,
      ).toBe(404);

      // Invalid body shapes → 400
      for (const badBody of [{}, { text: "  " }, { text: 42 }, { segments: "not-array" }, { segments: [{ start: "x", end: 1, text: "a" }] }]) {
        const badRes = await SELF.fetch(`${base(v)}/api/notes/${privateNote.id}/attachments/${privAtt.id}/transcript`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${fullWriteTok}`, "Content-Type": "application/json" },
          body: JSON.stringify(badBody),
        });
        expect(badRes.status, JSON.stringify(badBody)).toBe(400);
      }

      // 3. Valid write-back on `work` note via `/api/records/...` using in-scope `work` write key!
      const workAudio = await uploadAudio(v);
      const workAtt = (await (
        await op(v, `/api/notes/${workNote.id}/attachments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            path: workAudio,
            mimeType: "audio/webm",
            transcribe: true,
            transcription: { diarize: true },
          }),
        })
      ).json()) as any;
      await runAlarm(v);
      // Drain alarm messages on both sockets
      for (const sock of [wsFull, wsWork]) {
        for (;;) {
          const m = await sock.nextMessage();
          if (m.type === "attachment.transcribed" && m.attachment_id === workAtt.id) break;
        }
      }

      // Now external enricher writes back diarized transcript on `/api/records/:id/attachments/:attId/transcript`
      const wbRes = await SELF.fetch(`${base(v)}/api/records/${workNote.id}/attachments/${workAtt.id}/transcript`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${workWriteTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "First speaker. Second speaker.",
          duration: 15.5,
          language: "en",
          engine: "pyannote-whisperx",
          model: "large-v3",
          speakers: ["SPEAKER_00", "SPEAKER_01"],
          segments: [
            { start: 0, end: 7, text: "First speaker.", speaker: "SPEAKER_00" },
            { start: 7, end: 15.5, text: "Second speaker.", speaker: "SPEAKER_01" },
          ],
        }),
      });
      expect(wbRes.status, await wbRes.clone().text()).toBe(200);
      const wbBody = (await wbRes.json()) as any;
      const wbMeta = wbBody.fields ?? wbBody.metadata;
      expect(wbMeta.transcribe_status).toBe("done");
      expect(wbMeta.transcribe_diarize).toBe("done");
      expect(wbMeta.transcribe_engine).toBe("pyannote-whisperx");
      expect(wbMeta.transcribe_model).toBe("large-v3");
      expect(wbMeta.transcript).toBe("First speaker. Second speaker.");
      expect(wbMeta.transcript_segments).toEqual({
        path: `${workAudio}.transcript.json`,
        count: 2,
        speakers: ["SPEAKER_00", "SPEAKER_01"],
      });

      // Only ONE derived attachment row exists (no stale duplicate after replacing Workers AI's .transcript.json)
      const workAttsDerived = (await (
        await op(v, `/api/notes/${workNote.id}/attachments?include=derived`)
      ).json()) as any[];
      expect(workAttsDerived.filter((a) => a.metadata?.role === "transcript-segments")).toHaveLength(1);

      // Note body upgraded in place to speaker-turn paragraphs
      const upgradedNote = (await (await op(v, `/api/notes/${workNote.id}`)).json()) as any;
      expect(upgradedNote.content).toBe("**Speaker 1:** First speaker.\n\n**Speaker 2:** Second speaker.");

      // Both wsFull and wsWork receive attachment.transcribed with transcribe_diarize: "done"!
      for (const sock of [wsFull, wsWork]) {
        let ev: any;
        for (;;) {
          const m = await sock.nextMessage();
          if (m.type === "attachment.transcribed" && m.attachment_id === workAtt.id) {
            ev = m;
            break;
          }
        }
        expect(ev).toEqual({
          type: "attachment.transcribed",
          vault: v,
          note_id: workNote.id,
          note_path: "work/memo",
          attachment_id: workAtt.id,
          path: workAudio,
          mime_type: "audio/webm",
          status: "done",
          transcribe_diarize: "done",
          audio_seconds: 15.5,
          source: "writeback",
        });
      }

      // 4. Terminal failure broadcast (`status: "failed"`)
      await setProvider(
        v,
        new HttpTranscriptionProvider({
          url: "https://asr.example",
          fetchImpl: async () => new Response("unauthorized", { status: 401 }),
        }),
      );
      const failAudio = await uploadAudio(v);
      const failAtt = (await (
        await op(v, `/api/notes/${workNote.id}/attachments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: failAudio, mimeType: "audio/webm", transcribe: true }),
        })
      ).json()) as any;
      await runAlarm(v);
      let failEvent: any;
      for (;;) {
        const m = await wsWork.nextMessage();
        if (m.type === "attachment.transcribed" && m.attachment_id === failAtt.id) {
          failEvent = m;
          break;
        }
      }
      expect(failEvent.status).toBe("failed");
      expect(failEvent.note_id).toBe(workNote.id);
      expect(failEvent.attachment_id).toBe(failAtt.id);
    } finally {
      wsFull.close();
      wsWork.close();
    }
  });

  it("write-back keeps the engine's words, replaces its own body view, leaves other notes' bodies alone, wins over a slower alarm, and waits for a pending one", async () => {
    const v = freshVault("w5-wb-body");
    await pushEntitlement(v, true, 600);
    await setProvider(
      v,
      new WorkersAiProvider({
        async run() {
          return { text: "Engine words.", transcription_info: { duration: 3 }, segments: [{ start: 0, end: 3, text: "Engine words." }] };
        },
      }),
    );
    const put = (noteId: string, attId: string, body: unknown) =>
      op(v, `/api/notes/${noteId}/attachments/${attId}/transcript`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    let uploads = 100; // a distinct file per attach: storage paths are by content
    const attach = async (noteId: string, extra: Record<string, unknown> = {}) =>
      (await (
        await op(v, `/api/notes/${noteId}/attachments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: await uploadAudio(v, new Uint8Array([++uploads, 2, 3, 4, 5, 6])), mimeType: "audio/webm", transcribe: true, ...extra }),
        })
      ).json()) as any;
    const diarized = {
      segments: [
        { start: 0, end: 1, text: "Engine", speaker: "Ann" },
        { start: 1, end: 3, text: "words.", speaker: "Ben" },
      ],
    };

    // 1. A stub voice memo: the alarm writes its words, a write-back replaces exactly them, and a second write-back
    //    replaces the first (never a second copy). The engine's words stay on the attachment.
    const memo = await createNote(v, { content: "# Memo\n\n_Transcript pending._\n\nmy own line", path: "memo", metadata: { transcribe_stub: true } });
    const memoAtt = await attach(memo.id);
    await runAlarm(v);
    const afterAlarm = ((await (await op(v, `/api/notes/${memo.id}`)).json()) as any).content as string;
    expect(afterAlarm).toContain("my own line");
    expect(afterAlarm).not.toContain("_Transcript pending._");
    expect((await put(memo.id, memoAtt.id, diarized)).status).toBe(200);
    expect((await put(memo.id, memoAtt.id, { ...diarized, segments: [{ start: 0, end: 3, text: "Engine words!", speaker: "Ann" }] })).status).toBe(200);
    const memoBody = ((await (await op(v, `/api/notes/${memo.id}`)).json()) as any).content as string;
    expect(memoBody).toBe("# Memo\n\n**Ann:** Engine words!\n\nmy own line");
    const memoMeta = ((await (await op(v, `/api/notes/${memo.id}/attachments`)).json()) as any[])[0].metadata;
    expect(memoMeta.transcript).toBe("Engine words!");
    expect(memoMeta.transcript_original).toEqual({ text: "Engine words.", engine: "workers-ai", model: expect.any(String) });

    // 2. An auto-transcribed file never writes its note's body: the write-back changes only the attachment.
    expect(
      (
        await op(v, "/api/vault", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ config: { auto_transcribe: { enabled: true } } }),
        })
      ).status,
    ).toBe(200);
    const plain = await createNote(v, { content: "Notes I wrote myself.", path: "plain" });
    const plainAtt = await attach(plain.id, { transcribe: undefined });
    expect(plainAtt.metadata.transcribe_origin).toBe("auto");
    await runAlarm(v);
    expect(((await (await op(v, `/api/notes/${plain.id}`)).json()) as any).content).toBe("Notes I wrote myself.");
    expect((await put(plain.id, plainAtt.id, diarized)).status).toBe(200);
    expect(((await (await op(v, `/api/notes/${plain.id}`)).json()) as any).content).toBe("Notes I wrote myself.");

    // 3. The plain note list hides derived files too; deleting the audio deletes its `.transcript.json`.
    const list = (await (await op(v, `/api/notes?include_attachments=true`)).json()) as any[];
    expect(Array.isArray(list)).toBe(true);
    for (const n of list) for (const a of n.attachments ?? []) expect(a.metadata?.role).toBeUndefined();
    const segPath = `${plainAtt.path}.transcript.json`;
    expect((await op(v, `/api/storage/${segPath}`)).status).toBe(200);
    expect((await op(v, `/api/notes/${plain.id}/attachments/${plainAtt.id}`, { method: "DELETE" })).ok).toBe(true);
    const left = (await (await op(v, `/api/notes/${plain.id}/attachments?include=derived`)).json()) as any[];
    expect(left).toEqual([]);
    expect((await op(v, `/api/storage/${segPath}`)).status).toBe(404);

    // 4. A write-back that lands while the engine runs wins: the alarm writes nothing over it.
    // The racing engine is in place before the attach: the vault's own alarm may run it as soon as the file lands.
    const race = await createNote(v, { content: "_Transcript pending._", path: "race", metadata: { transcribe_stub: true } });
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.__setTestProvider({
        name: "workers-ai",
        async available() {
          return { ok: true };
        },
        async transcribe() {
          const [att] = await inst.store.getAttachments(race.id);
          await inst.store.setAttachmentMetadata(att.id, { ...att.metadata, transcribe_status: "done", transcript: "Enriched first." });
          return { text: "Slow engine.", audioSeconds: 2, segments: [{ start: 0, end: 2, text: "Slow engine." }] };
        },
      });
    });
    await attach(race.id);
    await runAlarm(v);
    const raceMeta = ((await (await op(v, `/api/notes/${race.id}/attachments?include=derived`)).json()) as any[]);
    expect(raceMeta).toHaveLength(1);
    expect(raceMeta[0].metadata.transcript).toBe("Enriched first.");
    expect(((await (await op(v, `/api/notes/${race.id}`)).json()) as any).content).toBe("_Transcript pending._");

    // 5. Text without segments drops the older engine's segments; a write-back that names no engine records
    //    "external", never the engine of the earlier run (R3-P2-08); one that names its engine keeps the name.
    const words = await createNote(v, { content: "w", path: "words" });
    const wordsAtt = await attach(words.id);
    await runAlarm(v);
    expect((await put(words.id, wordsAtt.id, { text: "Just words." })).status).toBe(200);
    const wordsRows = (await (await op(v, `/api/notes/${words.id}/attachments?include=derived`)).json()) as any[];
    expect(wordsRows).toHaveLength(1);
    expect(wordsRows[0].metadata.transcript_segments).toBeUndefined();
    expect(wordsRows[0].metadata.transcribe_engine).toBe("external");
    const named = (await (await put(words.id, wordsAtt.id, { text: "Named words.", engine: "My-Whisper" })).json()) as any;
    expect(named.metadata.transcribe_engine).toBe("My-Whisper");
    expect(
      (
        await op(v, "/api/vault", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ config: { audio_retention: "until_transcribed" } }),
        })
      ).status,
    ).toBe(200);
    // 6. A write-back while the engine runs is refused 409 transcription_pending, as a box refuses it (R3-P2-07): the
    //    engine's run would overwrite it. Once the engine is done, the write-back lands.
    //    The engine is held mid-call; the write-back tries the real route; then the engine answers.
    let release!: () => void;
    let engineCalled = false;
    await setProvider(v, {
      name: "workers-ai",
      async available() {
        return { ok: true };
      },
      async transcribe() {
        engineCalled = true;
        await new Promise<void>((r) => (release = r));
        return { text: "Late engine.", audioSeconds: 2, segments: [{ start: 0, end: 2, text: "Late engine." }] };
      },
    } as TranscriptionProvider);
    const early = await createNote(v, { content: "e", path: "early" });
    const earlyAtt = await attach(early.id);
    expect(earlyAtt.metadata.transcribe_status).toBe("pending");
    const alarmDone = runAlarm(v);
    for (let i = 0; i < 200 && !engineCalled; i++) await new Promise((r) => setTimeout(r, 10));
    expect(engineCalled).toBe(true);
    expect(await env.ATTACHMENTS.head(r2Key(v, earlyAtt.path))).not.toBeNull();
    const refused = await put(early.id, earlyAtt.id, { text: "Before the engine." });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: "this attachment is still being transcribed; write the transcript once it is done or failed",
      error_type: "transcription_pending",
      field: "attachmentId",
      // A box's refusal names its fix page (core rest/json.ts, T-797): the pool's docs origin.
      docs: "http://127.0.0.1:9/docs/v/0.9/fix/refusals/",
    });
    release();
    await alarmDone;
    // The engine's run applied the vault's audio retention, and its words stand.
    expect(await env.ATTACHMENTS.head(r2Key(v, earlyAtt.path))).toBeNull();
    let earlyRows = (await (await op(v, `/api/notes/${early.id}/attachments?include=derived`)).json()) as any[];
    expect(earlyRows[0].metadata.transcript).toBe("Late engine.");
    expect((await put(early.id, earlyAtt.id, { text: "After the engine." })).status).toBe(200);
    earlyRows = (await (await op(v, `/api/notes/${early.id}/attachments?include=derived`)).json()) as any[];
    expect(earlyRows).toHaveLength(1);
    expect(earlyRows[0].metadata.transcript).toBe("After the engine.");

    // 7. A write-back onto a row the engine failed applies the vault's audio retention, which the alarm never did.
    await setProvider(v, {
      name: "workers-ai",
      async available() {
        return { ok: false, code: "missing_provider", reason: "no engine" };
      },
      async transcribe() {
        throw new Error("never called");
      },
    } as TranscriptionProvider);
    const failed = await createNote(v, { content: "f", path: "failed" });
    const failedAtt = await attach(failed.id);
    await runAlarm(v);
    expect(((await (await op(v, `/api/notes/${failed.id}/attachments`)).json()) as any[])[0].metadata.transcribe_status).toBe("failed");
    expect(await env.ATTACHMENTS.head(r2Key(v, failedAtt.path))).not.toBeNull();
    expect((await put(failed.id, failedAtt.id, { text: "Written by hand." })).status).toBe(200);
    expect(await env.ATTACHMENTS.head(r2Key(v, failedAtt.path))).toBeNull();

    // 8. An upload that said diarize: false stays "off", and plain, when a write-back brings speakers (a box, alike).
    const plainOff = await createNote(v, { content: "_Transcript pending._", path: "off", metadata: { transcribe_stub: true } });
    const offAtt = await attach(plainOff.id, { transcription: { diarize: false } });
    await runAlarm(v);
    const offMeta = ((await (await put(plainOff.id, offAtt.id, diarized)).json()) as any).metadata;
    expect(offMeta.transcribe_diarize).toBe("off");
    expect(((await (await op(v, `/api/notes/${plainOff.id}`)).json()) as any).content).not.toContain("**Ann:**");
  });
});
