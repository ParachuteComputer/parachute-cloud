/**
 * Leaving, from the console (T-476): the "Connected apps" list on each vault card with a Disconnect button
 * (POST /console/vaults/disconnect), and "Delete my account" (POST /console/delete). Four simulated people on
 * staging could not disconnect an AI or delete their account: the consent page promised a place that didn't exist,
 * and the API needed an account token a person can't get. Both doors are the console's, behind its write boundary
 * (session + CSRF + same-origin), and call the same functions the /account API does (disconnectVaultClient,
 * requestAccountDeletion), so what they do is what the API does.
 *
 * Connections are made by the real consent + token endpoints, as connections.test.ts does.
 */
import { env } from "cloudflare:test";
import { composedWildcardVaultsScope } from "@openparachute/door-contract";
import { describe, expect, test } from "vitest";
import app from "../src/index.ts";
import { handleConsoleDeletePost } from "../src/console-leave.ts";
import { listVaultConnections } from "../src/oauth-connections.ts";
import type { EmailSender, OpsEmail, SendResult } from "../src/email.ts";
import { resolveAppOrigin, type OAuthDeps } from "../src/oauth-shared.ts";
import { findActiveSession } from "../src/sessions.ts";
import { getUserById } from "../src/users.ts";
import {
  CSRF,
  ISSUER,
  REDIRECT_URI,
  authorizeGetReq,
  bridgeTarget,
  consentReq,
  deps,
  makePkce,
  seedApprovedClient,
  seedSession,
  seedUser,
  seedVault,
} from "./helpers.ts";

function cookie(sessionId: string): string {
  return `parachute_id_csrf=${CSRF}; parachute_id_session=${sessionId}`;
}

function post(path: string, fields: Record<string, string>, sessionId: string, origin = ISSUER): Request {
  return new Request(`${ISSUER}${path}`, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie: cookie(sessionId) },
  });
}

async function consolePage(sessionId: string, query = ""): Promise<string> {
  const res = await app.fetch(new Request(`${ISSUER}/console${query}`, { headers: { cookie: cookie(sessionId) } }), env);
  expect(res.status).toBe(200);
  return res.text();
}

