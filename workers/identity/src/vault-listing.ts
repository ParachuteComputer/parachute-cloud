/**
 * `GET /account/vaults/<vault>/listing` (T-476, a vault made later): which vaults the person has now, asked by their
 * own Parachute app with a token it already holds. The app holds one token per vault (aud `vault.<name>`) and no
 * account token, so a vault the person makes later (in the console, on another device, by an AI) never reached it.
 *
 * Who may ask is who may say a vault's words (vault-words.ts handleVaultWords): a token the person's own Parachute
 * holds for that vault (vault-members.ts ownParachuteSubject), else their own account token. Never an app they
 * connected or the account door's connection. The vault named must be theirs or one they are in.
 *
 * The answer is `list-vaults`' own shape (account-mcp.ts), so the app reads it with the parser it already has, as
 * a connection given every vault at write sees it, without `covered` (the app reads `covered: "all"` as admin): `vaults` (the vaults they own, as resolveCoverage lists them) and
 * `shared` (vaults shared with them on this door, and on other doors when CROSS_DOOR is on). Names, levels and where
 * to allow writing only: no usage, ids, emails or who shared what.
 */
import { requireAccount } from "./account-api.ts";
import { ACCOUNT_TOKEN_AUDIENCE } from "./account-auth.ts";
import { withAnyOrigin } from "./account-keys.ts";
import { toWrite } from "./account-mcp.ts";
import { ACCOUNT_TOKEN_CLIENT_ID } from "./account-token.ts";
import { aiLevel, doorMembershipsFor, doorSharePage, doorVaultRef } from "./door-shares.ts";
import { jsonResponse, type OAuthDeps } from "./oauth-shared.ts";
import { validateAccessToken } from "./tokens.ts";
import { ownParachuteSubject, sharedVaultsFor } from "./vault-members.ts";
import { aiLevelHere, sharedHereFor, sharedVaultPage } from "./vault-words.ts";
import { getVault, isActiveVault, listActiveVaultsForOwner, memberLevel } from "./vaults.ts";

const json = (status: number, body: unknown) => withAnyOrigin(jsonResponse(body, status, { "cache-control": "no-store" }));
const err = (status: number, error: string, message: string) => json(status, { error, message });
const notTheirs = () => err(403, "insufficient_scope", "which vaults a person has is theirs to read in Parachute, not an app's or a connection's");

/** A good token this door issued for something other than the account (an app's vault token, say): refused as not
 *  the person's, not as a bad token. An account token's own 401 (suspended, deleted, claimed since) stands. */
async function isOtherLiveToken(db: D1Database, req: Request, deps: OAuthDeps): Promise<boolean> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return false;
  try {
    const aud = (await validateAccessToken(db, m[1]!, deps.issuer)).payload.aud;
    return (Array.isArray(aud) ? aud[0] : aud) !== ACCOUNT_TOKEN_AUDIENCE;
  } catch {
    return false;
  }
}

/** What `list-vaults` answers a connection given every vault at write, names and levels only. */
export async function listingFor(db: D1Database, deps: OAuthDeps, userId: string) {
  const vaults = (await listActiveVaultsForOwner(db, userId)).map((v) => ({ name: v.name }));
  const here = new Map((await sharedHereFor(db, userId)).map((m) => [m.vault, m]));
  const shared: Record<string, unknown>[] = (await sharedVaultsFor(db, deps, userId)).map((v) => {
    const m = here.get(v.name);
    if (!m) return { name: v.name, level: v.level };
    return {
      name: v.name,
      vault: v.name,
      level: aiLevelHere(m),
      ...(m.can === "write" && m.ai_can !== "write" ? { to_write: toWrite(sharedVaultPage(deps, v.name)) } : {}),
    };
  });
  if (deps.crossDoor) {
    for (const m of await doorMembershipsFor(db, deps, userId)) {
      shared.push({
        name: m.vault,
        vault: doorVaultRef(m),
        door: m.door,
        level: aiLevel(m),
        ...(m.can === "write" && m.ai_can !== "write" ? { to_write: toWrite(doorSharePage(deps, m)) } : {}),
      });
    }
  }
  return { vaults, ...(shared.length ? { shared } : {}) };
}

export async function handleVaultListing(db: D1Database, req: Request, deps: OAuthDeps, vaultName: string): Promise<Response> {
  // The person: a token their own Parachute holds for this vault, else their own account token (never an app's).
  let sub = await ownParachuteSubject(db, req, deps, vaultName);
  if (!sub) {
    const auth = await requireAccount(db, req, deps, "read");
    if (!auth.ok) return auth.response.status === 401 && (await isOtherLiveToken(db, req, deps)) ? notTheirs() : withAnyOrigin(auth.response);
    if (auth.clientId !== ACCOUNT_TOKEN_CLIENT_ID) return notTheirs();
    sub = auth.accountId;
  }
  const found = await getVault(db, vaultName);
  const vault = found && isActiveVault(found) ? found : null; // a soft-deleted vault (T-700 F3) is not found here
  const mine = !!vault && vault.ownerUserId === sub;
  if (!vault || (!mine && (await memberLevel(db, sub, vaultName)) === null)) return err(404, "vault_not_found", `you have no vault named "${vaultName}"`);
  return json(200, await listingFor(db, deps, sub));
}
