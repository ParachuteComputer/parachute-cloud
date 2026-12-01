/**
 * "Join with Parachute Cloud": the page a person lands on from another door's invite link (T-476, one person, two
 * doors; on only with CROSS_DOOR). The other door's invite page (door-invite-page.ts) sends them here with the door's
 * address and the invite's id, never the invite's code:
 *
 *   GET  /account/door-join?door=<origin>&invite=<id>   who invites them to what, where it lives, and one button
 *   POST /account/door-join  {door, invite, __csrf}      accepts it as the signed-in account (door-shares.ts)
 *
 * What it will and won't do:
 *   - It shows and accepts ONLY an invite that door already told this door about, by its own signed notice, for the
 *     signed-in account's own proven address (door-shares.ts door_invites). A link naming any other door or invite
 *     shows "nothing here for <address>" and signs nothing: this page can't be used to make Parachute Cloud vouch for
 *     someone to a door that didn't invite them.
 *   - The GET changes nothing. Joining is a POST from this door's own page: session cookie, CSRF token, same origin
 *     (the console's own three gates). The page can't be framed (frame-ancestors 'none').
 *   - Every value from the other door is shown as text and as that door's words: the headline is the door's host
 *     (which that door can't choose freely: it is where its notice's signature was checked), and the names it gave
 *     are quoted below it. A notice can't put "Parachute Cloud" in this page's headline.
 *   - Signed out, it offers the usual sign-in link, which comes back here, and shows nothing the link named.
 *
 * And one more page, for a vault the person is already in:
 *
 *   GET  /account/door-share?vault=<name>@<door host>    what they and their AI may do there
 *   POST /account/door-share  {vault, do, __csrf}         do = ai-write | ai-read | leave (asks) | leave-yes
 *
 * A vault shared with a person starts at read for their AI (Aaron, 11-30). This page is where they allow writing,
 * once, for that vault, or take it back, or leave. The same three gates. Only the person: there is no token an app
 * or an AI holds that reaches it.
 */
import { CSRF_FIELD, ensureCsrfToken, verifyCsrfToken } from "./csrf.ts";
import { acceptDoorInvite, aiLevel, doorInvitesFor, doorMembershipByRef, doorSharePage, doorVaultRef, joinedByInvite, leaveDoorShare, setDoorShareAi, type DoorMembership } from "./door-shares.ts";
import { doorOrigin } from "./door-statements.ts";
import { frontDoorOrigin, htmlResponse, isSameOriginRequest, resolveBoundOrigins, type OAuthDeps } from "./oauth-shared.ts";
import { sessionUser } from "./session-user.ts";
import { esc, page } from "./ui.ts";

const INVITE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
// `same-origin`, not `no-referrer`: the address (the door and the invite's id) goes to no other site, and the page's
// own forms still say where they come from. Under `no-referrer` a browser posts them with `Origin: null`, which the
// same-origin gate (here and at /auth/magic) refuses: the page would work in every test and for no person.
const headers = (setCookie?: string): Record<string, string> => ({ "cache-control": "no-store", "referrer-policy": "same-origin", ...(setCookie ? { "set-cookie": setCookie } : {}) });
const shell = (title: string, inner: string, status = 200, setCookie?: string) => htmlResponse(page(title, `<main class="card">${inner}</main>`), status, headers(setCookie));

/** The door and invite a request names, each checked as what it claims to be; null when either isn't. */
function named(deps: OAuthDeps, door: unknown, invite: unknown): { door: string; invite: string } | null {
  const d = doorOrigin(door, deps);
  return d && typeof invite === "string" && INVITE_ID_RE.test(invite) ? { door: d, invite } : null;
}

/** The open invite at `door` with that id, told to this door for this account's own address; null otherwise. */
async function inviteFor(db: D1Database, deps: OAuthDeps, user: NonNullable<Awaited<ReturnType<typeof sessionUser>>>, n: { door: string; invite: string }) {
  if (!user.emailVerified) return null;
  const rows = await doorInvitesFor(db, deps, user, { withInviteIds: true });
  return rows.find((r) => r.door === n.door && r.invite_id === n.invite) ?? null;
}

const nothing = (email: string | null, unverified = false) =>
  shell(
    "No invite here",
    `<h1>No invite here${email ? ` for ${esc(email)}` : ""}</h1>
     <p>${unverified ? "Your address isn't proven yet: sign in with a mailed link first, then open the invite link again. " : ""}Either this invite is for another address, or it was used, taken back or has run out. Ask the person who invited you which address they used, or for a new invite.</p>
     <p><a href="/">Open Parachute</a></p>`,
    404,
  );

