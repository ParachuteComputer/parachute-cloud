# Identity Worker — the OAuth issuer for cloud vaults

`@openparachute/identity-worker` — a Cloudflare Worker + D1 that reproduces the
hub's OAuth **issuer contract** exactly, so Claude.ai / Claude Code / ChatGPT
connectors and surface-client work against cloud vaults **with zero client
changes**. This is Phase 3 of the [vault-cloud-serverless
design](../../../parachute.computer/design/2026-07-02-vault-cloud-serverless-design.md)
(§3.2). The ground truth is the hub (`parachute-hub/src/oauth-handlers.ts`,
`signing-keys.ts`, `jwt-sign.ts`); every behavior here is ported from it and
pinned by the conformance corpus.

## Endpoints

| Route | What |
|---|---|
| `GET /.well-known/oauth-authorization-server` | RFC 8414 AS metadata |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 PRM |
| `GET /.well-known/jwks.json` | RS256 public keys (`kid = base64url(SHA-256(pubkey PEM))`) |
| `GET /.well-known/parachute-revocation.json` | `{generated_at, jtis}`, `Cache-Control: max-age=60` |
| `GET/POST /oauth/authorize` | PKCE-S256 auth-code flow + login/consent. The sign-in and Allow posts are same-origin only, and Allow checks the app, `response_type` and PKCE again |
| `POST /oauth/token` | `authorization_code` + `refresh_token` (rotation + grace + family revoke). A code takes one try: a wrong `code_verifier` spends it, and a spent code sent again with its verifier within its 60 seconds revokes the tokens it gave (a second exchange that lands while the first is still being answered is refused and revokes nothing) |
| `POST /oauth/register` | RFC 7591 DCR (`none` + `client_secret_post`). A return to a Parachute page gets no client of its own: Cloud's own `/oauth/callback` (public) is answered with the reserved `parachute-web`, the only client that skips consent (T-576); any other path on those origins, a mix, or a secret is refused; a client registered that way before is refused `invalid_client` at `/oauth/token` so the app registers again. At most 16 KB, 20 `redirect_uris` of 2,048 characters (https; http on `localhost`, `127.0.0.1` or `[::1]` only; a reverse-domain scheme; no fragment) and a 2,048-character `scope`; an unsupported `token_endpoint_auth_method` is a 400, and `grant_types`/`response_types`, when sent, must include the code flow. 60 stored in ten minutes per sender, then 429 (also while the limiter is down; Parachute's own app isn't counted) |
| `POST /oauth/revoke` | RFC 7009 (always 200); a live token's `vault:<name>:<verb>` scopes no other live token of that user + client holds leave the grant, so the next ask shows consent |

Token response: `{access_token, token_type:"Bearer", expires_in:900,
refresh_token, scope, services}`. The `services` catalog maps `vault` /
`vault:<name>` → `https://<name>.<VAULT_BASE_DOMAIN>` (cloud subdomain
addressing). Access tokens: 15-min RS256 JWTs, claims `{scope, client_id,
vault_scope, sub, iss, iat, exp, aud, jti}`, plus `person: sub` when the subject is a user (T-668: whom a vault
writes a notification for); `aud = vault.<name>` for a named
vault scope. Refresh tokens: 30-day, rotated on use, one-generation 30s grace
window (`REFRESH_GRACE_MS`), family revocation on replay.

### Refresh refusal for deleted accounts (T-751 Step 3)

When Parachute's own app (the reserved `parachute-web` client) calls `POST /oauth/token` with
`grant_type=refresh_token` for an account that carries the deletion tombstone (`users.deleted_at` set), the endpoint
answers HTTP `400` in RFC 6749's two-field shape:

```json
{ "error": "account_deleted", "error_description": "account has been deleted" }
```

The check runs before the revoked-token check (a delete revokes every token at once, which would otherwise mask it as
`invalid_grant`). Every other client, a suspended account, an expired or revoked grant on a live account, and every
`authorization_code` redemption keep `400 invalid_grant`. `account_deleted` is an extension code (RFC 6749 §8.5).

It means "closed", not "erased": the account may still be inside its 24-hour undo window, so the App should sign out
and point to the undo email rather than treat it as gone. Once the sweep has purged the account its tokens are gone
too, and a refresh answers `invalid_grant` (`refresh_token not found`); an immediate erase purges at once, so the App
sees that answer.

