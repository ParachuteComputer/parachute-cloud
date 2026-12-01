/**
 * Sign-in mail that never fails silently (T-476). Sign-in mail is the only way into Parachute Cloud, so:
 *   - a failed send is tried once more before giving up;
 *   - a second failure is told to the person plainly, with where to write — never "check your email";
 *   - the check-email page says what to do when nothing arrives, with a resend that goes through the same
 *     per-address limit;
 *   - a failed send is counted under the health counters' server-defined subject `mail:sign-in` (live, read by
 *     /ops/health for the day) and in the daily line (`sign-in mail N sent, M failed`, ops-daily.test.ts);
 *   - staging can force a failure with a header, which production ignores.
 */
import { env } from "cloudflare:test";
import { describe, expect, test, vi } from "vitest";
import app from "../src/index.ts";
import type { EmailSender, SendResult } from "../src/email.ts";
import { handleMagicRequestPost, SEND_FAILED_MESSAGE } from "../src/auth-handlers.ts";
import { handleSignupPost } from "../src/console.ts";
import { MAGIC_MAX_PER_WINDOW } from "../src/rate-limit.ts";
import { CSRF, ISSUER, REDIRECT_URI, deps, makePkce, seedApprovedClient } from "./helpers.ts";

const PLAIN = "We couldn&#39;t send the email. Try again, or write hello@parachute.computer.";

/** A sender whose sign-in sends answer from `plan` in turn (true = ok), then ok. Records every try. */
function scriptedSender(plan: boolean[]): EmailSender & { tries: string[] } {
  const tries: string[] = [];
  let i = 0;
  return {
    kind: "binding",
    tries,
    async sendMagicLink(to: string): Promise<SendResult> {
      tries.push(to);
      const ok = plan[i++] ?? true;
      return ok ? { ok: true } : { ok: false, error: "SendError: quota exceeded" };
    },
    async sendOps(): Promise<SendResult> {
      return { ok: true };
    },
    async sendDrip(): Promise<SendResult> {
      return { ok: true };
    },
  };
}

function post(path: string, fields: Record<string, string>, opts: { ip?: string; json?: boolean; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = {
    origin: ISSUER,
    cookie: `parachute_id_csrf=${CSRF}`,
    "cf-connecting-ip": opts.ip ?? "10.40.0.1",
    ...(opts.headers ?? {}),
  };
  if (opts.json) {
    headers["content-type"] = "application/json";
    headers["x-requested-with"] = "fetch";
    return new Request(`${ISSUER}${path}`, { method: "POST", body: JSON.stringify({ __csrf: CSRF, ...fields }), headers });
  }
  headers["content-type"] = "application/x-www-form-urlencoded";
  return new Request(`${ISSUER}${path}`, { method: "POST", body: new URLSearchParams({ __csrf: CSRF, ...fields }), headers });
}

/** The fields of the check-email page's "send it again" form, as a browser would post them. */
function resendForm(html: string): { action: string; fields: Record<string, string> } {
  const m = /<form method="post" action="([^"]+)" data-testid="magic-resend"[^>]*>([\s\S]*?)<\/form>/.exec(html);
  if (!m) throw new Error("no resend form on the page");
  const fields: Record<string, string> = {};
  for (const input of m[2]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields[input[1]!] = input[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  }
  return { action: m[1]!, fields };
}

const quiet = <T>(fn: () => Promise<T>): Promise<T> => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  return fn().finally(() => spy.mockRestore());
};

describe("sign-in mail: retry, then say so", () => {
  test("one failed send is retried, and the person gets the ordinary check-email page", async () => {
    const sender = scriptedSender([false, true]);
    const res = await quiet(() => handleMagicRequestPost(env.DB, post("/auth/magic", { email: "flaky@example.com" }), deps(), sender));
    expect(sender.tries).toEqual(["flaky@example.com", "flaky@example.com"]);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Check your email");
  });

  test("two failures: the plain message with where to write, never check-your-email (form and JSON)", async () => {
    const sender = scriptedSender([false, false, false, false]);
    const html = await quiet(() => handleMagicRequestPost(env.DB, post("/auth/magic", { email: "down@example.com" }), deps(), sender));
    expect(html.status).toBe(503);
    const body = await html.text();
    expect(body).toContain(PLAIN);
    expect(body).not.toContain("Check your email");
    expect(sender.tries).toHaveLength(2);

    const json = await quiet(() =>
      handleMagicRequestPost(env.DB, post("/auth/magic", { email: "down@example.com" }, { ip: "10.40.0.2", json: true }), deps(), sender),
    );
    expect(json.status).toBe(503);
    expect(await json.json()).toEqual({ error: SEND_FAILED_MESSAGE });
  });

  test("on the connect-an-app login, the failure keeps the pending request, so Try again resumes it", async () => {
    const { clientId } = await seedApprovedClient();
    const { challenge } = await makePkce();
    const params = {
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: "vault:read",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st-fail-1",
    };
    const res = await quiet(() =>
      handleMagicRequestPost(env.DB, post("/auth/magic", { email: "app-down@example.com", ...params }), deps(), scriptedSender([false, false])),
    );
    const body = await res.text();
    expect(body).toContain(PLAIN);
    expect(body).toContain(`name="client_id" value="${clientId}"`);
    expect(body).toContain('name="state" value="st-fail-1"');
    expect(body).toContain('value="app-down@example.com"');
  });

  test("password sign-up: a failed send says so on the sign-up page, not check-your-email", async () => {
    const res = await quiet(() =>
      handleSignupPost(env.DB, post("/signup", { email: "signup-down@example.com", password: "correct horse battery" }), deps(), scriptedSender([false, false])),
    );
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(body).toContain(PLAIN);
    expect(body).not.toContain("Check your email");
  });
});

