-- 0036: one person, two doors (T-476, sharing, second slice). Six additive tables; nothing existing changes.
--
-- A door that trusts another door's issuer (a single-owner door set to "Let people sign in with Parachute Cloud",
-- TRUSTED_ISSUERS) lets an invited member in on that issuer's signed statement (door-statements.ts):
--
-- door_identities       Who a guest account here is at the door that vouched for them: (issuer, subject) is their
--                       account there. Written once, when their first invite is accepted; every later statement is
--                       matched on it, never on the address alone (an address can change hands at the other door).
-- door_guests          The accounts that are guests of this door: made by an accepted invite, never the owner. An
--                       account listed here is never taken for the owner, whatever else is true of it (door-gate.ts).
-- door_statements_seen  A statement is spent once: sha256(issuer + " " + jti), kept past its expiry, then swept.
-- door_invite_passes    The 6-digit code the owner passes on beside the link where the door can't mail (only its hash),
--                       and how many wrong tries it has had. An invite accepted with a key needs it; five wrong tries
--                       close the invite.
CREATE TABLE door_identities (
  issuer     TEXT NOT NULL,
  subject    TEXT NOT NULL,
  user_id    TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (issuer, subject)
);

CREATE TABLE door_guests (
  user_id    TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE door_statements_seen (
  id         TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);

CREATE TABLE door_invite_passes (
  invite_id TEXT PRIMARY KEY,
  pass_hash TEXT NOT NULL,
  tries     INTEGER NOT NULL DEFAULT 0
);

-- The other side: the door a person's account lives at (Parachute Cloud, CROSS_DOOR) keeps what other doors shared
-- with them (door-shares.ts):
--
-- door_invites      An invite at another door, told to this one by that door's signed notice. The address is kept only
--                   as a hash with a fixed prefix: this door stores no address of someone with no account here. (It
--                   is not secret from this door: whoever holds a list of addresses can test them against the hash.)
--   door            the other door's issuer origin (who signed the notice)
--   invite_id       the invite's id at that door
--   email_hash      sha256("parachute-door-invite:" + the invited address, lowercased)
-- door_memberships  A vault on another door this account is a member of. The other door decides at every request
--                   (it mints the member's token); this row is only what to list and where to forward.
CREATE TABLE door_invites (
  id         TEXT PRIMARY KEY,
  door       TEXT NOT NULL,
  invite_id  TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  vault      TEXT NOT NULL,
  from_name  TEXT,
  name       TEXT NOT NULL,
  can        TEXT NOT NULL CHECK (can IN ('read', 'write')),
  state      TEXT NOT NULL CHECK (state IN ('open', 'accepted', 'closed')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  closed_at  TEXT,
  UNIQUE (door, invite_id)
);
CREATE INDEX door_invites_to ON door_invites (email_hash, state);
CREATE INDEX door_invites_door ON door_invites (door, created_at);

CREATE TABLE door_memberships (
  user_id    TEXT NOT NULL,
  door       TEXT NOT NULL,
  vault      TEXT NOT NULL,
  name       TEXT NOT NULL,
  can        TEXT NOT NULL CHECK (can IN ('read', 'write')),
  from_name  TEXT,
  created_at TEXT NOT NULL,
  ended_at   TEXT,
  -- What the person lets their AI do there: read until they allow writing, once, for this vault (Aaron, 11-30:
  -- "a vault shared with you starts at Read for your AI"). Never more than `can`. Joining again starts at read.
  ai_can     TEXT NOT NULL DEFAULT 'read' CHECK (ai_can IN ('read', 'write')),
  PRIMARY KEY (user_id, door, vault)
);