/** Connect `clientId` through the real consent POST + token exchange; returns the refresh token. */
async function connect(clientId: string, sessionId: string, scope: string): Promise<string> {
  const { verifier, challenge } = await makePkce();
  const consent = await app.fetch(
    consentReq(
      {
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        scope,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "s1",
      },
      { sessionId },
    ),
    env,
  );
  expect(consent.status).toBe(200);
  const code = new URL(bridgeTarget(await consent.text())!).searchParams.get("code")!;
  const tok = await app.fetch(
    new Request(`${ISSUER}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT_URI, client_id: clientId }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
    env,
  );
  expect(tok.status).toBe(200);
  return ((await tok.json()) as { refresh_token: string }).refresh_token;
}

async function refreshStatus(clientId: string, refreshToken: string): Promise<number> {
  const res = await app.fetch(
    new Request(`${ISSUER}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
    env,
  );
  return res.status;
}

async function owner(prefix: string) {
  const email = `${prefix}-${crypto.randomUUID()}@example.com`;
  const { id: userId } = await seedUser(email);
  const vault = `${prefix}-a-${crypto.randomUUID().slice(0, 6)}`;
  const other = `${prefix}-b-${crypto.randomUUID().slice(0, 6)}`;
  await seedVault(vault, userId);
  await seedVault(other, userId);
  const sessionId = await seedSession(userId);
  return { email, userId, vault, other, sessionId };
}

describe("console — Connected apps, one group per vault", () => {
  // T-751: the account portal lists every vault's connected apps together, in its “Connected apps & API keys”
  // section, one group per vault (“Connected to <vault>”), instead of on each vault's card.
  test("lists the app that reaches this vault, in plain words, with a Disconnect button; the other vault says nothing is connected", async () => {
    const { vault, other, sessionId } = await owner("lst");
    const { clientId } = await seedApprovedClient({ clientName: "Claude" });
    await connect(clientId, sessionId, `vault:${vault}:read vault:${vault}:write`);

    const html = await consolePage(sessionId);
    const section = html.slice(html.indexOf('data-testid="section-apps"'), html.indexOf('data-testid="api-keys"'));
    expect(section).toContain("Connected apps");
    const group = (v: string) => {
      const at = section.indexOf(`Connected to ${v}</p>`);
      const next = section.indexOf('data-testid="vault-connected"', at);
      return section.slice(at, next > at ? next : undefined);
    };
    const card = group(vault);
    expect(card).toContain("<strong>Claude</strong>");
    expect(card).toContain("can read and change");
    expect(card).toContain(`name="client_id" value="${clientId}"`);
    expect(card).toContain('action="/console/vaults/disconnect"');
    expect(card).toContain(">Disconnect</button>");

    expect(group(other)).toContain("Nothing is connected to this vault.");
    expect(group(other)).not.toContain("<strong>Claude</strong>");
    // No jargon on screen.
    const visible = html.replace(/<[^>]+>/g, " ");
    expect(visible).not.toMatch(/\bOAuth\b|\brevoke\b|\bscope\b/i);
  });

  test("another person's console never shows this person's app", async () => {
    const a = await owner("lsa");
    const b = await owner("lsb");
    const { clientId } = await seedApprovedClient({ clientName: "Claude-of-A" });
    await connect(clientId, a.sessionId, `vault:${a.vault}:read`);
    const html = await consolePage(b.sessionId);
    expect(html).not.toContain("Claude-of-A");
    expect(html).not.toContain(clientId);
  });
});

describe("console — Disconnect (POST /console/vaults/disconnect)", () => {
  test("an app connected to every vault says so in each vault's group, and Disconnect ends it everywhere", async () => {
    const { userId, vault, other, sessionId } = await owner("dce");
    const { clientId } = await seedApprovedClient({ clientName: "Agent" });
    await env.DB.prepare("INSERT INTO grants (user_id, client_id, scopes, granted_at) VALUES (?, ?, ?, ?)")
      .bind(userId, clientId, composedWildcardVaultsScope(userId, "read"), new Date().toISOString())
      .run();
    const html = await consolePage(sessionId);
    expect(html.split("Disconnect from all vaults").length - 1).toBe(2);
    expect(html).toContain("can read all your vaults");

    const res = await app.fetch(post("/console/vaults/disconnect", { __csrf: CSRF, vault, client_id: clientId }, sessionId), env);
    const location = res.headers.get("location")!;
    expect(await listVaultConnections(env.DB, userId, other)).toEqual([]);
    expect(await consolePage(sessionId, location.slice("/console".length))).toContain("It can no longer reach any of your vaults.");
  });

  test("disconnects: the app is gone from the list, its refresh token stops working, the console says so", async () => {
    const { userId, vault, sessionId } = await owner("dc");
    const { clientId } = await seedApprovedClient({ clientName: "Claude" });
    const refreshToken = await connect(clientId, sessionId, `vault:${vault}:read vault:${vault}:write`);
    expect(await listVaultConnections(env.DB, userId, vault)).toHaveLength(1);

    const res = await app.fetch(post("/console/vaults/disconnect", { __csrf: CSRF, vault, client_id: clientId }, sessionId), env);
    expect(res.status).toBe(302);
    const location = res.headers.get("location")!;
    expect(location.startsWith("/console?")).toBe(true);

    expect(await listVaultConnections(env.DB, userId, vault)).toEqual([]);
    expect(await refreshStatus(clientId, refreshToken)).toBe(400);

    const html = await consolePage(sessionId, location.slice("/console".length));
    expect(html).toContain(`Disconnected. It can no longer reach ${vault}.`);
    expect(html).not.toContain("<strong>Claude</strong>");
  });

  test("refuses another person's vault, a missing CSRF token and a cross-origin post; the app stays connected", async () => {
    const a = await owner("dcr");
    const b = await owner("dcs");
    const { clientId } = await seedApprovedClient({ clientName: "Claude" });
    const refreshToken = await connect(clientId, a.sessionId, `vault:${a.vault}:read`);

    // B names A's vault and A's app.
    const cross = await app.fetch(post("/console/vaults/disconnect", { __csrf: CSRF, vault: a.vault, client_id: clientId }, b.sessionId), env);
    expect(cross.status).toBe(200);
    expect(await cross.text()).toContain("That app isn&#39;t connected to this vault.");

    // A, without the CSRF token.
    const noCsrf = await app.fetch(post("/console/vaults/disconnect", { vault: a.vault, client_id: clientId }, a.sessionId), env);
    expect(await noCsrf.text()).toContain("session expired");

    // A's cookies, posted from another site.
    const evil = await app.fetch(
      post("/console/vaults/disconnect", { __csrf: CSRF, vault: a.vault, client_id: clientId }, a.sessionId, "https://evil.example"),
      env,
    );
    expect(await evil.text()).toContain("session expired");

    // Signed out → sign in.
    const anon = await app.fetch(
      new Request(`${ISSUER}/console/vaults/disconnect`, {
        method: "POST",
        body: new URLSearchParams({ __csrf: CSRF, vault: a.vault, client_id: clientId }),
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ISSUER, cookie: `parachute_id_csrf=${CSRF}` },
      }),
      env,
    );
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toBe("/login");

    expect(await listVaultConnections(env.DB, a.userId, a.vault)).toHaveLength(1);
    expect(await refreshStatus(clientId, refreshToken)).toBe(200);
  });
});

