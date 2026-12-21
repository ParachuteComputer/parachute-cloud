-- Sign out everywhere, as a time (T-668 D-2): `users.signed_out_at` is the unix second of the account's last
-- "Sign out everywhere" (NULL = never). Deleting sessions and revoking token rows can't reach a stateless credential
-- (the account token has no row and lives ten minutes), so the push routes (push-routes.ts pushCaller) refuse any
-- token issued at or before this second: a credential from before the sign-out can't register a device again.
--
-- Additive and nullable: an older identity worker never reads it, and every existing row reads NULL (no change).
ALTER TABLE users ADD COLUMN signed_out_at INTEGER;
