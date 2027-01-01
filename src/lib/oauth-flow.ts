/**
 * The shared third-party sign-in flow.
 *
 * One implementation, four providers. Both legacy Discord routes
 * (`/api/auth/discord` and `/api/auth/discord/callback`) delegate here so the
 * redirect URL already registered in an operator's Discord portal keeps
 * working, and the new `/api/auth/oauth/<provider>[/callback]` routes are the
 * same code with a different registry entry.
 *
 * The security rules live here, once:
 *
 *  - `state` is random, tied to the provider, and compared against an
 *    httpOnly cookie — cross-site forgery of the final step is refused;
 *  - the redirect URI is built from the request origin, never from the query
 *    string;
 *  - an unverified email may label a new account but is never used to sign
 *    into an existing one;
 *  - a suspended account never gets in;
 *  - an account with 2FA never gets a session from the callback alone: the
 *    callback stops at a pending token and the TOTP/recovery code is collected
 *    before any session cookie exists;
 *  - a new account is only created when self-registration is open, and only
 *    after the person has accepted the current terms (and declared a date of
 *    birth when the Australian minimum-age gate is on).
 */

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import { oncePerProcess } from "./once-per-process";
import {
  createToken,
  getCookieOptions,
  signPendingToken,
  trackIssuedSession,
  verifyPendingToken,
} from "./auth";
import { clientIpForRecord } from "./ip-allowlist";
import { getAuthPolicy } from "./auth-policy";
import {
  OAUTH_PENDING_COOKIE,
  OAUTH_PENDING_TTL_SECONDS,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_TTL_SECONDS,
  buildAuthorizeUrl,
  decodeOAuthStateCookie,
  encodeOAuthStateCookie,
  isOAuthProvider,
  newOAuthState,
  oauthProvider,
  oauthRedirectUri,
  oauthSignInDecision,
  parseDiscordProfile,
  parseFacebookProfile,
  parseGithubProfile,
  parseGoogleProfile,
  suggestUsername,
  GITHUB_EMAILS_ENDPOINT,
  type OAuthIdentity,
  type OAuthProviderId,
} from "./oauth-providers";
import {
  findLinkedIdentity,
  findUserIdByVerifiedEmail,
  getOAuthConfig,
  linkIdentity,
} from "./oauth-store";

const OUTCOME_PATH = "/";

/** The two registration columns the OAuth-created rows also use. */
const ensureAgeColumns = oncePerProcess(async () => {
  await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth DATE`);
  await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS age_verified_at TIMESTAMP`);
});

/** The origin the user is actually on — proxy headers first, like the CSRF guard. */
export function requestOrigin(req: NextRequest): string {
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host");
  if (!host) return req.nextUrl.origin;
  const proto = req.headers.get("x-forwarded-proto") || new URL(req.url).protocol.replace(":", "");
  return `${proto}://${host}`;
}

/** Where the provider must be told to send the user back. */
function redirectUriFor(req: NextRequest, id: OAuthProviderId): string {
  return oauthRedirectUri(requestOrigin(req), id);
}

/** Land back on the sign-in screen with a machine-readable outcome flag. */
function outcome(req: NextRequest, code: string, extra?: Record<string, string>): NextResponse {
  const url = new URL(OUTCOME_PATH, requestOrigin(req));
  url.searchParams.set("oauth", code);
  for (const [key, value] of Object.entries(extra ?? {})) {
    url.searchParams.set(key, value);
  }
  const res = NextResponse.redirect(url);
  res.cookies.delete(OAUTH_STATE_COOKIE);
  return res;
}

/** Issue a session for an account that has finished the whole flow. */
async function signIn(
  req: NextRequest,
  user: { id: number; role: string }
): Promise<NextResponse> {
  const token = createToken({ userId: user.id, role: user.role });
  const res = outcome(req, "ok");
  res.cookies.set("gsm_token", token, getCookieOptions(req.headers));
  res.cookies.delete(OAUTH_PENDING_COOKIE);
  await trackIssuedSession(token, req.headers);
  return res;
}

// ── Step 1: send the browser to the provider ────────────────────────────────

