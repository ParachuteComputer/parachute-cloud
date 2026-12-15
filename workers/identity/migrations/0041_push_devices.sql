-- Push devices and mutes (T-668 3.1): the Unified Notifications plan's schema/push.sql, as one migration.
--
-- A `push_devices` row is one way to reach one device of one person: an RFC 8030 push endpoint and the RFC 8291 keys
-- the device made. Nothing in a row is a message. Registered only by Parachute's own app (push-routes.ts), and an
-- endpoint never moves between people (UNIQUE; the route refuses another person's). `quiet_until` is set by a 429.
-- A `push_mutes` row is a person's "don't push from this vault" (source '') or "from this source in this vault"
-- (source = the write stamp's via, `key:<name>`). A muted notification is still written and listed in the vault.
--
-- Additive: an older identity worker never reads them. An account's rows go with it: deleted when the account asks
-- to be deleted (no more pushes during the undo window) and again in the purge (account-delete.ts), and the foreign
-- keys cascade from `users` as a third line. A vault's mutes go when the vault is purged (vault-delete.ts).
CREATE TABLE IF NOT EXISTS push_devices (
  id            TEXT PRIMARY KEY CHECK (length(id) = 22),          -- 128 random bits, base64url
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform      TEXT NOT NULL CHECK (platform IN ('web', 'android', 'ios', 'macos', 'linux', 'windows')),
  label         TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80), -- "Chrome on Pixel 9", shown in Settings
  endpoint      TEXT NOT NULL UNIQUE
                  CHECK (length(endpoint) <= 1024 AND endpoint LIKE 'https://%'),
  p256dh        TEXT NOT NULL CHECK (length(p256dh) = 87),          -- 65-byte P-256 point, base64url
  auth          TEXT NOT NULL CHECK (length(auth) = 22),            -- 16-byte secret, base64url
  key_id        TEXT NOT NULL CHECK (length(key_id) BETWEEN 1 AND 16), -- which of the sender's VAPID keys
  visible_only  INTEGER NOT NULL DEFAULT 0 CHECK (visible_only IN (0, 1)), -- 1: browsers; never sent read or signal
  detail        TEXT NOT NULL DEFAULT 'preview' CHECK (detail IN ('none', 'sender', 'preview')),
  client_id     TEXT NOT NULL,                                      -- the first-party client that registered it
  created_at    INTEGER NOT NULL,                                   -- ms
  renewed_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL CHECK (expires_at > renewed_at),   -- 60 days after the later of a renewal and an accepted push
  last_ok_at    INTEGER,                                            -- last 2xx from the push service
  fail_count    INTEGER NOT NULL DEFAULT 0 CHECK (fail_count >= 0), -- consecutive failures; reset on a 2xx
  quiet_until   INTEGER CHECK (quiet_until IS NULL OR quiet_until > 0) -- ms; set by a 429
);
CREATE INDEX IF NOT EXISTS push_devices_by_user   ON push_devices (user_id, expires_at);
CREATE INDEX IF NOT EXISTS push_devices_by_expiry ON push_devices (expires_at);

CREATE TABLE IF NOT EXISTS push_mutes (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vault_id    TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT '' CHECK (length(source) <= 96), -- '' is the whole vault
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, vault_id, source)
) WITHOUT ROWID;
