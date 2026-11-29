/**
 * Changes say who (T-476 picks): an approved OAuth app's access token names its key, as a box's hub does (core
 * oauth-handlers.ts appKeyClaims). A DCR client's code exchange and every refresh carry `key: {name: <client_id>,
 * kind: "app"}` and `key_label`, the name the person approved (the client's `client_name`, trimmed, at most 64), so
 * the vault stamps its writes `via key:<client_id>` and names the writer in words (GET /api/writers). The console's
 * first-party client has its own rules and gets neither. Real D1 and the real token endpoint under workerd.
 */
import { env } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { decodeJwtPayload, mintInitialPair, REDIRECT_URI, refreshAt, seedApprovedClient, seedUser } from "./helpers.ts";

describe("an approved app's token names its key", () => {
  test("the code exchange signs the key and the name the person approved; a refresh keeps both", async () => {
    const { id } = await seedUser(`appkey-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const { clientId } = await seedApprovedClient({ clientName: "  Claude  " });
    const pair = await mintInitialPair(clientId, id, { scope: `vault:ak-${clientId.slice(0, 6)}:write` });
    const claims = decodeJwtPayload(pair.access_token);
    expect(claims.key).toEqual({ name: clientId, kind: "app" });
    expect(claims.key_label).toBe("Claude");

    const res = await refreshAt(clientId, pair.refresh_token, new Date());
    expect(res.status).toBe(200);
    const fresh = decodeJwtPayload(((await res.json()) as { access_token: string }).access_token);
    expect(fresh.key).toEqual({ name: clientId, kind: "app" });
    expect(fresh.key_label).toBe("Claude");
  });

  test("a long name is cut to 64 characters; a client with no name gets the key and no label", async () => {
    const { id } = await seedUser(`appkey-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const long = await seedApprovedClient({ clientName: "A".repeat(70) });
    const a = decodeJwtPayload((await mintInitialPair(long.clientId, id, { scope: `vault:ak-${long.clientId.slice(0, 6)}:read` })).access_token);
    expect(a.key_label).toBe("A".repeat(64));
    // Cleaned before it is cut, as the vault reads it: invisible padding can't push the name out.
    const padded = await seedApprovedClient({ clientName: "\u200b".repeat(60) + "Claude Desktop" });
    const p = decodeJwtPayload((await mintInitialPair(padded.clientId, id, { scope: `vault:ak-${padded.clientId.slice(0, 6)}:read` })).access_token);
    expect(p.key_label).toBe("Claude Desktop");
    const nameless = await seedApprovedClient();
    const b = decodeJwtPayload((await mintInitialPair(nameless.clientId, id, { scope: `vault:ak-${nameless.clientId.slice(0, 6)}:read` })).access_token);
    expect(b.key).toEqual({ name: nameless.clientId, kind: "app" });
    expect("key_label" in b).toBe(false);
  });

  test("the console's first-party client gets no key and no label", async () => {
    const { id } = await seedUser(`appkey-${crypto.randomUUID().slice(0, 8)}@example.com`);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO clients (client_id, redirect_uris, client_name, registered_at, status) VALUES ('parachute-console', ?, 'Parachute console', ?, 'approved')",
    )
      .bind(JSON.stringify([REDIRECT_URI]), new Date().toISOString())
      .run();
    const pair = await mintInitialPair("parachute-console", id, { scope: "vault:ak-console:read" });
    const claims = decodeJwtPayload(pair.access_token);
    expect("key" in claims).toBe(false);
    expect("key_label" in claims).toBe(false);
    const res = await refreshAt("parachute-console", pair.refresh_token, new Date());
    const fresh = decodeJwtPayload(((await res.json()) as { access_token: string }).access_token);
    expect("key" in fresh).toBe(false);
  });
});
