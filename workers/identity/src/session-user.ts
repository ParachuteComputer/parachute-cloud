/**
 * Resolve the logged-in user for a cookie-bearing request. Shared by the console
 * (`console.ts`) and the security/auth handlers (`auth-handlers.ts`) — its own
 * module so neither has to import the other.
 */
import { findActiveSession, parseSessionCookie, type Session } from "./sessions.ts";
import type { OAuthDeps } from "./oauth-shared.ts";
import { isDoorGuest } from "./door-gate.ts";
import { getUserById, type User } from "./users.ts";

export async function sessionAndUser(
  db: D1Database,
  req: Request,
  deps: OAuthDeps,
): Promise<{ session: Session; user: User } | null> {
  const sessionId = parseSessionCookie(req.headers.get("cookie"));
  if (!sessionId) return null;
  const session = await findActiveSession(db, sessionId, deps.now?.() ?? new Date());
  if (!session) return null;
  const user = await getUserById(db, session.userId);
  // A single-owner door's guest has no browser session (none is ever made for one: door-gate.ts). The second lock:
  // if one existed, it would open nothing here.
  if (!user || (await isDoorGuest(db, deps, user))) return null;
  return { session, user };
}

export async function sessionUser(db: D1Database, req: Request, deps: OAuthDeps): Promise<User | null> {
  return (await sessionAndUser(db, req, deps))?.user ?? null;
}
