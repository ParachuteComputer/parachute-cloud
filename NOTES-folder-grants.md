# Folder-scoped grants (`paths`) on the Cloud door

Status: **implemented in `workers/vault/` and `workers/identity/` (including Codex r1 fixes N1 and N2 on top of `6677f3c`, plus round 5 staged-finalize fixes on top of `b0a13499`), awaiting verification commands that require `../parachute-hub` and installed `node_modules`.**

## Design

Cloud reuses core `3374297e`'s folder-grant implementation (`/home/agi/Code/wt/parachute-core/packages/vault/core/`) and mirrors the box door (`packages/vault/src/`):

- **Grant validation & storage (`workers/vault/src/grants.ts`):**
  - `handleGrants` lifts the `400` refusal on `paths`; `checkDoorGrant` validates `paths` via core's `foldersProblem` (1–16 plain ASCII prefixes ending in `/`, no empty/`.`/`..` segments, no `\` or `%`, no leading/trailing segment spaces, no hidden/`.parachute/`/`Parachute/`/`Applets/`/`Components/`, no ASCII-case duplicates, no nested folders).
  - `GET /api/grants`, `GET /api/grants/<id>`, and `PUT /api/grants/<id>` responses use `grantView` (omitting `paths` when `null`) and `showGrant` (safe on unreadable rows). `grantInForce` still uses `getGrant` so unreadable rows fail closed (`null`).
  - `grantInForce` lifts the `paths !== null` refusal.
  - `narrowToGrant` enforces `JSON.stringify(auth.grant_needs ?? []) === JSON.stringify(grantNeeds(g))` (returning `401 grant_needs_mismatch` on mismatch) and sets `scoped_paths: reach.paths` alongside `scoped_tags: reach.types`.
- **`permissions.needs` & `AuthResult` (`workers/vault/src/auth.ts`):**
  - Imports `GRANT_FEATURES` and `GRANT_ID_RE` from `@openparachute/core/src/grants.js`.
  - Adds `needs` to `KNOWN_PERMISSION_KEYS` and parses `permissions.needs` fail-closed (`parseNeedsFromPermissions`, matching `packages/vault/src/auth.ts`): requires `grant`, non-empty unique array of known `GRANT_FEATURES`, sorted.
  - Adds optional `scoped_paths?: string[] | null` and `grant_needs?: string[] | null` on `AuthResult`.
  - `permissions.needs: ["paths"]` also keeps rollbacks to `505ce9f3` fail-closed for new tokens (that worker rejects unknown `needs` with `401`). Rolling back to `505ce9f3` while a stored grant row holds `paths` would ignore `grants.paths` on any token lacking `needs`, so `NOTES-door-bump.md` marks `grants.paths` one-way once stored.
- **Shared scope helper (`workers/vault/src/cloud-scope.ts`):**
  - `tagScopeFor(store, roots, paths = null)` passes `paths` to `expandTokenTagScopeNow` (which returns a `TagScopeSet` carrying `.paths`).
  - If `roots` is empty with `paths`, returns a `TagScopeSet` with `denyAll = true` and `paths`.
  - If `expandTokenTagScopeNow` returns `null` for non-empty `roots` with `paths`, returns a `TagScopeSet` with `.paths = [...paths]` (still enforcing folders and matching `tag-scope-fail-closed.test.ts` when `paths === null`).
  - `idVisibility` now passes `{ id: noteId, tags }` to `noteVisibleWithSkillsPin` so core can look up `notes.path` when checking visibility by id (`nearTraversable`, `ambiguityVisible`).
- **REST & vault surfaces (`workers/vault/src/vault-do.ts`):**
  - `scopeOf(auth)` passes `auth.scoped_paths ?? null` into `tagScopeFor`.
  - `restDispatch` passes `scopedPaths: auth.scoped_paths ?? null` on both `briefAuth` and `restAuth`.
  - `handleApiBrief`, `handleNotes`, `handleRecordsRest`, `handleTags`, `handleVault`, `handleFindPath`, `handleAppletCheck`, `handleDoctor`, `scopedStats` (`/vault` landing), `handleStorage`, `handleTranscriptWriteBack`, `/notes/:id/versions`, and `grantedRestGate`'s `wasPublished` check all receive the `TagScopeSet` carrying `.paths` (core enforces `inFolders` / `inFoldersSql` / `assertNewPathInFolders` / `assertMoveInFolders` / `folderPlace` / `scrubTagCountsForPrivateTags` / `tagRuleSql`).
  - `GET /view/<idOrPath>`, `GET /api/skills`, `GET /api/writers`, `GET /api/export`, `GET /api/history/deleted`, `GET /api/doctor`, `GET /api/notes?aggregate...`, and `GET /api/notes?has_links=true` keep existing typed-key gates (so folder-scoped grants get the same stranger/empty/403 behavior).