export async function handleDoorJoinGet(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const url = new URL(req.url);
  const n = named(deps, url.searchParams.get("door"), url.searchParams.get("invite"));
  if (!n) return nothing(null);
  const csrf = ensureCsrfToken(req);
  const user = await sessionUser(db, req, deps);
  const back = `/account/door-join?door=${encodeURIComponent(n.door)}&invite=${encodeURIComponent(n.invite)}`;
  if (!user) {
    // Signed out: the usual sign-in link, which comes back to this page. Nothing about the invite is shown yet.
    return shell(
      "Sign in to join",
      `<h1>Sign in to join</h1>
       <p>You were invited to a notebook on someone's own Parachute. Sign in to Parachute Cloud with the address the invite was sent to, and you'll come back here to see it.</p>
       <form method="post" action="/auth/magic">
         <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf.token)}">
         <input type="hidden" name="next" value="${esc(back)}">
         <label>Email <input type="email" name="email" required autocomplete="email"></label>
         <button class="primary" type="submit">Email me a sign-in link</button>
       </form>`,
      200,
      csrf.setCookie,
    );
  }
  const row = await inviteFor(db, deps, user, n);
  if (!row) return nothing(user.email, !user.emailVerified);
  const host = new URL(row.door).host;
  return shell(
    "Join a shared notebook",
    `<h1>Join a notebook on ${esc(host)}?</h1>
     <p>It is someone's own Parachute, not Parachute Cloud. It says: <strong>${esc(row.from ?? "someone")}</strong> invites you to the notebook <strong>${esc(row.vault)}</strong>, as <strong>${esc(row.name)}</strong>, to ${row.can === "write" ? "read and change it" : "read it"}.</p>
     <ul>
       <li>Joining tells it your address, <strong>${esc(user.email)}</strong>, and an id for your Parachute Cloud account. Nothing else.</li>
       <li>An AI connected to <em>all</em> your vaults can then use it, as <code>${esc(doorVaultRef({ vault: row.vault, door: row.door }))}</code>. Other people wrote what is in it.</li>
       <li>You can leave any time. Join only if you know who runs ${esc(host)}.</li>
     </ul>
     <form method="post" action="/account/door-join">
       <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf.token)}">
       <input type="hidden" name="door" value="${esc(row.door)}">
       <input type="hidden" name="invite" value="${esc(n.invite)}">
       <button class="primary" type="submit" name="join" value="yes">Join as ${esc(user.email)}</button>
       <p style="text-align:center;margin-top:.8rem"><a href="/">Not now</a></p>
     </form>`,
    200,
    csrf.setCookie,
  );
}

export async function handleDoorJoinPost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const form = await req.formData().catch(() => null);
  // The console's three gates, in its order: session, CSRF, same origin.
  const user = await sessionUser(db, req, deps);
  if (!form || !user || !verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return shell("Try again", `<h1>That didn't go through</h1><p>Your sign-in or this page ran out. Open the invite link again.</p>`, 403);
  }
  const n = named(deps, form.get("door"), form.get("invite"));
  const row = n ? await inviteFor(db, deps, user, n) : null;
  const joined = (m: { vault: string; door: string; can: string }) =>
    shell(
      "Joined",
      `<h1>You're in ${esc(m.vault)}</h1>
       <p>It stays on ${esc(new URL(m.door).host)}. An AI connected to all your vaults at <code>${esc(frontDoorOrigin(deps))}/account/mcp</code> now lists it as <code>${esc(doorVaultRef(m))}</code> and can read it as you.</p>
       ${m.can === "write" ? `<p>A shared notebook starts at read for your AI. <a href="${esc(doorSharePage(deps, m))}">Let it write there too</a>, when you want.</p>` : ""}
       <p><a href="/">Open Parachute</a></p>`,
    );
  if (!row) {
    // Pressed twice, or the page reloaded after joining: the invite is spent and the person is in. Say so.
    const already = n ? await joinedByInvite(db, deps, user, n.door, n.invite) : null;
    return already ? joined(already) : nothing(user.email);
  }
  const res = await acceptDoorInvite(db, deps, user, row.id);
  const host = new URL(row.door).host;
  if (res.status !== 200) {
    const why = res.status === 404 ? "This invite is no longer open: it was used, taken back or has run out." : `${host} couldn't be reached or didn't accept it. Nothing changed.`;
    return shell("Not joined", `<h1>Not joined</h1><p>${esc(why)}</p><p><a href="/">Open Parachute</a></p>`, res.status === 404 ? 404 : 502);
  }
  // The level is the door's own answer (it is the one that holds it), not what the notice said.
  const answer = (await res.json().catch(() => null)) as { can?: unknown } | null;
  return joined({ vault: row.vault, door: row.door, can: answer?.can === "read" ? "read" : answer?.can === "write" ? "write" : row.can });
}

// --- a vault the person is already in ----------------------------------------------------------------------------------

const REF_RE = /^[a-z0-9][a-z0-9-]{0,62}@[a-z0-9.-]{1,255}(:\d{1,5})?$/;
const notShared = (email: string, setCookie?: string) =>
  shell("Not shared with you", `<h1>Not shared with ${esc(email)}</h1><p>This notebook isn't shared with this account, or it was ended.</p><p><a href="/">Open Parachute</a></p>`, 404, setCookie);

