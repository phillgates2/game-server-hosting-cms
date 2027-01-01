import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { clientIpForRecord } from "./ip-allowlist";

/**
 * Resolve the JWT signing secret.
 *
 * Falling back to a hardcoded constant means any deployment that forgets to set
 * JWT_SECRET signs tokens with a value that is public in the source tree —
 * anyone can then mint an admin session. Production therefore refuses to start
 * without a real secret.
 *
 * Development falls back to a per-process random secret: sessions do not
 * survive a restart, which is the safe way to fail.
 */
function resolveJwtSecret(): string {
  const fromEnv = process.env.JWT_SECRET;

  if (fromEnv && fromEnv.length >= 32) return fromEnv;

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      fromEnv
        ? "JWT_SECRET must be at least 32 characters."
        : "JWT_SECRET is required in production. Generate one with: openssl rand -hex 32"
    );
  }

  if (fromEnv) {
    console.warn("[auth] JWT_SECRET is shorter than 32 characters — using it anyway in development.");
    return fromEnv;
  }

  console.warn("[auth] JWT_SECRET is not set — using a random development secret. Sessions reset on restart.");
  return randomBytes(32).toString("hex");
}

const JWT_SECRET = resolveJwtSecret();

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/**
 * Session tokens carry `typ: "session"`. Anything else signed with this
 * secret — the short-lived third-party sign-in hand-off tokens in
 * `oauth-flow.ts` — is a *different* kind of token, and `verifyToken` refuses
 * it outright so a hand-off can never be replayed as a session.
 */
export function createToken(payload: { userId: number; role: string }): string {
  return jwt.sign({ ...payload, typ: "session" }, JWT_SECRET, { expiresIn: `${sessionDays}d` });
}

export function verifyToken(token: string): { userId: number; role: string } | null {
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as {
      userId?: unknown;
      role?: unknown;
      typ?: unknown;
    };
    if (decoded.typ !== undefined && decoded.typ !== "session") return null;
    if (typeof decoded.userId !== "number" || typeof decoded.role !== "string") return null;
    return { userId: decoded.userId, role: decoded.role };
  } catch {
    return null;
  }
}

/**
 * Short-lived hand-off token for the OAuth callback.
 *
 * The callback and the page it redirects to are separate requests, so the
 * identity it verified has to travel: it rides in an httpOnly cookie as a
 * signed token with a `typ` claim naming its purpose. `verifyToken` will not
 * accept one as a session (see above), and the purpose is checked here so a
 * "pending registration" token cannot be spent as a "pending 2FA" one.
 */
export function signPendingToken(
  purpose: string,
  payload: Record<string, unknown>,
  ttlSeconds: number
): string {
  return jwt.sign({ ...payload, typ: `pending:${purpose}` }, JWT_SECRET, {
    expiresIn: `${Math.max(30, Math.floor(ttlSeconds))}s`,
  });
}

export function verifyPendingToken<T>(token: string, purpose: string): T | null {
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as Record<string, unknown>;
    if (decoded.typ !== `pending:${purpose}`) return null;
    return decoded as unknown as T;
  } catch {
    return null;
  }
}

export function getTokenFromHeaders(headers: Headers): string | null {
  const cookie = headers.get("cookie");
  if (!cookie) return null;
  const match = cookie.match(/gsm_token=([^;]+)/);
  return match ? match[1] : null;
}

/**
 * Identify the caller, from either a session cookie or an API key.
 *
 * The session cookie is checked first because it is the common case and costs
 * nothing. Failing that, an `Authorization: Bearer gsm_...` header is resolved
 * against the api_keys table - the panel has always told users to send that
 * header, but nothing read it until now.
 */
export async function getCurrentUser(
  headers: Headers
): Promise<{ userId: number; role: string; keyScope: import("./key-scope").KeyScope } | null> {

  const token = getTokenFromHeaders(headers);
  if (token) {
    const session = verifyToken(token);
    if (session) {
      // Defense-in-depth gates on top of the verified JWT: session
      // revocation and the IP allowlist. Both fail open on db errors.
      const { sessionGate, ipGate } = await import("./auth-gates");
      if (!(await sessionGate(token)) || !(await ipGate(headers))) {
        return null;
      }
      // A cookie session carries no API-key scope: null means "the owner's own
      // permissions decide". The scope rides on the returned identity now — an
      // AsyncLocalStorage carrier was tried and dropped in Stage 45 because
      // Next's per-request context boundary swallowed writes made inside this
      // awaited function.
      return { ...session, keyScope: null };
    }
  }

  // Imported lazily: the API-key path touches the database, and pulling that
  // in at module load would drag the db client into every consumer of auth.ts.
  const { authenticateApiKey } = await import("./api-key-auth");
  const viaKey = await authenticateApiKey(headers);
  if (!viaKey) return null;
  const { ipGate } = await import("./auth-gates");
  if (!(await ipGate(headers))) return null;
  return { userId: viaKey.userId, role: viaKey.role, keyScope: viaKey.permissions };
}

