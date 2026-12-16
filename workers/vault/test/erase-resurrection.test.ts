/**
 * T-592 S3-F1 — an erased vault stays erased, and its name is free for someone else.
 *
 * `handleDestroy` wipes DO storage and sets `this.destroyed`, which lives only as long as the warm instance. Before
 * this fix a cold wake booted with `destroyed = false` and an empty store, so the erased owner's token (a 15-minute
 * vault token, or a year-long app key whose vault-side revocation the wipe also erased) passed `authenticate`,
 * `materializeIfAuthenticated` made the vault again, and the write landed: the erase undone by the next request.
 *
 * The fix is one durable key (app-keys.ts `DESTROYED_AT_KEY`): every token issued at or before the erase's second is
 * refused, on a cold wake and after the name is created again by its next owner.
 *
 * The pool can't evict a SQLite DO (see destroy.test.ts), so a cold wake is what the runtime does on one: a NEW
 * `VaultDO` constructed over the same `ctx` (same storage, fresh memory), fed requests directly, as the router would.
 */
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { FIRST_PARTY_CLIENT_ID } from "../src/auth.ts";
import { APP_KEY_CLIENT_ID, DESTROYED_AT_KEY } from "../src/app-keys.ts";
import { VaultDO } from "../src/vault-do.ts";
import { base, freshVault, mintToken } from "./helpers.ts";

type Fetcher = { fetch(req: Request): Promise<Response> };

