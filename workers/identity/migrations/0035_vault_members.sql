-- 0035: people on a vault (T-476, sharing by email, first slice). Two additive tables; nothing existing changes.
--
-- vault_invites    One invite by a vault's owner to an email address. The mailed link carries a random code; only its
--                  SHA-256 is kept here. Opening the link shows the invite; joining mails the address a 6-digit sign-in
--                  code (the magic-link row's code, magic-links.ts), and only the account that proves the address can
--                  accept. Seven days; one open invite per (vault, address).
--   id             opaque random id (the owner's handle: take back)
--   vault_id       the vault's immutable id (migration 0020): a vault deleted and its name taken again is never the
--                  invited vault
--   from_user_id   the owner who invited; an invite is good only while that account still owns the vault
--   from_name      what the owner calls themself in the mail and on the invite (their words, 1 to 40 characters)
--   to_email       the address invited (lowercased)
--   name           what the owner calls the person (the name their edits carry; the person can't rename themself)
--   can            'write' (can change) or 'read' (can only read)
--   code_hash      sha256 hex of the link's code
--   state          open | taken_back | accepted | expired
--
-- vault_members    A person on a vault: an account that accepted an invite. Ending, leaving, a handover, a vault
--                  delete or the person's account delete set ended_at; the row stays so their old edits keep the
--                  name they were invited by. A member's reach is checked live on every mint (vaults.ts memberLevel):
--                  the row in force, the vault still the same vault_id AND still owned by owner_user_id, both
--                  accounts live.
CREATE TABLE vault_invites (
  id           TEXT PRIMARY KEY,
  vault_id     TEXT NOT NULL,
  vault_name   TEXT NOT NULL,
  from_user_id TEXT NOT NULL,
  from_name    TEXT,
  to_email     TEXT NOT NULL,
  name         TEXT NOT NULL,
  can          TEXT NOT NULL CHECK (can IN ('read', 'write')),
  code_hash    TEXT NOT NULL UNIQUE,
  state        TEXT NOT NULL CHECK (state IN ('open', 'taken_back', 'accepted', 'expired')),
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  closed_at    TEXT,
  accepted_by  TEXT
);
CREATE UNIQUE INDEX vault_invites_one_open ON vault_invites (vault_id, to_email) WHERE state = 'open';
CREATE INDEX vault_invites_from ON vault_invites (from_user_id, created_at);
CREATE INDEX vault_invites_to ON vault_invites (to_email);

CREATE TABLE vault_members (
  vault_id      TEXT NOT NULL,
  vault_name    TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  name          TEXT NOT NULL,
  can           TEXT NOT NULL CHECK (can IN ('read', 'write')),
  invite_id     TEXT,
  created_at    TEXT NOT NULL,
  ended_at      TEXT,
  ended_how     TEXT CHECK (ended_how IS NULL OR ended_how IN ('ended', 'left', 'handover', 'account_deleted', 'vault_deleted')),
  PRIMARY KEY (vault_id, user_id)
);
CREATE INDEX vault_members_user ON vault_members (user_id);
CREATE INDEX vault_members_name ON vault_members (vault_name);
