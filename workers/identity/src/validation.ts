/**
 * Shared input validation for the console + auth surfaces. Kept in its own module
 * so both `console.ts` and `auth-handlers.ts` use the same rules without importing
 * each other.
 */

// Deliberately permissive, structural email check (a real MX/verification step is
// the magic-link flow itself). Rejects the obvious non-addresses.
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const PASSWORD_MIN = 8;

/** Trim + lowercase — the canonical form for lookups + magic-link keys. */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * A name as a person writes it: 1 to 40 characters you can see, no line breaks or control or format characters (it
 * goes into a mail's subject), and not "You" (the app's word for the reader). Null when it isn't one.
 */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (/(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return null;
  const x = raw.trim().replace(/ +/g, " ");
  const n = [...x].length;
  if (n < 1 || n > 40 || /^you$/i.test(x)) return null;
  if (/(?![‌‍])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(x)) return null;
  return x;
}

