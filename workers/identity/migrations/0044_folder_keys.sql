-- Folder-scoped keys (docs/SPEC-1.0-grants.md §7.3, S15): the JSON list of folder prefixes a one-vault typed key
-- is held to beside its types (its grant, filed at the vault, holds the rules); NULL for a key with no folder limit.
-- Nullable and additive: an older worker never reads it, and a rollback leaves it in place.
ALTER TABLE app_keys ADD COLUMN paths TEXT;
