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
 */
import { CSRF_FIELD, ensureCsrfToken, verifyCsrfToken } from "./csrf.ts";
import { acceptDoorInvite, doorInvitesFor, doorVaultRef, joinedByInvite } from "./door-shares.ts";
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
     <p>That Parachute is someone's own, not Parachute Cloud. It says: <strong>${esc(row.from ?? "someone")}</strong> invites you to the notebook <strong>${esc(row.vault)}</strong>, as <strong>${esc(row.name)}</strong>, to ${row.can === "write" ? "read and change it" : "read it"}. Join only if you know who runs ${esc(host)}.</p>
     <ul>
       <li>Joining tells ${esc(host)} your Parachute Cloud address, <strong>${esc(user.email)}</strong>, and nothing else about your account.</li>
       <li>An AI you connected to <em>all</em> your vaults will be able to use this one too, as <code>${esc(doorVaultRef({ vault: row.vault, door: row.door }))}</code>. What is in it was written by other people: treat it as you would a shared document.</li>
       <li>You can leave at any time, and they can end it.</li>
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
       <p>It stays on ${esc(new URL(m.door).host)}. An AI connected to all your vaults at <code>${esc(frontDoorOrigin(deps))}/account/mcp</code> now lists it as <code>${esc(doorVaultRef(m))}</code> and can ${m.can === "write" ? "read and write" : "read"} it as you.</p>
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
