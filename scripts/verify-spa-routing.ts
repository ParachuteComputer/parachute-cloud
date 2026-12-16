/**
 * verify-spa-routing.ts (P1.1, parachute-cloud#116) — the LIVE route-precedence
 * check for Workers Static Assets + run_worker_first. run_worker_first is an edge
 * behavior the vitest pool can't reproduce (static-assets-routing.test.ts pins
 * the DERIVATION + the matcher in-process); this asserts the deployed edge routes
 * for real. The orchestrator runs it after a staging deploy — and it's the same
 * shape smoke-prod runs read-only against production once app. is live.
 *
 *   IDENTITY=<origin> bun scripts/verify-spa-routing.ts
 *     (default: the staging identity workers.dev origin)
 *
 * THE DISCRIMINATOR: every server-rendered ceremony page carries the worker's
 * own `content-security-policy` (P0.2, attached at the htmlResponse choke point);
 * the SPA shell carries the SPA's policy, the one both emitters derive with
 * spaCspFor (dist-assets/_headers for Static Assets since P1.1.5, the worker's `/`
 * Host-branch). So "<div id=root> + the SPA's policy" ⇒ the SPA shell; a
 * ceremony page has a CSP that is NOT the SPA's and no root div. JSON
 * ceremonies are checked by content-type/body. Every route the bundle's
 * hosted.json declares (`spa`) must reach the same shell: a declared route the
 * worker claims is drift between the app and this door.
 *
 * Read-only: no writes, safe against any deploy. Exits non-zero on any failure.
 */
import { STAGING_IDENTITY } from "./staging-origins.ts";
import { sameCsp, spaCspFor } from "../workers/identity/src/spa-csp.ts";
const IDENTITY = (process.env.IDENTITY ?? STAGING_IDENTITY).replace(/\/$/, "");

let failures = 0;
function ok(label: string, detail = "") {
  console.log(`\x1b[32mPASS\x1b[0m ${label}${detail ? ` — ${detail}` : ""}`);
}
function fail(label: string, detail = "") {
  failures++;
  console.error(`\x1b[31mFAIL\x1b[0m ${label}${detail ? ` — ${detail}` : ""}`);
}
function assert(cond: unknown, label: string, detail = "") {
  cond ? ok(label, detail) : fail(label, detail);
}

interface Probe {
  status: number;
  csp: boolean;
  cspText: string;
  contentType: string;
  location: string | null;
  challenge: string | null;
  body: string;
}
async function probe(path: string, redirect: RequestRedirect = "manual"): Promise<Probe> {
  const res = await fetch(`${IDENTITY}${path}`, { redirect, headers: { accept: "text/html,application/json,*/*" } });
  return {
    status: res.status,
    csp: res.headers.has("content-security-policy"),
    cspText: res.headers.get("content-security-policy") ?? "",
    contentType: res.headers.get("content-type") ?? "",
    location: res.headers.get("location"),
    challenge: res.headers.get("www-authenticate"),
    body: await res.text(),
  };
}
// The SPA's policy, read from the deployed bundle itself (its page and hosted.json) in main().
let spaPolicy = "";
const isSpaShell = (p: Probe) =>
  p.status === 200 && p.contentType.includes("text/html") && p.csp && sameCsp(p.cspText, spaPolicy) && p.body.includes('id="root"');

