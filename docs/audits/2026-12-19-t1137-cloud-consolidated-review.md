# T-1137: consolidated review of the four Cloud 0.9.2 interop branches

- **Branch:** `mts/t-1137-04bl7sfp`, from `door/0.9` at `7db7c46` (rc.316). Prepared without
  a push; the PR (rc.321) followed on 12-27, against `door/0.9`.
- **Merged:** WS-1 `m3a91mo6` (billing off, personal `/account/mcp`, hourly upkeep), Q1 `aec2e7sz` (descriptor `door` and
  `bound_origins`), WS-2 `3vj4uhpv` (`deploy/personal` hardening, dry run), `q26xvjf1` (split-origin audit and probes).
- **Reviewed by:** Claude Opus 5.5 (consolidation), with a Fable 5.2 advisor on the auth and origin boundary (read-only).
- **Split-origin shape:** a personal door with `PUBLIC_DOMAIN` keeps `ISSUER` on `<prefix>-identity.<sub>.workers.dev`
  and answers on the public name too (Custom Domain on the identity worker, `BOUND_ORIGINS` and `VAULT_PUBLIC_ORIGIN`).

> **12-27, brought onto `door/0.9` at `6c678eb` (rc.319):** a clean merge, no conflicts. Read against the pinned App
> (0.9.1), Q1's `door: "personal"` breaks released apps: they take any `door` but `"cloud"` for a box. They would
> register as "Parachute", which this door refuses; every device would share that name, so signing in on a second would
> sign out the first; and New vault would end in "Make it on your
> Parachute's own page", and Sharing would call key-signed account tools this door doesn't have. So a
> personal door keeps saying `door: "cloud"`, as it does today. `bound_origins`, `billing_mode: "off"` and the missing
> `signup_path` stay: 0.9.1 reads none of them. Saying `"personal"` waits for an App release that knows the word.

## Found and fixed

| # | Where | What was wrong | Fix | Test (goes red when the fix is reverted) |
|---|---|---|---|---|
| 1 | `account-descriptor.ts` | WS-1 and Q1 both rewrote it (merge conflict). | Took Q1's body and WS-1's billing fold. | `personal-split-origin.test.ts` descriptor tests |
| 2 | `account-descriptor.ts` | `bound_origins` was not limited to personal doors: hosted Cloud's descriptor would gain `bound_origins: [cloud., app., my.]` from production's `BOUND_ORIGINS`. | Advertised on a personal door only; Cloud's descriptor is unchanged. | "hosted Cloud … no bound_origins" |
| 3 | `oauth-shared.ts` `parseBoundOrigins` | An entry with a path, query or fragment was silently coerced to its origin, and `http:` was accepted, so the same-origin gate could accept an `http://` origin. | An entry must be an origin: https (http only for a loopback dev host), no userinfo, path, query or fragment. Anything else is skipped. Production, staging and `render.sh` values are unaffected (the committed config is pinned in `bound-origins.test.ts`). | `bound-origins.test.ts` "not an origin is skipped"; descriptor "never advertised" |
| 4 | `account-session-link.ts` | The link was always on the issuer. An app given the public name gets a link on another origin, and `door.rs`'s same-origin check refuses it. | The link opens on the origin it was asked on when that is the issuer or a bound name (from `req.url`, never a header). On a bound name, `next` must be a path: the session cookie is host-only, so an absolute issuer URL would leave it behind. Only the owner can mint a link, so only personal doors reach this. | "public name: link, cookie, consent and approval all stay on it; the code trades at the issuer"; "absolute next is refused" |
| 5 | `auth-handlers.ts` `magicLinkDead` | A used or expired link on a personal door's public name redirected to `/welcome?link=expired`, which only Cloud's app serves (404 on a personal door). | Cloud only; a personal door shows the error page on either name. | "a used link on the public name answers the error page" |
| 6 | `account-descriptor.ts` | A personal door advertised `signup_path: "/signup"`, but its gate makes no accounts. | Left out on a personal door (the contract reads absence as "no self-serve sign-up"). | descriptor test (`not.toHaveProperty("signup_path")`) |
| 7 | `oauth-shared.ts`, `account-api.ts` (×2), `ui.ts` | WS-1 folded a personal door's `open_beta` to `off` in four places. | Done once, in `billingModeOf`, which every reader already uses. | "a config rendered before BILLING_MODE=off … reads as off" |
| 8 | `plans.ts` cap messages | The owner (on `OWNER_PLAN`, e.g. power, or a `vault-limit.sh` override) at the vault cap was told to write to `hello@parachute.computer`. WS-1 fixed only the `trial` case. | With billing off: one plain sentence with the account's limit. | "at the vault limit the owner is told the limit" |
| 9 | `test-bun/personal-{runtime-parity,descriptor-q1,split-origin-auth}.test.ts` | They mocked `@openparachute/core`, `@openparachute/door-contract`, `jose` and `stripe` with `mock.module`, which is process-wide across every `bun test` file. One shimmed `schnorr.verify` to return `true` when deps were missing, and one asserted the pre-fix behaviour (`door: "cloud"`). They also broke `bun run typecheck` at the root (27 errors). | Removed. Their behaviour now runs in `workers/identity/test/personal-split-origin.test.ts` under real workerd (real D1, real NIP-98 signatures, full router, a per-origin cookie jar). Template checks moved to `personal-public-domain.test.ts`. | 17 tests; see the mutation list below |
| 10 | `deploy/personal/{deploy,render,vault-limit}.sh` | WS-2 pasted the same 15-line profile check (readable, valid shell, no unquoted `ADMIN_PUBKEYS=a, b`) into three scripts. | One helper, `deploy/personal/profile.sh` `load_profile`. | WS-2's "refuses unquoted whitespace" goes red when the helper's check is removed |

