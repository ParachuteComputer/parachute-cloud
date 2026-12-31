# Personal door bump notes: core `505ce9f3` -> `3374297e`

This note covers moving `parachute-cloud` `door/0.9` from `parachute-core` `505ce9f3` (v0.9.1) to `3374297e` (`origin/next`, still v0.9.1).

## Schema migrations

- `SCHEMA_VERSION` stays `35` (`READABLE_SCHEMA_VERSION` stays `35`).
- `EXPORT_FORMAT_VERSION` stays `4`.
- No new D1 migrations in `workers/identity/migrations/` (last stays `0043_users_signed_out_at.sql`).
- `deploy/personal/deploy.sh` (`schema-guard.sh`) will see target schema `35` on an already-upgraded door, so no `--confirm-schema-upgrade` prompt or forced pre-upgrade export is expected.
- Two additive, unnumbered SQLite changes exist in core:
  - `types.max_versions INTEGER` (`ensureTypeHistoryCap` in `packages/vault/core/src/schema.ts`), checked by `unnumberedStepsDone`. It runs once on first open after upgrade. **Not one-way**: `505ce9f3` ignores the column (`loadSchemaConfig` selects only `name, fields, parents, origin`). Rolling back leaves vaults openable, and per-type history caps stop being enforced until going forward again.
  - `grants.paths TEXT` (`ensureGrantsTable` in `packages/vault/core/src/grants.ts`), added lazily when the `grants` table is created or written. **One-way once a grant row carries `paths`**: Cloud now enforces `grants.paths` and `permissions.needs: ["paths"]` (`NOTES-folder-grants.md`). Rolling back to `505ce9f3` would ignore `grants.paths` on rows already stored (though `505ce9f3` still rejects tokens carrying `permissions.needs` with `401`).

## New env or config

- No new env vars, profile fields, wrangler bindings, or secrets for `deploy/personal/`. `packages/vault/core/src/` adds no new `process.env` reads.
- New optional per-type vault config: `max_versions` (integer `1` to `10000`, or `null`; admin only; not allowed on `_default` or built-in types). Set via `PUT /api/types/:name` or MCP `manage-types`.
- New optional `PUT /api/types/:name` query parameters: `if_exists=error` (`409 type_exists`) and `if_field_exists=error` (`409 field_exists`).
- Folder-scoped grant wire fields (`grants.paths`, token `permissions.needs`) are enabled on `workers/vault/` on `uni/door-folder-grants` (see `NOTES-folder-grants.md`). `workers/identity/` is not updated yet, so app-key minting through identity does not send `paths` or sign `permissions.needs` yet.
- Box/CLI-only settings (`PORT`, `PARACHUTE_HUB_PORT`, `server.port`, `EMBEDDING_API_URL` state reporting, `ASSETS_DIR`) do not apply to a Cloud personal door.

## Beyond the 12-30 upgrade (schema 35)

### Active now (inside `packages/vault/core/`)

