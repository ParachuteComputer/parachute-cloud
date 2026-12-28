# deploy/personal: your own Parachute on your own Cloudflare (door/0.9)

A single-owner Parachute: cloud's two workers under your own names on your own Cloudflare account, on the 0.9
engine (records, types) with 0.9.1's owner keys (Nostr sign-in, named app keys). It generalises the Arcade edge
pilot (`arcade-parachute-*`, T-335).

- **One owner**, signed in with a Nostr key (NIP-98 on `POST /account/token`). `OWNER_PUBKEY` is the owner;
  `ADMIN_PUBKEYS` are more keys that sign in **as the owner's account** while they are listed (an agent's own key,
  say). An admin may sign in first: it makes the owner's account, linked to the owner's key, never its own. An admin
  can't add or remove the account's sign-in keys (so it can't keep itself on) and can't delete the account. Everything
  else is the admin's to do, as the owner's: make, restore and **delete vaults**, mint and revoke app keys, claim the
  handle. List only a key you'd trust with that; a deleted vault can be undone for 24 hours, and the nightly run
  after that erases it with its restore points. **Revoking an admin**: remove it from the
  list and deploy again; it can't sign in from then on, and its last 10-minute account token runs out. App keys it
  made stay until revoked by name (`DELETE /account/keys/<name>`; name them for the admin, e.g. `uni-*`). The owner
  is untouched.
- **Closed**: sign-up is closed by the door itself. With an owner key set, it mints no sign-in link or code and makes
  no account but yours and a guest's you invited (below). Billing is off (no Stripe), the owner starts on
  `OWNER_PLAN` (default `power`: 10 vaults, 50 GiB of attachments).
- **One address**: `https://<PREFIX>-identity.<sub>.workers.dev` (and `PUBLIC_DOMAIN`, when set) is your Parachute. Sign-in, the account, every
  vault (`/vault/<name>`, its REST and `/mcp`) and the root `/mcp` answer there. The root `/mcp` is the address to
  give an AI: one connection for every vault you let it reach (the account door; `/account/mcp` is its older alias and
  keeps working). A single vault's token sent to `/mcp` still works: the identity worker hands it, and `/vault/*`, to
  the vault worker over their service binding. The vault worker's own address still works for anything already pointed at it.
- **workers.dev** always; one public name is optional (`PUBLIC_DOMAIN`, a host on a zone of the same account). The
  identity worker takes it as a Custom Domain, so the whole door answers there too (`/mcp`, its alias `/account/mcp`,
  `/vault/<name>/…`), and it becomes the address the door gives out for vaults. The issuer stays the workers.dev
  identity (sign-in and consent happen there, as Cloud's happen at `cloud.` while people connect at `my.`), so every
  token, key and connection made before keeps working at both names. The Parachute app takes the issuer's address
  (below).
- **Backups**: every night at 04:00 UTC each vault is snapshotted into R2 (`<PREFIX>-vault`, under
  `vault-<name>/snapshots/`) with 14 daily, 8 weekly and 12 monthly kept. Attachments live in the same bucket.
  Restore is one call (below), always into a new vault.

## A profile

A profile is a small env file kept **outside** this public repo (it names an account and keys):

```bash
ACCOUNT_ID=<32 hex>          # the Cloudflare account; the deploy refuses to run on any other (or on Parachute's)
PREFIX=aaron-parachute       # workers <PREFIX>-vault and <PREFIX>-identity, D1 <PREFIX>-identity, R2 <PREFIX>-vault
WORKERS_SUBDOMAIN=           # <sub>.workers.dev; blank: asked of the account during the deploy (needs an API token)
OWNER_PUBKEY=npub1...        # or 64 hex; "rehearsal": a made-up key made by the deploy (staging only)
ADMIN_PUBKEYS=npub1...       # comma- or space-separated (quote if it has spaces, e.g. "npub1..., npub1..."); "rehearsal" as above
OWNER_PLAN=power             # entry | standard | plus | power
# VOICE=off                  # off (default, Free plan) | http | workers-ai (Workers Paid plan)
# TRANSCRIPTION_URL=https://whisper.example.com   (required when VOICE=http; a base URL, as on a box: a trailing /v1 is dropped and /v1/audio/transcriptions added; no query)
# TRANSCRIPTION_MODEL=whisper-1                   (optional when VOICE=http; a model that answers verbose_json, e.g. whisper-1 or whisper-large-v3)
# TRANSCRIPTION_HTTP_EXTENSIONS=false             (optional when VOICE=http; false keeps Parachute's diarize/context fields off strict OpenAI/Groq APIs; default true)
# PUBLIC_DOMAIN=parachute.example.com   (optional: one public name, on the identity worker)
# TRUSTED_ISSUERS=https://cloud.parachute.computer   (optional: let people sign in with Parachute Cloud; below)
```

Beside it, `private/` (0700) holds what is never printed: the ops token the deploy makes, and a rehearsal's keys.

## Deploy

You need [Bun](https://bun.sh) 1.4+, git, and a Cloudflare account with a workers.dev subdomain (dashboard: Workers →
your subdomain). From a clean checkout of `door/0.9`:

```bash
bun install                                                    # "Failed to install 2 packages" is expected: deploy.sh fetches them
mkdir -p <profile dir>/private && bun deploy/personal/nip98.ts keygen <profile dir>/private/owner.key   # a key if you have none: prints OWNER_PUBKEY
bunx wrangler login                                            # or export CLOUDFLARE_API_TOKEN=… (below)
bash deploy/personal/deploy.sh <profile.env> --dry-run          # validate, render to temp dir, print plan (no network)
bash deploy/personal/deploy.sh <profile.env> <evidence dir>    # about a minute; prints both addresses
bun deploy/personal/smoke.ts <evidence>/deployed.env <private dir> <evidence>/SUMMARY.txt   # optional, keyless
```

With `wrangler login`, put `WORKERS_SUBDOMAIN` in the profile: the lookup needs an API token.
An API token instead of `wrangler login` needs, on that account: Workers Scripts Edit, D1 Edit and Workers R2 Storage
Edit (set `WORKERS_SUBDOMAIN` in the profile if the token can't read it). A public name
(`PUBLIC_DOMAIN`) also needs that zone's Workers Routes Edit and DNS Edit. The smoke needs the profile's own keys in
`private/` (`owner.key`, `admin.key`), so it runs as is only on a rehearsal profile.

**In a sealed job** (Uni's way): the job needs three templates on the profile's account: `d1-write`, `r2-admin`,
`workers-scripts-write`, and every wrangler call gets its own short-lived child key through `./wr`
(`sealed job --payload <job.json> -- bash deploy/personal/deploy.sh …`). With `PUBLIC_DOMAIN` the job is one template
instead, `worker-app` with the name's zone (the job's `zone_id`): it holds the three above plus DNS and Workers routes on that zone, and
every wrangler call takes a `worker-app` child. Run without a terminal, wrangler replaces a DNS record already on the
name, so back that record up first if the name was in use. Taking the name off again is not a redeploy (wrangler
leaves a Custom Domain in place): delete it through the API (`DELETE /accounts/<id>/workers/domains/<domain id>`), then
redeploy without `PUBLIC_DOMAIN`.

The deploy is idempotent: run it again to upgrade in place (pull `door/0.9` first; the two engine checkouts the first
deploy fetched beside the clone move to the new version's pins by themselves, unless one is a full clone, on a branch, or
changed). It refuses a non-0.9 engine pin, a dirty checkout, a
Parachute Cloud account and any `parachute-*` or `arcade-parachute*` prefix.

**An upgrade that moves the vaults' schema forward is one way.** Some engine versions migrate each vault's database
the first time it opens on the new worker (T-700 C-2: schema 32 to 35). An older vault worker can't read a migrated
vault, so deploying the old version again does not undo the upgrade. Before it changes anything, the deploy
(`schema-guard.sh`) signs in, reads the schema the deployed vault worker reports (`schema_version` on
`/vault/<name>/api/vault`; a worker that reports none is older) and, when this engine's is newer:

- refuses unless you add `--confirm-schema-upgrade`;
- with it, exports every vault first into `private/pre-upgrade-exports/<UTC time>/<vault>.tar`, and refuses if any
  export fails;
- refuses if those exports are format 1 (a worker from before door/0.9 at 5a69034, which writes a list inside a list
  as comma-joined text, so a restore from it can lose data). Deploy 5a69034 first (same schema, nothing one way), then
  upgrade; or add `--allow-format-1-export` to take the format 1 exports as your backup.

```bash
bash deploy/personal/deploy.sh <profile.env> <evidence dir> --confirm-schema-upgrade
```

To sign in it uses the file in `UPGRADE_KEY_FILE` (the owner's or an admin's secret key), else `private/admin.key`,
else `private/owner.key`. Upgrading a door that is already deployed needs one of them; a first deploy asks nothing.

## Sign in, and point an app at it

```bash
bun deploy/personal/nip98.ts token https://<PREFIX>-identity.<sub>.workers.dev <your secret key file> acct.curl
# then, with that 10-minute account pass (a curl config holding it):
curl -K acct.curl https://<identity>/account/vaults -d '{"name":"podcast"}'
curl -K acct.curl https://<identity>/account/keys -d '{"name":"podcast-studio","vault":"podcast","can":"write"}'
```

The app keeps that key (a year, one vault, read or write, never admin) and calls
`https://<PREFIX>-identity.<sub>.workers.dev/vault/podcast/api/records` or `/mcp`. Its writes are named
(`createdVia: key:podcast-studio`). `DELETE /account/keys/podcast-studio` stops it on its next request.
One key can also cover several vaults, each at its own level (0.9.1): send `"vaults": {"podcast": "write", "notes":
"read"}` instead of `vault` and `can`. That key opens the account door (`https://<identity>/mcp`, or its alias
`/account/mcp`), not a vault directly.

An app that writes for other people (a client portal) can be let say whom each write is for: mint its key with
`"on_behalf_of": true` (its name is then lowercase letters, digits, `.` and `-`, e.g. `fernhill-portal`). Its writes
may send `Parachute-On-Behalf-Of: client-42` (on MCP, the write tool's `on_behalf_of`) and are stamped
`createdBy: fernhill-portal:client-42`. A key without it that sends one is refused (403 `on_behalf_not_allowed`).

## Sign in from the Parachute app

On a phone or the desktop app, with your key in the app (on its first screen, **Advanced: paste a secret key**: an nsec
or the 64 hex `keygen` wrote): type your Parachute's address (the identity one), choose **Mine**, **Sign in with your
key**. The app signs one request with the key
(`POST /account/token`), opens a one-time sign-in link, and you allow it on the consent page. This needs an app build that includes ParachuteComputer/parachute#136 (merged 2026-11-21); an older one says "This hub doesn't take a key to sign in".
With a public name, the app still takes the identity's workers.dev address: it accepts only a hub that names itself
as the issuer, and the issuer stays workers.dev.

In a browser tab (the web build) there is no key, and this door sends no mail, so its sign-in page's email link goes
nowhere. Open a browser session first with the session link below, then sign in from the web build.

## Connect an app that signs in through a browser (a Claude connector)

An app that uses OAuth sends you to this door's sign-in page, and a key has no browser session. So open one
first, with your account pass (0.9.1, `POST /account/session-link`):

```bash
bun deploy/personal/nip98.ts token https://<identity> <your secret key file> acct.curl
# Simplest: sign the browser in, then add the connector
curl -K acct.curl https://<identity>/account/session-link -d '{}'
#   → {"url":"https://<identity>/auth/verify?token=…","expires_at":"…","next":"/console"}
# Or carry the app's pending request: copy the /oauth/authorize?... address from the tab the app opened
curl -K acct.curl https://<identity>/account/session-link \
  -d '{"next":"/oauth/authorize?response_type=code&client_id=…&state=…"}'
```

Open `url` in your browser within 5 minutes. It works once. Then add the connector (or retry it): its sign-in
page goes straight to the consent screen.

- The link is a full browser session (90 days, like any sign-in). Treat it like a password.
- Only your own account pass mints one. An app key, an app's OAuth token and an `ADMIN_PUBKEYS` sign-in are refused.
- `OWNER_PUBKEY` must stay set: it is what opens this route. On Parachute Cloud the route does not exist.
- Keep `APP_ORIGIN` unset or equal to the issuer: the link is built on the issuer, and consent on another origin
  would not see the cookie.

## More vaults

`OWNER_PLAN` sets the owner's vault count (`power`: 10). You are the operator here, so you can raise it (or lower it;
existing vaults are never touched) with the same lever Parachute Cloud's operators use: one D1 update, with your
wrangler sign-in (or in a sealed job with `d1-write`), from the checkout you deployed from, after your first sign-in:

```bash
bash deploy/personal/vault-limit.sh <profile.env> 25      # or `plan` to go back to OWNER_PLAN's count
```

## Voice

Set `VOICE` in your profile to choose whether the vault worker transcribes voice memos (`render.sh` rejects any other value):

| `VOICE` | Cloudflare plan | What `render.sh` binds | Behavior |
|---|---|---|---|
| `off` *(default)* | Free | `TRANSCRIPTION_ENGINE = "off"`; neither `[ai]` nor `[limits]` | Vault reports transcription off; `transcribe: true` uploads are marked unavailable at once. |
| `http` | Free | `TRANSCRIPTION_ENGINE = "http"` and `TRANSCRIPTION_URL` (plus optional `TRANSCRIPTION_MODEL`, `TRANSCRIPTION_HTTP_EXTENSIONS`); neither `[ai]` nor `[limits]` | Streams raw audio via `multipart/form-data` (`verbose_json`, no base64 step) to your OpenAI-compatible `/v1/audio/transcriptions` endpoint. Set optional bearer auth as a Worker secret (`wrangler secret put TRANSCRIPTION_TOKEN -c workers/vault/wrangler.personal.gen.toml` — never put tokens in `wrangler.toml` or the profile). Vault reports transcription enabled (`provider: "http"`, unmetered) when `TRANSCRIPTION_URL` is valid. Each recording waits up to 10 minutes for your endpoint to answer; recordings over 25 MB are refused. Use an `https://` URL when you set a token. |
| `workers-ai` | Workers Paid *(until H5 is measured)* | `TRANSCRIPTION_ENGINE = "workers-ai"`, `[ai]` (`binding = "AI"`), and `[limits] cpu_ms = 300000` | Runs Whisper (`@cf/openai/whisper-large-v3-turbo`) on Cloudflare Workers AI; vault reports transcription enabled when the plan permits it. |

## Keys for an AI, sharing and Changes (T-476)

Since the T-476 door/0.9 stack (parachute-cloud #437 to #441), this door does these as a Spark hub does (a typed
key reads the public page as a stranger, which is stricter than a hub):
- **A key for an AI that reaches only some types**: `POST /account/keys {name, vault, can, types: ["recipe"], kind:
  "agent"}`, or the app's Vault > Sharing. The vault keeps the grant and checks every request; the key sees and
  changes only those types, at REST, MCP, the live socket and files, and nothing that acts on the whole vault.
- **One list of who reaches a vault**, and End: `GET /account/vaults/<vault>/statements` (every key and connected app),
  `DELETE …/statements/<id>` (refused on its next request, or within a minute if the vault couldn't be told at once).
- **Add a pack** with write access: the owner's write key may make and evolve types without losing anything: add
  fields, set parents, rename, merge, migrate values, delete a type no record carries (`/api/types/*`, MCP
  `manage-types`). A change that could lose or bind records, or change what a key or the published tag reaches, needs
  admin; `/api/tags/*` stays admin. Admin's own change that reaches a key or the published tag is refused 409
  `tag_in_use`, naming what it touches, until it is repeated with `force` (as on a box).
- **Changes lists deletes**: write access reads `GET /api/history/deleted` and puts a record back.
- **A public page for published records**: `https://<identity>/vault/<vault>/view/<id or path>`, published records only,
  for anyone with the link.

**Before rolling back** to any commit before this stack (#437; for example door/0.9 at 0d0bf9e, 612f2b0 or 4f7bedf),
end every typed key first: those vault workers don't know a typed key's grant and would serve it as a whole-vault
key. Run it before the rollback, while this door is still live (an older identity worker doesn't list `types`), and
make no typed key in between:

```bash
bash deploy/personal/end-typed-keys.sh https://<identity> <your key file>     # exit 1 if anything is unclear: don't roll back
```

Rolling back to #437 or #438 needs nothing: those refuse a typed key outright.

## Share a vault with someone (T-476)

You invite an address. The person becomes a **guest** of this door: they reach that one vault, read and write or read
only, never admin. A guest can hold no vault here, mint no key, invite nobody, and the account door refuses them
everything but their own invites, what is shared with them, a token for it, and leaving. Their edits carry the name you gave them. You end it in one call.

```bash
curl -K acct.curl https://<identity>/account/vaults/podcast/invites \
  -d '{"email":"yun@example.com","name":"Yun","can":"write","from":"Ada"}'
#   → {"id":"…","sent":false,"link":"https://<identity>/account/invite#…","code":"123456","passed_to":[…]}
curl -K acct.curl https://<identity>/account/vaults/podcast/people            # who is on it, and the open invites
curl -K acct.curl -X DELETE https://<identity>/account/vaults/podcast/people/<id>      # End: their next request is refused
curl -K acct.curl -X DELETE https://<identity>/account/vaults/podcast/invites/<id>     # take an invite back
```

This door sends no mail, so the invite is yours to pass on. There are two ways the person gets in:

- **With their Parachute Cloud account** (set `TRUSTED_ISSUERS=https://cloud.parachute.computer` in the profile and
  deploy again: "Let people sign in with Parachute Cloud"). The door tells Parachute Cloud that an invite is open
  (a hash of the address, never the address; `passed_to` lists who was told). Send the person the `link`: its page
  has a **Join with Parachute Cloud** button, which takes them to Parachute Cloud to sign in with that address and
  confirm (who invites them, to what, on which Parachute, and that joining tells this door their address and an id
  for their account). From then on the vault is listed there, and an AI they connected to **all** their vaults reads
  it through that same connection, as them (a connection they narrowed to named vaults doesn't reach it). A vault
  shared with a person starts at read for their AI: they allow writing there themselves, once, on a page at
  Parachute Cloud, and can take it back. Nothing of yours
  is held at Parachute Cloud: each call asks this door for a 60-second token for that one person on that one vault,
  so End here is felt on their next call. What trusting an issuer means: it can say who an invited address is. It
  can't invite anyone, and it never reaches a vault its person wasn't invited to. Without `TRUSTED_ISSUERS` this door
  takes no other door's word. List production issuers only: a staging issuer shows its sign-in codes to whoever asks,
  so its word proves no address.
- **With the Parachute app and their own key.** Send them the `link` and, by another way, the 6-digit `code`. They
  accept by signing with their key (`POST /account/invites/accept {code, pass_code}`, NIP-98, as on a box). Five wrong
  codes close the invite. Whoever holds both the link and the code gets in, whatever address the invite names; send
  them apart. The app's screen for this on a personal door is not built yet.

**Changing `OWNER_PUBKEY`**: link the new key first (`POST /account/pubkeys`), then change the profile and deploy.
Taking an invite back here doesn't remove it from the person's list at Parachute Cloud until it runs out (7 days) or
they try it; a new invite to the same address replaces the old one there.

Parachute Cloud's side of this is on in production and on staging (`CROSS_DOOR = "on"`, since 12-01).

## What this door doesn't do yet

- **A guest opening the vault in the Parachute app.** A guest's AI reaches it through Parachute Cloud; the app's own
  screens for a vault on someone else's personal door are not built.
- **Mail.** An invite is passed on by you or reaches a Parachute Cloud account; this door mails nobody.
- **The app's link for a published record** needs an app build that reads this door's `published_view`; an older
  app says "This Parachute doesn't show published records to others yet". The page itself works.
- The refusal at the vault limit still says to write to Parachute's mail address: on your own door, use
  `vault-limit.sh`.

## Restore (one line)

```bash
curl -K acct.curl -X POST https://<identity>/account/vaults/<vault>/restore -d '{}'
```

The newest snapshot (or `{"key": "..."}` from `GET /account/vaults/<vault>/snapshots`) becomes a new vault,
`<vault>-restored-<date>`. To snapshot one vault now (before something risky):
`curl -H "Authorization: Bearer $(cat private/ops-run-token)" -X POST https://<identity>/ops/snapshot-run -d '{"vault":"<vault>"}'`.

## Links into the Parachute app

After an AI creates or changes a record, Parachute Cloud's reply carries a link into the person's Parachute app
(`<app>/v/<vault>/n/<id>`). A personal door serves no web app, so it sets no `APP_ORIGIN` on the vault worker, gives
no link, and `vault-info` says `app: null`; the AI tells you the record's path instead, and it opens in your phone or
desktop app. If you serve the Parachute app's web build somewhere that can sign in to this door, add
`APP_ORIGIN = "https://<that origin>"` under `[vars]` in `vault.toml.tmpl`.