**Second round** (a fresh Claude `/code-review` of `7db7c46..HEAD`, after the fixes above):

| # | Where | What was wrong | Fix | Test |
|---|---|---|---|---|
| 11 | `deploy/personal/deploy.sh` | It re-appended `ADMIN_PUBKEYS` to the render profile with `printf %q`, which turns the README's own `ADMIN_PUBKEYS="a, b"` into `a,\ b`; `load_profile` then refused it, so a real deploy and the dry run both stopped at render. | One `write_render_profile`, values single-quoted. | `personal-schema-guard.test.ts` "takes the README's quoted admin list … through deploy.sh" (red on the old script) |
| 12 | `oauth-shared.ts` `billingModeOf` | `BILLING_MODE="off"` also took effect on hosted Cloud, where it would drop T-629's beta ceiling and hide subscribers' Manage billing. | `off` exists only on a personal door; on Cloud anything but `paid` reads as the open beta. | descriptor and summary tests; the whole identity suite under `paid` and `open_beta` |
| 13 | `admin-ui.ts` `adminPlanLabel` | "(stored as expired)" showed only in open beta. | Any mode but `paid`. | — (label only) |
| 14 | `deploy/personal/vault.toml.tmpl` | Still `BILLING_MODE = "open_beta"` beside the identity's `off` (the vault acts only on `paid`, so a leftover). | `"off"`. | — |
| 15 | `deploy.sh --dry-run` | Printed the schema of whatever commit the sibling core checkout was on. | Says "unknown" unless that checkout is at the pin. | — |