export async function startOAuth(
  req: NextRequest,
  providerId: OAuthProviderId
): Promise<NextResponse> {
  const cfg = await getOAuthConfig(providerId);
  if (!cfg.configured) return outcome(req, "not_configured", { provider: providerId });

  const state = newOAuthState();
  const url = buildAuthorizeUrl(providerId, {
    clientId: cfg.clientId,
    redirectUri: redirectUriFor(req, providerId),
    state,
  });

  const res = NextResponse.redirect(url);
  res.cookies.set(OAUTH_STATE_COOKIE, encodeOAuthStateCookie(providerId, state), {
    httpOnly: true,
    sameSite: "lax",
    secure: req.headers.get("x-forwarded-proto") === "https" || req.nextUrl.protocol === "https:",
    maxAge: OAUTH_STATE_TTL_SECONDS,
    path: "/",
  });
  return res;
}

// ── Step 2: the provider calls back ─────────────────────────────────────────

/** Exchange the code and fetch the profile. Never throws. */
async function exchangeCode(
  providerId: OAuthProviderId,
  cfg: { clientId: string; clientSecret: string },
  code: string,
  redirectUri: string
): Promise<{ identity: OAuthIdentity } | { error: string }> {
  const def = oauthProvider(providerId);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    let accessToken = "";
    if (def.tokenExchange === "query_get") {
      const url = new URL(def.tokenUrl);
      url.searchParams.set("client_id", cfg.clientId);
      url.searchParams.set("client_secret", cfg.clientSecret);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("code", code);
      const res = await fetch(url, { signal: controller.signal, redirect: "error" });
      const json = (await res.json().catch(() => ({}))) as { access_token?: string };
      accessToken = typeof json.access_token === "string" ? json.access_token : "";
    } else {
      const body = new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      });
      const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
      if (providerId === "github") headers.Accept = "application/json";
      const res = await fetch(def.tokenUrl, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
        redirect: "error",
      });
      const json = (await res.json().catch(() => ({}))) as { access_token?: string };
      accessToken = typeof json.access_token === "string" ? json.access_token : "";
    }
    if (!accessToken) return { error: "no-access-token" };

    const profileUrl =
      providerId === "facebook"
        ? `${def.profileUrl}?fields=id,name,email&access_token=${encodeURIComponent(accessToken)}`
        : def.profileUrl;
    const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
    const profileRes = await fetch(profileUrl, {
      headers,
      signal: controller.signal,
      redirect: "error",
    });
    if (!profileRes.ok) return { error: "profile-failed" };
    const profileJson = (await profileRes.json().catch(() => ({}))) as unknown;

    if (providerId === "github") {
      let emails: unknown = [];
      const emailsRes = await fetch(GITHUB_EMAILS_ENDPOINT, {
        headers,
        signal: controller.signal,
        redirect: "error",
      });
      if (emailsRes.ok) emails = await emailsRes.json().catch(() => []);
      const identity = parseGithubProfile(profileJson, emails);
      return identity ? { identity } : { error: "no-identity" };
    }

    const identity =
      providerId === "google"
        ? parseGoogleProfile(profileJson)
        : providerId === "discord"
          ? parseDiscordProfile(profileJson)
          : providerId === "facebook"
            ? parseFacebookProfile(profileJson)
            : null;
    return identity ? { identity } : { error: "no-identity" };
  } catch {
    return { error: "network" };
  } finally {
    clearTimeout(timeout);
  }
}