// Cookie options — secure only when behind HTTPS (detected via x-forwarded-proto)
export function getCookieOptions(headers?: Headers) {
  // Check if request is coming through HTTPS (via reverse proxy or direct)
  const proto = headers?.get("x-forwarded-proto");
  const isHttps = proto === "https";

  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: "lax" as const,
    path: "/",
    maxAge: 60 * 60 * 24 * sessionDays,
  };
}

// ── Session tracking ─────────────────────────────────────────────────────────
// Every cookie login is recorded (by token hash) so it can be listed and
// revoked. Best-effort: tracking failures never block authentication.

/** Record a fresh login so it appears in the session list. */
export async function trackIssuedSession(token: string, headers?: Headers): Promise<void> {
  try {
    const { registerSession } = await import("./session-store");
    const session = verifyToken(token);
    if (!session) return;
    // Trust-aware: the recorded session IP is the identity the panel can
    // verify, not one the caller asserts in a header.
    const ip = headers ? clientIpForRecord(headers) : null;
    await registerSession(token, {
      userId: session.userId,
      ip,
      userAgent: headers?.get("user-agent") ?? null,
    });
  } catch {
    /* tracking must never break a login */
  }
}

/** Revoke the session attached to a token (logout). */
export async function revokeIssuedSession(token: string | null | undefined): Promise<void> {
  if (!token) return;
  try {
    const { revokeSessionByToken } = await import("./session-store");
    await revokeSessionByToken(token);
  } catch {
    /* best-effort */
  }
}

// ── Login throttling ─────────────────────────────────────────────────────────
//
// Without this, an attacker gets unlimited password and TOTP guesses. The
// counter is per-process, which is enough for the single-node deployments this
// panel targets; a multi-instance setup should move it to the database.

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_LOGIN_ATTEMPTS = 10;

/**
 * Attempt limit, overridable from the Settings panel.
 *
 * Kept as a module-level number rather than a settings lookup because the
 * throttle is consulted on every login, including the failing ones an attacker
 * generates. `applyAuthSettings` refreshes it when an admin saves.
 */
let maxLoginAttempts = DEFAULT_MAX_LOGIN_ATTEMPTS;

/** Session lifetime. Kept in days so the JWT and the cookie cannot diverge. */
const DEFAULT_SESSION_DAYS = 7;
let sessionDays = DEFAULT_SESSION_DAYS;

/**
 * Push operator-configured auth settings into this module.
 *
 * Called after a save, and lazily on first use, so a change takes effect
 * without restarting the process.
 */
export function applyAuthSettings(next: { loginThrottleAttempts?: number; sessionDays?: number }) {
  if (Number.isInteger(next.loginThrottleAttempts) && next.loginThrottleAttempts! > 0) {
    maxLoginAttempts = next.loginThrottleAttempts!;
  }
  if (Number.isInteger(next.sessionDays) && next.sessionDays! > 0) {
    sessionDays = next.sessionDays!;
  }
}

/** Current session length in days, for the cookie and the token. */
export function getSessionDays(): number {
  return sessionDays;
}

const loginAttempts = new Map<string, { count: number; firstAttempt: number }>();

function pruneLoginAttempts(now: number) {
  for (const [key, entry] of loginAttempts) {
    if (now - entry.firstAttempt > LOGIN_WINDOW_MS) loginAttempts.delete(key);
  }
}

/** Seconds the caller must wait, or 0 when another attempt is allowed. */
export function loginRetryAfter(key: string): number {
  const now = Date.now();
  pruneLoginAttempts(now);

  const entry = loginAttempts.get(key);
  if (!entry || entry.count < maxLoginAttempts) return 0;

  const elapsed = now - entry.firstAttempt;
  if (elapsed > LOGIN_WINDOW_MS) {
    loginAttempts.delete(key);
    return 0;
  }
  return Math.ceil((LOGIN_WINDOW_MS - elapsed) / 1000);
}

export function recordFailedLogin(key: string) {
  const now = Date.now();
  const entry = loginAttempts.get(key);

  if (!entry || now - entry.firstAttempt > LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { count: 1, firstAttempt: now });
    return;
  }
  entry.count += 1;
}

export function clearFailedLogins(key: string) {
  loginAttempts.delete(key);
}
