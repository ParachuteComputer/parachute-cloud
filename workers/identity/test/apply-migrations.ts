import { applyD1Migrations, env } from "cloudflare:test";
import { getActiveSigningKey } from "../src/signing-keys.ts";

// Setup files run once per worker, OUTSIDE isolated storage — so the schema
// and an initial RSA-2048 signing key persist across all tests while each
// test's own row writes roll back (avoiding per-test RSA keygen latency under load).
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
await getActiveSigningKey(env.DB);
// The other door's database (T-476 cross-door tests): the same schema, its own rows.
await applyD1Migrations(env.DB_DOOR, env.TEST_MIGRATIONS);
await getActiveSigningKey(env.DB_DOOR);