- **#362 (engine subset only):** `expectVaultId`, `vaultIsNew`, `newVaultIdentity`, `VAULT_ID_SHAPE`, and `readExportManifest` symlink/pipe rejection in `portable-md.ts` / `vault-id.ts`. Cloud's `workers/vault/src/restore.ts` uses `TarImportSource` and does not pass `expectVaultId`.
- **Dotted/namespaced type names (`type-names.ts`):** types with a dot before the first `/` (`<authority>/<name>`) require admin for type writes, rename, merge, migrate, promote, and new parents. `doctor` reports `dotted_type_name`.
- **Type history caps (`types.max_versions`):** non-admin writes that would lower a record's effective version cap return `403 insufficient_scope`; compaction trims over-limit records.
- **Scoped-key and conformance hardening:** tag-scoped keys can no longer read or restore version history (`403 tag_scope_violation` / MCP refusal); `POST /api/types/:name/conformance` filters to visible records; scoped stats use indexed lookups (#361); `GET /api/types/:name` and `/effective` include subtypes under `/` without parents outside scope.
- **Links and `file:` rejection:** `file:` URIs are rejected as links out (like `javascript:`, `data:`, `vbscript:`); `links.point` escapes `\|` in tables and emits `link_not_pointed` when unpointable; `renameTag` resyncs links and handles `[[_tags/old\|label]]`; shared `markdown-ranges.ts` code-span/fence scanner; link scopes survive renames/restores (#355); type inheritance `unique`/override fixes (#349).
- **Strict `PATCH` tags:** `PATCH` with `tags` as a plain array is now `400 invalid_request` (hint names `{add, remove}`) except on upsert (`if_missing: "create"`).
- **Batch delete route:** `POST /api/records/delete` (up to 500 refs, all-or-nothing lookup; `erase_history: true` requires admin).
- **Hidden user types:** excluded from `embeddableClause` (not embedded on new writes/sweeps); hiding a type deletes its `note_vectors`; meaning/hybrid search emits `hidden_type_no_vectors`.
- **Search additions:** `similarity` cosine score on meaning/hybrid hits; `superseded_by` on search rows (up to 5 newest, scope-filtered); MCP `query-records {semantic: true}` now honors `type`, `exclude_type`, and hidden types.
- **Transactional type creation:** `becomesType` replaces `holdTypes`/`markTypes`, so a type row is created inside the record's write transaction only when the record lands.
- **Kit v2.5 skill and docs files (#327):** `pages-and-applets` adds `theme-and-looks.md` and `change-your-frame.md` and updates `applet-parts.md` and `applet-examples.md`.

### Not active on a Cloud personal door yet

- **#362 hub parts** (`DELETE /account/vaults/<v>/membership`, invite roles) live in `packages/hub/`, not `packages/vault/core/`. Cloud's `workers/identity/` is unchanged.
- **#363** (restore hints) and **#364–#367** (daemon/CLI port resolution, `status`, `restart` `/health` check, CLI symlinked `TMPDIR` tests) live in `packages/cli/`, `packages/hub/`, and `packages/vault/src/`, outside `packages/vault/core/`.
- **Folder-scoped grants (#356):** enforced in `workers/vault/` on `uni/door-folder-grants` (see `NOTES-folder-grants.md`), but not yet wired in `workers/identity/` (`POST /account/keys` does not pass `paths` or sign `permissions.needs`).
- **DO embedding drain:** `workers/vault/src/vault-do.ts` still calls `chunkNoteContent` (not `chunkNoteForEmbedding`) and does not yet call `dropHiddenTypeVectors` during sweeps (so records of types hidden before upgrade keep old vectors until re-wired).
- **Brief/vault-info hooks:** Cloud does not yet pass `brief: true` to `buildVaultProjection` (to omit hidden types from the connect-time brief) or `grantId` to `handleVault` (for `grant` on `GET /api/vault`).
- **`POST /api/vault/tidy`:** box SQLite-file-only route; not implemented for DO SQLite.
- **`EMBEDDING_API_URL` state reporting:** box-only; Cloud uses Workers AI.
- **Consent-page type scoping / BYOP (#346, #353):** lives in `packages/hub/`, not `workers/identity/`.

## Compatibility fixes made with this bump

- `workers/vault/src/cloud-scope.ts`: pass `null` as the new required `scoped_paths` 3rd argument to `expandTokenTagScopeNow`.
- `workers/vault/src/live/subscribe.ts` and `workers/vault/src/vault-do.ts`: pass `scopedPaths: null` to `prepareLiveSubscription`.
- `workers/vault/src/mcp.ts`: pass `scopedPaths: null` to `applyTagScopeWrappers`.
- `workers/vault/src/grants.ts` and `workers/vault/test/typed-keys.test.ts`: refuse `paths` in `PUT /api/grants/:id` (`400`) and fail closed in `grantInForce` if a stored grant has `paths !== null` (so REST, MCP, live subscriptions, attachment tickets, and staged uploads all fail closed), with regression tests covering REST, live WebSocket, and upload/download tickets.
- `workers/vault/test/mcp-skills.test.ts`: drop removed `markTypes` import/call (built-in `parachute/skill` already lives in `types` from schema 34) and add `theme-and-looks.md` and `change-your-frame.md` to the expected `pages-and-applets` resource list.
- `workers/vault/test/engine-upgrade.test.ts`: assert the additive `types.max_versions INTEGER` column on `types` and compare the rest of the DDL byte-for-byte against `ROLLBACK_ENGINE_DDL` (`0b4905b9`).
- `package.json`: bump `0.0.8-rc.321` -> `0.0.8-rc.322`.

## Follow-ups to note

- `workers/identity/` support for folder-scoped grants (`paths` + `permissions.needs`) is a separate follow-up; `workers/vault/` enforcement lives on `uni/door-folder-grants` (`NOTES-folder-grants.md`).
- `workers/vault/src/vault-do.ts` can adopt `chunkNoteForEmbedding`, `dropHiddenTypeVectors`, `buildVaultProjection({ brief: true })`, and `handleVault({ grantId })` separately.
- `test/door-parity` (`scripts/door-parity.sh`) was not run in this sandbox (needs nftables / user namespace sandbox); run it in CI or on a host that supports it before deploying.
