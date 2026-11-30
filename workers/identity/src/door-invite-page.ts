/**
 * The page an invite link opens on a single-owner door (T-476; `<door>/account/invite#<code>`, door-guests.ts). Such a door
 * serves no Parachute web app, so this is all a person sees there: who invited them, to what, and the two ways in.
 * The code rides the fragment and never reaches a server log; the page reads it and asks `POST /account/invites/look`
 * (which uses nothing up). Opening the page changes nothing. Every value from the invite is set as text, never markup.
 */
import { NONCE_ATTR, htmlResponse, type OAuthDeps } from "./oauth-shared.ts";
import { esc, page } from "./ui.ts";

export function doorInvitePage(deps: OAuthDeps): Response {
  const doors = deps.trustedIssuers ?? [];
  const withCloud = doors.length
    ? `<li><strong>With your Parachute Cloud account.</strong> Sign in to Parachute with the address this invite was sent to. The invite is waiting there, under Shared with you. Accept it, and your Parachute and your AI can use this notebook.<br><span class="muted">${doors.map((d) => esc(new URL(d).host)).join(", ")}</span></li>`
    : "";
  const inner = `
<main class="card">
  <h1 id="t">An invite</h1>
  <p id="who" class="muted">Reading the invite…</p>
  <div id="ways" hidden>
    <p>Two ways in:</p>
    <ol>
      ${withCloud}
      <li><strong>With the Parachute app and your own key.</strong> In the app: Settings, Accept an invite, paste this page's link, then type the 6-digit code you were given with it.</li>
    </ol>
    <p class="muted">Opening this page lets nobody in. This Parachute sends no mail and never asks for a password.</p>
  </div>
</main>
<script ${NONCE_ATTR}>
(function () {
  var who = document.getElementById("who"), t = document.getElementById("t"), ways = document.getElementById("ways");
  var code = location.hash.slice(1);
  function gone() { t.textContent = "This invite isn't open"; who.textContent = "It was used, taken back, or has run out. Ask for a new one."; }
  if (!code) return gone();
  fetch("/account/invites/look", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code }) })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (i) {
      if (!i) return gone();
      t.textContent = (i.from || "Someone") + " invites you to " + i.vault;
      who.textContent = "For " + i.email + ", as " + i.name + ". You can " + (i.can === "read" ? "read it" : "read and change it") + ". Open until " + new Date(i.expires_at).toLocaleDateString() + ".";
      ways.hidden = false;
    })
    .catch(gone);
})();
</script>`;
  return htmlResponse(page("An invite", inner), 200, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
}
