# T-1137: `parachute-cloud` Split-Origin Personal-Door Audit & Tauri Interop

> **Superseded in part (T-1137 consolidation, 12-19):** this audit was written against `7db7c46`. Q1 (descriptor: `bound_origins`; `door` stays `"cloud"`, see the review's 12-27 note) and Q4 (session link on `PUBLIC_DOMAIN`) are fixed on the consolidated branch, and the probe suite `test-bun/personal-split-origin-auth.test.ts` was replaced by `workers/identity/test/personal-split-origin.test.ts` (real workerd, real NIP-98). See `2026-12-19-t1137-cloud-consolidated-review.md`.

- **Repo / Branch / HEAD:** `parachute-cloud`, `mts/t-1137-q26xvjf1`, `7db7c46` (`door/0.9`, `0.0.8-rc.316`)
- **Mode:** Prepare-only audit + offline probe tests (`test-bun/personal-split-origin-auth.test.ts`). Zero changes to `workers/identity/src/*`, `workers/vault/src/*`, or `deploy/personal/*`.
- **Scope note:** The App's own code was not opened. Verdicts against `door.rs:573-643` and `src/vault/oauth.ts:206-211` evaluate against the contract as it was described for this audit.
- **Synthetic split-origin profile used in executed tests** (mirrors `deploy/personal/render.sh:83-91` with `PUBLIC_DOMAIN=alice.example.dev`):
  - `ISSUER` = `https://alice-identity.example.workers.dev`
  - `APP_ORIGIN` = `https://alice-identity.example.workers.dev`
  - `VAULT_ORIGIN` = `https://alice-vault.example.workers.dev`
  - `VAULT_BASE_DOMAIN` = `alice-vault.example.workers.dev`
  - `VAULT_PUBLIC_ORIGIN` = `https://alice.example.dev`
  - `BOUND_ORIGINS` = `https://alice.example.dev`
  - `OWNER_PUBKEY` = `"a".repeat(64)`
  - `ADMIN_PUBKEYS` = `"b".repeat(64)`
  - `OWNER_PLAN` = `"power"`
  - `ENVIRONMENT` = `"production"`
  - `BILLING_MODE` = `"open_beta"`
  - `CONSOLE_REDIRECT_HOST` = *(unset)*

---

## Summary Verdicts

| # | Question | Verdict | Short Reason |
|---|---|---|---|
| 1 | Descriptor schema (`/.well-known/parachute-account`) on both origins | **BREAKS** | Identical JSON on both origins (`accountDescriptor` ignores `req`). Hardcodes `door: "cloud"` (ignores `doorOf(deps)` which returns `"personal"`), omits `bound_origins`, advertises `auth.methods: ["magic_link"]`, and splits origins (`issuer` / `account_endpoint` on `ISSUER`, `account_mcp_endpoint` / `vault_url_template` on `PUBLIC_DOMAIN`). |
| 2 | Routing & `request.url` origin on `PUBLIC_DOMAIN` | **PASS** | All 4 POST endpoints (`/account/invites/accept`, `/account/mcp`, `/account/token`, `/account/session-link`) dispatch directly on `PUBLIC_DOMAIN` with no 3xx redirect; `new URL(req.url).origin` is `https://<PUBLIC_DOMAIN>`. (`CONSOLE_REDIRECT_HOST` is unset in `deploy/personal/identity.toml.tmpl`.) Caveat: dead-link recovery on `GET /auth/verify` at `PUBLIC_DOMAIN` 302s to `https://<PUBLIC_DOMAIN>/welcome?link=expired` (no SPA on personal deploy). |
| 3 | NIP-98 `u`-tag verification (`workers/identity/src/nostr-auth.ts`) | **PASS (strict `req.url`)** | Compares `u` strictly against `req.url` (full URL: scheme + host + path + trailing slash + query), never against `ISSUER` / `PUBLIC_DOMAIN` / `frontDoorOrigin`. Works on both origins **iff** the caller signs the exact URL it sends. Cross-origin `u`, trailing-slash mismatch, and query mismatch all fail `url_mismatch` (`401`). |
| 4 | `POST /account/session-link` `url` & `GET /auth/verify` `Location` origin | **PASS on `ISSUER` / BREAKS on `PUBLIC_DOMAIN`** | `POST /account/session-link` **always** builds `url` on `deps.issuer` (`*.workers.dev`), regardless of request origin, and rejects absolute `PUBLIC_DOMAIN` `next` with `400 invalid_next`. `GET /auth/verify` returns a **relative** `Location` for relative `next` (or `deps.issuer` for absolute `next`, or relative `/login/2fa` when 2FA is enrolled) plus a host-only cookie (no `Domain=`). Calling `owner_door()` on `ISSUER` passes; calling it on `PUBLIC_DOMAIN` breaks `door.rs`'s same-origin `url` check. |
| 5 | OAuth discovery (`/.well-known/oauth-authorization-server`) & endpoints | **PASS** | Always advertises `issuer`, `authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `revocation_endpoint`, and `jwks_uri` on `deps.issuer` (`*.workers.dev`), matching `accountDescriptor.issuer` and satisfying `oauth.ts:206-211`. (Caveat: if a user enters `PUBLIC_DOMAIN`, `as.issuer` will not equal `PUBLIC_DOMAIN`.) |

---

## Detailed Findings

### Q1. Descriptor schema (`/.well-known/parachute-account`) on both origins — **BREAKS**

**Citations**
- Route: `workers/identity/src/index.ts:248` — `app.get("/.well-known/parachute-account", (c) => accountDescriptor(depsFor(c.env)));`
- Handler: `workers/identity/src/account-descriptor.ts:116-182` (`accountDescriptor(deps: OAuthDeps): Response`)
- Origin helpers: `workers/identity/src/oauth-shared.ts:145-147` (`doorOf`), `176-180` (`vaultAdvertisedUrl`), `208-215` (`frontDoorOrigin`), `263-310` (`depsForEnv`)
- Existing repo check: `grep -rn "bound_origins" workers/ deploy/ test-bun/` returned **no matches** at `7db7c46`.
- README note: `deploy/personal/README.md:122-123` states the app currently takes the `workers.dev` issuer address because the app expects self-issuer equality.

**Executed output (`accountDescriptor(deps)` — arity `1`, ignores request origin)**
Both `https://alice.example.dev/.well-known/parachute-account` and `https://alice-identity.example.workers.dev/.well-known/parachute-account` return byte-identical JSON:

```json
{
  "issuer": "https://alice-identity.example.workers.dev",
  "door": "cloud",
  "account_endpoint": "https://alice-identity.example.workers.dev/account",
  "auth": { "methods": ["magic_link"], "signin_path": "/login" },
  "signup_path": "/signup",
  "capabilities": {
    "vault_create": true,
    "vault_rename": false,
    "vault_delete": true,
    "account_delete": true,
    "connections": true,
    "published_view": true
  },
  "account_mcp_endpoint": "https://alice.example.dev/account/mcp",
  "account_mcp_brief": 1,
  "plans": [],
  "billing_mode": "open_beta",
  "money_line": "...",
  "money_story": "...",
  "vault_url_template": "https://alice.example.dev/vault/{name}"
}
```

**Specific answers**
- **`door`:** Emits `"cloud"` (hardcoded at `account-descriptor.ts:127`). `doorOf(deps)` (`oauth-shared.ts:145`) returns `"personal"` for this exact `deps`, and is already used in `account-api.ts`, `account-mcp.ts`, `console.ts`, `import-door.ts`, `ops-vault-import.ts`, and `vault-handover.ts`, but **not** in `account-descriptor.ts`.
- **`bound_origins`:** **Omitted.** Not emitted or defined anywhere in `7db7c46`.
- **`issuer`:** `https://alice-identity.example.workers.dev` (`deps.issuer`, `account-descriptor.ts:117,126`).
- **`account_endpoint`:** `https://alice-identity.example.workers.dev/account` (`${iss}/account`, `account-descriptor.ts:128`).
- **`account_mcp_endpoint`:** `https://alice.example.dev/account/mcp` (`${frontDoorOrigin(deps)}/account/mcp`, `account-descriptor.ts:164`). `frontDoorOrigin` resolves `deps.vaultPublicOrigin ?? deps.appOrigin` (`oauth-shared.ts:208-215`), so it points at `PUBLIC_DOMAIN`, **not** `ISSUER`.
- **`vault_url_template`:** `https://alice.example.dev/vault/{name}` (`vaultAdvertisedUrl("{name}", deps)`, `account-descriptor.ts:179`), preferring `deps.vaultPublicOrigin` (`PUBLIC_DOMAIN`).
- **Additional mismatch:** `auth` advertises `{ methods: ["magic_link"], signin_path: "/login" }` (`account-descriptor.ts:132`) even though `sendSignInLink` (`auth-handlers.ts:217`) and `resolveVerifiedUser` (`auth-handlers.ts:419`) refuse to mint magic links/codes or accounts when `OWNER_PUBKEY` is set.
- **Related URL helpers verified:** `vaultAdvertisedUrl("notes", deps)` and `vaultHopUrl("notes", deps)` (with `VAULT_SERVICE` bound) both use `https://alice.example.dev/vault/notes`; `buildServicesCatalog(["vault:notes:read", "vault:notes:write"], deps)` emits `https://alice.example.dev/vault/notes`; `vaultInstanceUrl("notes", deps)` stays internal on `https://alice-vault.example.workers.dev/vault/notes`.

**Why it breaks cutover:** A Tauri client that fetches `https://<PUBLIC_DOMAIN>/.well-known/parachute-account` sees `issuer` pointing to `*.workers.dev` (not `<PUBLIC_DOMAIN>`), `door: "cloud"` instead of `"personal"`, and **no** `bound_origins` array to authorize the cross-origin split between `ISSUER` and `PUBLIC_DOMAIN` (`account_mcp_endpoint` and `vault_url_template`).

---

### Q2. Routing & `request.url` origin on `PUBLIC_DOMAIN` — **PASS**

**Citations**
- Custom Domain placement: `deploy/personal/render.sh:83-85` puts `routes = [{ pattern = "<PUBLIC_DOMAIN>", custom_domain = true }]` on the **identity** worker and `deploy/personal/vault.toml.tmpl:10` sets `routes = []` on the vault worker.
- No redirect host: `deploy/personal/identity.toml.tmpl:48-63` does **not** set `CONSOLE_REDIRECT_HOST` and declares no `[assets]`. Furthermore, `cloudFrontDoorRedirect` (`workers/identity/src/index.ts:344`) is wired only on GET `/login` (`:359`), `/console` (`:362`), `/console/security` (`:406`), `/account/door-join` (`:487`), `/account/door-share` (`:492`), and `/account/shared-vault` (`:505`) — never on any of the four POST routes below.
- Worker-first classification (`workers/identity/src/route-manifest.ts:55-120`): verified via `runsWorkerFirst` / `isCeremonyPath` (zero stubs) for all four paths plus `/mcp`, `/vault/*`, `/auth/verify`, `/oauth/*`, and `/.well-known/*`.

**Route-by-route trace on `POST https://<PUBLIC_DOMAIN>/...`**

| Path | Handler | 3xx redirect? | `new URL(req.url).origin` |
|---|---|---|---|
| `POST /account/invites/accept` | `index.ts:471-472` -> `routeVaultMembers` (`vault-members.ts:429-430`) -> `routeDoorGuests` (`door-guests.ts:212`) | **No** | `https://alice.example.dev` |
| `POST /account/mcp` | `index.ts:619` -> `accountDoor(c, "/account/mcp")` -> `handleAccountMcp` | **No** | `https://alice.example.dev` |
| `POST /account/token` | `index.ts:432` -> `handleAccountToken` (`account-token.ts:163`) | **No** | `https://alice.example.dev` |
| `POST /account/session-link` | `index.ts:518-522` -> `handleAccountSessionLink` (`account-session-link.ts:136`) | **No** | `https://alice.example.dev` |

**Executed helper checks**
- `parseBoundOrigins(ISSUER, "https://alice.example.dev/, https://alice.example.dev/")` returns `["https://alice-identity.example.workers.dev", "https://alice.example.dev"]` (deduped, no trailing slash).
- `isSameOriginRequest` returns `true` for `ISSUER` and `PUBLIC_DOMAIN`, `false` for `https://evil.example`. (Cookie-based `POST /account/token` checks this at `account-token.ts:184`; NIP-98 `POST /account/token` skips CSRF/Origin at `account-token.ts:165`.)
- `accountMcpProtectedResource` & `accountMcpChallenge` (`account-mcp-http.ts:182-215`):
  - For `/account/mcp`: always returns `resource: "https://alice.example.dev/account/mcp"` (`frontDoorOrigin`), `authorization_servers: [ISSUER]`, regardless of request origin.
  - For `/mcp`: echoes `https://alice.example.dev/mcp` when asked on `PUBLIC_DOMAIN`, and echoes `https://alice-identity.example.workers.dev/mcp` when asked on `ISSUER`, keeping `authorization_servers: [ISSUER]` on both.
- Vault discovery (`workers/vault/src/discovery.ts:103-159`, tested directly with zero stubs):
  - `GET https://alice.example.dev/.well-known/oauth-protected-resource/vault/notes/mcp` -> `resource: "https://alice.example.dev/vault/notes/mcp"`, `authorization_servers: [ISSUER]`.
  - `GET https://alice.example.dev/.well-known/oauth-authorization-server/vault/notes` -> `issuer` and all 5 endpoints on `ISSUER`.
- **Note on `/account/token` minted JWT `iss`:** `handleNostrAccountToken` (`account-token.ts:125`) and session `handleAccountToken` (`account-token.ts:213`) both mint tokens with `issuer: deps.issuer` (`*.workers.dev`), even when the POST arrives on `PUBLIC_DOMAIN`.
- **Caveat (unrelated to POST routes above):** `magicLinkDead` (`auth-handlers.ts:596-600`) redirects to `${reqOrigin}/welcome?link=expired` whenever `reqOrigin !== deps.issuer && resolveBoundOrigins(deps).includes(reqOrigin)`. On a personal deploy (no `[assets]` SPA), a dead `GET https://alice.example.dev/auth/verify?token=...` returns `302 Location: https://alice.example.dev/welcome?link=expired`, which has no worker route (404).

---

### Q3. NIP-98 `u`-tag verification — **PASS (strict `req.url`)**

**Citations**
- Verifier: `workers/identity/src/nostr-auth.ts:154-199` (`verifyNostrRequest(db, req, event, body, now)` — does **not** accept `deps`, `issuer`, `PUBLIC_DOMAIN`, or `boundOrigins`).
- Exact check at `nostr-auth.ts:176`:
  ```ts
  if (tagValue(event, "u") !== req.url) throw new NostrAuthError("url_mismatch", "Nostr event u tag must equal this request URL");
  ```
- Callers: `account-token.ts:103` (via `authenticateNostrRequest`, surfaces `${err.code}: ${err.message}` in `401 invalid_nostr_auth`), `door-guests.ts:266` (catches `NostrAuthError` and returns generic `401 unauthorized` `"Accepting an invite is signed with your key."`), `account-pubkeys.ts:80` (surfaces `${e.code}: ${e.message}` in `401 invalid_nostr_proof`).

**Executed `verifyNostrRequest` results** *(note: `schnorr.verify` was stubbed `() => true` in this fresh worktree because `@noble/curves` is absent; BIP-340 signature verification itself was **not** tested here — URL, method, skew, payload, and D1 replay checks ran unmodified against real `bun:sqlite` with all 42 migrations)*:

| Request URL | Event `u` tag | Result |
|---|---|---|
| `POST https://alice.example.dev/account/invites/accept` | `https://alice.example.dev/account/invites/accept` | Accepted (inserted into `nostr_events_seen`) |
| `POST https://alice.example.dev/account/invites/accept` | `https://alice-identity.example.workers.dev/account/invites/accept` | Rejected: `NostrAuthError("url_mismatch")` (HTTP `401 unauthorized`) |
| `POST https://alice-identity.example.workers.dev/account/token` | `https://alice-identity.example.workers.dev/account/token` | Accepted |
| `POST https://alice-identity.example.workers.dev/account/token` | `https://alice.example.dev/account/token` | Rejected: `NostrAuthError("url_mismatch")` (HTTP `401 invalid_nostr_auth`) |
| `POST https://alice.example.dev/account/token` | `https://alice.example.dev/account/token/` | Rejected: `NostrAuthError("url_mismatch")` (trailing slash) |
| `POST https://alice.example.dev/account/token?a=1` | `https://alice.example.dev/account/token` | Rejected: `NostrAuthError("url_mismatch")` (exact `req.url`, not `origin + pathname`) |
| Replay of first accepted event | same | Rejected: `NostrAuthError("replayed")` |

**Interop rule:** Tauri clients must sign the **exact** HTTP request URL (including scheme, host, path, trailing slash, and any query string) sent on the wire. Signing `ISSUER` when posting to `PUBLIC_DOMAIN` (or vice versa) fails `url_mismatch`.

---

### Q4. `POST /account/session-link` `url` & `GET /auth/verify` `Location` origin — **PASS on `ISSUER` / BREAKS on `PUBLIC_DOMAIN`**

**Citations**
- `POST /account/session-link`: `workers/identity/src/account-session-link.ts:136-186`
  - Bearer verified via `requireAccount(..., "admin")` -> `validateAccountToken(db, token, { issuer: deps.issuer })` (`account-api.ts:184`).
  - Requires `ACCOUNT_TOKEN_CLIENT_ID` (`"parachute-account"`), no delegated `permissions` claim (blocks `ADMIN_PUBKEYS`, `:139`), owner match (`:148-150`), `emailVerified` (`:154`), recent `auth_time <= 10 min` (`:159`).
  - Validates `next` via `safeNext(next, deps) !== next` -> `400 invalid_next` (`:165-167`).
  - Builds `url` strictly from `deps.issuer` (`:184`):
    ```ts
    const url = `${deps.issuer.replace(/\/$/, "")}/auth/verify?token=${encodeURIComponent(rawToken)}`;
    ```
- `safeNext`: `workers/identity/src/auth-handlers.ts:683-700` — resolves relative paths against `deps.issuer`, checks `.origin === deps.issuer`, and falls back to `"/console"` for any other origin (including `PUBLIC_DOMAIN`).
- `GET /auth/verify`: `workers/identity/src/auth-handlers.ts:490-505` -> `finishPrimaryAuth` (`:127-146`).
  - If TOTP enrolled: `302 Location: /login/2fa` (relative, `:141`).
  - Otherwise: `302 Location: <next>` (relative path preserved, or `deps.issuer` URL if absolute, `:145`).
  - Session cookie: `buildSessionCookie` (`workers/identity/src/sessions.ts:195-197`) sets `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=...` with **no `Domain=`** (host-only).
- One-pass redirect: `authorizeHomeOrigin` / `authorizeHomeRedirect` (`oauth-authorize.ts:701,735`) return `null` on personal deploys because `APP_ORIGIN === ISSUER` (`deploy/personal/identity.toml.tmpl:50`).
- Related invite link: `vault-members.ts:570` and `door-invite-page.ts:44` also emit `deps.issuer` (not `PUBLIC_DOMAIN`).

**Executed results** *(real `handleAccountSessionLink`, `safeNext`, `handleMagicVerifyGet`, `tokens.ts`, `signing-keys.ts`, and `authorizeHomeRedirect` against real `bun:sqlite` with all 42 migrations and real WebCrypto RS256)*:

| Call | Status | Returned `url` / `Location` | `door.rs` same-origin check |
|---|---|---|---|
| `POST <ISSUER>/account/session-link` `{"next":"/oauth/authorize?client_id=c1"}` | `200` (`no-store`) | `https://alice-identity.example.workers.dev/auth/verify?token=...` | **PASS** (origin === `ISSUER`) |
| `POST <PUBLIC_DOMAIN>/account/session-link` `{"next":"/oauth/authorize?client_id=c1"}` | `200` (`no-store`) | `https://alice-identity.example.workers.dev/auth/verify?token=...` | **BREAKS** (`isCrossOrigin(url, PUBLIC_DOMAIN) === true`) |
| `POST <ISSUER>/account/session-link` `{"next":"https://alice.example.dev/oauth/authorize?client_id=c1"}` | `400` | `error: "invalid_next"` | Rejected before mint |
| `POST <ISSUER>/account/session-link` `{"next":"https://alice-identity.example.workers.dev/oauth/authorize?client_id=c1"}` | `200` | `url` on `ISSUER`, `next` preserved | **PASS** |
| `GET <ISSUER>/auth/verify?token=...` (relative `next`) | `302` | `Location: /oauth/authorize?client_id=c1` (relative; host-only cookie) | **PASS** if `door.rs` resolves relative `Location` via RFC 9110 / `Url::join` *(verify in `qq6hqc84`)* |
| `GET <ISSUER>/auth/verify?token=...` (absolute `ISSUER` `next`) | `302` | `Location: https://alice-identity.example.workers.dev/oauth/authorize?client_id=c1` (host-only cookie) | **PASS** |
| `GET <ISSUER>/auth/verify?token=expired-or-used` | `400` | HTML error page (`Location: null`) | No redirect |
| `GET <PUBLIC_DOMAIN>/auth/verify?token=expired-or-used` | `302` | `Location: https://alice.example.dev/welcome?link=expired` | No SPA route on personal deploy (404) |

**Key takeaway:** Do **not** blindly rewrite `account-session-link.ts:184` to `PUBLIC_DOMAIN` alone! Because `SESSION_COOKIE` is host-only (`sessions.ts:195-197`), `safeNext` checks `deps.issuer`, and `/oauth/authorize` is advertised on `deps.issuer` (Q5), changing only `url` would strand the session cookie on `PUBLIC_DOMAIN` while OAuth consent runs on `ISSUER`. Either keep `owner_door()` pinned to `ISSUER` (consistent with `accountDescriptor.issuer` and AS metadata), or migrate `url` + `safeNext` + cookie origin + `authorization_endpoint` together (not recommended while `*.workers.dev` remains `ISSUER`).

---

### Q5. OAuth discovery (`/.well-known/oauth-authorization-server`) & endpoints — **PASS**

**Citations**
- Routes: `workers/identity/src/index.ts:244` (`/.well-known/oauth-authorization-server`), `:245` (`/.well-known/oauth-protected-resource`), `:275-286` (`/oauth/{authorize,token,register,revoke}`).
- Handler: `workers/identity/src/oauth-metadata.ts:32-65` (`authorizationServerMetadata(deps)` and `protectedResourceMetadata(deps)` — arity `1`, never reads `req.url` or `PUBLIC_DOMAIN`).
- Vault forwarder: `workers/vault/src/discovery.ts:144-159` (`authorizationServer(env, vaultName)` uses `env.ISSUER_ORIGIN`).

**Executed output** *(identical whether requested at `ISSUER` or `PUBLIC_DOMAIN`)*:
```json
{
  "issuer": "https://alice-identity.example.workers.dev",
  "authorization_endpoint": "https://alice-identity.example.workers.dev/oauth/authorize",
  "token_endpoint": "https://alice-identity.example.workers.dev/oauth/token",
  "registration_endpoint": "https://alice-identity.example.workers.dev/oauth/register",
  "revocation_endpoint": "https://alice-identity.example.workers.dev/oauth/revoke",
  "jwks_uri": "https://alice-identity.example.workers.dev/.well-known/jwks.json",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "token_endpoint_auth_methods_supported": ["none", "client_secret_post"],
  "scopes_supported": ["vault:read", "vault:write"]
}
```
And `/.well-known/oauth-protected-resource` returns `resource: "https://alice-identity.example.workers.dev"`, `authorization_servers: ["https://alice-identity.example.workers.dev"]`.

**Verdict against `oauth.ts:206-211`:** **PASS.** `authorization_endpoint`, `token_endpoint`, and `registration_endpoint` are all on `parachute.issuer` (`https://alice-identity.example.workers.dev`), matching `accountDescriptor.issuer`. Only note the contrast with RFC 9728 PRM docs for MCP resources (Q2), whose `resource` field advertises `PUBLIC_DOMAIN` while `authorization_servers` stays `[ISSUER]`.

---

## Remaining `0.9.2` Personal-Door Design Notes

### 1. `deploy/personal/` `PUSH` service binding (avoiding circular `VAULT_SERVICE` ↔ `PUSH` on fresh deploys)

**Current state (verified)**
- `workers/identity/src/index.ts:157` exports `export { Push } from "./push-entrypoint.ts";`.
- `deploy/personal/identity.toml.tmpl:44-46` binds `VAULT_SERVICE -> @PREFIX@-vault`.
- `deploy/personal/vault.toml.tmpl` has **no** `[[services]] binding = "PUSH"` block.
- `workers/vault/src/vault-do.ts:5701` returns `this.env.PUSH ?? null`; when `null`, `drainOutbox` (`workers/vault/src/push-outbox.ts:212-216`) drops queued notification entries as they come due.
- `workers/vault/wrangler.toml:140-150` binds `PUSH -> parachute-identity` (`entrypoint = "Push"`) for Cloud prod (`:239-242` for staging) and notes that Cloudflare refuses a deploy whose service binding names a worker that does not yet exist.
- `deploy/personal/deploy.sh:115-119` deploys `vault` first, applies D1 migrations, then deploys `identity`.

**Recommended fix strategy (two-pass bootstrap, fresh installs only)**
1. Before step 5 of `deploy/personal/deploy.sh`, record whether this is a fresh install (e.g., `$V_ORIGIN/health` returned `404` or `$ID_ORIGIN/health` returned `404` — same probe `schema-guard.sh:27-32` already uses).
2. Add `[[services]]\nbinding = "PUSH"\nservice = "@PREFIX@-identity"\nentrypoint = "Push"` to `deploy/personal/vault.toml.tmpl` (rendered for normal deploys).
3. On a **fresh install only**:
   - First deploy `<PREFIX>-vault` using a temporary bootstrap config generated from the rendered vault TOML with the `PUSH` `[[services]]` block stripped (`drainOutbox` has zero vaults/notifications during install).
   - Apply identity D1 migrations and deploy `<PREFIX>-identity` (with `VAULT_SERVICE -> <PREFIX>-vault` and `Push` entrypoint exported).
   - Re-deploy `<PREFIX>-vault` with the full rendered config (now including `PUSH -> <PREFIX>-identity`, entrypoint `Push`).
4. On an **upgrade** (both workers already exist): deploy **identity first** (ensuring `Push` is exported before vault binds it — matching `workers/vault/wrangler.toml:142-145`), then deploy vault once with `PUSH` bound. (Do not strip `PUSH` on upgrades, so queued reminders are not dropped.)
5. Note on `PUSH_VAPID_KEYS`: leaving the secret unset is safe — `Push.deliver` returns `{ pushing: false, results: [] }` (`push-entrypoint.ts:56-57`). Also update `test-bun/personal-public-domain.test.ts` if asserting on vault template services.

### 2. `MAX_IMPORT_BYTES = 50 MiB` vs `schema-guard.sh` full `.tar` backups

**Current state (verified)**
- `workers/identity/src/import-limit.ts:9-10` and `workers/vault/src/restore.ts:65-66` both set `MAX_IMPORT_BYTES = 50 * 1024 * 1024` (`50 MiB`). *(Note: the brief cited `restore.ts:62`; the actual `export const` line is `restore.ts:65`.)*
- Every HTTP import route enforces this cap before buffering:
  - Identity: `account-import.ts:46,85` (`/account/vaults/import`, `/account/vaults/:name/import-file`, plus `411 length_required` when `Content-Length` is missing), `console.ts:1041,1062` (`/console/vaults/import`), `ops-vault-import.ts:123,182,304` (`/ops/vault-import`, `/ops/vault-import/file`).
  - Vault DO: `vault-do.ts:3345,3352` (`POST /api/internal/import`, buffered via `readCappedBody` inside the 128 MB DO ceiling), `vault-do.ts:3532,3544,3558` (`POST /api/internal/import-file`, buffers single file via `file.arrayBuffer()`).
- In contrast, `GET /api/export` (`vault-do.ts:7433-7445`, `export.ts:16-33`) **streams attachment binaries from R2** with no size limit, and `deploy/personal/schema-guard.sh:89` downloads `GET $V/vault/$n/api/export` with `-m 900` and no size cap. With `CAP_BYTES = "1073741824"` (1 GiB default in `vault.toml.tmpl:37`; up to 50 GiB on `power`), a real backup `.tar` can easily exceed 50 MiB and then fail every HTTP import path with `413 import_too_large`.
- Nightly R2 snapshots (`snapshots.ts:8-14`, `restore.ts:8-14`) carry no attachment binaries and copy binaries server-side in R2 during `restoreFromTar`, so snapshot restore is unaffected by `MAX_IMPORT_BYTES`.

**Recommended strategy**
1. **Immediate (no Worker changes):** Add a `deploy/personal/` split-import helper script that extracts `.parachute/attachments/<id>/<basename>` binaries from a `schema-guard.sh` `.tar`, sends the stripped notes/metadata `.tar` (<=50 MiB) to `POST /account/vaults/import`, uploads each attachment (<=50 MiB each) to `POST /account/vaults/<name>/import-file` with `path` + `sha256` + `file`, and checks `GET /account/vaults/<name>/import-check` for `missing_files: 0`.
2. **Guardrail in `schema-guard.sh`:** Print a loud warning whenever an exported `.tar` exceeds `52428800` bytes (50 MiB) noting the split-import procedure (and that any individual attachment >50 MiB cannot be restored via `import-file` today).
3. **Worker follow-up (for >50 MiB single attachments or full tarballs):** Stream `import-file` directly via `file.stream()` into `ATTACHMENTS.put(...)` instead of `file.arrayBuffer()` (`vault-do.ts:3558`), and for >50 MiB tarballs stage uploads in R2 (multipart/presigned) rather than buffering the whole tar through the ~100s proxy timeout (`import-forward.ts:51`) and 128 MB DO heap.

---

## Contract Alignment & Ripples

- **WS-1 (`m3a91mo6` — `account-descriptor.ts`, `account-mcp-http.ts`, `oauth-shared.ts`, `index.ts`):**
  1. Change `account-descriptor.ts:127` from `door: "cloud"` to `door: doorOf(deps)`.
  2. Emit `bound_origins: [...resolveBoundOrigins(deps)]` (bare HTTPS origins, no trailing slash, already canonicalized by `parseBoundOrigins`) in `accountDescriptor` so clients can recognize `PUBLIC_DOMAIN` as belonging to `ISSUER`.
  3. Consider making `auth.methods` honest on personal doors (`OWNER_PUBKEY` set — NIP-98 rather than `magic_link`).
  4. Decide whether `accountDescriptor` should keep `issuer` pinned to `deps.issuer` (`*.workers.dev`) permanently (recommended for token/cookie/OAuth stability) while advertising `bound_origins` + `PUBLIC_DOMAIN` for `account_mcp_endpoint` and `vault_url_template`.
- **App TS (`33jmls6u`) & `oauth.ts:206-211`:**
  - Validate `authorization_endpoint`, `token_endpoint`, and `registration_endpoint` against `descriptor.issuer` (`*.workers.dev`), not blindly against the URL the user typed if that URL is `PUBLIC_DOMAIN` (accept a `PUBLIC_DOMAIN` entry only when listed in `descriptor.bound_origins` and pinned to `descriptor.issuer` — or instruct users to sign in with `ISSUER`).
  - Always sign NIP-98 `u` with the exact request URL sent on the wire (including scheme, host, path, trailing slash, query).
- **App Rust (`qq6hqc84` — `door.rs:573-643`):**
  - Keep `owner_door()` calling `POST <ISSUER>/account/session-link` (not `<PUBLIC_DOMAIN>/account/session-link`), and send a relative `next` (or an absolute `ISSUER` URL).
  - Verify `door.rs` resolves **relative** `Location` headers (e.g. `/oauth/authorize?...`, `/console`, `/login/2fa`) against the request URL (`Url::join`) rather than requiring an explicit scheme/origin in raw header text.

---

## Verification Executed

Command run:
```bash
bun test test-bun/personal-split-origin-auth.test.ts
```
Result: **exit `0`, `18 pass`, `0 fail`, `115 expect()` calls** (`102.00ms`).

**Direct pure-TS imports (zero stubs):** `workers/vault/src/discovery.ts`, `workers/identity/src/route-manifest.ts`, `workers/identity/src/import-limit.ts`, `workers/identity/src/nip19.ts`.

**Isolated child-process execution of unmodified `workers/identity/src/` handlers** (`account-descriptor.ts`, `oauth-metadata.ts`, `oauth-shared.ts`, `account-mcp-http.ts`, `oauth-authorize.ts`, `nostr-auth.ts`, `account-session-link.ts`, `auth-handlers.ts`, `tokens.ts`, `signing-keys.ts`) over real in-memory `bun:sqlite` loaded with all 42 `workers/identity/migrations/*.sql`:
- In this fresh worktree (`workers/identity/node_modules` absent; no `bun install` run), missing external packages (`@openparachute/door-contract`, `@openparachute/core/*`, `@openparachute/push`, `@paulmillr/qr`, `stripe`, `cloudflare:email`, `jose`, `@noble/curves/secp256k1.js`) were shimmed inside the child process via `Bun.plugin` (`build.module`). `jose` used real WebCrypto RS256 (`crypto.subtle`); `schnorr.verify` was stubbed `() => true` **only** in that fallback so `verifyNostrRequest`'s non-crypto URL, method, skew, payload, and replay checks executed. BIP-340 signature verification was **not** exercised in this worktree. When `workers/identity/node_modules` is present, the test skips the shim and runs against real packages and real BIP-340 signing.
