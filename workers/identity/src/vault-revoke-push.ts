/**
 * Telling a vault that tokens ended (T-668 C-2): the one push every revoke and disconnect path uses.
 *
 * The revocation list (`/.well-known/parachute-revocation.json`) is how every vault learns a token ended, but a
 * vault reads it through a 60 s cache, and a live stream authenticates once, when it opens: an SSE stream lives up to
 * 15 minutes, a WebSocket until the vault's next sweep. So whoever ends a token also pushes its jti straight to each
 * vault it could reach (`POST /api/internal/keys/revoke`, first-party only): that vault refuses it on its very next
 * request and closes the live sockets and streams opened with it at once (vault-do.ts handleKeyRevoke).
 *
 * Used by: revoking an app key (account-keys.ts revokeAppKey), and every Disconnect of an OAuth app — the account API
 * (`DELETE /account/vaults/<v>/connections/<client>`), the console's button, a vault's statements list
 * (oauth-connections.ts disconnectAndTell). A failed push only delays the refusal to the revocation list's minute;
 * it never fails the revoke itself. Ids and status codes only are logged.
 */
import type { OAuthDeps } from "./oauth-shared.ts";
import { ACCESS_TOKEN_TTL_SECONDS } from "./tokens.ts";
import { callVaultApi } from "./vault-call.ts";

export interface EndedToken {
  jti: string;
  /** ISO: the vault forgets the jti once its token would have expired anyway. */
  expires_at: string;
}

export const REVOKE_PUSH_TIMEOUT_MS = 3000;

/**
 * Push each ended token to each vault, all at once, each with its own timeout. True when every vault said it heard
 * (nothing to tell counts as told). `event` names the log line of a push that failed.
 */
export async function pushTokenRevokes(
  db: D1Database,
  deps: OAuthDeps,
  userId: string,
  vaults: readonly string[],
  tokens: readonly EndedToken[],
  event: string,
): Promise<boolean> {
  const one = async (vault: string, t: EndedToken): Promise<boolean> => {
    try {
      const res = await callVaultApi(db, deps, {
        userId,
        vaultName: vault,
        method: "POST",
        apiPath: "/api/internal/keys/revoke",
        verb: "admin",
        jsonBody: { jti: t.jti, expires_at: t.expires_at },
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
  const answers = await Promise.all(vaults.flatMap((v) => tokens.map((t) => one(v, t))));
  return answers.every(Boolean);
}

/**
 * The tokens of `clientId` for `userId` whose access token could still be presented: minted within an access token's
 * life (an older access token from before a refresh included) and not yet expired. Older rows' access tokens have run
 * out; the revocation list covers their refresh side. Read BEFORE the disconnect revokes the rows.
 */
export async function presentableTokens(db: D1Database, userId: string, clientId: string, now: Date): Promise<EndedToken[]> {
  const since = new Date(now.getTime() - ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString();
  return (
    (
      await db
        .prepare("SELECT jti, expires_at FROM tokens WHERE user_id = ? AND client_id = ? AND created_at > ? AND expires_at > ?")
        .bind(userId, clientId, since, now.toISOString())
        .all<EndedToken>()
    ).results ?? []
  );
}