- **MCP (`workers/vault/src/mcp.ts`):**
  - `projectionFor`, `guideTagsFor`, `overrideVaultInfo`, `visibleTools`, and `scopedTools` (`tagVisible`) pass `auth.scoped_paths ?? null` to `tagScopeFor`.
  - `connectionReachFor` passes `auth.scoped_paths ?? null` to `connectionReach`.
  - `toolOpts` passes `folders: [...auth.scoped_paths]` to `generateMcpTools`.
  - `applyTagScopeWrappers` receives `scopedPaths: auth.scoped_paths ?? null`.
  - `withTriState` attaches `scopedPaths: [...auth.scoped_paths]` to every `CloudAttachmentTicket` minted via MCP (`wrappedTicketProvider.put`) or stored inline (`wrappedStoreUpload`).
  - `narrowedSearch` filters through `vis` (built from `effectiveScope`, carrying `TagScopeSet.paths`) and refuses cursors for tag-scoped keys.
- **WebSocket, hibernation wake, SSE, and live fan-out (`workers/vault/src/live/ws-subscribe.ts`, `subscribe.ts`, `vault-do.ts`):**
  - `WsAttachment` adds optional `scopedPaths?: string[] | null` (version remains `1`; `parseAttachment` rejects non-array / non-string-element values).
  - `handleSubscribe` (SSE) passes `scopedPaths: scopeFolders(tagScope.allowed)` to `prepareLiveSubscription`.
  - `authenticatePendingSocket` passes `grant`, `keyName`, and `scopedPaths` to `prepareSocket` and persists `scopedPaths` on the ready attachment.
  - `reauthReadySocket` closes with `4403` when `scoped_paths` differs from `att.scopedPaths` (including reordering, widening, or narrowing).
  - `prepareSocket` re-checks `grantInForce` when `att.grant` is set, verifies `att.scopedPaths ?? null` matches `liveGrant.paths ?? null` (returning `"grant-ended"` → `4401` on mismatch or missing grant), refuses `scopedPaths !== null` with `scoped === null`, and passes `scopedPaths` into `prepareLiveSubscription`.
  - Core's `LiveHub.liveSubsFor` (`core/src/live/fanout.ts`) already re-reads `grants.get(sub.grant)?.paths ?? null` on every event and re-expands `expandTokenTagScopeNow`.
- **Attachment tickets, streamed upload, and staged finalize (`workers/vault/src/attachment-tickets.ts`, `vault-do.ts`):**
  - Adds optional `scopedPaths?: string[]` to `CloudAttachmentTicket` and `scopedPaths: string[] | null` to `StagedUploadRecord`.
  - Adds additive `scoped_paths TEXT` columns via `ALTER TABLE` to both `attachment_tickets` and `staged_uploads` and an additive `skills_pin TEXT` column to `staged_uploads` in `DoAttachmentTicketProvider.ensureTable()` (plus `skillsPin` on `StagedUploadRecord` / `putStaged` / `rowToStaged`).
  - `takeValidTicket` and `registerUpload` share `resolveAllowedTicketFolders` (verifying `deps.grantInForce`, reading the live grant via `getGrant`, failing closed if missing/inactive, if `liveGrant.paths` differs from `cloudTicket.scopedPaths`, or if `liveGrant.paths !== null` without `scopedTags`) and check `noteVisibleWithSkillsPin` with `tagScopeFor(..., folders).allowed`.
  - `registerUpload` re-checks the live grant, folder/tag scope, `skills_pin`, and optional `beforeCommit` synchronously inside the same `transaction(deps.store.db, ...)` as `addAttachment` (covering ticket upload, streamed upload, staged finalize, and MCP `add-attachment`), deleting the uploaded R2 object and throwing `UploadScopeDeniedError` (`404` on all three HTTP routes) if scope changed during body streaming, digest hashing, or transcription-availability checks.
  - `vault-do.ts` wires `grantInForce` into `storeUpload`, `uploadStoreDeps`, and `staged finalize`, passes `auth.skills_pin` on streamed uploads, restores `staged.skillsPin` on `staged finalize`, and rebuilds the finalizing caller's scope via `this.scopeOf(auth)` inside `beforeCommit` so hierarchy changes during async R2 checks cannot leave a stale `scope.allowed`.
  - `POST /api/attachments/staged` stores `scopedPaths` and `skillsPin`, `POST /api/attachments/stream` attaches `scopedPaths` and `skillsPin` to the ticket, and `POST /api/attachments/staged/:ticketId/finalize` re-checks `liveGrant.paths` against `staged.scopedPaths`, `scope.allowed`, `staged.skillsPin`, and `tagScopeFor(store, staged.scopedTags, stagedFolders)` before returning even an idempotent result, and again (rebuilding `this.scopeOf(auth)` for the finalizer and passing `staged.skillsPin` on the reconstructed ticket) inside the commit transaction.
