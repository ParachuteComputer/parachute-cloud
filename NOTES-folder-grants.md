# Folder-scoped grants (`paths`) on the Cloud door

Status: **not implemented here; blocked by branch base, missing sibling checkouts, and environment limits.** No source or test files were modified.

## Blockers observed in this workspace

1. **Wrong base commit (missing PR #561).**
   - `HEAD` (`mts/run-wpygp4oy`) is at `3046dd5` (same as `origin/door/0.9`, local `uni/door-09-core-bump`, and local `uni/door-folder-grants`).
   - `origin/uni/door-09-core-bump` is at `b6f44b1`, two commits ahead (`ffb49ea`, `b6f44b1`). Those commits bump `scripts/core-source.env` and `scripts/door-suite-source.env` from `505ce9f30efed20a2c1dc89d9a7918ea772fe5c9` to `3374297e39a210c5c10ab8b9e1ddd6cd59f54fec`, add `NOTES-door-bump.md`, pass `scopedPaths: null` in `cloud-scope.ts`, `live/subscribe.ts`, `mcp.ts`, and `vault-do.ts`, and add the fail-closed `paths` refusals in `workers/vault/src/grants.ts` (`handleGrants` returns `400`, `grantInForce` returns `null`).
   - Because this run forbids `git commit`, `push`, `reset`, or `stash`, the workspace could not be moved onto `b6f44b1`, and no commits were made.

2. **Missing sibling checkouts and dependencies.**
   - `/home/agi/Code/wt/` contains only `mts-wpygp4oy` and `wknd`; `../parachute-core`, `../parachute-hub`, and `../parachute` are absent.
   - `scripts/materialize-vault-core.sh` writes to `$ROOT/../parachute-core` and `scripts/materialize-door-contract.sh` writes to `$ROOT/../parachute-hub` (both outside this folder), conflicting with the rule to work only inside this folder.
   - `package.json`, `workers/vault/package.json`, and `workers/identity/package.json` hardcode those sibling `file:` paths.
   - `node_modules/` is absent, `tsc` is not on `PATH`, and `bun test test-bun` hit `EROFS` on `/home/agi/.bun/install/cache/.bunx-1002/typescript@latest/package.json`.

3. **Core `3374297e` was not readable here.**
   - Because `packages/vault/core` is not materialized inside this folder, core `3374297e`'s `grants.ts`, `rest/scope.ts`, `mcp-scope.ts`, `live/`, and `scoped_paths` APIs could not be read. Cloud enforcement code was not guessed or written without reading core first.

## Verified Cloud surface to wire (audited at `3046dd5`)

Once branched from `origin/uni/door-09-core-bump` (`b6f44b1`) with `../parachute-core` (`3374297e`), `../parachute-hub` (`39a998f0`), and `node_modules` available, read core's `grants.ts` and `scoped_paths` helpers first, then wire and test every path below before lifting the refusals in `handleGrants` and `grantInForce`:

- **Auth and grant narrowing**
  - `workers/vault/src/auth.ts`: `AuthResult` currently has `scoped_tags: string[] | null` (L78) and no `scoped_paths`; `KNOWN_PERMISSION_KEYS` (L534) is `["scoped_tags", "principal_pubkey", "acts_for", "app_key", "grant", "skills_pin"]`. Per `NOTES-door-bump.md` in `ffb49ea`, core `3374297e` also mentions `permissions.needs`, which `auth.ts` currently rejects as unknown (`401`). Confirm whether this slice enables `permissions.needs` or keeps refusing it.
  - `workers/vault/src/grants.ts`: `narrowToGrant` (L108–116) must pass `reach.paths` (once `grantReach(g).paths` is enforced on every path below) rather than dropping it. Keep `handleGrants` (`400`) and `grantInForce` (`null`) fail-closed until every path is covered.
  - `workers/vault/src/vault-do.ts:1525` and `:4357` call `grantInForce(this.store, grant, grant)` (assuming grant id equals key name), while `live/subscriptions.ts:171` calls `grantInForce(store, k.grant, k.keyName)`. Verify whether any folder-scoped grant can differ from its key name.

- **Shared scope helpers**
  - `workers/vault/src/cloud-scope.ts`: `tagScopeFor` (L45), `scopeVisibility` (L22), `idVisibility` (L27), `isTagScoped` (L37), and `scopeQueryParams` (L60) currently handle only tag roots (and `skillsPin`). In `ffb49ea`, `tagScopeFor` passes `null` as `expandTokenTagScopeNow`'s 3rd argument (`scoped_paths`). Decide whether folder-only or tag+folder scopes carry `scopedPaths` on `TagScopeCtx` and how `noteVisible` / `idVisibility` / `scopeVisibility` enforce them using core's helpers.

- **REST and `/view` and `/vault` landing**
  - `workers/vault/src/vault-do.ts`:
    - `scopeOf` (L2670–2676): builds `TagScopeCtx` from `auth.scoped_tags` only.
    - `restDispatch` (L1790 `briefAuth`, L1812 `if (auth.scoped_tags)` gating `grantedRestGate`, L1837 `isScoped`, L1867 `restAuth`).
    - `restScopeGate` (L1757 `typeWriteShort`).
    - `grantedRestGate` (L2374–2455): `wasPublished` check (L2419) uses `noteWithinTagScope` only; verify every allowed route (`/notes`, `/notes/<id>`, attachments, `retry-transcription`, `PUT .../transcript`, `/storage/upload`, `GET /storage/*`, `/versions`, `/tags`, `/writers`, `/attachments/*`, `/subscribe`, `/vault`, `/applets/check`) respects `paths` as core does, and confirm `/notes` aggregate/link-presence refusals apply to path-scoped keys too.
    - `GET /api/skills` (L1963): checks `auth.scoped_tags !== null`.
    - `GET /api/vault` (L2110–2117): strips `config` and `transcription.minutes_remaining` based on `auth.scoped_tags`.
    - `/vault` landing (L1640) and `scopedStats` (L2637–2640): currently checks `auth.scoped_tags || auth.skills_pin` and passes `scopedCountFilterWithSkillsPin` without paths.
    - `GET /view/<idOrPath>` (L1488): checks `vauth.scoped_tags === null`.
    - `handleStorage` (L7326–7345): checks `tagScope.raw !== null || Boolean(tagScope.skillsPin)` and calls `noteVisibleWithSkillsPin` without paths.
  - `workers/vault/src/rest/history.ts`: `handleDeletedNotes` (L50) and `handleWriters` (L74) check `tagScope.raw !== null` / `scope.raw !== null`.
  - `workers/vault/src/rest/doctor.ts`: `deep` check (L23) checks `tagScope.allowed !== null || Boolean(tagScope.skillsPin)`; `doctorScopeWithSkillsPin` (L32).
  - `workers/vault/src/tag-change-guard.ts`: `cloudTagHolders` (L34–37) reads `grantReach(g).types` only. Check whether core `3374297e` expects anything different for path-scoped grants.

- **MCP**
  - `workers/vault/src/mcp.ts`: multiple `auth.scoped_tags` checks (L324, L370, L381, L464, L541, L604, L647, L703, L735, L870, L873, L895, L933, L956, L1411, L1510).
  - `scopedTools` (L867–903) calls `applyTagScopeWrappers` (where `ffb49ea` passes `scopedPaths: null`) and `shapeRecordSurface` (`tagVisible`).
  - `narrowedSearch` (L735, L765) and `toolOpts` (L695–715): pass `scopedPaths` on minted tickets and ensure search/query/list counts and results filter by path as core does.

- **WebSocket auth, re-auth, SSE, and live fan-out**
  - `workers/vault/src/live/ws-subscribe.ts`: `WsAttachment` (L59–91) stores `grant`, `keyName`, `scoped`, `skillsPin`, but no `scopedPaths`.
  - `workers/vault/src/live/subscribe.ts`: `handleSubscribe` (L44–82) passes `scopedPaths: null` in `ffb49ea` and checks only `tagScope.raw`.
  - `workers/vault/src/live/subscriptions.ts`: `SubscriptionManager` (`keyed`, `closeGrantsNotTheKeys` at L169–173) forwards `register` args to `LiveHub`; verify `LiveHub` receives `scopedPaths` (or equivalent from core `3374297e`).
  - `workers/vault/src/vault-do.ts`: `authenticatePendingSocket` (L5199, L5215, L5243), `reauthReadySocket` (L5287, L5294 — drift check compares only `grant` and `scoped_tags`, not `scopedPaths`), `registerWsSub`, and `prepareSocket` (L5352, where `ffb49ea` passes `scopedPaths: null`).

- **Attachment tickets and staged finalize**
  - `workers/vault/src/attachment-tickets.ts`: `attachment_tickets` and `staged_uploads` tables (L242–243, L263–272) store `grant_id` and `scoped_tags` with no `scoped_paths` column; `takeValidTicket` (L543–568) checks `ticket.scopedTags` and `ticket.skillsPin` only.
  - `workers/vault/src/vault-do.ts`: staged create (L4306), staged finalize (L4357, L4367–4372, L4462), and streamed attachment upload (L4700) store and check `scopedTags` only. Note that a record moved out of `food/` between ticket mint/upload and spend/finalize must be refused.

## Verification status in this workspace

- `scripts/materialize-vault-core.sh` and `scripts/materialize-door-contract.sh`: **not run** (both write outside this folder to `../parachute-core` and `../parachute-hub`).
- `tsc --noEmit`: **not run** (`tsc` is not on `PATH` and `node_modules/` is absent).
- Vault `vitest`: **not run** (`node_modules/` and sibling checkouts are absent).
- `bun test test-bun`: **ran and exited 0 only because piped through `grep`/`tail`**; actual summary was `286 pass`, `37 fail`, `4 errors` across `324` tests in `41` files (`115.62s`). Observed failures in the captured tail were due to missing sibling checkouts (`../parachute-core`, `../parachute-hub`, `../parachute`), missing `workers/identity/node_modules/@noble/curves/secp256k1.js`, and `EROFS` on `/home/agi/.bun/install/cache/.bunx-1002/typescript@latest/package.json`. Earlier lines were truncated by `tail -n 80`, so not all 37 failures and 4 errors were inspected.

## Required tests (not yet written)

Once unblocked on `b6f44b1` with materialized core `3374297e`:

- One failing-first test per enforcement path for `paths: ["food/"]`:
  - REST read/write/create/update/delete/move (into and out of `food/`).
  - MCP tools (read, write, attachment mint/inline, `query-records`/`search`, `vault-info`, `api-brief`).
  - WebSocket auth, re-auth (including rejecting `scopedPaths` changes), hibernation wake (`prepareSocket`).
  - Live fan-out (both WS and SSE, including a record moved into or out of `food/`).
  - Attachment tickets (upload and download spend, including after moving the note out of `food/`).
  - Staged finalize (including after moving the note out of `food/`).
  - Search, query, list, `/vault` landing, `GET /api/vault`, and `GET /api/doctor` filtering with no leaked counts.
- Negative cases on every path:
  - Record outside `food/`.
  - Symlink-like path.
  - `../` traversal path (e.g. `food/../other/note`).
  - Case and prefix tricks (e.g. `Food/`, `food`, `foodie/`).
- Confirm rollback note in `NOTES-door-bump.md` is updated once `grants.paths` rows can actually be stored (rolling back to `505ce9f3` would ignore `grants.paths` and widen any stored folder-scoped grant).