const req = (vault: string, path: string, token: string, init: RequestInit = {}) =>
  new Request(`${base(vault)}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
const write = (to: Fetcher, vault: string, token: string, content = "a note") =>
  to.fetch(req(vault, "/api/notes", token, { method: "POST", body: JSON.stringify({ content }) }));
const read = (to: Fetcher, vault: string, token: string) => to.fetch(req(vault, "/api/notes?limit=50", token));
const mcpList = (to: Fetcher, vault: string, token: string) =>
  to.fetch(
    req(vault, "/mcp", token, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );

const person = (vault: string, sub: string, issuedAt?: number) =>
  mintToken({ vault, scopes: `vault:${vault}:read vault:${vault}:write`, vaultScope: [vault], clientId: "parachute-account", sub, issuedAt });
const appKey = (vault: string, sub: string) =>
  mintToken({ vault, scopes: `vault:${vault}:read vault:${vault}:write`, vaultScope: [vault], clientId: APP_KEY_CLIENT_ID, sub, expiresIn: "365d" });
const firstParty = (vault: string, issuedAt?: number) =>
  mintToken({ vault, scopes: `vault:${vault}:admin`, vaultScope: [vault], clientId: FIRST_PARTY_CLIENT_ID, issuedAt });

const stubFor = (vault: string) => env.VAULT.get(env.VAULT.idFromName(vault)) as unknown as DurableObjectStub;

async function destroy(vault: string): Promise<void> {
  const res = await SELF.fetch(
    req(vault, "/api/internal/destroy", await firstParty(vault), { method: "POST", body: JSON.stringify({ confirm: vault }) }),
  );
  expect(res.status).toBe(200);
}

/** What the vault's storage holds: DO key-value keys and the vault's own SQL tables (runtime tables aside). */
async function storageOf(ctx: DurableObjectState): Promise<{ kv: string[]; tables: string[] }> {
  return {
    kv: [...(await ctx.storage.list()).keys()].sort(),
    tables: ctx.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 4) <> '_cf_' AND substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 2) <> '__'")
      .toArray()
      .map((r) => String(r.name)),
  };
}

/** A cold wake: a new instance over the same storage, nothing in memory. */
function coldWake(inst: unknown, ctx: DurableObjectState): Fetcher {
  return new VaultDO(ctx, (inst as { env: never }).env) as unknown as Fetcher;
}

const nextSecond = () => Math.floor(Date.now() / 1000) + 1;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("T-592 S3-F1: a token from before an erase never brings the vault back", () => {
  it("refused warm (410) and on a cold wake (401), on REST and MCP, and nothing is written", async () => {
    const v = freshVault("erase");
    const owner = await person(v, "owner-a");
    const key = await appKey(v, "owner-a");
    expect((await write(SELF, v, owner, "before the erase")).status).toBe(201);
    expect((await write(SELF, v, key, "from an app")).status).toBe(201);

    await destroy(v);

    // Warm: the in-memory flag answers.
    expect((await write(SELF, v, owner)).status).toBe(410);
    expect((await read(SELF, v, owner)).status).toBe(410);

    await runInDurableObject(stubFor(v), async (inst, ctx) => {
      const cold = coldWake(inst, ctx);
      expect((await write(cold, v, owner, "resurrected")).status).toBe(401);
      expect((await read(cold, v, owner)).status).toBe(401);
      expect((await write(cold, v, key, "resurrected")).status).toBe(401);
      expect((await read(cold, v, key)).status).toBe(401);
      expect((await mcpList(cold, v, owner)).status).toBe(401);
      // Nothing was made: no config, no schema, no seed marker. Only the erase mark.
      expect(await storageOf(ctx)).toEqual({ kv: [DESTROYED_AT_KEY], tables: [] });
      // A repeat of the erase (identity's retry after a lost answer, with the token it already held) still answers 200,
      // and keeps the first erase's time (moving it would refuse tokens minted after the erase for nothing).
      const markBefore = await ctx.storage.get<number>(DESTROYED_AT_KEY);
      expect(typeof markBefore).toBe("number");
      const again = await cold.fetch(
        req(v, "/api/internal/destroy", await firstParty(v, Math.floor(Date.now() / 1000) - 1), {
          method: "POST",
          body: JSON.stringify({ confirm: v }),
        }),
      );
      expect(again.status).toBe(200);
      expect(await storageOf(ctx)).toEqual({ kv: [DESTROYED_AT_KEY], tables: [] });
      expect(await ctx.storage.get<number>(DESTROYED_AT_KEY)).toBe(markBefore);
    });
  });

  it("the name made again by its next owner: their tokens work, the erased owner's still can't read or write", async () => {
    const v = freshVault("reclaim");
    const oldOwner = await person(v, "owner-a");
    const oldKey = await appKey(v, "owner-a");
    expect((await write(SELF, v, oldOwner, "the old owner's note")).status).toBe(201);
    await destroy(v);

    await runInDurableObject(stubFor(v), async (inst, ctx) => {
      // A minute later, someone else creates a vault of the same name: identity's bare create, then their own token.
      const cold = coldWake(inst, ctx);
      const after = nextSecond();
      const bare = await cold.fetch(req(v, "/api/internal/bare", await firstParty(v, after), { method: "POST" }));
      expect(bare.status).toBe(200);
      const newOwner = await person(v, "owner-b", after);
      expect((await write(cold, v, newOwner, "the new owner's note")).status).toBe(201);

      // The erased owner's tokens, issued before the erase: refused on every door of the new vault.
      expect((await read(cold, v, oldOwner)).status).toBe(401);
      expect((await write(cold, v, oldOwner, "into someone else's vault")).status).toBe(401);
      expect((await read(cold, v, oldKey)).status).toBe(401);
      expect((await write(cold, v, oldKey, "into someone else's vault")).status).toBe(401);
      expect((await mcpList(cold, v, oldOwner)).status).toBe(401);
      // An erase the old owner's side started before can't destroy the new owner's vault either.
      const lateDestroy = await cold.fetch(
        req(v, "/api/internal/destroy", await firstParty(v, Math.floor(Date.now() / 1000) - 1), {
          method: "POST",
          body: JSON.stringify({ confirm: v }),
        }),
      );
      expect(lateDestroy.status).toBe(401);

      // And on the next cold wake the mark still holds: the bare create kept it.
      const colder = coldWake(inst, ctx);
      expect((await read(colder, v, oldOwner)).status).toBe(401);
      const list = await read(colder, v, newOwner);
      expect(list.status).toBe(200);
      const body = (await list.json()) as unknown[] | { notes: unknown[] };
      const notes = Array.isArray(body) ? body : body.notes;
      expect(notes).toHaveLength(1);
      expect(JSON.stringify(notes)).toContain("the new owner's note");
      expect((await storageOf(ctx)).kv).toContain(DESTROYED_AT_KEY);
    });
  });

  it("a retry of the erase whose body is still arriving when the name is made again refuses, and the new vault stays", async () => {
    const v = freshVault("race");
    expect((await write(SELF, v, await person(v, "owner-a"), "the first owner's note")).status).toBe(201);
    await destroy(v);
    await runInDurableObject(stubFor(v), async (inst, ctx) => {
      const cold = coldWake(inst, ctx);
      // The retry arrives while the name holds only the mark; its body is still on the way.
      let send!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => void (send = c) });
      const retry = cold.fetch(
        new Request(`${base(v)}/api/internal/destroy`, {
          method: "POST",
          headers: { authorization: `Bearer ${await firstParty(v, Math.floor(Date.now() / 1000) - 1)}`, "content-type": "application/json" },
          body,
          duplex: "half",
        } as RequestInit),
      );
      // Meanwhile the next owner makes the name again and writes.
      const after = nextSecond();
      expect((await cold.fetch(req(v, "/api/internal/bare", await firstParty(v, after), { method: "POST" }))).status).toBe(200);
      const newOwner = await person(v, "owner-b", after);
      expect((await write(cold, v, newOwner, "the new owner's note")).status).toBe(201);
      send.enqueue(new TextEncoder().encode(JSON.stringify({ confirm: v })));
      send.close();
      expect((await retry).status).toBe(401);
      const list = await read(coldWake(inst, ctx), v, newOwner);
      expect(list.status).toBe(200);
      expect(JSON.stringify(await list.json())).toContain("the new owner's note");
    });
  });

  it("a fresh erase of a name made again but never touched moves the mark: that owner's tokens can't reach the next vault", async () => {
    const v = freshVault("untouched");
    expect((await write(SELF, v, await person(v, "owner-a"), "the first owner's note")).status).toBe(201);
    await destroy(v);
    await sleep(1100);
    // The next owner is given the name and a token, and never sends a request: storage still holds only the mark.
    const second = await person(v, "owner-b");
    await runInDurableObject(stubFor(v), async (inst, ctx) => {
      const cold = coldWake(inst, ctx);
      const erase = await cold.fetch(
        req(v, "/api/internal/destroy", await firstParty(v), { method: "POST", body: JSON.stringify({ confirm: v }) }),
      );
      expect(erase.status).toBe(200);
      await sleep(1100);
      // A third owner makes the name again: the second owner's token (from before the second erase) is refused.
      const colder = coldWake(inst, ctx);
      expect((await colder.fetch(req(v, "/api/internal/bare", await firstParty(v), { method: "POST" }))).status).toBe(200);
      const third = await person(v, "owner-c");
      expect((await write(colder, v, third, "the third owner's note")).status).toBe(201);
      expect((await read(colder, v, second)).status).toBe(401);
      expect((await write(colder, v, second, "into someone else's vault")).status).toBe(401);
    });
  });
});
