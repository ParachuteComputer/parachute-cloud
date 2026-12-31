# Folder-scoped grants (`paths`) on the Cloud door

Status: **implemented in `workers/vault/` (code and tests written on top of `b6f44b1`), awaiting verification commands that require `../parachute-hub` and `node_modules`.**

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
  - Adds additive `scoped_paths TEXT` columns via `ALTER TABLE` to both `attachment_tickets` and `staged_uploads` in `DoAttachmentTicketProvider.ensureTable()`.
  - `takeValidTicket` verifies `deps.grantInForce`, reads the live grant via `getGrant`, fails closed (`null` → `404`) if missing/inactive, if `liveGrant.paths` differs from `cloudTicket.scopedPaths`, or if `liveGrant.paths !== null` without `scopedTags`, then calls `noteVisibleWithSkillsPin` with `tagScopeFor(..., folders).allowed`.
  - `POST /api/attachments/staged` stores `scopedPaths`, `POST /api/attachments/stream` attaches `scopedPaths` to the ticket, and `POST /api/attachments/staged/:ticketId/finalize` re-checks `liveGrant.paths` against `staged.scopedPaths`, `scope.allowed`, and `tagScopeFor(store, staged.scopedTags, stagedFolders)` before returning even an idempotent result.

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
- `workers/vault/test/typed-keys.test.ts` (updated): replaced the obsolete refusal assertions with folder-grant filing, `grant_needs_mismatch` without `permissions.needs`, live narrowing, and ticket refusal when a stored grant gains `paths`.

## Left out / follow-ups

- **`workers/identity/`** is not changed here: `POST /account/keys` does not accept `paths` or sign `permissions.needs: ["paths"]` yet.
- **Link-scope resolver (`setLinkScopeResolver` / `linkScopeName`):** Cloud still installs no resolver in `buildStore()` or `createCloudDoorHost`, so deferred wikilink healing stays fail-closed (frozen links never heal onto out-of-folder targets).
- **`grant` id vs `keyName` on ticket spend and staged finalize:** `vault-do.ts` calls `grantInForce(this.store, grant, grant)` (matching the existing `typed-keys.test.ts` invariant where `grant` equals `keyName`). Storing `key_name` on `attachment_tickets` / `staged_uploads` is left out; a mismatch fails closed (`404`).
- **`GET /api/vault` and MCP `vault-info` `grant` summary:** Cloud does not pass `grantId` into `handleVault` / `overrideVaultInfo` yet (same as pre-existing `NOTES-door-bump.md` note).
- **`narrowedSearch` recall under `limit`:** same pre-existing behavior as tag-scoped keys (out-of-folder matches can fill the pre-filter page and yield fewer visible hits, never leaking hidden rows or counts).
- **`test/door-parity` (`scripts/door-parity.sh`)** and **`contracts/suites/safety/folder-scope.test.ts`** were not run here.

## Commands that could not run in this sandbox

`node_modules/` is absent, `tsc` is not on `PATH`, and `../parachute-hub` is absent (and `scripts/materialize-vault-core.sh` / `scripts/materialize-door-contract.sh` write outside this folder, which this run forbids). Run outside the sandbox:

```bash
./scripts/materialize-vault-core.sh
./scripts/materialize-door-contract.sh
bun install
bunx tsc --noEmit
(cd workers/vault && bunx tsc --noEmit)
(cd workers/vault && bunx vitest run test/folder-grants.test.ts test/typed-keys.test.ts test/unknown-permission.test.ts test/tag-scope-fail-closed.test.ts test/live-frame-parity.test.ts)
bun test test-bun
```
