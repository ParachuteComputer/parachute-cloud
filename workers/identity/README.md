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
| `GET/POST /oauth/authorize` | PKCE-S256 auth-code flow + login/consent |
| `POST /oauth/token` | `authorization_code` + `refresh_token` (rotation + grace + family revoke) |
| `POST /oauth/register` | RFC 7591 DCR (`none` + `client_secret_post`). A return to a Parachute page gets no client of its own: Cloud's own `/oauth/callback` (public) is answered with the reserved `parachute-web`, the only client that skips consent (T-576); any other path on those origins, a mix, or a secret is refused; a client registered that way before is refused `invalid_client` at `/oauth/token` so the app registers again |
| `POST /oauth/revoke` | RFC 7009 (always 200); a live token's `vault:<name>:<verb>` scopes no other live token of that user + client holds leave the grant, so the next ask shows consent |

Token response: `{access_token, token_type:"Bearer", expires_in:900,
refresh_token, scope, services}`. The `services` catalog maps `vault` /
`vault:<name>` → `https://<name>.<VAULT_BASE_DOMAIN>` (cloud subdomain
addressing). Access tokens: 15-min RS256 JWTs, claims `{scope, client_id,
vault_scope, sub, iss, iat, exp, aud, jti}`; `aud = vault.<name>` for a named
vault scope. Refresh tokens: 30-day, rotated on use, one-generation 30s grace
window (`REFRESH_GRACE_MS`), family revocation on replay.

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
| `GET /account/vaults` | live vaults in `vaults`; deleted ones in `deleted_vaults` `[{name, deleted_at, undo_until, erasing?}]` (present only when there is one; `erasing: true` once the window has passed or the purge has claimed it) |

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
