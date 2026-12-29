import { getCookie, getRequest, setCookie, deleteCookie } from "@tanstack/react-start/server";
import { workerEnv } from "../cf-env.server";
import { checkSignIn, clientKey, type LimitDecision } from "./sign-in-limit.ts";
import { issueChallenge, verifyChallengeDetails, CHALLENGE_TTL_SECONDS } from "./admin-credentials.ts";
import { tokenSignInAllowed, type PasswordSetupState } from "./login-mode.ts";
import { issueSession, SESSION_TTL_SECONDS, sessionKey, tokenMatches, verifySession } from "./session-token.ts";
import { assertSameOrigin, ReadOnlyError, writesAllowed } from "../write-guard.server";

/**
 * Desk access on Cloudflare Workers.
 *
 * The editor signs in with the shared ADMIN_TOKEN (a Worker secret). On success
 * the server sets an HttpOnly cookie carrying issued-at, expiry, a random nonce
 * and an HMAC keyed by ADMIN_SESSION_SECRET + ADMIN_TOKEN (see session-token.ts).
 * Rotating either secret signs everyone out; expiry is checked server-side.
 * Sign-in is rate limited per IP (see sign-in-limit.ts). With no ADMIN_TOKEN
 * configured the desk is locked (fail closed).
 */
export class ForbiddenError extends Error {
  readonly status = 403;
  constructor() {
    super("Forbidden");
    this.name = "ForbiddenError";
  }
}

export class UnauthorizedError extends Error {
  readonly status = 401;
  constructor() {
    super("Unauthorized");
    this.name = "UnauthorizedError";
  }
}

export type AdminIdentity = { id: string; email: string | null; mode: "dev" | "account" };

const COOKIE = "dypol_desk";
const CHALLENGE_COOKIE = "dypol_2fa";

async function secrets(): Promise<{ token: string; key: string } | null> {
  const env = await workerEnv();
  const token = (env.ADMIN_TOKEN ?? "").trim();
  if (token.length < 16) return null;
  const sessionSecret = (env.ADMIN_SESSION_SECRET ?? "").trim() || undefined;
  return { token, key: sessionKey(token, sessionSecret) };
}

export async function deskConfigured(): Promise<boolean> {
  return (await secrets()) !== null;
}

let revokedTableReady = false;

/** t79 (SEC-005): server-side logout revocation (hashed nonces in D1) + credential-change cutoff. */
async function sessionRevoked(nonce: string, issuedAt: number): Promise<boolean> {
  try {
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    if (!revokedTableReady) {
      await sql`create table if not exists revoked_sessions (nonce_hash text primary key, expires_at integer not null)`;
      revokedTableReady = true;
    }
    const { sha256Hex } = await import("@/lib/mcp/consumed.server");
    const hash = await sha256Hex(`desk:${nonce}`);
    const [rows, validAfterRows] = await Promise.all([
      sql`select 1 as ok from revoked_sessions where nonce_hash = ${hash} limit 1`,
      sql<{ v: number | null }>`select max(sessions_valid_after) as v from admin_users`.catch(() => [] as Array<{ v: number | null }>),
    ]);
    if (rows.length > 0) return true;
    const validAfter = Number(validAfterRows[0]?.v ?? 0) || 0;
    if (validAfter > 0 && issuedAt < validAfter) return true;
    return false;
  } catch {
    return false; // revocation store unavailable: session HMAC+expiry still gate access
  }
}

export async function requireAdmin(): Promise<AdminIdentity> {
  const s = await secrets();
  if (!s) throw new ForbiddenError();
  const cookie = getCookie(COOKIE) ?? "";
  const check = cookie ? await verifySession(s.key, cookie) : null;
  if (!check?.ok) throw new UnauthorizedError();
  if (await sessionRevoked(check.nonce, check.issuedAt)) throw new UnauthorizedError();
  return { id: "editor", email: null, mode: "account" };
}

/**
 * Desk session from a raw Cookie header. Used by /oauth/authorize, which is not
 * a server function and so cannot call getCookie(). SameSite=lax still sends
 * this cookie on the same-origin consent POST. A cross-site POST is rejected
 * separately (Origin / Sec-Fetch-Site) before this is trusted.
 */
