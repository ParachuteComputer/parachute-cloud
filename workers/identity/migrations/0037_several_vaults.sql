-- Several vaults (T-476; Aaron's five calls, 11-30): what a person says of their vaults, for their AI, and what they
-- let their AI do in a vault shared with them on this door.
--
-- vault_words: one row per (person, vault). `label` is one line in the person's own words on what the vault is for;
-- `main` marks the one vault where a thing of theirs goes when nobody said where. The account door's connect brief
-- and list-vaults repeat both (vault-words.ts). `vault_ref` is a vault's name on this door (names are unique here),
-- or `<name>@<door host>` for a vault on another door. A hint, never authority: the door calls a vault main only
-- when nobody else is in it, and nothing here opens or closes a vault.
--
-- vault_members.ai_can: what the member lets their AI do there, as door_memberships.ai_can (0036) does for a vault on
-- another door. Read until they allow writing, once, for that vault; never more than `can`; joining again starts at
-- read (vault-members.ts accept). Until now an AI didn't reach a vault shared on this door at all.
--
-- Additive: one new table, one column with a default. An older worker reads neither.
CREATE TABLE vault_words (
  user_id    TEXT NOT NULL,
  vault_ref  TEXT NOT NULL,
  label      TEXT,
  main       INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, vault_ref)
);

ALTER TABLE vault_members ADD COLUMN ai_can TEXT NOT NULL DEFAULT 'read' CHECK (ai_can IN ('read', 'write'));
