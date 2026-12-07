# T-592 progress (cloud subtraction phase 1)

Done:
- Audit: nothing in workers/, scripts/, test-bun/, deploy/ or workflows imports root src/. Root wrangler.toml
  (main = src/server.ts, D1 id all zeros since the first commit) and drizzle.config.ts exist only for src/.
- src/__tests__ webhook invariants (signature, stale timestamp, event-id dedup) are already in
  workers/identity/test/billing.test.ts; the rest test Fly/VM code. Nothing to port.
- Backwards-compat locks: workers/vault/test/backwards-compat.test.ts (workerd), test-bun/backwards-compat.test.ts.

Next: delete src/ + root wrangler.toml + drizzle.config.ts, tsconfig/package.json, README, hygiene test, CI comments.
