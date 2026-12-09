/**
 * Signed, tamper-proof `requestState` tokens for `io.modelcontextprotocol/files` two-round-trip uploads (T-646).
 *
 * Uses the identity worker's existing RSA-2048 signing keys (`signing-keys.ts`) so verification works across
 * every Worker isolate and survives key rotation (24h retention) without introducing a new secret.
 *
 * Binding (per MCP `io.modelcontextprotocol/files` & MRTR draft spec):
 *   - `purpose: "mcp_file_upload"` + `typ: "mcp-upload-state+jwt"` (strict domain separation from OAuth access tokens)
 *   - `sub`: authenticated account id
 *   - `vault`: target vault name
 *   - `tool`: MCP tool name (`"add-attachment"`)
 *   - `argsHash`: SHA-256 base64url of the canonicalized tool arguments (JSON Schema instance equality: key order
 *     and number spelling like `1` vs `1.0` / `-0` vs `0` normalize identically)
 *   - `ticketId`: single-use staged upload ticket id minted on Call 1
 *   - `exp`: expiry timestamp matching the vault's staged upload state lifetime
 *
 * Security: `requestState` is always < 32,000 ASCII characters (~600 chars) and is NEVER logged or echoed in errors.
 */
import { SignJWT, decodeProtectedHeader, importPKCS8, importSPKI, jwtVerify } from "jose";
import { randomBase64url, sha256Base64url } from "./crypto.ts";
import { SIGNING_ALGORITHM, getActiveSigningKey, getAllPublicKeys } from "./signing-keys.ts";

export const MAX_REQUEST_STATE_LENGTH = 32_000;
const STATE_JWT_TYP = "mcp-upload-state+jwt";
const STATE_PURPOSE = "mcp_file_upload";

/**
 * Canonical JSON serialization preserving JSON Schema instance equality:
 * object keys sorted lexicographically (skipping `undefined` values), `-0` normalized to `0`.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(",")}}`;
  }
  return "null";
}

/** SHA-256 base64url digest of canonicalized tool arguments. */
export function hashToolArguments(args: Record<string, unknown>): Promise<string> {
  return sha256Base64url(canonicalizeJson(args));
}

export interface UploadRequestStateInput {
  sub: string;
  vault: string;
  tool: string;
  argsHash: string;
  ticketId: string;
  expiresAtMs: number;
  issuer: string;
}

export async function signUploadRequestState(
  db: D1Database,
  input: UploadRequestStateInput,
  now: () => Date = () => new Date(),
): Promise<string> {
  const key = await getActiveSigningKey(db, now);
  const privateKey = await importPKCS8(key.privateKeyPem, SIGNING_ALGORITHM);
  const iatSec = Math.floor(now().getTime() / 1000);
  const expSec = Math.floor(input.expiresAtMs / 1000);
  const token = await new SignJWT({
    purpose: STATE_PURPOSE,
    vault: input.vault,
    tool: input.tool,
    args_hash: input.argsHash,
    ticket_id: input.ticketId,
  })
    .setProtectedHeader({ alg: SIGNING_ALGORITHM, kid: key.kid, typ: STATE_JWT_TYP })
    .setIssuer(input.issuer)
    .setSubject(input.sub)
    .setAudience("mcp-upload-state")
    .setJti(randomBase64url(16))
    .setIssuedAt(iatSec)
    .setExpirationTime(expSec)
    .sign(privateKey);

  if (token.length > MAX_REQUEST_STATE_LENGTH) {
    throw new Error("Signed requestState exceeds protocol length limit");
  }
  return token;
}

export type VerifyUploadStateResult =
  | { ok: true; ticketId: string; vault: string; jti: string }
  | { ok: false; reason: string };

export async function verifyUploadRequestState(
  db: D1Database,
  rawToken: unknown,
  expected: {
    sub: string;
    vault: string;
    tool: string;
    argsHash: string;
    issuer: string;
  },
  now: () => Date = () => new Date(),
): Promise<VerifyUploadStateResult> {
  if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > MAX_REQUEST_STATE_LENGTH) {
    return { ok: false, reason: "malformed" };
  }
  // Spec: ASCII printable characters only.
  if (!/^[\x21-\x7e]+$/.test(rawToken)) {
    return { ok: false, reason: "malformed" };
  }

  let header: { kid?: string; typ?: string; alg?: string };
  try {
    header = decodeProtectedHeader(rawToken);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (header.alg !== SIGNING_ALGORITHM || header.typ !== STATE_JWT_TYP || typeof header.kid !== "string") {
    return { ok: false, reason: "invalid_header" };
  }

  const keys = await getAllPublicKeys(db, now);
  const matching = keys.find((k) => k.kid === header.kid);
  if (!matching) {
    return { ok: false, reason: "unknown_key" };
  }

  let payload: Record<string, unknown>;
  try {
    const publicKey = await importSPKI(matching.publicKeyPem, SIGNING_ALGORITHM);
    const verified = await jwtVerify(rawToken, publicKey, {
      algorithms: [SIGNING_ALGORITHM],
      issuer: expected.issuer,
      audience: "mcp-upload-state",
      currentDate: now(),
    });
    payload = verified.payload as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "invalid_signature_or_expired" };
  }

  if (payload.purpose !== STATE_PURPOSE) return { ok: false, reason: "wrong_purpose" };
  if (payload.sub !== expected.sub) return { ok: false, reason: "wrong_subject" };
  if (payload.vault !== expected.vault) return { ok: false, reason: "wrong_vault" };
  if (payload.tool !== expected.tool) return { ok: false, reason: "wrong_tool" };
  if (payload.args_hash !== expected.argsHash) return { ok: false, reason: "args_mismatch" };
  if (typeof payload.ticket_id !== "string" || payload.ticket_id.length === 0) return { ok: false, reason: "missing_ticket" };
  if (typeof payload.jti !== "string" || payload.jti.length === 0) return { ok: false, reason: "missing_jti" };

  return { ok: true, ticketId: payload.ticket_id, vault: payload.vault as string, jti: payload.jti };
}