- **Identity account keys (`workers/identity/src/account-keys.ts`, `vault-grants.ts`, `migrations/0044_folder_keys.sql`):**
  - Migration `0044_folder_keys.sql` adds nullable additive `paths TEXT` on `app_keys` (matching `0034_typed_keys.sql`).
  - `POST /account/keys` accepts `paths`, rejects it without `types`, on multi-vault keys, with `on_behalf_of: true`, or when core's `foldersProblem(body.paths)` fails, preserves folder order (first folder is default placement), signs `permissions.needs: ["paths"]` via `grantPermissions`, files `paths` in `PUT /api/grants/<name>`, and stores `paths` in `app_keys`.
  - `GET /account/keys` and `GET /account/vaults/<v>/statements` include `paths` only when present (omitted for non-folder keys). Revoking a folder-scoped key ends its filed grant as for any typed key (`typesOf(row)`).

## Path matching semantics (from core `folders.ts`)

- ASCII case-insensitive prefix match ending in `/`: `FOOD/eggs` matches `["food/"]`, while `food`, `foodie/tart`, `food-private/cake`, pathless records, and Unicode case-folding tricks (`wİki/` vs `wiki/`, `wiKi/` vs `wiki/`) do not.
- Traversal (`..` segments, NUL bytes) is rejected by core's `validatePath` on writes and by `handleStorage` (`403`) on `/api/storage/*`.
- Wikilinks from an in-folder note to an out-of-folder note (`food/link-to-other` → `[[other/secret]]`) are not resolved, counted, or expanded.

## Tests written

- `workers/vault/test/folder-grants.test.ts` (new):
  - Grant filing (`PUT`/`GET` valid & invalid `paths`, omitting `paths` when absent).
  - `permissions.needs` validation (valid `["paths"]`, missing/empty/unknown/duplicate/non-array/null, `needs` without `grant`, `needs: ["paths"]` on non-folder grant → `401 grant_needs_mismatch`).
  - REST read/write/default placement/move/delete/batch atomicity/no-oracle `not_granted`/storage traversal/`/view`/`/vault`/landing/`/types`/`/api` brief/writers/skills/export/doctor/history/aggregate/`has_links`.
  - Negative cases: outside folder, `food`, `foodie/`, `food-private/`, pathless, wrong type inside `food/`, symlink-like note wikilinks, `../` and backslash traversal, ASCII case-insensitivity vs Unicode case-folding tricks.
  - MCP `initialize` instructions, `query-notes`, `query-records`, `create-note` (default placement + `not_granted` no-oracle), `update-note`, `list-tags`, `vault-info`, `find-path`, `expand_links`, `near`, `versions`.
  - WebSocket auth snapshot, live fan-out (including moves into/out of `food/`), re-auth rejecting changed `scopedPaths` (`4403`), hibernation wake (`__simulateEviction()`), SSE `/api/subscribe`, and `parseAttachment` `scopedPaths` validation.
  - Attachment tickets (mint rejection, spend 404 after moving note out of `food/` or mutating `grants.paths`), streamed upload, transcript write-back, and staged finalize (after move out of `food/` or mutating `grants.paths`).
  - Transactional commit-time race tests (N1): streamed upload (note moved, note retagged, grant `paths` mutated mid-stream), ticket upload (note moved, grant `paths` mutated mid-stream), staged finalize (note moved, grant `paths` mutated, grant revoked during `ATTACHMENTS.head`), and round 5 staged finalize by a narrower credential after a broader credential staged when a subtype leaves the finalizer's hierarchy during `ATTACHMENTS.get` digest verification, asserting `404`, zero attachments, zero R2 objects, `r2Bytes === 0`, and deleted staged row.
  - Round 5 `staged_uploads.skills_pin` tests (N2): additive migration from a `staged_uploads` table lacking `skills_pin`, persistence on `putStaged`/`getStaged`, refusal (`404` + clean abort) when an unpinned admin finalizes after a skill revision change (both before finalize and during `ATTACHMENTS.get` digest verification), and `404` on idempotent retry after a revision change while keeping the already-finalized row and attachment intact.