/** Records the deletion notice instead of sending it. */
function recordingSender(): { sender: EmailSender; ops: OpsEmail[] } {
  const ops: OpsEmail[] = [];
  const ok = async (): Promise<SendResult> => ({ ok: true });
  const sender = {
    kind: "devlog",
    sendMagicLink: ok,
    sendDrip: ok,
    async sendOps(msg: OpsEmail): Promise<SendResult> {
      ops.push(msg);
      return { ok: true };
    },
  } as unknown as EmailSender;
  return { sender, ops };
}

/** The vault seam: records each lock push the delete request makes. */
function lockRecorder(): { deps: OAuthDeps; paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    deps: {
      ...deps(),
      vaultFetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        paths.push(new Request(input, init).url);
        return Response.json({ ok: true });
      },
    },
  };
}

async function deletionColumns(userId: string) {
  return env.DB.prepare("SELECT deleted_at, delete_undo_hash, delete_notice_sent_at FROM users WHERE id = ?")
    .bind(userId)
    .first<{ deleted_at: string | null; delete_undo_hash: string | null; delete_notice_sent_at: string | null }>();
}

describe("console — Delete my account (POST /console/delete)", () => {
  test("the console offers it, in plain words, with the export pointer", async () => {
    const { sessionId } = await owner("dlv");
    const html = await consolePage(sessionId);
    expect(html).toContain("Delete my account");
    expect(html).toContain('action="/console/delete"');
    expect(html).toContain("24 hours");
    expect(html).toContain("Download everything first");
  });

  test("a wrong or missing email deletes nothing and says so", async () => {
    const { userId, sessionId } = await owner("dlw");
    for (const confirm of ["someone-else@example.com", ""]) {
      const res = await app.fetch(post("/console/delete", { __csrf: CSRF, confirm }, sessionId), env);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("That isn&#39;t your account&#39;s email. Nothing was deleted.");
    }
    expect((await deletionColumns(userId))!.deleted_at).toBeNull();
    expect(await findActiveSession(env.DB, sessionId, new Date())).not.toBeNull();
  });

  test("a missing CSRF token or a cross-origin post deletes nothing", async () => {
    const { email, userId, sessionId } = await owner("dlc");
    await app.fetch(post("/console/delete", { confirm: email }, sessionId), env);
    await app.fetch(post("/console/delete", { __csrf: CSRF, confirm: email }, sessionId, "https://evil.example"), env);
    expect((await deletionColumns(userId))!.deleted_at).toBeNull();
  });

  test("the right email closes the account as the API does: tombstone, undo mail, signed out, vaults locked", async () => {
    const { email, userId, vault, other, sessionId } = await owner("dlr");
    const { sender, ops } = recordingSender();
    const lock = lockRecorder();
    const res = await handleConsoleDeletePost(
      env,
      post("/console/delete", { __csrf: CSRF, confirm: `  ${email.toUpperCase()} ` }, sessionId),
      lock.deps,
      sender,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Your account is closed");
    expect(html).toContain("/account/undo-delete?token=");
    // The session cookie is cleared, and the session itself is gone.
    expect(res.headers.get("set-cookie") ?? "").toMatch(/parachute_id_session=;/);
    expect(await findActiveSession(env.DB, sessionId, new Date())).toBeNull();

    const cols = (await deletionColumns(userId))!;
    expect(cols.deleted_at).not.toBeNull();
    expect(cols.delete_undo_hash).not.toBeNull();
    expect(cols.delete_notice_sent_at).not.toBeNull();
    expect((await getUserById(env.DB, userId))!.deletedAt).toBe(cols.deleted_at);
    expect(ops.map((m) => m.to)).toEqual([email]);
    // Both vaults were told to lock (requestAccountDeletion's step 3b).
    expect(lock.paths.filter((p) => p.includes(vault) || p.includes(other)).length).toBeGreaterThanOrEqual(2);

    const audit = await env.DB.prepare("SELECT actor, action FROM account_audit ORDER BY rowid DESC LIMIT 1").first<{ actor: string; action: string }>();
    expect(audit).toEqual({ actor: "self", action: "delete_requested" });
  });

  test("the real router wires it (an account with no vaults)", async () => {
    const email = `dlx-${crypto.randomUUID()}@example.com`;
    const { id: userId } = await seedUser(email);
    const sessionId = await seedSession(userId);
    const res = await app.fetch(post("/console/delete", { __csrf: CSRF, confirm: email }, sessionId), env);
    expect(res.status).toBe(200);
    expect((await deletionColumns(userId))!.deleted_at).not.toBeNull();
  });
});

/** How many times `id="<id>"` appears on the page. */
function idCount(html: string, id: string): number {
  return html.split(`id="${id}"`).length - 1;
}

/** The tag that carries `id="<id>"`, whole. */
function tagWithId(html: string, id: string): string {
  return html.match(new RegExp(`<[a-z]+\\b[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? "";
}

describe("the app's Settings links each land on their own control (#download, #connected, #delete)", () => {
  // Five of five simulated people on staging followed Settings' "Download everything", "Connected AIs" and "Delete my
  // account" and all landed at the same place (#vaults, or the top), with Delete folded shut at the foot.
  test("each anchor is on the page exactly once, on the control itself; #vaults still works", async () => {
    const { sessionId } = await owner("anc");
    const html = await consolePage(sessionId);
    for (const id of ["download", "connected", "delete", "vaults"]) expect(idCount(html, id), id).toBe(1);
    expect(tagWithId(html, "download")).toMatch(/^<form\b[^>]*action="\/console\/vaults\/export"/);
    expect(tagWithId(html, "connected")).toContain('data-testid="vault-connected"');
    expect(tagWithId(html, "delete")).toMatch(/^<details\b[^>]*data-testid="delete-account"/);
    // Two vaults, so two of each control: the anchor is on the first card's.
    expect(html.indexOf('id="download"')).toBeLessThan(html.indexOf('data-testid="vault-export"'));
    expect(html.indexOf('id="connected"')).toBeLessThan(html.indexOf('data-testid="vault-connected"'));
    expect(html.indexOf('data-testid="vault-export"')).toBeLessThan(html.lastIndexOf('data-testid="vault-export"'));
  });

  // Aaron, 12-01: the app's links drop a person on "a cloud console that is disconnected in style and flow from the
  // rest of the app". The page opens with the app's top bar: the way back to where they came from in the app, and its name.
  test("the page opens with the app's top bar: \"‹ Parachute\" back to the app's Settings › Account, and the page's name", async () => {
    const { sessionId } = await owner("frm");
    const html = await consolePage(sessionId);
    const bar = html.match(/<header class="topbar" data-testid="account-bar">.*?<\/header>/s)?.[0] ?? "";
    expect(bar).toContain('<span class="bar-title">Account</span>');
    const back = bar.match(/<a class="bar-back" href="([^"]+)" data-testid="back-to-app">(.*?)<\/a>/);
    expect(back?.[2].replace(/<[^>]+>/g, "")).toBe("&lsaquo;Parachute");
    // the app's own origin (the page that serves the app), at the group the links came from
    const to = new URL(back![1]);
    expect(to.pathname + to.hash).toBe("/settings#account");
    expect(to.origin).toBe(new URL(resolveAppOrigin(env)).origin);
    expect(html.indexOf('data-testid="account-bar"')).toBeLessThan(html.indexOf("<h1"));
    // a newcomer naming their first vault hasn't been in the app yet: the bar is there, with no way "back"
    const { id: userId } = await seedUser(`frz-${crypto.randomUUID()}@example.com`);
    const first = await consolePage(await seedSession(userId));
    expect(first).toContain('data-testid="account-bar"');
    expect(first).not.toContain('data-testid="back-to-app"');
  });

  test("an account with no vaults still has #delete, and no dangling #download/#connected", async () => {
    const email = `anz-${crypto.randomUUID()}@example.com`;
    const { id: userId } = await seedUser(email);
    const html = await consolePage(await seedSession(userId));
    expect(idCount(html, "delete")).toBe(1);
    expect(idCount(html, "download")).toBe(0);
    expect(idCount(html, "connected")).toBe(0);
  });

  test("arriving at #delete opens the folded delete section: the page's one nonce'd script opens a target's <details>", async () => {
    const { sessionId } = await owner("anr");
    const html = await consolePage(sessionId);
    // Closed by default on a plain visit (a fragment never reaches the server), so the opening is the script's.
    expect(tagWithId(html, "delete")).not.toMatch(/\bopen\b/);
    const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/g) ?? [];
    const reveal = scripts.filter((s) => s.includes("hashchange"));
    expect(reveal).toHaveLength(1);
    // It carries the response's CSP nonce (no 'unsafe-inline' needed) …
    expect(reveal[0]).toMatch(/^<script nonce="[A-Za-z0-9_-]{16,}">/);
    // … names exactly the three anchors, and opens every <details> from the target up.
    expect(reveal[0]).toContain('["download","connected","delete"]');
    expect(reveal[0]).toMatch(/tagName==="DETAILS"\)\w+\.open=true/);
  });

  test("an open delete section deletes nothing on arrival: it still takes the typed email and the CSRF token", async () => {
    const { userId, sessionId } = await owner("ano");
    const html = await consolePage(sessionId);
    const section = html.slice(html.indexOf('id="delete"'), html.indexOf("</details>", html.indexOf('id="delete"')));
    expect(section).toContain('<input id="delete-confirm" name="confirm"');
    expect(section).toMatch(/name="confirm"[^>]*required/);
    expect(section).toContain('name="__csrf"');
    expect((await deletionColumns(userId))!.deleted_at).toBeNull();
  });
});

describe("the promise of a place to disconnect", () => {
  test("the consent page names the real place", async () => {
    const { vault, sessionId } = await owner("cs");
    const { clientId } = await seedApprovedClient({ clientName: "Claude" });
    const { challenge } = await makePkce();
    const res = await app.fetch(
      authorizeGetReq(
        {
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          response_type: "code",
          scope: `vault:${vault}:read`,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "s1",
        },
        sessionId,
      ),
      env,
    );
    const html = await res.text();
    expect(html).toContain("Connect Claude");
    expect(html).not.toContain("vault's settings");
    expect(html).toContain("You can disconnect it anytime from your Parachute account page, under Connected apps.");
  });

  test("the console's Connect your AI says where too", async () => {
    const { sessionId } = await owner("cc");
    const html = await consolePage(sessionId);
    expect(html).not.toContain("vault&#39;s settings");
    expect(html).toContain("To disconnect an AI later, use Connected apps on this page.");
  });
});
