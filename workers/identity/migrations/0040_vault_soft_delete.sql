-- Undoable vault delete (T-700 F3): deleting a vault opens a 24-hour window before anything is erased.
--
-- `vaults.deleted_at`              ISO-8601 time of the delete request (NULL = a live vault). The row stays for the
--                                  window, so the name stays reserved; the vault-count limit and every active list
--                                  leave it out (vault-delete.ts names each reader and what it does with the row).
-- `vaults.delete_undo_hash`        sha256 hex of the mailed undo token (the token itself is never stored).
-- `vaults.delete_purge_claimed_at` set once by the hourly purge's claim, before it destroys anything. Undo refuses a
--                                  claimed row, so the claim and the undo agree on ONE atomic point (the account
--                                  delete's 0025 argument, for a vault).
-- `vaults.delete_purge_attempts`   failed purge passes; past a threshold the operator is paged.
--
-- Additive and nullable: an older identity worker reads and writes `vaults` as before and ignores the columns (it
-- would show a soft-deleted vault as live, which the vault itself refuses with 410 until the purge).
ALTER TABLE vaults ADD COLUMN deleted_at TEXT;
ALTER TABLE vaults ADD COLUMN delete_undo_hash TEXT;
ALTER TABLE vaults ADD COLUMN delete_purge_claimed_at TEXT;
ALTER TABLE vaults ADD COLUMN delete_purge_attempts INTEGER;
CREATE INDEX idx_vaults_deleted_at ON vaults(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE UNIQUE INDEX idx_vaults_delete_undo_hash ON vaults(delete_undo_hash) WHERE delete_undo_hash IS NOT NULL;