- `workers/vault/test/typed-keys.test.ts` (updated): replaced the obsolete refusal assertions with folder-grant filing, `grant_needs_mismatch` without `permissions.needs`, live narrowing, and ticket refusal when a stored grant gains `paths`.
- `workers/identity/test/typed-keys.test.ts` (updated, N2): folder-scoped key minting through `POST /account/keys`, `checkDoorGrant` and `grantNeeds` verification of the filed grant and signed `permissions.needs: ["paths"]`, `GET /account/keys` and `GET /account/vaults/<v>/statements` output, revoke ending the grant, vault-admin minting, invalid `paths` rejections before any grant PUT, and vault refusal storing no key.

## Left out / follow-ups

- **Cross-worker identity → vault test:** `workers/identity/test/typed-keys.test.ts` exercises the real identity worker against a `VAULT_SERVICE` stub validated with core's `checkDoorGrant` and `grantNeeds`, because `workers/vault` and `workers/identity` run in separate vitest worker pools (different `jose` majors; `workers/vault` has no D1 or `door-contract`). Full two-worker execution runs via `scripts/door-parity.sh`.
- **Link-scope resolver (`setLinkScopeResolver` / `linkScopeName`):** Cloud still installs no resolver in `buildStore()` or `createCloudDoorHost`, so deferred wikilink healing stays fail-closed (frozen links never heal onto out-of-folder targets).
- **`grant` id vs `keyName` on ticket spend and staged finalize:** `vault-do.ts` falls back to `grant` when no live caller matches `grant` (matching the existing `typed-keys.test.ts` invariant where `grant` equals `keyName`). On `stream`, `storeUpload`, and matching-caller `finalize`, `auth.keyName` is used. Storing `key_name` on `attachment_tickets` / `staged_uploads` is left out; a mismatch fails closed (`404`).
- **`GET /api/vault` and MCP `vault-info` `grant` summary:** Cloud does not pass `grantId` into `handleVault` / `overrideVaultInfo` yet (same as pre-existing `NOTES-door-bump.md` note).
- **`narrowedSearch` recall under `limit`:** same pre-existing behavior as tag-scoped keys (out-of-folder matches can fill the pre-filter page and yield fewer visible hits, never leaking hidden rows or counts).
- **`test/door-parity` (`scripts/door-parity.sh`)** and **`contracts/suites/safety/folder-scope.test.ts`** were not run here.

## Commands that could not run in this sandbox

`../parachute-hub` is absent (and `scripts/materialize-door-contract.sh` writes outside this folder), and `~/.bun/install/cache` is read-only (`bun install --frozen-lockfile` fails with `ENOENT` linking `@openparachute/door-contract` and `EROFS`), leaving `node_modules/.bin` and `vite-node` absent. Run outside the sandbox:

```bash
./scripts/materialize-vault-core.sh
./scripts/materialize-door-contract.sh
bun install
bunx tsc --noEmit
(cd workers/vault && bunx tsc --noEmit)
(cd workers/identity && bunx tsc --noEmit)
(cd workers/vault && bunx vitest run test/folder-grants.test.ts test/typed-keys.test.ts test/unknown-permission.test.ts test/tag-scope-fail-closed.test.ts test/live-frame-parity.test.ts)
(cd workers/identity && bunx vitest run test/typed-keys.test.ts)
bun test test-bun
```