export async function deskSessionFromCookieHeader(cookieHeader: string | null): Promise<boolean> {
  try {
    const s = await secrets();
    if (!s || !cookieHeader) return false;
    const raw = cookieHeader.split(";").map((p) => p.trim()).find((p) => p.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (!raw) return false;
    let value = raw;
    try { value = decodeURIComponent(raw); } catch { /* already raw */ }
    const check = await verifySession(s.key, value);
    if (!check.ok) return false;
    return !(await sessionRevoked(check.nonce, check.issuedAt));
  } catch {
    return false;
  }
}

export async function requireWriter(): Promise<AdminIdentity> {
  const admin = await requireAdmin();
  assertSameOrigin();
  if (!(await writesAllowed())) throw new ReadOnlyError();
  return admin;
}

/** Counts this attempt against the per-IP limit. Call before checking the token. */
export async function signInAllowed(): Promise<LimitDecision> {
  const env = await workerEnv();
  const request = getRequest();
  const key = request ? clientKey(request.headers) : "signin:unknown";
  return checkSignIn(env.SIGNIN_LIMITER, key);
}

async function setSessionCookie(key: string): Promise<void> {
  setCookie(COOKIE, await issueSession(key), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
}

/**
 * t80: once username+password+TOTP setup is confirmed in the admin Security
 * page, the shared ADMIN_TOKEN can no longer start a session. If the
 * credential store is unreachable we fall back to allowing the token —
 * bricking the owner's access is worse (D1 is down for the whole desk then
 * anyway), and this matches the SEC-005 revocation fail-open pattern.
 */
export async function passwordLoginActiveSafe(): Promise<boolean> {
  return (await passwordSetupStateSafe()) === "active";
}

/**
 * t83: like passwordLoginActiveSafe, but distinguishes the half-finished
 * "pending" state so /login can say so out loud, and logs (never silently
 * swallows) a credential-store failure. The fail-safe direction is
 * unchanged: on any error we report "unknown", which keeps token bootstrap
 * available rather than bricking the owner's access.
 */
export async function passwordSetupStateSafe(): Promise<PasswordSetupState> {
  try {
    const { getSql } = await import("@/lib/db");
    const { ensureAdminTables, passwordSetupState } = await import("./admin-users.server");
    const sql = await getSql();
    await ensureAdminTables(sql);
    return await passwordSetupState(sql);
  } catch (error) {
    console.error(`[auth] could not read admin credential state; falling back to token sign-in: ${error instanceof Error ? error.message : String(error)}`);
    return "unknown";
  }
}

export async function signInDesk(token: string): Promise<boolean> {
  const s = await secrets();
  if (!s) return false;
  if (!tokenSignInAllowed(await passwordSetupStateSafe())) return false;
  if (!(await tokenMatches(token, s.token, s.key))) return false;
  await setSessionCookie(s.key);
  return true;
}

/** Issue the normal desk session after password+TOTP login (t80). Session
 *  mechanics are identical to token sign-in: same cookie, HMAC, TTL, and
 *  the SEC-005 revocation list applies unchanged. */
export async function issueDeskSession(): Promise<boolean> {
  const s = await secrets();
  if (!s) return false;
  await setSessionCookie(s.key);
  return true;
}

/** Key material used to encrypt the stored TOTP secret (t80). */
export async function deskKeyMaterial(): Promise<string | null> {
  const s = await secrets();
  return s?.key ?? null;
}

/* Pending second-factor step of password login: short-lived signed cookie. */
export async function setPendingChallenge(userId: number): Promise<void> {
  const s = await secrets();
  if (!s) return;
  setCookie(CHALLENGE_COOKIE, await issueChallenge(s.key, userId), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: CHALLENGE_TTL_SECONDS,
  });
}
export async function readPendingChallengeDetails(): Promise<{ userId: number; nonce: string; expiresAt: number } | null> {
  const s = await secrets();
  if (!s) return null;
  const value = getCookie(CHALLENGE_COOKIE) ?? "";
  if (!value) return null;
  const result = await verifyChallengeDetails(s.key, value);
  return result.ok ? { userId: result.userId, nonce: result.nonce, expiresAt: result.expiresAt } : null;
}
export async function readPendingChallenge(): Promise<number | null> {
  const info = await readPendingChallengeDetails();
  return info ? info.userId : null;
}
/** Atomically marks a 2FA challenge nonce as spent so captured cookies cannot be replayed. */
export async function consumePendingChallenge(nonce: string, expiresAt: number): Promise<boolean> {
  try {
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    if (!revokedTableReady) {
      await sql`create table if not exists revoked_sessions (nonce_hash text primary key, expires_at integer not null)`;
      revokedTableReady = true;
    }
    const { sha256Hex } = await import("@/lib/mcp/consumed.server");
    const hash = await sha256Hex(`2fa:${nonce}`);
    const inserted = await sql<{ n: number }>`insert into revoked_sessions (nonce_hash, expires_at) values (${hash}, ${expiresAt}) on conflict (nonce_hash) do nothing returning 1 as n`.catch(() => [] as Array<{ n: number }>);
    if (inserted.length > 0) return true;
    // Distinguish already-used from executors without RETURNING.
    const existing = await sql`select 1 as ok from revoked_sessions where nonce_hash = ${hash} limit 1`;
    return existing.length === 0;
  } catch {
    return true; // availability fallback matches sessionRevoked
  }
}
export function clearPendingChallenge(): void {
  deleteCookie(CHALLENGE_COOKIE, { path: "/" });
}

/** Revoke the currently presented session nonce without clearing the cookie (used before issuing a rotated session). */
export async function revokeCurrentSessionNonce(): Promise<void> {
  try {
    const s = await secrets();
    const cookie = getCookie(COOKIE) ?? "";
    const check = s && cookie ? await verifySession(s.key, cookie) : null;
    if (s && check?.ok) {
      const { getSql } = await import("@/lib/db");
      const sql = await getSql();
      if (!revokedTableReady) {
        await sql`create table if not exists revoked_sessions (nonce_hash text primary key, expires_at integer not null)`;
        revokedTableReady = true;
      }
      const { sha256Hex } = await import("@/lib/mcp/consumed.server");
      await sql`insert or ignore into revoked_sessions (nonce_hash, expires_at) values (${await sha256Hex(`desk:${check.nonce}`)}, ${check.expiresAt})`;
      await sql`delete from revoked_sessions where expires_at < ${Math.floor(Date.now() / 1000)}`.catch(() => undefined);
    }
  } catch { /* best effort; sessions_valid_after still applies */ }
}

export async function signOutDesk(): Promise<void> {
  // Revoke the presented session server-side first (SEC-005): a copied
  // cookie stops working immediately, not at its 12-hour expiry.
  await revokeCurrentSessionNonce();
  deleteCookie(COOKIE, { path: "/" });
}

/** Editor grants are not used with token sign-in. Kept for the settings UI. */
export async function listGrants(): Promise<string[]> {
  return [];
}
export async function addGrant(_email: string): Promise<void> {
  throw new Error("Editor grants are managed with the ADMIN_TOKEN secret on this deployment.");
}
export async function removeGrant(_email: string): Promise<void> {
  throw new Error("Editor grants are managed with the ADMIN_TOKEN secret on this deployment.");
}