describe("the check-email page: didn't get it?", () => {
  test("one line says check spam, send it again, or write hello@; send it again sends to the same address", async () => {
    const sender = scriptedSender([]);
    const first = await handleMagicRequestPost(env.DB, post("/auth/magic", { email: "again@example.com", next: "/welcome" }, { ip: "10.41.0.1" }), deps(), sender);
    const html = await first.text();
    expect(html).toContain("Didn't get it? Check spam, <button");
    expect(html).toContain(">send it again</button>, or write <a href=\"mailto:hello@parachute.computer\">hello@parachute.computer</a>.");

    const { action, fields } = resendForm(html);
    expect(action).toBe("/auth/magic");
    expect(fields).toMatchObject({ email: "again@example.com", next: "/welcome" });
    const again = await handleMagicRequestPost(env.DB, post(action, fields, { ip: "10.41.0.1" }), deps(), sender);
    expect(again.status).toBe(200);
    expect(sender.tries).toEqual(["again@example.com", "again@example.com"]);
  });

  test("send it again respects the per-address limit: past it, nothing more is sent", async () => {
    const sender = scriptedSender([]);
    const now = new Date("2026-12-01T18:00:00Z");
    let html = await (await handleMagicRequestPost(env.DB, post("/auth/magic", { email: "pressy@example.com" }, { ip: "10.42.0.1" }), deps(() => now), sender)).text();
    for (let i = 1; i < MAGIC_MAX_PER_WINDOW + 3; i++) {
      const { action, fields } = resendForm(html);
      const res = await handleMagicRequestPost(env.DB, post(action, fields, { ip: "10.42.0.1" }), deps(() => now), sender);
      expect(res.status).toBe(200);
      html = await res.text();
    }
    expect(sender.tries).toHaveLength(MAGIC_MAX_PER_WINDOW);
  });

  test("after a password sign-up the page offers sign up again, not a one-click resend that would drop the password", async () => {
    const res = await handleSignupPost(
      env.DB,
      post("/signup", { email: "su-again@example.com", password: "correct horse battery" }, { ip: "10.47.0.1" }),
      deps(),
      scriptedSender([]),
    );
    const html = await res.text();
    expect(html).toContain("Check your email");
    expect(html).not.toContain('data-testid="magic-resend"');
    expect(html).toContain('Didn\'t get it? Check spam, <a href="/signup">sign up again</a>, or write');
  });

  test("the resend from a connect-an-app login carries the pending request", async () => {
    const { clientId } = await seedApprovedClient();
    const { challenge } = await makePkce();
    const res = await handleMagicRequestPost(
      env.DB,
      post("/auth/magic", {
        email: "app-again@example.com",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        scope: "vault:read",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "st-again",
      }, { ip: "10.43.0.1" }),
      deps(),
      scriptedSender([]),
    );
    const { fields } = resendForm(await res.text());
    expect(fields).toMatchObject({ email: "app-again@example.com", client_id: clientId, state: "st-again" });
  });
});

describe("a failed send is counted the same day, under a server-defined subject", () => {
  async function mailRows(): Promise<Array<{ outcome: string; n: number }>> {
    const r = await env.DB.prepare(
      "SELECT outcome, SUM(n) AS n FROM health_counters WHERE source = 'identity' AND subject = 'mail:sign-in' GROUP BY outcome ORDER BY outcome",
    ).all<{ outcome: string; n: number }>();
    return r.results;
  }

  test("through the router: a forced failure (staging header) is a `fail`, a good send an `ok`; the address never appears", async () => {
    const failed = await quiet(() =>
      app.fetch(post("/auth/magic", { email: "forced@example.com" }, { ip: "10.44.0.1", headers: { "x-parachute-test-send-fails": "1" } }), env as never),
    );
    expect(failed.status).toBe(503);
    expect(await failed.text()).toContain(PLAIN);
    const ok = await app.fetch(post("/auth/magic", { email: "forced@example.com" }, { ip: "10.44.0.1" }), env as never);
    expect(ok.status).toBe(200);
    expect(await mailRows()).toEqual([
      { outcome: "fail", n: 1 },
      { outcome: "ok", n: 1 },
    ]);
    const all = await env.DB.prepare("SELECT subject, outcome FROM health_counters").all<{ subject: string; outcome: string }>();
    expect(JSON.stringify(all.results)).not.toContain("forced");
  });

  test("production ignores the forcing header", async () => {
    const prodEnv = { ...env, ENVIRONMENT: "production" };
    const res = await app.fetch(
      post("/auth/magic", { email: "prod-forced@example.com" }, { ip: "10.45.0.1", headers: { "x-parachute-test-send-fails": "1" } }),
      prodEnv as never,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Check your email");
  });

  test("the health report for the day lists the failed sends (the /ops/health path)", async () => {
    for (let i = 0; i < 3; i++) {
      await quiet(() =>
        app.fetch(post("/auth/magic", { email: `burst-${i}@example.com` }, { ip: `10.46.0.${i + 1}`, headers: { "x-parachute-test-send-fails": "1" } }), env as never),
      );
    }
    const day = new Date().toISOString().slice(0, 10);
    const res = await app.fetch(new Request(`${ISSUER}/__test/health-report?day=${day}`), env as never);
    const report = (await res.json()) as { worse: Array<{ subject: string; kind: string }>; text: string };
    expect(report.worse).toContainEqual(expect.objectContaining({ subject: "mail:sign-in", kind: "new_server_errors" }));
    expect(report.text).toContain("mail:sign-in");
  });
});