An immediate erase (Erase immediately on `/console`) stamps `users.delete_waived_at` and runs the sweep inline. Another
sweep pass leaves that row alone for `WAIVED_INLINE_GRACE_MS` (10 minutes), then retries it hourly. If the purge
finishes but the leftover check still finds a record, the person sees "a few records remain", is mailed no receipt,
and the operator is paged to clear them and send the receipt by hand.

## Deleting a vault: 24 hours to undo (T-700 F3)

A vault delete erases nothing for 24 hours, on every plan. The vault is refused at once (410 `vault_deleted`, with
`undo_until` for the owner), its name stays taken and its slot is freed; notes, files, restore points and connected
apps all come back on undo. The hourly tick then destroys it; the nightly usage rollup repairs a DO whose `deleted`
flag disagrees with D1. Code: `src/vault-delete.ts`; columns: migration
`0040_vault_soft_delete.sql`.

| Route | What |
|---|---|
| `DELETE /account/vaults/<name>` `{confirm: "<name>"}` | 202 `{deleted, name, deleted_at, undo_until, undo_token, undo_url, notice_sent}`; the owner is mailed the undo link. 409 `already_deleted` (with `undo_until`) inside the window |
| `POST /account/vaults/<name>/undo-delete` | the owner's undo (account token, admin). 410 `undo_window_expired` once the window closed or the purge claimed it; 409 `account_closed` while the owner's account is being deleted |
| `GET`/`POST /account/undo-vault-delete?token=` | the mailed link: GET never changes anything (a page, or `{restorable, name, undo_until}` for JSON); POST undoes |
| `POST /console/vaults/undo-delete` | the console's Undo button beside a deleted vault |
| `POST /console/vaults/delete` `{vault, confirm: "<name>"}` | the account page's Delete this vault (T-751): the same request as `DELETE /account/vaults/<name>` |
| `GET /account/vaults` | live vaults in `vaults`; deleted ones in `deleted_vaults` `[{name, deleted_at, undo_until, erasing?}]` (present only when there is one; `erasing: true` once the window has passed or the purge has claimed it) |

## The account portal at /console (T-751 Step 1)

