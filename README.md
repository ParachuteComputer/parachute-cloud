# Parachute Cloud

Parachute's hosted vault: sign up, get a vault, connect your AI. It runs on Cloudflare Workers, run by Unforced
Development LLC. The engine is the same `@openparachute/core` a self-hosted Parachute box runs, so an app or AI
connection works the same against either.

- **Console and sign-in:** [`cloud.parachute.computer`](https://cloud.parachute.computer); the app at
  `my.parachute.computer`, and one address for your AI at `my.parachute.computer/mcp`.
- **Vaults:** `my.parachute.computer/vault/<name>` (REST, MCP at `/mcp`, live queries, attachments, export). The old
  host `u.parachute.computer` still answers for clients that use it; nothing gives it out.

## How it is built

**One Durable Object per vault.** The DO's own SQLite is the vault, with core behind a `Database`-shaped shim. The
DO is the tenant boundary, and a vault nobody is using sleeps and costs only its storage.

| Path | What it is |
|---|---|
| `workers/vault/` | The vault worker (`parachute-vault-do`): the Vault DO and the edge router. REST, MCP, SSE and WebSocket live queries, R2 attachments, export, published pages at `/view`. |
| `workers/identity/` | The identity worker (`parachute-identity`): the OAuth issuer, the console and the app it serves, `/account/*` and the account MCP door, Stripe billing, the operator admin and the ops crons. D1 `parachute-identity`. |
| `workers/app-redirect/`, `workers/notes-redirect/` | Two tiny redirects for old addresses. |
| `deploy/personal/` | The same two workers deployed to your own Cloudflare account, for one owner. |
| `scripts/` | Deploy, smoke and ops scripts; the engine and app pins (`core-source.env`, `spa-source.env`). |
| `scripts/release/` | Production deploys: `prod-job.sh` on a sealed card. |
| `test-bun/` | Repo-level checks: config, pins, deploy scripts, and the backwards-compatibility lock. |

The design of record is `parachute.computer/design/2026-07-02-vault-cloud-serverless-design.md`.

## Branches and releases

`door/0.9` is the trunk: Cloud on the 0.9 engine. Branch from it and open PRs against it. Production deploys from it
through `scripts/release/prod-job.sh`; staging is its own Cloudflare account (`scripts/deploy-staging.sh`).
`CLAUDE.md` has the rules that matter when changing anything here.

## Develop

```sh
bash scripts/materialize-vault-core.sh && bash scripts/materialize-door-contract.sh
bun install
bun run test && bun run typecheck                       # repo-level checks (test-bun/)
cd workers/vault && bun run typecheck && bun x vitest run
cd workers/identity && bun run typecheck && bun x vitest run
bash scripts/door-parity.sh                             # the door contracts, against both workers
```

## Existing users come first

Every route, OAuth flow, MCP tool name and D1 migration a client already uses stays until 1.0 says otherwise.
`workers/vault/test/backwards-compat.test.ts` and `test-bun/backwards-compat.test.ts` hold the old names, routes,
migrations and Durable Objects; the identity worker's conformance suite holds the OAuth flows. When one goes red, put
the old way back rather than changing the test.

## License

AGPL-3.0.
