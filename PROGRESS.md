# T-592 progress (cloud subtraction phase 1)

Done:
- Audit: nothing in workers/, scripts/, test-bun/, deploy/ or workflows imports root src/. Root wrangler.toml
  (main = src/server.ts, D1 id all zeros since the first commit) and drizzle.config.ts exist only for src/.
- src/__tests__ webhook invariants (signature, stale timestamp, event-id dedup) are already in
  workers/identity/test/billing.test.ts; the rest test Fly/VM code. Nothing to port.
- Backwards-compat locks: workers/vault/test/backwards-compat.test.ts (workerd), test-bun/backwards-compat.test.ts.

- Cut: src/ (34 files), root wrangler.toml, drizzle.config.ts, tsconfig.test-bun.json (merged into tsconfig.json), drizzle/hono/stripe root deps.
- README rewritten; worker READMEs' stale Phase-0 status fixed; CLAUDE.md, ci.yml comments; test-bun/repo-shape.test.ts. rc.273.

Next: worker suites, review, PR against door/0.9, CI, merge.
