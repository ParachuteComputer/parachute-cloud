/**
 * Telling a vault that tokens ended (T-668 C-2): the one push every revoke and disconnect path uses.
 *
 * The revocation list (`/.well-known/parachute-revocation.json`) is how every vault learns a token ended, but a
 * vault reads it through a 60 s cache, and a live stream authenticates once, when it opens: an SSE stream lives up to
 * 15 minutes, a WebSocket until the vault's next sweep. So whoever ends a token also pushes its jti straight to each
 * vault it could reach (`POST /api/internal/keys/revoke`, first-party only): that vault refuses it on its very next
 * request and closes the live sockets and streams opened with it at once (vault-do.ts handleKeyRevoke).
 *
 * Used by: revoking an app key (account-keys.ts revokeAppKey); every Disconnect of an OAuth app — the account API
 * (`DELETE /account/vaults/<v>/connections/<client>`), the console's button, a vault's statements list
 * (oauth-connections.ts disconnectAndTell); a token an app gives back (`/oauth/revoke`, with the ended rows of its
 * refresh family); and a refresh token used twice, whose whole family ends (oauth-token.ts revokeFamilyOf). Each
 * ended token is told to every vault of the account its scopes reach and every vault they name (a member's token
 * names a vault someone else owns), each push a first-party hop minted as that vault's owner
 * (oauth-connections.ts tellVaultsTokensEnded). Not here: a reconnect retiring the same app's earlier connection
 * (retireSupersededConnections: a replacement, and a push would hold the consent redirect), and sign-out-everywhere
 * and account delete (identity's own sign-out paths; a deleted account's vaults close). Their tokens are refused on
 * new requests through the revocation list's minute, but their open streams and attachment tickets live out their own
 * time (≤15 min, ≤30 min).
 *
 * A failed push only delays the refusal to the revocation list's minute; it never fails the revoke itself. Ids and
 * status codes only are logged.
 */
import type { OAuthDeps } from "./oauth-shared.ts";
import { ACCESS_TOKEN_TTL_SECONDS } from "./tokens.ts";
import { mapBounded } from "./map-bounded.ts";
import { callVaultApi } from "./vault-call.ts";

export interface EndedToken {
  jti: string;
  /** ISO: the vault forgets the jti once its token would have expired anyway. */
  expires_at: string;
}

/** An OAuth token row about to end, with the scopes that say which vaults it reaches. */
export interface PresentableToken extends EndedToken {
  scopes: string;
}

export const REVOKE_PUSH_TIMEOUT_MS = 3000;
/** Pushes in flight at once: an account-wide Disconnect can name many vaults × tokens. */
export const REVOKE_PUSH_CONCURRENCY = 6;

export interface RevokePush {
  vault: string;
  token: EndedToken;
  /** Whose first-party hop carries it: the vault's owner (a member's token is told to a vault someone else owns). */
  owner?: string;
}

/**
 * Push each ended token to its vault, a few at a time, each with its own timeout (started when it is sent). True when
 * every vault said it heard (nothing to tell counts as told). `event` names the log line of a push that failed.
 */
export async function pushTokenRevokes(db: D1Database, deps: OAuthDeps, userId: string, pushes: readonly RevokePush[], event: string): Promise<boolean> {
  const one = async ({ vault, token, owner }: RevokePush): Promise<boolean> => {
    try {
      const res = await callVaultApi(db, deps, {
        userId: owner ?? userId,
        vaultName: vault,
        method: "POST",
        apiPath: "/api/internal/keys/revoke",
        verb: "admin",
        jsonBody: { jti: token.jti, expires_at: token.expires_at },
        signal: AbortSignal.timeout(REVOKE_PUSH_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
      if (!res.ok) console.warn(`event=${event}_push_failed vault=${vault} status=${res.status}`);
      return res.ok;
    } catch {
      console.warn(`event=${event}_push_failed vault=${vault}`);
      return false;
    }
  };
  return (await mapBounded(pushes, REVOKE_PUSH_CONCURRENCY, one)).every(Boolean);
}

/**
 * The rows of a refresh family that a revoke just ended (`revoked_at` set) whose access token may still be presented
 * (minted within an access token's life, unexpired). Read AFTER the revoke, so a rotation that committed just before
 * it is caught, and a row minted after it (live) never is.
 */
export async function endedFamilyTokens(db: D1Database, familyId: string, now: Date, jti: string | null = null): Promise<PresentableToken[]> {
  const since = new Date(now.getTime() - ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString();
  // `jti`: the row that was revoked, included even when its family_id column is empty (the row's own jti is its family).
  return (
    (
      await db
        .prepare("SELECT jti, expires_at, scopes FROM tokens WHERE (family_id = ? OR jti = ?) AND revoked_at IS NOT NULL AND created_at > ? AND expires_at > ?")
        .bind(familyId, jti ?? familyId, since, now.toISOString())
        .all<PresentableToken>()
    ).results ?? []
  );
}

/**
 * The tokens of `clientId` for `userId` that a revoke stamped at exactly `now` ended (read after it), whose access token
 * may still be presented (minted within an access token's life).
 */
export async function tokensEndedAt(db: D1Database, userId: string, clientId: string, now: Date): Promise<PresentableToken[]> {
  const since = new Date(now.getTime() - ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString();
  return (
    (
      await db
        .prepare("SELECT jti, expires_at, scopes FROM tokens WHERE user_id = ? AND client_id = ? AND revoked_at = ? AND created_at > ? AND expires_at > ?")
        .bind(userId, clientId, now.toISOString(), since, now.toISOString())
        .all<PresentableToken>()
    ).results ?? []
  );
}

/**
 * The tokens of `clientId` for `userId` whose access token could still be presented: minted within an access token's
 * life (an older access token from before a refresh included) and not yet expired. Older rows' access tokens have run
 * out; the revocation list covers their refresh side. Read BEFORE the disconnect revokes the rows.
 */
export async function presentableTokens(db: D1Database, userId: string, clientId: string, now: Date): Promise<PresentableToken[]> {
  const since = new Date(now.getTime() - ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString();
  return (
    (
      await db
        .prepare("SELECT jti, expires_at, scopes FROM tokens WHERE user_id = ? AND client_id = ? AND created_at > ? AND expires_at > ?")
        .bind(userId, clientId, since, now.toISOString())
        .all<PresentableToken>()
    ).results ?? []
  );
}
