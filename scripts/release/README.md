# scripts/release: how cloud reaches production now

Production deploys from `door/0.9` (Cloud's trunk from the 0.9 move on, Aaron 11-14), through a sealed job card that
runs `prod-job.sh`: a short-lived key per job on Aaron's card, never a standing key in GitHub. `deploy-prod.yml` has no
working key: its `CLOUDFLARE_API_TOKEN` was refused on 11-17 (run 43926429495, code 10000). The CI staging token has
been invalid since 10-28.

| File | What it is |
|---|---|
| `prod-job.sh` | Ships the commit that staging proved to both production workers. It runs `deploy-prod.sh` unchanged (health gate, D1 migrations, the vault worker, then identity, propagation wait; vault before identity since T-641, so an old vault never meets the new identity's `skills_pin` tokens), then read-only checks and `smoke-prod.ts`. If anything fails, it rolls both workers back to the versions production ran before (identity first, then vault), except in forward-only vault mode (below). The header lists the arguments, the env inputs (`EXPECT_LIVE_*`, `PROD_LIVE`, `HEALTH_GATE_ACK` for a worse finding already judged not this deploy's, `FORWARD_ONLY_VAULT`, `PROD_VAULT_SCHEMA`) and exit codes. |
| `bunx` | A shim first on PATH while a job runs `deploy-*.sh`, `staging-bootstrap.sh` and `health-report.ts`. Each `bunx wrangler` call gets its own child key (`d1` → d1-write, `r2` → r2-admin, the rest → workers-scripts-write). On the production account `wrangler deploy` becomes `versions upload` plus `versions deploy`, because the sealed workers key may not re-PUT custom domains. On the Parachute Staging account (no zone, so no custom domain) it stays a plain `wrangler deploy --env staging`. |
| `check-triggers.sh` | Refuses a release whose routes, custom domains, crons or Durable Object migrations differ from the live commit, because the shim can't deploy those. |
| `cutover-mcp-routes.sh` | One-shot T-573 cutover helper for removing `my.parachute.computer/mcp*` and `my.parachute.computer/.well-known/oauth-protected-resource/mcp*` from `parachute-vault-do`. Verifies those exact two routes are the only trigger diff from `PROD_LIVE`, deletes/restores them under a sealed `workers-routes-write` child key, and drives `prod-job.sh` with `CUTOVER_DROP_MCP_ROUTES=1` (identity first → delete 2 routes → vault deploy → `EXPECT_MY_MCP=account bun scripts/smoke-prod.ts`; rollback restores the 2 routes FIRST, then rolls back workers). The card's payload must allow `workers-routes-write` (Zone Workers Routes edit on parachute.computer; pin `CF_ZONE_ID`, or the key also needs Zone read). Once production runs PR #496, the normal `prod-job.sh` path takes over again and this mode retires. |
| `version-at-100.py` | Reads the version at 100% from `wrangler deployments status --json`. |

## Production from b77fc25 to schema 35: two releases (T-592 S7-1)

Production runs `b77fc25` (vault schema 32, every snapshot format 1). It reaches `door/0.9`'s schema 35 in two
releases, never one: the T-573 route cutover and forward-only vault mode each have their own rollback order, so
`prod-job.sh` refuses `CUTOVER_DROP_MCP_ROUTES=1` with `FORWARD_ONLY_VAULT=1`. Between them, every vault gets a
format 2 backup that a schema 32 worker can still restore, kept aside before the one-way step.

**Release A: `5a69034`, the route cutover (schema 32, identity first).** C-1 (#523): whole-vault exports and the
nightly snapshot are format 2; the engine pin is still schema 32, so this release can roll back like any other.
Staging must have proven `5a69034` (its `SUMMARY.txt`, with `PASS door-contracts`).

```sh
# on the card (payload: d1-write + workers-scripts-write + workers-routes-write; CF_ZONE_ID set)
PROD_LIVE=b77fc25 \
  bash scripts/release/cutover-mcp-routes.sh run <cloud checkout at 5a69034> 5a69034 <evidence dir> <staging evidence dir>
```

It deploys identity, deletes the two `my.parachute.computer/mcp*` routes, deploys the vault, and runs `smoke-prod.ts`
with `EXPECT_MY_MCP=account` (`cutover-mcp-routes.sh` above). Exit 0, then write down the two version ids it shipped
(`<evidence dir>`) and the time it finished (`A_AT`, ISO UTC).

**Between the releases: a format 2 backup of every vault, kept aside.**

1. Wait for the snapshots. The nightly sweep (04:00 UTC) takes a vault's snapshot only when its plan would keep it
   (vault-do.ts `takeSnapshot`, `wouldRetain`): a paid vault gets one the next night, a free vault (one rolling
   weekly) only in the next ISO week. So wait at least one full week after `A_AT`. `POST /ops/snapshot-run` with
   `{"vault": "<name>"}` re-runs one vault, under the same plan rule.
2. Check coverage (read-only D1, production identity). Both numbers must be equal, and `live_vaults` under 500: one
   nightly sweep takes at most `SNAPSHOT_RUN_CAP` (500) vaults, so above that a night does not cover the fleet.

   ```sql
   SELECT COUNT(*) AS live_vaults,
          SUM(EXISTS (SELECT 1 FROM vault_snapshots s WHERE s.vault_name = v.name AND s.taken_at >= '<A_AT>')) AS format2_backed_up
     FROM vaults v JOIN users u ON u.id = v.owner_user_id
    WHERE v.deleted_at IS NULL AND u.deleted_at IS NULL;
   ```

   `vault_snapshots` is the sweep's mirror of each vault's R2 manifest; a snapshot taken after `A_AT` is format 2.
3. Copy the backups aside: every vault's newest `vault-<name>/snapshots/<ts>.tar` and its `<ts>.files.json` from the
   production bucket to a place no worker writes (another bucket, or off Cloudflare). GFS retention prunes snapshots
   as new ones land, and after Release B every new one is written by the schema 35 engine. Record the object count
   beside `format2_backed_up`.

**Release B: `door/0.9` at schema 35 (forward-only vault).** The pinned engine (`scripts/core-source.env`) moves
every vault it wakes from 32 to 35, for good. Staging must have proven the commit.

```sh
# on the card (payload: d1-write + workers-scripts-write)
PROD_LIVE=5a69034 EXPECT_LIVE_VAULT=<A's vault version> EXPECT_LIVE_IDENTITY=<A's identity version> \
FORWARD_ONLY_VAULT=1 PROD_VAULT_SCHEMA=32 \
  bash scripts/release/prod-job.sh <cloud checkout at the B sha> <B sha> <evidence dir> <staging evidence dir>
```

`PROD_LIVE=5a69034` makes `check-triggers.sh` compare against Release A, so B carries no route change
(`bash scripts/release/check-triggers.sh . 5a69034 <B sha>` must print "unchanged" for both workers). On a failure
after the vault deployed, the job rolls back identity only and exits 5: fix forward on `door/0.9` (below). After B,
move `PROD_LIVE`'s and `PROD_VAULT_SCHEMA`'s defaults in `prod-job.sh` to B's commit and 35. B adds the vault's `PUSH`
binding to identity's `Push` entrypoint, which Release A's identity doesn't export; `workers/vault/wrangler.toml`
explains why that order is inferred to deploy and only fails when called (the outbox retries).

## A release that moves the vault's schema forward (forward-only vault, T-700 C-2)

C-2's engine moves the vault Durable Object's SQLite schema from 32 to 35. A vault that has booted the new engine is
migrated for good, and an older vault worker can't read it, so rolling the vault worker back would break every vault
that woke up in between. Such a release runs with `FORWARD_ONLY_VAULT=1`:

- The vault worker is never rolled back once it deployed. Any failure rolls back identity alone (the new vault takes
  the old identity's tokens), and the job stops with exit 5 and prints the next step: fix the vault forward on
  `door/0.9`, let staging prove it, run the job again with `EXPECT_LIVE_VAULT` set to the vault's version now.
- If identity can't be proven back, exit 4 as before, with the by-hand line for identity only.
- The job requires the mode: it reads `SCHEMA_VERSION` from the pinned core's `schema.ts` and refuses (exit 2,
  nothing changed) when that is above `PROD_VAULT_SCHEMA` (what production's vault runs, default 32) and
  `FORWARD_ONLY_VAULT` isn't 1. It also refuses a pinned schema below `PROD_VAULT_SCHEMA`: that is a vault rollback
  by another name. After C-2 ships, move the default in `prod-job.sh` to 35 (until then, pass `PROD_VAULT_SCHEMA=35`).
- `test-bun/cutover-mcp-routes.test.ts` rehearses it (fake wrangler, curl, sealed CLI; the real `deploy-prod.sh`).

The staging job runs the same shim through `deploy-staging.sh`, then every suite on that one deploy. Since T-432 staging
is on its own account (Parachute Staging, `scripts/staging-account.env`), so the job runs under that account's standing
window with no card of its own; production keeps one card per deploy.

- **Staging job and suites:** `staging-train-job.sh` in the T-478 worktree (`~/Code/wt/cloud09-deploy/tools/`, copied
  from T-413's `~/Code/wt/cloud-train`). It writes the `SUMMARY.txt` that `prod-job.sh` requires. Since T-700 C-0
  `prod-job.sh` also requires a `PASS door-contracts` line (`scripts/door-parity.sh` passing on the staged commit):
  the staging job must run it and write that line, or every production release refuses.
- **Card line and payload:** `~/Code/wt/cloud09-deploy/CARD.md`, `tools/prod-09-job.sh` (the env inputs) and
  `tools/job-prod-09.json`.
- **Harness:** `tools/test/prod-job.test.sh` in the same worktree. It runs the real `deploy-prod.sh` with fake
  wrangler, curl, sealed CLI and smoke-prod, through every outcome (the health-gate ack among them).

## Rolling production back past typed keys (T-476)

Any rollback to a commit before door/0.9's T-476 stack (#437) can serve a typed key as a whole-vault key at its level
until it expires: those vault workers don't know a typed key's grant (`permissions.grant`). That includes
`prod-job.sh`'s own rollback: the new identity worker is live for up to the job's window before it rolls back, and a
typed key made then lasts a year. The risk is small but real. So before any manual rollback, and after any such
rollback (prod-job's included), count the live typed keys on the identity D1:

```sql
SELECT COUNT(*) FROM app_keys WHERE types IS NOT NULL AND revoked_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
```

If it isn't 0, end them in D1. These are the two D1 updates `DELETE /account/keys/<name>` makes, for every live typed
key (the endpoint also tells the vault at once and ends the grant there; here the vault learns from the revocation
list). Tokens come first, because their subquery reads `app_keys`:

```sql
UPDATE tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE revoked_at IS NULL AND jti IN (SELECT jti FROM app_keys WHERE types IS NOT NULL AND revoked_at IS NULL);
UPDATE app_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE types IS NOT NULL AND revoked_at IS NULL;
```

Every identity worker, old or new, lists a token with `revoked_at` as revoked, so this works after the rollback too.
A vault refuses the key from its next revocation-list refresh. Then count again; it must be 0. Owners lose those keys
and make new ones, under new names, after the next upgrade (a revoked key's name can't be used again). The alternative is to roll back only to #437 or later, which refuse a
typed key outright.

`deploy/personal/end-typed-keys.sh` is for one own-Cloudflare door, and only while its new identity worker is still
live. After a rollback, an older worker's key list has no `types`, so the script finds nothing and passes.

