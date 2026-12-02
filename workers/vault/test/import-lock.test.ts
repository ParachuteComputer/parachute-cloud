/**
 * T-318: a big import into a vault DO, end to end inside workerd.
 *
 * The replay yields every few hundred notes so the DO commits it in chunks
 * (one implicit storage transaction past ~30 s got the object reset, and
 * Adam's 2,705-note vault never landed). Each yield lets other events in, so:
 *   - every other request gets 503 `import_in_progress` until the import ends
 *     (no reads of a half-imported vault, no second wipe, no destroy);
 *   - the alarm holds the embedding drain (it ran in the yields and pushed the
 *     object past its memory limit);
 *   - GET /api/internal/import-status answers throughout, and records the
 *     console's attempt id, so the console can confirm an import landed when
 *     the import request itself errored.
 * A snapshot restore takes the same lock.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { EmbeddingProvider, EmbedInput, EmbedResult } from "@openparachute/core/src/embedding/provider.ts";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { toTar } from "../src/export.ts";
import { snapshotPrefix } from "../src/snapshots.ts";
import { base, createNote, freshVault, mintToken, op, OP } from "./helpers.ts";

/** Enough notes for a few checkpoints (every 200). */
const NOTES = 450;

function bigExportTar(n: number): Uint8Array {
  const enc = new TextEncoder();
  const entries = [{ name: ".parachute/vault.yaml", bytes: enc.encode("name: big\nexport_format_version: 1\n") }];
  for (let i = 0; i < n; i++) {
    const id = `big-${String(i).padStart(5, "0")}`;
    entries.push({
      name: `notes/n${i}.md`,
      bytes: enc.encode(
        `---\nid: ${id}\npath: notes/n${i}\ncreated_at: "2026-10-01T00:00:00.000Z"\nupdated_at: "2026-10-02T00:00:00.000Z"\n---\n` +
          `# Topic ${i}\n\nNext [[Topic ${i + 1}]], previous [[notes/n${Math.max(0, i - 1)}]].\n`,
      ),
    });
  }
  return toTar(entries);
}

async function adminToken(vault: string): Promise<string> {
  return mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID });
}

