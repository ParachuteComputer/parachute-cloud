import type { SendEmailBinding } from "./email.ts";
import type { RateLimiterNamespace } from "./rate-limit.ts";

/**
 * Worker bindings + config. `DB` is the control-plane D1; `ISSUER` and
 * `VAULT_BASE_DOMAIN` are the per-environment vars from wrangler.toml.
 */
export interface Env {
  DB: D1Database;
  /**
   * Workers' native version-metadata binding (`[version_metadata]` in
   * wrangler.toml) — `{ id, tag, timestamp }` for the SPECIFIC deployed
   * version currently serving this request. Surfaced on `GET /health` so
   * `deploy-staging.sh` can poll for the just-uploaded version actually being
   * live at the edge before handing off to a smoke suite that exercises
   * brand-new routes (cloud#174's rc.92 incident: `wrangler deploy` reporting
   * success only means the upload was ACCEPTED, not that every edge PoP has
   * picked it up — the smoke ran ~18s post-deploy and still hit the OLD
   * version, 404ing a route this same PR had just added). Optional so bare
   * test configs without the binding still type-check; `/health` degrades to
   * `version: null` when absent.
   */
  CF_VERSION_METADATA?: { id: string; tag: string; timestamp: string };
  /**
   * The RateLimiterDO namespace (#30) — the login/signup/magic abuse fences.
   * One DO per rate key; on DO errors the client (rate-limit.ts) fails OPEN
   * for signup/magic sends and CLOSED for sign-in guesses.
   */
  RATE_LIMITER: RateLimiterNamespace;
  /** Issuer origin — the `iss` claim + discovery-doc base. No trailing slash. */
  ISSUER: string;
  /**
   * OPTIONAL — single-owner deploys (your own Cloudflare; T-414). The owner's Nostr key, as 64-hex or `npub1…`.
   * On an instance with no accounts but guests', the first NIP-98 sign-in (`POST /account/token`) signed by exactly this
   * key creates the owner: a key-only account (no password, no mail) with the key linked. Once any other
   * account exists it makes no account; more keys are linked from a signed-in account (`POST /account/pubkeys`). Set, it also
   * opens `POST /account/session-link` (T-442, account-session-link.ts): the owner's account token buys a one-time
   * browser sign-in link, the key-only owner's only way to a session for OAuth consent. Unset on Parachute Cloud,
   * where that route is a 404. So on a single-owner door keep it set for the door's whole life: unset (or
   * malformed) after the bootstrap, the owner keeps signing in with their key but loses the browser session, and
   * with it OAuth consent, and sign-in codes are minted for their placeholder address again (auth-handlers.ts
   * sendSignInLink). A malformed value is ignored (no bootstrap, no route), never widened.
   */
  OWNER_PUBKEY?: string;
  /**
   * Single-owner deploys only (door/0.9 deploy/personal, T-430): more keys that sign in as the OWNER_PUBKEY
   * account, comma- or space-separated (hex or npub), e.g. an agent's own key beside the owner's. Read at every
   * sign-in and never stored as a link, so removing a key from this list stops its sign-ins without touching the
   * owner (its last account token runs out within 10 minutes; app keys it minted stay until revoked by name). Its
   * account token can't change the account's sign-in keys (account-pubkeys.ts), so it can't keep itself on, and
   * can't delete the account (account-delete.ts).
   * Ignored without OWNER_PUBKEY. Unset on Parachute Cloud.
   */
  ADMIN_PUBKEYS?: string;
  /**
   * Single-owner deploys only: the plan the bootstrapped owner starts on (entry|standard|plus|power; anything else
   * is ignored and the owner starts on the trial). Billing stays off; this only sets entitlements (vault count, caps,
   * snapshot retention). Ignored without OWNER_PUBKEY. Unset on Parachute Cloud.
   */
  OWNER_PLAN?: string;
  /**
   * Extra origins the same-origin gate accepts, comma-separated (P0.5). The
   * cookie-authed console/account POSTs gate on `isSameOriginRequest` against the
   * bound-origin set; `ISSUER` is ALWAYS in that set, and any origin listed here
   * is added to it (union). UNSET/empty ⇒ the set is exactly `[ISSUER]` —
   * byte-identical to the pre-P0.5 behavior. This is what lets the app served at
   * a SECOND origin (e.g. `app.parachute.computer`) POST to the issuer's account
   * surface during the two-issuer window without a same-origin 403. Foreign
   * origins are still refused — this only widens the accept-set to the origins
   * named here. Each entry is normalized to a bare origin (trailing slash + blanks
   * dropped); an unparseable entry is ignored, never poisons the set. See
   * `parseBoundOrigins` in oauth-shared.ts.
   */
  BOUND_ORIGINS?: string;
  /**
   * The ONE host whose `/` keeps 302→/console during the bridge (P1.1) — the
   * legacy console front door (`cloud.parachute.computer` in production). Every
   * other host that reaches the worker at `/` (the app. Custom Domain from P1.2,
   * the staging workers.dev origin) serves the SPA shell instead. Compared as a
   * bare host (no scheme). UNSET (staging) ⇒ every host serves the SPA at root —
   * which is exactly what makes the Static-Assets serving provable on staging.
   */
  CONSOLE_REDIRECT_HOST?: string;
  /**
   * The origin new arrivals land on — the app deep-link target for the
   * post-create 303, the vault cards' "Open your notes" door, the getting-started
   * checklist doors, and the day-0 welcome email link. Production =
   * `https://my.parachute.computer` (the one canonical human origin, my.-canonical
   * Phase 1); staging =
   * its own workers.dev identity origin (the app is served AT the issuer there, so
   * the value is self-referential and correct). UNSET ⇒ the legacy standalone
   * Notes PWA (`https://notes.parachute.computer`), so a stale config degrades to
   * the working origin rather than a 404. Consumed via `resolveAppOrigin` /
   * `depsForEnv().appOrigin`. No trailing slash required (normalized on read).
   */
  APP_ORIGIN?: string;
  /**
   * The Workers Static Assets fetcher (P1.1) — bound from wrangler.toml
   * [assets].binding = "ASSETS". The `/` handler uses it to serve the SPA shell
   * (index.html) for non-console hosts; every other SPA path is served by the
   * asset runtime directly (never reaching the worker). Optional so unit tests /
   * bare configs without the binding still type-check.
   */
  ASSETS?: Fetcher;
  /** Cloud vault addressing: `vault:<name>` → `https://<name>.<VAULT_BASE_DOMAIN>`. */
  VAULT_BASE_DOMAIN: string;
  /**
   * The vault worker's origin for PATH routing (`<VAULT_ORIGIN>/vault/<name>`).
   * Set in BOTH environments' vars (production uses path routing on the branded
   * host until wildcard subdomains land). This is the MACHINE-reachability
   * origin: this worker's own calls to a vault when no VAULT_SERVICE binding carries them (vault-call.ts; over the
   * binding they are addressed at VAULT_PUBLIC_ORIGIN, T-672) and the scheduled health check (ops.ts probes
   * `<VAULT_ORIGIN>/health`, which only exists at the root on u., not my.). Nothing a client or a person sees: the
   * OAuth `services` catalog and every printed URL use VAULT_PUBLIC_ORIGIN.
   * Optional only for type-safety of bare configs. See `VAULT_PUBLIC_ORIGIN`
   * for the human-facing counterpart.
   */
  VAULT_ORIGIN?: string;
  /**
   * The vault's PUBLIC origin — every vault URL a client, an AI or a person gets: the console cards, the
   * Connect-your-AI walkthrough, the account descriptor/API, the OAuth `services` catalog, the day-0 welcome email,
   * and (as the address of this worker's hops over VAULT_SERVICE) what the vault worker itself gives out: tickets,
   * vault-info, discovery (T-672). Falls back to
   * `VAULT_ORIGIN` when unset (`vaultAdvertisedUrl` in oauth-shared.ts), so
   * staging — which has no `my.` origin — advertises its own workers.dev
   * VAULT_ORIGIN unchanged without needing an explicit entry. Production sets
   * this to `https://my.parachute.computer`, the ratified one-origin door
   * (Phase A1); `u.parachute.computer` stays a permanently recognized alias
   * for anything that already points at it — this var only changes what we
   * advertise going forward, never what we accept.
   */
  VAULT_PUBLIC_ORIGIN?: string;
  /**
   * Deployment environment. `__test/*`, the magic-link echo header, and mock
   * billing are allowlisted to staging | development | test (`isDevExposureEnv`).
   * Unset or misspelled values fail closed. MUST be "production" on any public
   * deploy.
   */
  ENVIRONMENT?: string;
  /** FROM address for outbound email. Its domain must be onboarded to Email Sending. */
  EMAIL_FROM?: string;
  /**
   * Where operator alerts, the weekly ops digest and the daily ops line go
   * (ops.ts, ops-alerts.ts, ops-daily.ts). Accepts a LIST — comma, semicolon or
   * space separated — and every address gets every message (one email each;
   * `operatorRecipients` in ops-alerts.ts). On staging the devlog sender writes
   * these to the worker log instead of sending. Unset → ops emails are skipped
   * (logged).
   */
  OPERATOR_ALERT_EMAIL?: string;
  /**
   * SECRET (`wrangler secret put OPS_ALERT_WEBHOOK_URL`), optional: a second,
   * non-email operator channel. Alerts and the daily line are POSTed here as
   * JSON `{ text, severity, key, at }` (5 s timeout, never throws into the
   * caller; alert dedupe stays hourly per key across all channels). Works with
   * ntfy.sh topic URLs, Slack-compatible incoming webhooks, and Buzz/other
   * incoming webhooks. Unset → email only.
   */
  OPS_ALERT_WEBHOOK_URL?: string;
  /**
   * SECRET (`wrangler secret put OPS_READ_TOKEN`), optional: the bearer that
   * lets an operator agent read `GET /ops/daily` (the daily lines as JSON)
   * without a browser session. Unset → `/ops/daily` answers 404.
   */
  OPS_READ_TOKEN?: string;
  /**
   * SECRET (`wrangler secret put OPS_RUN_TOKEN`), optional: the bearer for
   * `POST /ops/snapshot-run` (re-run the stale vaults' backups now). Separate
   * from OPS_READ_TOKEN because it writes. Also the bearer for the operator
   * import, `/ops/vault-import*` (T-379, ops-vault-import.ts), and for the
   * operator history import, `/ops/history-import*` (T-450,
   * ops-history-import.ts): with it, the operator can add version history
   * behind the notes of any vault a named account owns, finished or not. It
   * still can't read a note's content or change a note's current state (the
   * vault only adds rows behind a note whose state matches). Unset → 404.
   */
  OPS_RUN_TOKEN?: string;
  /**
   * SECRET (`wrangler secret put OPS_DELETE_TOKEN`), optional: the bearer for
   * `POST /ops/account-delete` (erase ONE account on its holder's written
   * request, no undo window, no email). Its own secret because it erases.
   * Set it for the job that needs it and delete it after. Unset → 404.
   */
  OPS_DELETE_TOKEN?: string;
  /**
   * The canary vault's name ([vars]), optional (L6-03, ops-canary.ts): the
   * health cron reads it every 10 minutes through the vault worker (one REST
   * note read + MCP tools/list) and alerts as `vault-canary` when its DO
   * fails. Must be owned by an operator account. Unset or blank → skipped
   * with one `event=health_canary_skipped` line. Setup: docs/UPTIME.md.
   */
  CANARY_VAULT_NAME?: string;
  /** The canary note's path or id ([vars]), optional; default "canary". */
  CANARY_NOTE?: string;
  /**
   * SECRET (`wrangler secret put OPS_CANARY_TOKEN`), optional: the bearer for
   * `POST /ops/canary-token`, which returns a 5-minute read-only token for the
   * canary vault (only) to an external checker (scripts/uptime-check.sh).
   * Unset → 404.
   */
  OPS_CANARY_TOKEN?: string;
  /**
   * 5xx responses in one 10-minute window at or above which the health cron
   * raises an `errors:5xx` alert. Optional var; default 25 (ops.ts).
   */
  OPS_5XX_ALERT_THRESHOLD?: string;
  /**
   * The Cloudflare `send_email` binding, when declared in wrangler.toml AND the
   * sending domain is onboarded. Absent → the magic-link flow uses the dev-log
   * sender. Optional so a bare deploy (binding commented out) still type-checks
   * and runs.
   */
  EMAIL?: SendEmailBinding;
  /**
   * Stripe secret key (sk_test_… / sk_live_…) — `wrangler secret put
   * STRIPE_SECRET_KEY` (per environment). Absent → billing degrades cleanly
   * (billing-config.ts): /billing/* answers 503, the console hides Upgrade.
   */
  STRIPE_SECRET_KEY?: string;
  /**
   * The money switch (T-318): "open_beta" (the default when unset, and for any
   * unknown value), "off" (self-hosted personal doors: billing dormant, no
   * expired/frozen floor, no Cloud open-beta banner or money copy), or "paid".
   * Read ONLY through billing-config.ts `billingMode`. Both "open_beta" and
   * "off" keep every Stripe path dormant even when the secrets above exist,
   * and make the expired/frozen floor unreachable.
   */
  BILLING_MODE?: string;
  /**
   * Stripe webhook endpoint signing secret (whsec_…) — `wrangler secret put
   * STRIPE_WEBHOOK_SECRET`. From the webhook endpoint created in the Stripe
   * dashboard pointing at POST /billing/webhook.
   */
  STRIPE_WEBHOOK_SECRET?: string;
  /**
   * Stripe Price ids for the 4-tier × interval matrix (entry|standard|plus|
   * power × monthly|quarterly|yearly; entry has NO monthly — Stripe's flat fee
   * eats a $1 charge). The amounts live in plans.ts copy + on the Stripe
   * Prices; the ids come from env, NEVER hardcoded. Set in [vars] once the
   * catalog exists (see wrangler.toml). Billing is CONFIGURED when the two
   * secrets + the four per-tier ANCHORS (standard/plus/power monthly +
   * entry quarterly) exist; any other missing Price only makes that ONE
   * (tier, interval) unavailable (checkout → billing_err=invalid) — see
   * billing-config.ts.
   */
  STRIPE_PRICE_ENTRY_QUARTERLY?: string;
  STRIPE_PRICE_ENTRY_YEARLY?: string;
  STRIPE_PRICE_STANDARD_MONTHLY?: string;
  STRIPE_PRICE_STANDARD_QUARTERLY?: string;
  STRIPE_PRICE_STANDARD_YEARLY?: string;
  STRIPE_PRICE_PLUS_MONTHLY?: string;
  STRIPE_PRICE_PLUS_QUARTERLY?: string;
  STRIPE_PRICE_PLUS_YEARLY?: string;
  STRIPE_PRICE_POWER_MONTHLY?: string;
  STRIPE_PRICE_POWER_QUARTERLY?: string;
  STRIPE_PRICE_POWER_YEARLY?: string;
  /**
   * Interim MOCK-billing opt-in (the demo path before real Stripe keys land).
   * "1" forces the mock checkout ON — but ONLY on the `isDevExposureEnv`
   * allowlist (staging | development | test). This flag can NEVER activate
   * mock in prod, or when ENVIRONMENT is unset/misspelled. Normally left
   * unset: the mock auto-activates on an allowlisted deploy that has no real
   * Stripe config, and stays inert the moment real keys land. See wrangler.toml.
   */
  MOCK_BILLING?: string;
  /**
   * Service binding to the vault worker. Bound in production and staging since T-573: the root `/mcp` hands a single
   * vault's token to the vault worker through it (index.ts rootMcp). Staging bound it first because its VAULT_ORIGIN
   * is a workers.dev URL, which is not a valid subrequest target from inside a Worker. When bound, server-side vault
   * calls (vault-call.ts, the canary) dispatch through it too; unbound (vitest, where fetchMock intercepts global
   * fetch; vitest.config.ts drops the binding) they use plain `fetch`. The REQUEST is identical either way — full
   * public URL + Bearer JWT through the vault router. The scheduled /health probe stays a plain fetch to VAULT_ORIGIN.
   */
  VAULT_SERVICE?: Fetcher;
  /**
   * OpenAI's app directory domain check (T-573): the token its dashboard gives, served as plain text at
   * GET /.well-known/openai-apps-challenge. Unset or empty: that path is a 404. Not a secret (anyone can fetch it).
   */
  OPENAI_APPS_CHALLENGE?: string;
  /**
   * Single-owner deploys only (deploy/personal, T-476): "Let people sign in with Parachute Cloud". The issuers whose
   * signed sign-in statements this door takes for an invited member (door-statements.ts), comma- or space-separated
   * `https://` origins, e.g. `https://cloud.parachute.computer`. Opt-in: unset, this door takes no other door's word
   * and an invite is passed on as a link and a code. A trusted issuer can say who an invited address is; it can't
   * invite anyone, and it never reaches a vault its person wasn't invited to. Ignored without OWNER_PUBKEY.
   */
  TRUSTED_ISSUERS?: string;
  /**
   * Parachute Cloud's side of one person, two doors (door-shares.ts, T-476): "on" lets another door's signed invite
   * notice reach the account with that address, lists vaults on other doors under "Shared with you", and forwards
   * the account door's tools to them as the member. Anything else: those routes are the router's 404 and nothing is
   * forwarded. Ignored with OWNER_PUBKEY (a single-owner door has no accounts to share with).
   */
  CROSS_DOOR?: string;
  /** Where the account door's `docs` tool reads Parachute's docs (T-573; a personal door's own copy of the site, `off` for
   *  none). Unset: parachute.computer. The vault worker reads the same variable for its own `docs`. */
  PARACHUTE_DOCS_URL?: string;
  /**
   * TEST SEAM: how this worker reaches another door (door-statements.ts doorFetch). Unbound everywhere deployed, where
   * it is the network, and ignored unless ENVIRONMENT = "test" (as TEST_JWKS); the workerd tests bind the other
   * door's own router here so two doors run in one process.
   */
  DOOR_FETCH?: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  /**
   * SECRET (T-668 3.1): this door's VAPID signing keys for Web Push, JSON
   * `[{"key_id": "k1", "public_key": "<87 base64url>", "private_key": "<43 base64url>"}]`, newest first, at most two
   * (push-send.ts pushConfig). Unset: this door doesn't push, and `GET /account/push/key` answers 404.
   */
  PUSH_VAPID_KEYS?: string;
  /** VAPID contact a push service can reach the sender at (mailto: or https:). Unset: https://parachute.computer. */
  PUSH_CONTACT?: string;
  /** The Apple relay's origin (plan §4.3), named in `GET /account/push/key`. Unset: https://push.parachute.computer. */
  PUSH_RELAY_ORIGIN?: string;
}