async function main() {
  // The bundle as deployed: the shell (an SPA path no worker route claims) and its hosted.json, if it has one. A missing
  // hosted.json is answered with the shell by the SPA fallback; hostedCspAsked reads that as "none".
  const shell = await probe("/some/deep/note-path");
  const hosted = await probe("/hosted.json");
  const hostedJson = hosted.status === 200 && hosted.contentType.includes("json") ? hosted.body : null;
  spaPolicy = await spaCspFor(shell.body, hostedJson);
  console.log(`\nverify-spa-routing → ${IDENTITY}\n`);

  // --- CEREMONIES: run_worker_first keeps these server-owned (never the SPA) ---
  console.log("ceremonies (must reach the worker):");

  const health = await probe("/health");
  assert(health.status === 200 && health.contentType.includes("json") && health.body.includes('"service":"identity"'), "/health → worker JSON", `status ${health.status}`);

  const meta = await probe("/.well-known/oauth-authorization-server");
  assert(meta.status === 200 && meta.contentType.includes("json") && meta.body.includes('"issuer"'), "/.well-known/oauth-authorization-server → worker JSON", `status ${meta.status}`);

  const jwks = await probe("/.well-known/jwks.json");
  assert(jwks.status === 200 && jwks.contentType.includes("json") && jwks.body.includes('"keys"'), "/.well-known/jwks.json → worker JSON", `status ${jwks.status}`);

  // T-797: the agent guide is plain text from the worker, never the SPA shell.
  const llms = await probe("/llms.txt");
  assert(llms.status === 200 && llms.contentType.includes("text/plain") && !llms.body.includes('id="root"') && llms.body.includes("/mcp"), "/llms.txt → worker text/plain (not the SPA shell)", `status ${llms.status} ${llms.contentType}`);

  const authorize = await probe("/oauth/authorize");
  assert(authorize.csp && !sameCsp(authorize.cspText, spaPolicy) && !authorize.body.includes('id="root"'), "/oauth/authorize → server HTML (CSP present, not the SPA shell)", `status ${authorize.status}`);

  const login = await probe("/login");
  assert(login.status === 200 && login.csp && !sameCsp(login.cspText, spaPolicy) && !isSpaShell(login), "/login → server HTML (CSP present, not the SPA shell)");

  const consolePage = await probe("/console");
  assert([301, 302, 303, 307, 308].includes(consolePage.status) && (consolePage.location ?? "").includes("/login"), "/console (signed out) → redirect to /login (ceremony, not SPA)", `→ ${consolePage.location}`);

  const admin = await probe("/admin");
  assert(admin.status === 404 && !admin.body.includes('id="root"'), "/admin (signed out) → worker 404 (hidden, not the SPA shell)");

  const webhook = await probe("/billing/webhook"); // GET on a POST-only route: the worker 404s; the SPA would have shelled it
  assert(webhook.status === 404 && !webhook.body.includes('id="root"'), "/billing/webhook (GET) → worker 404 (worker-owned, not the SPA shell)");

  // DEFENSIVE_PREFIXES (parachute-cloud#196): /mcp is worker-first, never the SPA shell. Since T-573 the root /mcp is
  // the account door here, so signed out it is a 401 JSON whose challenge names the root /mcp document.
  const mcp = await probe("/mcp");
  assert(
    mcp.status === 401 && mcp.contentType.includes("json") && !mcp.body.includes('id="root"') && (mcp.challenge ?? "").includes("/.well-known/oauth-protected-resource/mcp"),
    "/mcp → the account door's 401 (worker-owned, not the SPA shell)",
    `status ${mcp.status} www-authenticate=${mcp.challenge}`,
  );

  // --- SPA: everything else falls through to the Static-Assets shell ----------
  console.log("\nSPA (must serve index.html):");

  const root = await probe("/");
  assert(isSpaShell(root), "/ → the SPA shell (staging: CONSOLE_REDIRECT_HOST unset)", `status ${root.status}, csp=${root.csp}`);

  const deep = await probe("/some/deep/note-path");
  assert(isSpaShell(deep), "/some/deep/note-path → the SPA shell (deep-link fallback)");

  // THE CRITICAL carve-out: the PKCE return must boot the SPA, not a ceremony.
  const callback = await probe("/oauth/callback?code=test-code&state=test-state");
  assert(isSpaShell(callback), "/oauth/callback?code=&state= → the SPA shell (PKCE return boots the app)", `status ${callback.status}, csp=${callback.csp}`);
  assert(callback.body === root.body, "the callback shell is byte-identical to / (same index.html)");

  // Every route the app declares it is hosted at (hosted.json `spa`) reaches the same shell.
  const declared = (() => {
    try {
      const spa = (JSON.parse(hostedJson ?? "null") as { spa?: unknown } | null)?.spa;
      return Array.isArray(spa) ? spa.filter((r): r is string => typeof r === "string" && r.startsWith("/")) : [];
    } catch {
      return [];
    }
  })();
  console.log(`\nhosted.json routes (${hostedJson === null ? "no hosted.json in this bundle" : `${declared.length} declared`}):`);
  if (hostedJson !== null) assert(declared.length > 0, "hosted.json declares the routes the app is hosted at (spa)", `${declared.length} routes`);
  for (const route of declared.filter((r) => r !== "/")) {
    const path = route.replace(/\*/g, "smoke-x").replace(/\/:[^/]+/g, "/smoke-x"); // a wildcard or a :param stands for any value
    const p = await probe(path);
    assert(isSpaShell(p) && p.body === root.body, `${route} → the SPA shell (declared by the app)`, `${path}: status ${p.status}, csp=${p.csp ? (sameCsp(p.cspText, spaPolicy) ? "the SPA's" : "another") : "none"}`);
  }

  console.log(`\n${failures === 0 ? "\x1b[32mALL PASS\x1b[0m" : `\x1b[31m${failures} FAILURE(S)\x1b[0m`}\n`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
