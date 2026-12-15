/**
 * Bindings for the Vault DO worker. The router Worker and the DO share this
 * env shape (wrangler exposes the same bindings to both).
 */
export interface Env {
  /** One Durable Object per vault; the router maps <name> → idFromName(name). */
  VAULT: DurableObjectNamespace;
  /**
   * Attachment bytes (`vault-<name>/attachments/...`, counted in the r2_bytes
   * cap meter) + export tarballs (`vault-<name>/exports/...`, NOT metered,
   * pruned to EXPORT_KEEP). A future snapshot system adds
   * `vault-<name>/snapshots/...` with its own retention manifest.
   */
  ATTACHMENTS: R2Bucket;

  /**
   * Workers AI binding — the cloud voice-transcription provider (cloud#56).
   * The DO alarm resolves a `WorkersAiProvider` over this and calls
   * `@cf/openai/whisper-large-v3-turbo`. Optional in the type because test/dev
   * and personal deploys with `VOICE=off` leave it unbound (in which case the
   * provider reports itself unavailable and the vault reports voice off); the
   * hosted configs (top-level + [env.staging]) and personal `VOICE=workers-ai`
   * bind it via `[ai]`.
   */
  AI?: Ai;

  /**
   * Transcription engine selector (T-701 P2): `"workers-ai" | "http" | "off"`.
   * When unset, defaults to `"workers-ai"` if `AI` is bound, else `"http"` if
   * `TRANSCRIPTION_URL` is configured, else `"off"`. Explicit `"off"` disables
   * transcription even when `AI` or `TRANSCRIPTION_URL` is present.
   */
  TRANSCRIPTION_ENGINE?: string;

  /**
   * External HTTP transcription endpoint URL (T-701 P1/P2, personal deploy
   * `VOICE=http`). Rendered into `[vars]` by `deploy/personal/render.sh`.
   */
  TRANSCRIPTION_URL?: string;

  /**
   * Optional bearer token secret for `TRANSCRIPTION_URL` (`VOICE=http`,
   * set via `wrangler secret put TRANSCRIPTION_TOKEN`). Never written to
   * `wrangler.toml`, logged, or returned in responses/errors.
   */
  TRANSCRIPTION_TOKEN?: string;

  /**
   * Optional model name forwarded as the `model` multipart field by the `http`
   * transcription engine (e.g. `whisper-1` for OpenAI, `whisper-large-v3` for Groq).
   */
  TRANSCRIPTION_MODEL?: string;

  /**
   * Whether the `http` transcription engine sends Parachute extension fields
   * (`diarize`, `context`). Defaults to `true`; `"false"` disables them for
   * strict OpenAI-compatible APIs (OpenAI, Groq).
   */
  TRANSCRIPTION_HTTP_EXTENSIONS?: string;

  /**
   * Where the `docs` MCP tool reads Parachute's docs (T-476, src/docs.ts): an http(s) base URL, or `off`. Unset:
   * https://parachute.computer. A personal door may point it at its owner's copy of the site; the tests point it at a
   * closed local port so nothing reaches the network.
   */
  PARACHUTE_DOCS_URL?: string;

  /**
   * Semantic-search off switch (C2, EXPERIMENTAL). Explicit `"true"`/`"false"`
   * string in wrangler `[vars]` (declared in BOTH blocks, not left unset —
   * unlike self-host's unset-means-on default, cloud states the toggle
   * explicitly so an operator can see + flip it). Only the literal string
   * `"false"` (case-insensitive, trimmed) disables the provider — every other
   * value, including unset, is enabled. When disabled: zero Workers AI embed
   * calls, `query-notes { semantic: true }` answers `semantic_unavailable`
   * exactly like a vault with no provider configured.
   */
  EMBEDDINGS_ENABLED?: string;

  // --- vars (wrangler [vars] / secrets) ---
  /** Identity Worker origin — token `iss` pin + JWKS/revocation fetch base. */
  ISSUER_ORIGIN: string;
  /**
   * Where a person finds their connection URL: the app front door
   * (`https://my.parachute.computer` in production). Named in the seeded
   * Connect-your-AI guide. Unset → ISSUER_ORIGIN (the old behaviour).
   */
  CONSOLE_PUBLIC_ORIGIN?: string;
  /**
   * Where a person opens the Parachute app in a browser (T-476): the origin whose identity worker serves the app's
   * web build (`https://my.parachute.computer` in production; the identity worker's own origin on staging). A write's
   * reply builds its `link` on it and vault-info names it. Unset (a personal door, which serves no web app): no
   * links, and vault-info says `app: null`. On Parachute Cloud, the same value as the identity worker's APP_ORIGIN
   * (test-bun/app-origin.test.ts holds the two together).
   */
  APP_ORIGIN?: string;
  /**
   * ADDITIVE set of extra `iss` values to accept beyond ISSUER_ORIGIN
   * (comma-separated origins; trailing slashes/blanks tolerated). Unset/empty →
   * the single-ISSUER_ORIGIN exact match this worker has always enforced.
   * scope-guard unions this set with `hubOrigin`, and the signature verify runs
   * FIRST regardless of `iss` — so widening the set never weakens the gate. Its
   * only purpose is a box/app reachable under several of the hub's OWN origins
   * at once (P0.1: acceptance is set-tolerant ahead of app.parachute.computer;
   * the discovery advertisement still names only ISSUER_ORIGIN).
   */
  ALLOWED_ISSUERS?: string;
  /** Subdomain base for hostname routing: <name>.<VAULT_BASE_DOMAIN>. */
  VAULT_BASE_DOMAIN: string;
  /** Default per-tenant storage cap in bytes (string in wrangler vars). */
  CAP_BYTES?: string;

  /**
   * The money switch (T-318), shared with the identity worker: only the literal
   * "paid" enforces the `frozen` floor; unset / anything else is the open beta,
   * where no vault refuses a write as `plan_required` (caps.ts writesFrozen).
   */
  BILLING_MODE?: string;

  /**
   * The deployed version (wrangler `[version_metadata]`, both scopes). Tags the
   * health counters (health.ts) so the report can compare before and after a
   * deploy. Absent in tests and bare configs → "unversioned".
   */
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };

  /** Deploy environment. TEST_JWKS is honored only when this is "test". */
  ENVIRONMENT?: string;

  /**
   * Server-wide operator bearer (optional). Mirrors bun-vault's
   * VAULT_AUTH_TOKEN: a matching bearer authenticates as admin against any
   * vault. Used by conformance tests that exercise the REST shape without
   * standing up the Identity Worker's JWKS. Honoured only when ENVIRONMENT is
   * test, staging or development, and logged on every use (auth.ts
   * operatorTokenHonoured, T-576): production refuses it even if set.
   */
  VAULT_AUTH_TOKEN?: string;

  /**
   * Test seam: a static JWKS (JSON string) injected so the auth matrix can run
   * without a live Identity Worker. When set, scope-guard validates against
   * this local key set and treats the revocation list as empty. Never set in
   * production — real deploys fetch keys from ISSUER_ORIGIN.
   */
  TEST_JWKS?: string;
  /**
   * T-668 3.1: the identity worker's `Push` entrypoint (wrangler.toml `[[services]] binding = "PUSH"`,
   * `entrypoint = "Push"`). The outbox drain hands it due notification events (push-outbox.ts). Unbound (the test
   * pool, a door without a sender): nothing is sent and the outbox is emptied as it comes due.
   */
  PUSH?: { deliver(req: { vault: string; events: unknown[] }): Promise<{ pushing: boolean; results: { id: string; kind: string; retry: boolean }[] }> };
}