export async function handleDoorShareGet(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const ref = new URL(req.url).searchParams.get("vault") ?? "";
  if (!REF_RE.test(ref)) return shell("Not found", `<h1>No such notebook</h1><p><a href="/">Open Parachute</a></p>`, 404);
  const csrf = ensureCsrfToken(req);
  const user = await sessionUser(db, req, deps);
  if (!user) {
    return shell(
      "Sign in",
      `<h1>Sign in</h1>
       <p>Sign in to Parachute Cloud to see this shared notebook.</p>
       <form method="post" action="/auth/magic">
         <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf.token)}">
         <input type="hidden" name="next" value="${esc(`/account/door-share?vault=${encodeURIComponent(ref)}`)}">
         <label>Email <input type="email" name="email" required autocomplete="email"></label>
         <button class="primary" type="submit">Email me a sign-in link</button>
       </form>`,
      200,
      csrf.setCookie,
    );
  }
  const m = await doorMembershipByRef(db, deps, user.id, ref);
  return m ? sharePage(m, csrf.token, csrf.setCookie) : notShared(user.email, csrf.setCookie);
}

function sharePage(m: DoorMembership, csrf: string, setCookie?: string, said?: string): Response {
  const host = new URL(m.door).host;
  const ref = doorVaultRef(m);
  const ai = aiLevel(m);
  const button = (act: string, label: string, primary = false) =>
    `<form method="post" action="/account/door-share" style="margin-top:.6rem">
       <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf)}">
       <input type="hidden" name="vault" value="${esc(ref)}">
       <button ${primary ? 'class="primary"' : 'class="linkbtn"'} type="submit" name="do" value="${act}">${label}</button>
     </form>`;
  return shell(
    "A shared notebook",
    `<h1>${esc(m.vault)}</h1>
     <p class="muted">Shared with you, on ${esc(host)}. You are ${esc(m.name)} there.</p>
     ${said ? `<p><strong>${esc(said)}</strong></p>` : ""}
     <p><strong>You</strong> can ${m.can === "write" ? "read and change it" : "read it"}.</p>
     <p><strong>Your AI</strong> (one you connected to all your vaults) can ${ai === "write" ? "read and write it" : "read it"}.${m.can === "write" && ai !== "write" ? " A shared notebook starts at read: what your AI writes there, other people read." : ""}</p>
     ${m.can !== "write" ? "" : ai === "write" ? button("ai-read", "Back to read only for my AI") : button("ai-write", "Let my AI write there too", true)}
     ${button("leave", "Leave this notebook")}
     <p style="margin-top:1rem"><a href="/">Open Parachute</a></p>`,
    200,
    setCookie,
  );
}

export async function handleDoorSharePost(db: D1Database, req: Request, deps: OAuthDeps): Promise<Response> {
  const form = await req.formData().catch(() => null);
  const user = await sessionUser(db, req, deps);
  if (!form || !user || !verifyCsrfToken(req, form) || !isSameOriginRequest(req, resolveBoundOrigins(deps))) {
    return shell("Try again", `<h1>That didn't go through</h1><p>Your sign-in or this page ran out. Open the page again.</p>`, 403);
  }
  const ref = String(form.get("vault") ?? "");
  const m = REF_RE.test(ref) ? await doorMembershipByRef(db, deps, user.id, ref) : null;
  if (!m) return notShared(user.email);
  const act = String(form.get("do") ?? "");
  const csrf = String(form.get(CSRF_FIELD) ?? "");
  if (act === "leave") {
    // Leaving is undone only by a new invite: ask once more.
    return shell(
      "Leave?",
      `<h1>Leave ${esc(m.vault)}?</h1>
       <p>You and your AI will no longer reach it. What you wrote there stays, with your name. Coming back needs a new invite from ${esc(new URL(m.door).host)}.</p>
       <form method="post" action="/account/door-share">
         <input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf)}">
         <input type="hidden" name="vault" value="${esc(doorVaultRef(m))}">
         <button class="primary" type="submit" name="do" value="leave-yes">Leave ${esc(m.vault)}</button>
       </form>
       <p style="text-align:center;margin-top:.8rem"><a href="/account/door-share?vault=${esc(encodeURIComponent(doorVaultRef(m)))}">Stay</a></p>`,
    );
  }
  if (act === "leave-yes") {
    const told = await leaveDoorShare(db, deps, user, m);
    const host = esc(new URL(m.door).host);
    return shell(
      "Left",
      `<h1>You left ${esc(m.vault)}</h1><p>Your AI no longer reaches it. What you wrote there stays, with your name.</p>
       ${told ? "" : `<p>${host} couldn't be reached to be told. Parachute Cloud no longer sends anything there for you, but its owner may still see you in the list until they end it.</p>`}
       <p><a href="/">Open Parachute</a></p>`,
    );
  }
  if (act !== "ai-write" && act !== "ai-read") return sharePage(m, csrf);
  const want = act === "ai-write" ? "write" : "read";
  const ok = await setDoorShareAi(db, deps, user.id, m, want);
  return sharePage({ ...m, ai_can: ok ? want : m.ai_can }, csrf, undefined, ok ? (want === "write" ? "Your AI can write there now." : "Your AI can only read it now.") : "You can only read this notebook, so your AI can only read it too.");
}
