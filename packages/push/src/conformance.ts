// The promises every sender of Parachute pushes keeps, as checks any door, hub or gateway can run against its own
// implementation (pass the functions it uses; the rest default to this package's): RFC 8291's example byte for byte;
// every push 1,638 bytes sealed, empty or worst case; `detail: "none"` carries no words; `visibleOnly` sends no silent
// push; a VAPID JWT verifies against the sender's key.
import { b64u, utf8, type Parsed } from "./bytes.ts";
import { newReceiver, open, SEALED_BYTES, seal as ownSeal, type Keys, type SealOptions } from "./seal.ts";
import { shape as ownShape, shapeWebPush as ownShapeWebPush, type Envelope, type ShapeOptions, type WebPushMessage, type WebPushOptions } from "./shape.ts";
import { newVapidKeys, vapid as ownVapid, verifyVapid, type VapidKeys } from "./vapid.ts";

type MaybeAsync<T> = T | Promise<T>;
export type Implementation = {
  seal?: (plaintext: Uint8Array, keys: Keys, opts?: SealOptions) => Promise<Uint8Array>;
  shape?: (env: unknown, opts: ShapeOptions) => MaybeAsync<Parsed<{ envelope: Envelope; json: Uint8Array }>>;
  shapeWebPush?: (env: unknown, opts: WebPushOptions) => MaybeAsync<Parsed<{ message: WebPushMessage; json: Uint8Array } | null>>;
  vapid?: (o: { endpoint: string; subject: string; keys: VapidKeys; now?: number; exp?: number }) => Promise<{ token: string; header: string }>;
};
export type Check = { name: string; ok: boolean; detail?: string };

// RFC 8291, Appendix A
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  message: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

const base: Envelope = { v: 2, kind: "notice", subject: "conformance", to: "f".repeat(64), thread: "thread-1", id: "push-1", ts: 1765000000 };
// words a "none" push must never carry, each one unlikely anywhere else
const MARKS = { name: "Quillwort Marlowe", title: "Zephyrine harvest", body: "Obsidianfeather secret plans" };
const WORST = { name: "👨‍👩‍👧‍👦雪".repeat(400), title: "雪👩🏽‍🚀".repeat(500), body: "𠜎🏳️‍🌈".repeat(600) };

/** Run every check. `ok` is true only when all of them pass. */
export async function conformance(impl: Implementation = {}): Promise<{ ok: boolean; checks: Check[] }> {
  const seal = impl.seal ?? ownSeal, shape = impl.shape ?? ownShape, shapeWebPush = impl.shapeWebPush ?? ownShapeWebPush, vapid = impl.vapid ?? ownVapid;
  const checks: Check[] = [];
  const run = async (name: string, f: () => Promise<string | true>) => {
    try {
      const r = await f();
      checks.push(r === true ? { name, ok: true } : { name, ok: false, detail: r });
    } catch (e) {
      checks.push({ name, ok: false, detail: (e as Error).message });
    }
  };
  let r: Awaited<ReturnType<typeof newReceiver>>;
  try {
    r = await newReceiver();
  } catch (e) {
    return { ok: false, checks: [{ name: "a receiver's P-256 keys can be made here (Web Crypto ECDH)", ok: false, detail: (e as Error).message }] };
  }
  const shaped = async (env: unknown, o: ShapeOptions) => {
    const s = await shape(env, o);
    if (!s.ok) throw new Error(`shape refused it: ${s.error}`);
    return s.value;
  };
  const sealsTo1638 = async (env: unknown, o: ShapeOptions): Promise<string | true> => {
    const { json } = await shaped(env, o);
    const sealed = await seal(json, r.keys);
    if (sealed.byteLength !== SEALED_BYTES) return `${sealed.byteLength} bytes`;
    const back = await open(sealed, r.receiver);
    if (b64u.encode(back) !== b64u.encode(json)) return "it doesn't open to what was sealed";
    new TextDecoder("utf-8", { fatal: true }).decode(back);
    return true;
  };

  await run("RFC 8291 Appendix A, byte for byte", async () => {
    const out = await seal(utf8(RFC.plaintext), { p256dh: RFC.uaPublic, auth: RFC.auth }, { pad: null, salt: b64u.decode(RFC.salt), sender: { privateKey: b64u.decode(RFC.asPrivate), publicKey: b64u.decode(RFC.asPublic) } });
    return b64u.encode(out) === RFC.message || "a different message";
  });
  await run(`an empty read seals to ${SEALED_BYTES} bytes`, () => sealsTo1638({ ...base, kind: "read" }, { detail: "none" }));
  await run(`a minimal notice seals to ${SEALED_BYTES} bytes`, () => sealsTo1638(base, { detail: "preview" }));
  await run(`a worst-case CJK and emoji notice is cut to whole characters and seals to ${SEALED_BYTES} bytes`, () =>
    sealsTo1638({ ...base, at: "a".repeat(200), from: { name: WORST.name, vault: "v".repeat(64) }, title: WORST.title, body: WORST.body }, { detail: "preview", limits: { name: 5000, title: 5000, body: 5000 } }));
  await run('detail "none" carries no words', async () => {
    const { json } = await shaped({ ...base, from: { name: MARKS.name, vault: "Quillwortvault" }, title: MARKS.title, body: MARKS.body }, { detail: "none" });
    const text = new TextDecoder().decode(await open(await seal(json, r.keys), r.receiver));
    const leaked = [...Object.values(MARKS).flatMap((w) => w.split(" ")), "Quillwortvault"].filter((w) => text.includes(w));
    return leaked.length === 0 || `it carries ${leaked.join(", ")}`;
  });
  await run("visibleOnly sends no silent pushes (read, signal)", async () => {
    for (const env of [{ ...base, kind: "read" }, { ...base, kind: "signal", signal: "unread", count: 2 }]) {
      const w = await shapeWebPush(env, { detail: "preview", frame: "Parachute", navigate: "https://app.example/", visibleOnly: true });
      if (!w.ok) return `${env.kind}: refused (${w.error})`;
      if (w.value !== null) return `${env.kind}: a push would be sent`;
    }
    return true;
  });
  await run("the VAPID JWT verifies against the sender's public key", async () => {
    const keys = await newVapidKeys(), endpoint = "https://push.example.net/wpush/abc";
    const { header } = await vapid({ endpoint, subject: "mailto:conformance@example.org", keys });
    const v = await verifyVapid(header, { endpoint });
    if (!v.ok) return v.error;
    return v.publicKey === keys.publicKey || "signed with another key";
  });
  return { ok: checks.every((c) => c.ok), checks };
}