export async function handleOAuthCallback(
  req: NextRequest,
  providerId: OAuthProviderId
): Promise<NextResponse> {
  const { searchParams } = req.nextUrl;

  // The person declined on the provider's screen.
  if (searchParams.get("error")) return outcome(req, "denied", { provider: providerId });

  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const cookie = decodeOAuthStateCookie(req.cookies.get(OAUTH_STATE_COOKIE)?.value);
  // State must exist, must belong to this provider, and must match exactly.
  // Comparison is a plain string compare of two server-issued values (the
  // cookie was written here and the query value came from the provider), so
  // there is no secret being compared and no timing side channel worth
  // defending against.
  if (!code || !state || !cookie || cookie.provider !== providerId || cookie.state !== state) {
    return outcome(req, "error", { provider: providerId });
  }

  const cfg = await getOAuthConfig(providerId);
  if (!cfg.configured) return outcome(req, "not_configured", { provider: providerId });

  const exchanged = await exchangeCode(
    providerId,
    { clientId: cfg.clientId, clientSecret: cfg.clientSecret },
    code,
    redirectUriFor(req, providerId)
  );
  if ("error" in exchanged) return outcome(req, "error", { provider: providerId });
  const identity = exchanged.identity;

  const policy = await getAuthPolicy();

  // 1. The provider id is the durable link: it survives an email change and
  //    cannot be claimed by whoever later owns that address.
  let userId: number | null = (await findLinkedIdentity(providerId, identity.providerAccountId))?.userId ?? null;

  // 2. No link yet, but the provider *verified* the address and an account
  //    already uses it: link and sign in. An unverified address is never used
  //    this way — otherwise anyone could take over an account by registering
  //    the same email with a provider that does not check it.
  if (userId === null && identity.email && identity.emailVerified) {
    userId = await findUserIdByVerifiedEmail(identity.email);
  }

  if (userId !== null) {
    const [user] = await db
      .select({
        id: users.id,
        role: users.role,
        status: users.status,
        twoFactorEnabled: users.twoFactorEnabled,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) return outcome(req, "error", { provider: providerId });

    const decision = oauthSignInDecision({
      accountExists: true,
      accountActive: user.status === "active",
      twoFactorEnabled: Boolean(user.twoFactorEnabled),
      registrationEnabled: policy.registrationEnabled,
    });
    if (decision === "suspended") return outcome(req, "suspended", { provider: providerId });
    if (decision === "two_factor") {
      // No session yet. Hand the browser a signed, short-lived ticket and let
      // it present a TOTP or recovery code before anything is issued.
      const pending = signPendingToken(
        "oauth_2fa",
        { userId: user.id, provider: providerId },
        OAUTH_PENDING_TTL_SECONDS
      );
      const res = outcome(req, "two_factor", { provider: providerId });
      res.cookies.set(OAUTH_PENDING_COOKIE, pending, {
        httpOnly: true,
        sameSite: "lax",
        secure: req.headers.get("x-forwarded-proto") === "https" || req.nextUrl.protocol === "https:",
        maxAge: OAUTH_PENDING_TTL_SECONDS,
        path: "/",
      });
      return res;
    }

    // Link (or refresh) the identity, then sign in.
    await linkIdentity({
      provider: providerId,
      providerAccountId: identity.providerAccountId,
      userId: user.id,
      email: identity.email,
    });
    return signIn(req, user);
  }

  // 3. No account at all.
  if (!policy.registrationEnabled) return outcome(req, "registration_closed", { provider: providerId });

  // The account is created only after the person confirms it: username, terms
  // acceptance, and a date of birth when the age gate is on. That confirmation
  // is the registration form the sign-in screen shows for this hand-off.
  const pending = signPendingToken(
    "oauth_register",
    {
      provider: providerId,
      accountId: identity.providerAccountId,
      email: identity.email,
      emailVerified: identity.emailVerified,
      name: identity.name,
      suggestedUsername: suggestUsername({
        name: identity.name,
        email: identity.email,
        fallback: identity.providerAccountId,
      }),
    },
    OAUTH_PENDING_TTL_SECONDS
  );
  const res = outcome(req, "register", { provider: providerId });
  res.cookies.set(OAUTH_PENDING_COOKIE, pending, {
    httpOnly: true,
    sameSite: "lax",
    secure: req.headers.get("x-forwarded-proto") === "https" || req.nextUrl.protocol === "https:",
    maxAge: OAUTH_PENDING_TTL_SECONDS,
    path: "/",
  });
  return res;
}

// ── Step 3: finish a third-party registration ───────────────────────────────

const USERNAME_RE = /^[A-Za-z0-9_.-]{3,64}$/;

interface PendingRegistration {
  provider: string;
  accountId: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  suggestedUsername: string;
}

export async function completeOAuthRegistration(req: NextRequest): Promise<NextResponse> {
  const raw = req.cookies.get(OAUTH_PENDING_COOKIE)?.value;
  const pending = raw ? verifyPendingToken<PendingRegistration>(raw, "oauth_register") : null;
  if (!pending || !isOAuthProvider(pending.provider) || !pending.accountId) {
    return NextResponse.json(
      { error: "That third-party sign-in has expired. Start again from the sign-in screen." },
      { status: 400 }
    );
  }
  if (!pending.email) {
    return NextResponse.json(
      { error: "The provider did not share an email address, so an account cannot be created." },
      { status: 400 }
    );
  }

  const policy = await getAuthPolicy();
  if (!policy.registrationEnabled) {
    return NextResponse.json(
      { error: "Self-registration is disabled on this panel." },
      { status: 403 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const username = String(body.username ?? "").trim();
  if (!USERNAME_RE.test(username)) {
    return NextResponse.json(
      {
        error:
          "Username must be 3-64 characters and may contain letters, numbers, dot, dash and underscore only",
      },
      { status: 400 }
    );
  }

  // Terms: the form agrees to the version it was shown, and a republished
  // document refuses the acceptance instead of recording one against text
  // nobody read.
  const legalVersionNow = await (async () => {
    const { currentLegalVersion } = await import("@/lib/legal-store");
    return currentLegalVersion();
  })();
  if (legalVersionNow) {
    const { checkLegalAcceptance } = await import("@/lib/legal");
    const legal = checkLegalAcceptance({
      accepted: body.acceptedTerms,
      shownVersion: body.legalVersion,
      currentVersion: legalVersionNow,
    });
    if (!legal.ok) {
      return NextResponse.json(
        { error: legal.error, code: legal.failure },
        { status: legal.failure === "stale" ? 409 : 400 }
      );
    }
  }

  // Age gate: the provider cannot supply a date of birth, so the person
  // declares one here — the same declaration the password form takes.
  let dateOfBirth: string | null = null;
  if (policy.ageVerificationEnabled) {
    const { checkMinimumAge } = await import("@/lib/age-verification");
    const check = checkMinimumAge(body.dateOfBirth, policy.minimumAccountAge);
    if (!check.ok) {
      return NextResponse.json(
        { error: check.error || "Age verification failed" },
        { status: check.reason === "under-age" ? 403 : 400 }
      );
    }
    dateOfBirth = typeof body.dateOfBirth === "string" ? body.dateOfBirth.trim() : null;
  }

  await ensureAgeColumns();

  const email = pending.email.toLowerCase();
  const clash = await db
    .select({ id: users.id, username: users.username, email: users.email })
    .from(users)
    .where(eq(users.username, username))
    .limit(1);
  if (clash.length > 0) {
    return NextResponse.json({ error: "Username already exists" }, { status: 409 });
  }
  if (await findUserIdByVerifiedEmail(email)) {
    return NextResponse.json({ error: "Email already exists" }, { status: 409 });
  }

  const anyUser = await db.select({ id: users.id }).from(users).limit(1);
  const role = anyUser.length === 0 ? "admin" : "user";

  let created;
  try {
    [created] = await db
      .insert(users)
      .values({
        username,
        email,
        // An OAuth-linked account has no password; a random hash keeps the
        // NOT NULL constraint while remaining permanently unusable.
        passwordHash: `oauth:${pending.provider}:${pending.accountId}`,
        role,
        maxServers: policy.defaultMaxServers > 0 ? policy.defaultMaxServers : null,
        dateOfBirth,
        ageVerifiedAt: dateOfBirth ? new Date() : null,
      })
      .returning({ id: users.id, role: users.role, username: users.username });
  } catch (e: unknown) {
    if ((e as { code?: string })?.code === "23505") {
      return NextResponse.json({ error: "Username or email already exists" }, { status: 409 });
    }
    throw e;
  }

  await linkIdentity({
    provider: pending.provider as OAuthProviderId,
    providerAccountId: pending.accountId,
    userId: created.id,
    email,
  });

  if (legalVersionNow) {
    const { recordLegalAcceptance } = await import("@/lib/legal-store");
    await recordLegalAcceptance({
      userId: created.id,
      surface: "register",
      version: legalVersionNow,
      documents: ["terms", "privacy"],
      email,
      reference: String(created.id),
      ipAddress: clientIpForRecord(req.headers),
      userAgent: req.headers.get("user-agent"),
    });
  }

  const { sendWelcomeEmail } = await import("@/lib/email");
  void sendWelcomeEmail(email, created.username).catch(() => {});

  const token = createToken({ userId: created.id, role: created.role });
  const res = NextResponse.json({
    ok: true,
    user: { id: created.id, username: created.username, role: created.role },
  });
  res.cookies.set("gsm_token", token, getCookieOptions(req.headers));
  res.cookies.delete(OAUTH_PENDING_COOKIE);
  await trackIssuedSession(token, req.headers);
  return res;
}

// ── Step 4: the second factor for an OAuth sign-in ──────────────────────────

interface PendingTwoFactor {
  userId: number;
  provider: string;
}

export async function verifyOAuthTwoFactor(req: NextRequest): Promise<NextResponse> {
  const raw = req.cookies.get(OAUTH_PENDING_COOKIE)?.value;
  const pending = raw ? verifyPendingToken<PendingTwoFactor>(raw, "oauth_2fa") : null;
  if (!pending || typeof pending.userId !== "number") {
    return NextResponse.json(
      { error: "That sign-in has expired. Start again with the provider." },
      { status: 400 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const code = String(body.code ?? "").trim();
  if (!code) return NextResponse.json({ error: "A code is required" }, { status: 400 });

  // The code is a password-equivalent secret, so guessing it is throttled the
  // same way a login is (per account, in-process — see auth.ts).
  const { loginRetryAfter } = await import("@/lib/auth");
  const throttleKey = `oauth2fa:${pending.userId}`;
  const retryAfter = loginRetryAfter(throttleKey);
  if (retryAfter > 0) {
    return NextResponse.json(
      {
        error: `Too many attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`,
      },
      { status: 429, headers: { "Retry-After": String(retryAfter) } }
    );
  }

  const [user] = await db
    .select({
      id: users.id,
      username: users.username,
      role: users.role,
      status: users.status,
      twoFactorEnabled: users.twoFactorEnabled,
      twoFactorSecret: users.twoFactorSecret,
      twoFactorRecovery: users.twoFactorRecovery,
    })
    .from(users)
    .where(eq(users.id, pending.userId))
    .limit(1);
  if (!user || user.status !== "active") {
    return NextResponse.json({ error: "That account is no longer available." }, { status: 403 });
  }
  // The account may have turned 2FA off between the callback and this step.
  if (!user.twoFactorEnabled || !user.twoFactorSecret) {
    return NextResponse.json(
      { error: "Two-factor authentication is no longer enabled on this account. Start again." },
      { status: 400 }
    );
  }

  const OTPAuth = await import("otpauth");
  const totp = new OTPAuth.TOTP({
    secret: OTPAuth.Secret.fromBase32(user.twoFactorSecret),
    algorithm: "SHA1",
    digits: 6,
    period: 30,
  });
  let accepted = totp.validate({ token: code, window: 1 }) !== null;

  if (!accepted) {
    // A recovery code is single-use and is spent the moment it matches.
    const { isLikelyRecoveryCode, consumeRecoveryCode } = await import("@/lib/recovery-codes");
    if (isLikelyRecoveryCode(code)) {
      const stored = user.twoFactorRecovery ? (JSON.parse(user.twoFactorRecovery) as string[]) : [];
      const result = consumeRecoveryCode(stored, code);
      if (result.match) {
        await db
          .update(users)
          .set({ twoFactorRecovery: JSON.stringify(result.remaining), updatedAt: new Date() })
          .where(eq(users.id, user.id));
        accepted = true;
      }
    }
  }

  if (!accepted) {
    const { recordFailedLogin } = await import("@/lib/auth");
    recordFailedLogin(throttleKey);
    return NextResponse.json({ error: "Invalid two-factor code" }, { status: 401 });
  }

  const token = createToken({ userId: user.id, role: user.role });
  const res = NextResponse.json({
    ok: true,
    user: { id: user.id, username: user.username, role: user.role },
  });
  res.cookies.set("gsm_token", token, getCookieOptions(req.headers));
  res.cookies.delete(OAUTH_PENDING_COOKIE);
  await trackIssuedSession(token, req.headers);
  return res;
}

/** The token that proves which account a pending 2FA step belongs to. */
export function pendingTwoFactorUserId(req: NextRequest): number | null {
  const raw = req.cookies.get(OAUTH_PENDING_COOKIE)?.value;
  const pending = raw ? verifyPendingToken<PendingTwoFactor>(raw, "oauth_2fa") : null;
  return pending && typeof pending.userId === "number" ? pending.userId : null;
}