async function startImport(vault: string, tar: Uint8Array, importId: string): Promise<Response> {
  return SELF.fetch(`${base(vault)}/api/internal/import`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await adminToken(vault)}`,
      "content-type": "application/x-tar",
      "x-parachute-import-id": importId,
    },
    body: tar,
  });
}

async function importStatus(vault: string): Promise<Record<string, unknown>> {
  const r = await SELF.fetch(`${base(vault)}/api/internal/import-status`, {
    headers: { authorization: `Bearer ${await adminToken(vault)}` },
  });
  expect(r.status).toBe(200);
  return (await r.json()) as Record<string, unknown>;
}

/**
 * Hold the next import open at its first checkpoint (the DO's test hook).
 * `paused` resolves once the replay is parked mid-import; `release()` lets
 * it finish.
 */
async function holdImportAtCheckpoint(vault: string): Promise<{ paused: Promise<void>; release: () => void }> {
  let markPaused!: () => void;
  const paused = new Promise<void>((r) => (markPaused = r));
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let first = true;
  await runInDurableObject<DurableObject, void>(doStub(vault), async (inst: any) => {
    inst.__setTestImportCheckpoint(async () => {
      if (!first) return;
      first = false;
      markPaused();
      await released;
    });
  });
  return { paused, release };
}

function doStub(vault: string): DurableObjectStub {
  return env.VAULT.get(env.VAULT.idFromName(vault)) as unknown as DurableObjectStub;
}

function countingEmbedProvider(): EmbeddingProvider & { calls: number } {
  const p = {
    name: "test-stub",
    model: "test-embed-model",
    dims: 3,
    calls: 0,
    async available() {
      return { ok: true as const };
    },
    async embed(input: EmbedInput): Promise<EmbedResult> {
      p.calls++;
      return { vectors: input.texts.map(() => new Float32Array([1, 0, 0])), model: "test-embed-model", dims: 3 };
    },
  };
  return p;
}

describe("import lock (T-318)", () => {
  it("refuses other requests mid-import, answers import-status, and records the attempt", async () => {
    const v = freshVault("ilock");
    expect((await op(v, "")).status).toBe(200);
    await createNote(v, { content: "held before the import", path: "Before/held" }); // so the wipe is real

    const hold = await holdImportAtCheckpoint(v);
    const importing = startImport(v, bigExportTar(NOTES), "attempt-1");
    await hold.paused;
    expect(await importStatus(v)).toMatchObject({ state: "running", kind: "import", import_id: "attempt-1" });

    // Mid-import: a read, a write, a second import and a destroy are all refused.
    const read = await op(v, "/api/notes?limit=1");
    expect(read.status).toBe(503);
    expect(((await read.json()) as { error_type: string }).error_type).toBe("import_in_progress");
    expect(read.headers.get("retry-after")).toBe("5");
    const write = await op(v, "/api/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "mid-import write" }),
    });
    expect(write.status).toBe(503);
    expect((await startImport(v, bigExportTar(3), "attempt-2")).status).toBe(503);
    const destroy = await op(v, "/api/internal/destroy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: v }),
    });
    expect(destroy.status).toBe(503);
    // A stranger learns nothing: no token, no 503.
    const anon = await SELF.fetch(`${base(v)}/api/notes?limit=1`);
    expect(anon.status).toBe(401);
    // Routes that carry no bearer get the retryable 503 itself, not a 401 that
    // reads as a dead session: the WebSocket upgrade and a ticket spend.
    const ws = await SELF.fetch(`${base(v)}/api/subscribe`, { headers: { Upgrade: "websocket" } });
    expect(ws.status).toBe(503);
    expect((await SELF.fetch(`${base(v)}/tickets/no-such-ticket`)).status).toBe(503);

    hold.release();
    const res = await importing;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { notes: number; stats: { notes_wiped: number } };
    expect(body.notes).toBe(NOTES);
    expect(body.stats.notes_wiped).toBeGreaterThan(0);

    expect(await importStatus(v)).toMatchObject({ state: "done", kind: "import", import_id: "attempt-1", notes: NOTES });
    const after = await op(v, "/api/notes?limit=1");
    expect(after.status).toBe(200);
    // The refused write and the refused second import left no trace.
    const stats = (await (await op(v, "")).json()) as { stats: { totalNotes: number } };
    expect(stats.stats.totalNotes).toBe(NOTES);
  }, 120_000);

  it("door/0.9: a /api/records write whose body is still arriving holds the import off (it is counted first)", async () => {
    const v = freshVault("ilockrec");
    expect((await op(v, "")).status).toBe(200);
    let finish!: () => void;
    const go = new Promise<void>((r) => (finish = r));
    const enc = new TextEncoder();
    const body = new ReadableStream({
      async start(c) {
        c.enqueue(enc.encode('{"path":"race/one",'));
        await go;
        c.enqueue(enc.encode('"body":"arrived late"}'));
        c.close();
      },
    });
    // Straight to the vault's object (the edge router would buffer the body first): the records door is still
    // reading this body when the import arrives.
    const writing = doStub(v).fetch(
      new Request(`${base(v)}/api/records`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${OP}` }, body }),
    );
    await new Promise((r) => setTimeout(r, 300));
    const hold = await holdImportAtCheckpoint(v);
    let reached = false;
    void hold.paused.then(() => (reached = true));
    const importing = startImport(v, bigExportTar(NOTES), "attempt-rec");
    await new Promise((r) => setTimeout(r, 1500));
    // The import is waiting for the write still in flight: it hasn't begun its replay.
    expect(reached).toBe(false);
    finish();
    expect([201, 503]).toContain((await writing).status);
    await hold.paused;
    hold.release();
    expect((await importing).status).toBe(200);
    // The import ran after the write (it waited for it), so its wipe took it: nothing landed mid-import.
    const stats = (await (await op(v, "")).json()) as { stats: { totalNotes: number } };
    expect(stats.stats.totalNotes).toBe(NOTES);
  }, 120_000);

  it("holds the embedding alarm while an import runs", async () => {
    const v = freshVault("ialarm");
    expect((await op(v, "")).status).toBe(200);
    const provider = countingEmbedProvider();
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.__setTestEmbeddingProvider(provider);
    });

    const hold = await holdImportAtCheckpoint(v);
    const importing = startImport(v, bigExportTar(NOTES), "attempt-a");
    await hold.paused;
    // The welcome notes may have been embedded before the import began.
    const callsBefore = provider.calls;
    let alarmAt: number | null = null;
    const before = Date.now();
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      await inst.alarm();
      alarmAt = await inst.ctx.storage.getAlarm();
    });
    expect(provider.calls).toBe(callsBefore);
    // Re-armed for later, not dropped.
    expect(alarmAt).not.toBeNull();
    expect(alarmAt!).toBeGreaterThanOrEqual(before + 20_000);

    hold.release();
    expect((await importing).status).toBe(200);
    // After the import the same alarm drains normally.
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      await inst.alarm();
    });
    expect(provider.calls).toBeGreaterThan(callsBefore);
  }, 120_000);

  it("an alarm already mid-inference when the import starts finishes before the replay begins", async () => {
    const v = freshVault("idrain");
    expect((await op(v, "")).status).toBe(200);
    // A note for the alarm to embed (a new vault starts empty since T-476).
    await createNote(v, { content: "a note to embed", path: "drain/one" });
    // An embedding provider that blocks inside embed() until released.
    let entered!: () => void;
    const inEmbed = new Promise<void>((r) => (entered = r));
    let releaseEmbed!: () => void;
    const embedGate = new Promise<void>((r) => (releaseEmbed = r));
    const blocking: EmbeddingProvider = {
      name: "test-blocking",
      model: "test-embed-model",
      dims: 3,
      async available() {
        return { ok: true as const };
      },
      async embed(input: EmbedInput): Promise<EmbedResult> {
        entered();
        await embedGate;
        return { vectors: input.texts.map(() => new Float32Array([1, 0, 0])), model: "test-embed-model", dims: 3 };
      },
    };
    // Every checkpoint records whether an alarm was still running at that moment.
    const alarmSeenMidReplay: boolean[] = [];
    await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
      inst.__setTestEmbeddingProvider(blocking);
      inst.__setTestImportCheckpoint(async () => {
        alarmSeenMidReplay.push(inst.alarmRunning === true);
      });
      void inst.alarm(); // left running, parked in embed()
    });
    await inEmbed;

    const importing = startImport(v, bigExportTar(NOTES), "attempt-d");
    // Let the import reach its drain wait, then let the alarm finish.
    setTimeout(() => releaseEmbed(), 3_000);
    const res = await importing;
    expect(res.status).toBe(200);
    expect(alarmSeenMidReplay.length).toBeGreaterThan(0);
    expect(alarmSeenMidReplay.every((running) => !running)).toBe(true);
  }, 120_000);

  for (const [when, importHappens] of [
    ["while the import still runs", (inst: any) => {
      inst.importGeneration++;
      inst.importRun = "import";
      return () => (inst.importRun = null);
    }],
    ["after the import has finished", (inst: any) => {
      inst.importGeneration++;
      return () => {};
    }],
  ] as const) {
    it(`an embedding wake parked in the model across an import writes nothing when it resumes ${when}`, async () => {
      const v = freshVault("iyield");
      expect((await op(v, "")).status).toBe(200);
      const note = (await (
        await op(v, "/api/notes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "a note to embed", path: "yield/one" }),
        })
      ).json()) as { id: string };
      let entered!: () => void;
      const inEmbed = new Promise<void>((r) => (entered = r));
      let releaseEmbed!: () => void;
      const embedGate = new Promise<void>((r) => (releaseEmbed = r));
      const parked: EmbeddingProvider = {
        name: "test-parked",
        model: "test-parked-model",
        dims: 3,
        async available() {
          return { ok: true as const };
        },
        async embed(input: EmbedInput): Promise<EmbedResult> {
          entered();
          await embedGate;
          return { vectors: input.texts.map(() => new Float32Array([1, 0, 0])), model: "test-parked-model", dims: 3 };
        },
      };
      let outcome: unknown;
      let vectors = -1;
      await runInDurableObject<DurableObject, void>(doStub(v), async (inst: any) => {
        // Keep the pool's own alarm delivery out of this test's wake: a wake that
        // STARTS after the import may write, rightly, and would blur the count.
        for (let i = 0; i < 400 && inst.alarmRunning; i++) await new Promise((r) => setTimeout(r, 25));
        inst.alarmRunning = true;
        await inst.ctx.storage.deleteAlarm();
        try {
          inst.__setTestEmbeddingProvider(parked);
          const draining = inst.drainEmbeddingsOnce();
          await inEmbed;
          const done = importHappens(inst); // an import took the lock while the model ran
          releaseEmbed();
          outcome = await draining;
          done();
          vectors = (inst.store.db.prepare("SELECT COUNT(*) AS n FROM note_vectors WHERE note_id = ?").get(note.id) as { n: number }).n;
        } finally {
          inst.alarmRunning = false;
        }
      });
      expect(outcome).toEqual({ kind: "failed", more: true });
      expect(vectors).toBe(0);
    });
  }

  it("a snapshot restore takes the same lock and lands in chunks", async () => {
    const src = freshVault("rsrc");
    const key = `${snapshotPrefix(src)}2026-10-29T00-00-00-000Z.tar`;
    await env.ATTACHMENTS.put(key, bigExportTar(NOTES));
    const dst = freshVault("rdst");
    expect((await op(dst, "")).status).toBe(200);

    const hold = await holdImportAtCheckpoint(dst);
    const restoring = SELF.fetch(`${base(dst)}/api/internal/restore`, {
      method: "POST",
      headers: { authorization: `Bearer ${await adminToken(dst)}`, "content-type": "application/json" },
      body: JSON.stringify({ source_vault: src, snapshot_key: key }),
    });
    await hold.paused; // the restore reached a checkpoint: it is chunked
    expect(await importStatus(dst)).toMatchObject({ state: "running", kind: "restore" });
    expect((await op(dst, "/api/notes?limit=1")).status).toBe(503);
    hold.release();
    const res = await restoring;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { stats: { notes_created: number } }).stats.notes_created).toBe(NOTES);
    expect(await importStatus(dst)).toMatchObject({ state: "done", kind: "restore", notes: NOTES });
  }, 120_000);

  it("import-status: none before any import; failed for an unreadable tar", async () => {
    const v = freshVault("istat");
    expect((await op(v, "")).status).toBe(200);
    expect(await importStatus(v)).toEqual({ state: "none" });
    const bad = await startImport(v, new TextEncoder().encode("not a tar at all, just bytes"), "attempt-x");
    expect(bad.status).toBe(400);
    expect(await importStatus(v)).toMatchObject({ state: "failed", import_id: "attempt-x", error_type: "status_400" });
    // A tenant token can't read it: platform-only, like the rest of /internal.
    const tenant = await mintToken({ vault: v, scopes: `vault:${v}:admin`, vaultScope: [v] });
    const r = await SELF.fetch(`${base(v)}/api/internal/import-status`, { headers: { authorization: `Bearer ${tenant}` } });
    expect(r.status).toBe(403);
  });
});
