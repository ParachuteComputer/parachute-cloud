/**
 * The page an invite link opens on a single-owner door (T-476; `<door>/account/invite#<code>`, door-guests.ts). Such a door
 * serves no Parachute web app, so this is all a person sees there: who invited them, to what, and the ways in.
 * The code rides the fragment and never reaches a server log; the page reads it and asks `POST /account/invites/look`
 * (which uses nothing up). Opening the page changes nothing. Every value from the invite is set as text, never markup.
 */
import { NONCE_ATTR, htmlResponse, type OAuthDeps } from "./oauth-shared.ts";
import { esc, page } from "./ui.ts";

export function doorInvitePage(deps: OAuthDeps): Response {
  const doors = deps.trustedIssuers ?? [];
  // One button per trusted door: its own join page, told this door's address and the invite's id (never its code).
  const withCloud = doors.length
    ? `<p><strong>With your Parachute Cloud account.</strong> Sign in there with the address this invite is for, and join. An AI you have connected to all your notebooks can then use this one too, as far as the invite allows.</p>
       <p>${doors.map((d) => `<a class="primary" style="display:block;text-align:center;padding:.7rem 1rem;text-decoration:none" data-join="${esc(d)}" href="${esc(d)}">Join with Parachute Cloud</a> <span class="muted">${esc(new URL(d).host)}</span>`).join("<br>")}</p>`
    : "";
  const inner = `
<main class="card">
  <h1 id="t">An invite</h1>
  <p id="who" class="muted">Reading the invite…</p>
  <div id="ways" hidden>
    ${withCloud}
    <p><strong>With your own Parachute key.</strong> Accepting is signed with your key, together with the 6-digit code you were given with this link. The Parachute app has no screen for this yet; the person who invited you can tell you how.</p>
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
      var links = document.querySelectorAll("a[data-join]");
      for (var k = 0; k < links.length; k++) {
        links[k].href = links[k].getAttribute("data-join") + "/account/door-join?door=" + encodeURIComponent(${JSON.stringify(deps.issuer)}) + "&invite=" + encodeURIComponent(i.id);
        links[k].rel = "noreferrer";
      }
      ways.hidden = false;
    })
    .catch(gone);
})();
</script>`;
  return htmlResponse(page("An invite", inner), 200, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
}