**Third round** (a fresh Claude review of PR #560 at `f9f15e3d`, 12-27: ship, with these):

| # | Where | What was wrong | Fix | Test |
|---|---|---|---|---|
| 16 | `nostr-auth.ts` `bootstrapOwner` | An owner who deleted their account on a door that still has guests could never sign in again: the bootstrap wanted no accounts at all. The hourly purge this branch turns on is what makes that reachable. | Both guards count only accounts that aren't guests', and so does the "first account" rule in `door-gate.ts` `isDoorOwner` (a guest can now be older than the owner). The guests stay, and stay guests. | `cross-door.test.ts` "an owner who deleted their account comes back with their key" (red with either guard, or the first-account rule, put back) |
| 17 | `deploy/personal/deploy.sh` | A real deploy checked most profile values only after it had made the bucket and the database. | A trial render first, with the dry run's code. | `personal-schema-guard.test.ts` "refuses a bad profile before it calls the door or Cloudflare" |
| 18 | `personal-split-origin.test.ts` | Nothing held the claim that the hourly tick finishes account and vault deletes on a personal door. | A test at 23 and 25 hours for each. | red when either sweep skips a personal door |
| 19 | `deploy/personal/README.md` | Two lines described the old behaviour (the vault-limit words, the nightly erase). | Corrected. | — |

The public name works for browsers, AIs and signed requests. It doesn't yet work for adding the door in the Parachute app:
0.9.1 refuses a door whose `issuer` isn't the address typed, so there the issuer's address is the one to give.

**Mutation proof.** Each fix was reverted once and the suite run (`vitest run test/personal-split-origin.test.ts
test/bound-origins.test.ts`): session-link origin (2 red), dead-link gate (1), `bound_origins` gate (1), `signup_path`
(1), billing fold (1), bound path check (1), absolute-`next` refusal (1). The `load_profile` check was reverted the same
way against `test-bun/personal-public-domain.test.ts` (1 red).

## Checked and sound

- **NIP-98** (`nostr-auth.ts` `verifyNostrRequest`): the `u` tag must equal `req.url` exactly. The owner signs in on
  either name with a signature over that name. A signature over the other name, or with a trailing slash, gets 401
  `url_mismatch`. The replay key is the event id, which hashes `u`, so a signature can't cross names. Tokens carry
  `iss` = the issuer on both names. `/account/mcp` takes a bearer only; it has no NIP-98 path.
- **`/account/mcp`** (`account-mcp-http.ts` `resourceOrigin`): on a personal door, the 401 `resource_metadata` and the
  PRM `resource` name the origin asked when it is the issuer or bound, otherwise the front door; an unlisted host is
  never echoed. The authorization server is always the issuer. Hosted Cloud is unchanged: `/account/mcp` stays on `my.`.
- **OAuth metadata** (`oauth-metadata.ts`): issuer and every endpoint stay on the issuer, on either name. The code from a
  consent on the public name trades at the issuer's token endpoint (test 4 above).
- **Billing off** (`BILLING_MODE="off"`): every entitlement read goes through `livePlan` and `entitlementPlanFor`, which
  treat anything but `paid` the same way, so `off` never falls into a paid path. New accounts get no trial clock
  (`users.ts` keys on `paid`). The open-beta vault ceiling is already Cloud-only (`plans.ts` `door === "cloud"`). Checkout
  and the portal refuse with 409 and `BILLING_OFF_MESSAGE`. The descriptor and `/account/summary` say `off` and carry no
  money copy. The owner keeps `power` and its 10 vaults.
- **Upkeep cron**: the personal template now runs `15 * * * *` beside `0 4 * * *`. On a personal door, the hourly tick
  skips Cloud's onboarding drip and billing sweep and runs the account-delete, vault-delete, auth-artifact and
  push-device purges. Before this, a personal door never ran the account-delete purge.
- **Hosted Cloud** (`open_beta` and `paid`): the descriptor, `/account/mcp`, session-link (owner-only, so never on
  Cloud), the dead-link redirect, cap copy and console are unchanged. There are no migration, D1 schema, DO or MCP
  tool-name changes in this branch. `test-bun/backwards-compat.test.ts` and `workers/vault/test/backwards-compat.test.ts`
  are untouched and green.
- **`deploy/personal` shell** (WS-2): values reach `sed` only after validation (prefix, keys, host, D1 id, subdomain).
  The rendered profile is written `umask 077` and removed on exit. `--dry-run` renders into a temp dir and calls no
  wrangler or network. `vault-limit.sh` checks the generated config names this profile's D1 before it writes, and
  reads `meta.changes` from wrangler's JSON instead of grepping it. Failures now print the tail of the tool's output
  with token lines filtered. `schema-guard.sh` refuses a non-file `vault.yaml` member and a boolean `schema_version`.

## Contract the App and Core must match in 0.9.2

These are Cloud's answers now. Only item 1 was checked against the App, and only its released 0.9.1 (12-27); the App's
own 0.9.2 branch was not available here.

1. **`door` stays `"cloud"`** on a personal door for now (the 12-27 note above). To change it, the App must first
   handle `"personal"` (a name per device, New vault, Sharing), and `@openparachute/door-contract` must type it.
2. **`bound_origins`** (personal only, optional): `[issuer, PUBLIC_DOMAIN]`, issuer first, exact https origins. An app
   given the public name should accept `issuer` ≠ the URL it was given only when that URL's origin is in this list.
3. **`billing_mode: "off"`** in the descriptor and in `/account/summary`. A client that knows only `open_beta`/`paid`
   must not treat it as `paid`: `plans` is `[]` and checkout answers 409.
4. **No `signup_path`** on a personal door. `auth.methods` still says `["magic_link"]` because the contract has no
   NIP-98 method yet; the App can't choose key sign-in from `auth`.
5. **NIP-98**: sign the exact URL put on the wire (scheme, lowercase host, path, no added trailing slash, any query).
6. **Session link**: `POST <hub>/account/session-link` answers a `url` on `<hub>`'s own origin when `<hub>` is the
   issuer or a bound name. Send `next` as a path. An absolute `next` is refused on the public name.
7. **Tokens and OAuth**: `iss`, `authorization_endpoint` and `token_endpoint` are the issuer's on either name.

## Left open (Cloud side)

- **No `PUSH` binding in the personal vault template.** A personal door drops push notifications when they fall due.
  Adding the binding needs a two-pass first install (vault without `PUSH`, identity, then vault again) and a live
  rehearsal; `q26xvjf1`'s audit has the plan. Owner: the next personal-deploy task.
- **The 50 MiB import cap against a full export tar** (`schema-guard.sh` backups can be larger): restoring one needs a
  split import. Owner: the same task.
- **`GET /vault/<name>` in a browser on a personal door** redirects to `/v/<name>`, which only Cloud's app serves
  (found by `8lbjq1fi`'s audit; not in these four branches).
- **Copy still naming `hello@parachute.computer`** where a personal door can reach it: the console import-limit message
  (`console.ts` `importTooLargeMessage`).