`GET /console` is the Cloud Account Portal: an overview (who is signed in, the plan, the name they go by, "Open
Parachute"), the vaults (size, count against the limit, export, delete with 24 hours to undo, Undo), connected apps
and API keys, sign out everywhere, and a danger zone (Delete my account: 24-hour undo window by default, or Erase
immediately with typed email, a sign-in within `RECENT_SIGN_IN_SECONDS` / 10 minutes, and a second confirmation page —
T-751 Step 3, migration `0042_account_delete_waived.sql`). Zero vaults still shows the
first-run hero. Every door is session + CSRF + same-origin and calls the function the `/account` API calls
(`src/console-portal.ts`, `src/console-leave.ts`); the page is `renderConsole` in `src/ui.ts`.

| Route | What |
|---|---|
| `POST /console/display-name` `{display_name}` | the name the person goes by (`PUT /account/display-name`'s rules; empty clears it) |
| `POST /console/vaults/delete` `{vault, confirm}` | opens the vault's 24-hour window (above) |
| `POST /console/keys` `{name, vault, can: read\|write}` | a one-vault API key (`POST /account/keys`'s mint); the key is shown once, on a `no-store` page |
| `POST /console/keys/revoke` `{name}` | ends that key (`DELETE /account/keys/<name>`); the button says End key |
| `POST /console/sign-out-everywhere` | deletes every session of the account and revokes the token rows of Parachute's own clients (the app on the web and on a phone); account tokens have no row and run out (10 min, and a vault token minted from one 15 more: the page says "within half an hour"), except at the push routes, which refuse any token issued at or before the sign-out (`users.signed_out_at`, migration `0043`); every push device of the account is removed; connected apps, API keys and a linked Nostr key keep their own access |

`PUT /account/display-name` (bearer, the person's own account token) answers any origin without credentials and has
its own preflight, so the app can set the name from `app.parachute.computer`.

The pages share one sheet (`STYLE` in `src/ui.ts`): the warm palette's named tokens (`--sky`/`--paper`/`--sand` wash,
`--card`, `--ink`, `--sky-ink`, `--coral`, `--canopy`) in light, dark (`prefers-color-scheme`) and a slow screen
(`update: slow` or `monochrome`: black on white, no wash, no motion). The older names (`--bg`, `--accent`,
`--primary`, …) are aliases.

## Notifications to devices (T-668 3.1)

A `parachute/notification` record written in a vault is pushed to the devices of the person it is `for`. The vault
DO queues a words-free entry in its own KV inside the record's write (`workers/vault/src/push-outbox.ts`), and hands
it to this worker's `Push` entrypoint over the vault's `PUSH` service binding (`src/push-entrypoint.ts`). Push
checks the person, their reach of the vault and their mutes at send time, then seals each push at 1,638 bytes with
`@openparachute/push` (vendored in `packages/push`) and posts it with VAPID. Titles and bodies are never logged.
Tables: migration `0041_push_devices.sql`. Only Parachute's own app may call the push routes, and never with a token issued at or before the account's last sign out everywhere (`users.signed_out_at`, `0043_users_signed_out_at.sql`). Claiming an unverified account drops its push devices and mutes.

| Route | What |
|---|---|
| `GET /account/push/key` | `{key_id, vapid, account_id, relay, play}`; 404 when this Cloud has no `PUSH_VAPID_KEYS` (the app reads it as "no push here") |
| `GET`/`POST /account/push/devices` | list; register `{endpoint, keys:{p256dh,auth}, key_id, platform, label, visible_only?, detail?}` (201 new, 200 renewed; 409 `endpoint_in_use`; 429 `push_device_limit` past 16) |
| `DELETE /account/push/devices/<id>` | remove (sign-out) |
| `POST /account/push/devices/<id>/test` | `{status: sent\|refused\|unreachable}`; six an hour per person |
| `GET`/`PUT`/`DELETE /account/push/mutes` | `{vault, source?}`: a whole vault (`source` `""`) or one sender: the label the app's inbox gives it (a key's name, as a box's hub), or `key:<name>` |

Only Parachute's own app may call these: the session-minted account token (`parachute-account`, admin), the native
app's `account:<id>:push` under `parachute-app` (not mintable yet: T-668 3.3), or the app's own vault token
(`parachute-web`, the ordinary read or write sign-in the app sends, App #404) for a vault the caller owns or is a
member of now. An endpoint must be public https on 443, never private or
Parachute's own; a browser's must be on its push service, an iPhone's or Mac's on the relay. Checked at registration
and before every send.

Secret: `PUSH_VAPID_KEYS` (JSON `[{key_id, public_key, private_key}]`, newest first, at most two; unset = no push).
Vars: `PUSH_CONTACT` (VAPID subject, default `https://parachute.computer`), `PUSH_RELAY_ORIGIN` (default
`https://push.parachute.computer`). The two workers bind each other (`VAULT_SERVICE`, `PUSH`): on a fresh account,
deploy one of them once without its binding, since Cloudflare refuses a binding to a worker that doesn't exist yet.
Where both exist, either order is inferred to deploy (not documented for a not-yet-exported entrypoint); the safe
first release is identity first.

## Handing a vault to another account (T-446)

The owner of a vault hands it to another account; the vault stays where it is (same name, `vault_id`, notes,
history, attachments, snapshots, write stamps). Only the owner changes. All four routes take the owner's own
account token (`POST /account/token`; an OAuth app's account grant or an app key is refused). Code:
`src/vault-handover.ts`; table: migration `0031_vault_handovers.sql` (new, additive).

| Route | What |
|---|---|
| `POST /account/vaults/<name>/handover` `{to}` | the owner offers the vault to the account with address `to`. One open offer per vault (409 `offer_exists`); it expires in 7 days. An address with no account gets the same 201. Takes a token minted from a sign-in at most 10 minutes old (403 `step_up_required`: sign in again) |
| `DELETE /account/vaults/<name>/handover` | the owner withdraws the open offer |
| `GET /account/handovers` | `{outgoing, incoming}`: open offers this account made, and open offers to its proven address |
| `POST /account/handovers/<id>/accept` | the receiving account accepts: one D1 batch changes the owner. A replay answers `already: true` |

Refusals teach: `vault_limit_reached` (the receiver's plan has no room; the offer stays open), `offer_expired`,
`offer_withdrawn`, `unverified_account`, `offer_unavailable` (the vault or the offering account is gone or closed),
`plan_frozen` (an ended plan can't offer), `vault_busy` (an import or restore is running), `step_up_required` (the
offer's sign-in is older than 10 minutes; `max_age` says how old it may be).

**A recent sign-in** (T-576): the account token carries `auth_time`, the session's own sign-in time (a password, an
emailed code or link), or the mint itself when a key signed it (NIP-98). Linking a sign-in key
(`POST /account/pubkeys`), offering a vault and a single-owner door's session link (`POST /account/session-link`)
take one at most 10 minutes old (`account-api.ts` `requireRecentSignIn`), and so does setting a password at
`/console/security` (each of those can make a fresh sign-in); everything else takes any live token. Removing a key
and withdrawing an offer are not gated. Minting an app key (`POST /account/keys`) is not gated either: a key reaches
only the vaults it names, is listed and can be revoked; it remains a standing way into those vaults for a stale
session, a known gap.

What ends at the handover: the old owner's named app keys on that vault (the new owner mints their own), OAuth
tokens, standing consent and auth codes that name it, and, at the vault itself (`POST /api/internal/handover-cut`),
every token of the old owner issued before the handover. Their account, sessions and other vaults keep working.
Both accounts get an audit row (`vault_handover_*`, note `{vault_id, handover}`).

**Not on a single-owner door** (`OWNER_PUBKEY` set): it has exactly one account, so there is no one to hand a vault
to. The routes answer 403 `handover_unavailable`; to give a vault away, export it and import it at the other door.

## Layout

```
src/
  index.ts          Hono app — routes → the pure (db, req, deps) handlers
  signing-keys.ts   RSA-2048, kid derivation, JWKS
  tokens.ts         access-token signing + refresh-token registry + rotation
  auth-codes.ts     PKCE S256 auth codes (single-use)
  clients.ts        DCR client registry
  grants.ts         skip-consent-on-prior-grant
  audience.ts       inferAudience + resource/vault scope narrowing
  users.ts          login users (PBKDF2 — see DIVERGENCES)
  sessions.ts       login cookie
  csrf.ts           double-submit CSRF for the human forms
  ui.ts             login + consent HTML
  oauth-*.ts        authorize / token / register / revoke / metadata handlers
  crypto.ts         WebCrypto ports of the node:crypto primitives
migrations/         D1 schema (mirrors the hub's tables)
test/               the conformance corpus (vitest-pool-workers, real D1)
scripts/            DEV-ONLY dev-user seed generator
```

## Develop + test

```sh
bun install            # from the parachute-cloud workspace root
bun run typecheck
bun run test           # the conformance corpus in workerd (real D1 + jose + WebCrypto)
```

## Dev login user (local only)

The browser login/consent flow needs a user. `.dev-secrets` (gitignored) holds
the credential; `bun run seed:dev` hashes it (PBKDF2, matching `src/users.ts`)
and applies it to the local D1:

```sh
bun run seed:dev       # generates scripts/seed-dev-user.sql + wrangler d1 execute --local
```

Default dev email: `dev@parachute.computer` (password in `.dev-secrets`).
**DEV-ONLY — rotate/remove before any deploy.**

## Deliberate divergences from the hub

None on the wire contract (that's the point). Two off-wire simplifications,
both documented in-code:

1. **Password hashing** (`users.ts`): PBKDF2-SHA256 via WebCrypto, not the hub's
   argon2 (no argon2 on Workers). The password store never crosses the wire; the
   login surface is a forked runtime per design §5.
2. **No per-user vault-assignment matrix**: `vault_scope` is always `[]` (the
   hub's "unrestricted" sentinel). Cloud isolation is structural (one Durable
   Object per vault), not claim-narrowed within one issuer. The claim is still
   emitted for wire-shape parity; `aud` + `scope` are the real gates.

Also omitted (not needed here, no wire impact): the hub's operator-bearer /
first-client-wizard DCR auto-approve paths (the single-consent authorize flow
covers approval); the multi-vault services-catalog fan-out (a cloud token is
always narrowed to one vault).

## Status

Live: production is the top-level `wrangler.toml` config (`cloud.`, `app.` and `my.parachute.computer`), staging is
`[env.staging]` on its own account. Deploys: `scripts/deploy-staging.sh`, and production through
`scripts/release/prod-job.sh` (see the repository's `CLAUDE.md`).
