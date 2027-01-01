/**
 * Third-party sign-in providers.
 *
 * One registry instead of a route per provider written by hand: the panel
 * signs people in with Discord, Google, Facebook and GitHub through the same
 * code path, and the *differences* between them (endpoints, scopes, how the
 * token is exchanged, how the profile is shaped) live here as data plus pure
 * parsers. Nothing in this file touches the network or the database, so every
 * security-relevant rule — which hosts we talk to, what a redirect URI may
 * look like, which identity may be trusted — is unit-testable.
 *
 * Deliberately absent: a way to point a provider at an arbitrary host. The
 * endpoints are constants. An operator configures a client id and secret, not
 * a URL, so there is no SSRF surface to get wrong.
 */

import { randomBytes } from "node:crypto";

export const OAUTH_PROVIDERS = ["discord", "google", "facebook", "github"] as const;
export type OAuthProviderId = (typeof OAUTH_PROVIDERS)[number];

export function isOAuthProvider(value: unknown): value is OAuthProviderId {
  return typeof value === "string" && (OAUTH_PROVIDERS as readonly string[]).includes(value);
}

export interface OAuthProviderDef {
  id: OAuthProviderId;
  /** Short name, e.g. "Google". */
  label: string;
  /** What the button says, e.g. "Continue with Google". */
  buttonLabel: string;
  /** Brand colour used for the button. */
  color: string;
  /** Text colour that reads on `color`. */
  onColor: string;
  authorizeUrl: string;
  tokenUrl: string;
  profileUrl: string;
  /** Space-separated scope string. */
  scopes: string;
  envClientId: string;
  envClientSecret: string;
  /** `settings` table keys (the Discord ones predate this registry). */
  settingsKeyId: string;
  settingsKeySecret: string;
  /** Path the provider must be registered to call back on. */
  callbackPath: string;
  /** Extra authorize parameters some providers require. */
  authorizeExtra?: Record<string, string>;
  /** Facebook exchanges the code with a GET; the rest POST a form. */
  tokenExchange: "form_post" | "query_get";
  /** Providers that report whether the email was verified. */
  emailVerifiedReported: boolean;
  portalUrl: string;
  /** Two or three lines for the settings screen. */
  portalHint: string;
}

const GITHUB_EMAILS_URL = "https://api.github.com/user/emails";

export const OAUTH_PROVIDERS_LIST: readonly OAuthProviderDef[] = [
  {
    id: "discord",
    label: "Discord",
    buttonLabel: "Continue with Discord",
    color: "#5865F2",
    onColor: "#ffffff",
    authorizeUrl: "https://discord.com/oauth2/authorize",
    tokenUrl: "https://discord.com/api/v10/oauth2/token",
    profileUrl: "https://discord.com/api/v10/users/@me",
    scopes: "identify email",
    envClientId: "DISCORD_OAUTH_CLIENT_ID",
    envClientSecret: "DISCORD_OAUTH_CLIENT_SECRET",
    settingsKeyId: "discord_oauth_client_id",
    settingsKeySecret: "discord_oauth_client_secret",
    // Registered with Discord long before this registry existed; the portal
    // entry of an existing deployment points here, so the path cannot move.
    callbackPath: "/api/auth/discord/callback",
    authorizeExtra: { prompt: "consent" },
    tokenExchange: "form_post",
    emailVerifiedReported: true,
    portalUrl: "https://discord.com/developers/applications",
    portalHint:
      "Create an application → OAuth2 → add the redirect URL below. Scopes: identify, email.",
  },
  {
    id: "google",
    label: "Google",
    buttonLabel: "Continue with Google",
    color: "#ffffff",
    onColor: "#1f2937",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    profileUrl: "https://openidconnect.googleapis.com/v1/userinfo",
    scopes: "openid email profile",
    envClientId: "GOOGLE_OAUTH_CLIENT_ID",
    envClientSecret: "GOOGLE_OAUTH_CLIENT_SECRET",
    settingsKeyId: "google_oauth_client_id",
    settingsKeySecret: "google_oauth_client_secret",
    callbackPath: "/api/auth/oauth/google/callback",
    authorizeExtra: { access_type: "online", include_granted_scopes: "true" },
    tokenExchange: "form_post",
    emailVerifiedReported: true,
    portalUrl: "https://console.cloud.google.com/apis/credentials",
    portalHint:
      "APIs & Services → Credentials → Create OAuth client ID (Web application). Add the redirect URL below under Authorized redirect URIs.",
  },
  {
    id: "facebook",
    label: "Facebook",
    buttonLabel: "Continue with Facebook",
    color: "#1877F2",
    onColor: "#ffffff",
    authorizeUrl: "https://www.facebook.com/v19.0/dialog/oauth",
    tokenUrl: "https://graph.facebook.com/v19.0/oauth/access_token",
    profileUrl: "https://graph.facebook.com/v19.0/me",
    scopes: "email,public_profile",
    envClientId: "FACEBOOK_OAUTH_CLIENT_ID",
    envClientSecret: "FACEBOOK_OAUTH_CLIENT_SECRET",
    settingsKeyId: "facebook_oauth_client_id",
    settingsKeySecret: "facebook_oauth_client_secret",
    callbackPath: "/api/auth/oauth/facebook/callback",
    tokenExchange: "query_get",
    // Facebook hands back an email without saying whether the address was
    // confirmed. Treat it as unconfirmed: it can label a new account, but it
    // must never be used to sign into an existing one.
    emailVerifiedReported: false,
    portalUrl: "https://developers.facebook.com/apps",
    portalHint:
      "Add the Facebook Login product, set the Valid OAuth Redirect URI to the URL below, and request the email permission.",
  },
  {
    id: "github",
    label: "GitHub",
    buttonLabel: "Continue with GitHub",
    color: "#24292f",
    onColor: "#ffffff",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    profileUrl: "https://api.github.com/user",
    scopes: "read:user user:email",
    envClientId: "GITHUB_OAUTH_CLIENT_ID",
    envClientSecret: "GITHUB_OAUTH_CLIENT_SECRET",
    settingsKeyId: "github_oauth_client_id",
    settingsKeySecret: "github_oauth_client_secret",
    callbackPath: "/api/auth/oauth/github/callback",
    tokenExchange: "form_post",
    emailVerifiedReported: true,
    portalUrl: "https://github.com/settings/developers",
    portalHint:
      "Developer settings → OAuth Apps → New OAuth App. Set the Authorization callback URL to the URL below.",
  },
];

export function oauthProvider(id: OAuthProviderId): OAuthProviderDef {
  const found = OAUTH_PROVIDERS_LIST.find((p) => p.id === id);
  if (!found) throw new Error(`Unknown OAuth provider: ${id}`);
  return found;
}

/** The address a provider must be registered to call back on. */
export function oauthRedirectUri(origin: string, id: OAuthProviderId): string {
  return `${origin.replace(/\/+$/, "")}${oauthProvider(id).callbackPath}`;
}

/**
 * Build the provider's consent URL.
 *
 * `redirect_uri` is built from the request origin — never from the query
 * string — so an attacker cannot make the provider hand a code to their own
 * host. Only the parameters the provider itself documents are set.
 */
export function buildAuthorizeUrl(
  id: OAuthProviderId,
  input: { clientId: string; redirectUri: string; state: string }
): string {
  const def = oauthProvider(id);
  const url = new URL(def.authorizeUrl);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", def.scopes);
  url.searchParams.set("state", input.state);
  for (const [key, value] of Object.entries(def.authorizeExtra ?? {})) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

/** The state value that ties a callback to the browser that started it. */
export function newOAuthState(): string {
  return randomBytes(16).toString("hex");
}

/** Cookie value: which provider, plus the state. `provider.state`. */
export function encodeOAuthStateCookie(provider: OAuthProviderId, state: string): string {
  return `${provider}.${state}`;
}

/** Parse a state cookie back into its parts; null when malformed. */
export function decodeOAuthStateCookie(
  raw: string | undefined | null
): { provider: OAuthProviderId; state: string } | null {
  if (!raw) return null;
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const provider = raw.slice(0, dot);
  const state = raw.slice(dot + 1);
  if (!isOAuthProvider(provider) || !/^[a-f0-9]{32}$/.test(state)) return null;
  return { provider, state };
}

// ── Identity shape ──────────────────────────────────────────────────────────

/** What every provider reduces to. */
export interface OAuthIdentity {
  provider: OAuthProviderId;
  /** The provider's stable id for this account — the key we link on. */
  providerAccountId: string;
  email: string | null;
  /** Only true when the provider itself confirmed the address. */
  emailVerified: boolean;
  name: string | null;
}

/** A display name that cannot be empty, unbounded or control-laden. */
export function normalizeOAuthName(raw: unknown): string | null {
  const text = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.slice(0, 64);
}

/** A suggested username derived from a provider name or email local part. */
export function suggestUsername(input: { name?: string | null; email?: string | null; fallback?: string }): string {
  const sources = [input.name, input.email?.split("@")[0], input.fallback].map((v) =>
    String(v ?? "")
  );
  let first = "";
  for (const source of sources) {
    const cleaned = source
      .toLowerCase()
      .replace(/[^a-z0-9_.-]/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 32);
    if (!first) first = cleaned;
    // The first source that survives cleaning as a legal username wins; a
    // provider name of "!!!" or "x" is not one, so the next source is tried.
    if (cleaned.length >= 3) return cleaned;
  }
  return `player_${first || "user"}`;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Normalise an email; null when it is absent or unusable. */
export function normalizeOAuthEmail(raw: unknown): string | null {
  const email = String(raw ?? "").trim().toLowerCase();
  if (!email || email.length > 255 || !EMAIL_RE.test(email)) return null;
  return email;
}

// ── Provider-specific profile parsing (pure, for the tests) ─────────────────

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function parseDiscordProfile(json: unknown): OAuthIdentity | null {
  const j = asRecord(json);
  const id = typeof j.id === "string" ? j.id : "";
  if (!/^\d{5,25}$/.test(id)) return null;
  const verified = j.verified === true;
  const email = normalizeOAuthEmail(j.email);
  return {
    provider: "discord",
    providerAccountId: id,
    email,
    // An unverified email proves nothing — it could be anyone's address.
    emailVerified: verified,
    name: normalizeOAuthName(j.global_name ?? j.username),
  };
}

export function parseGoogleProfile(json: unknown): OAuthIdentity | null {
  const j = asRecord(json);
  const id = typeof j.sub === "string" ? j.sub : "";
  if (!id) return null;
  return {
    provider: "google",
    providerAccountId: id,
    email: normalizeOAuthEmail(j.email),
    emailVerified: j.email_verified === true || j.email_verified === "true",
    name: normalizeOAuthName(j.name),
  };
}

export function parseFacebookProfile(json: unknown): OAuthIdentity | null {
  const j = asRecord(json);
  const id = typeof j.id === "string" ? j.id : "";
  if (!/^\d{3,32}$/.test(id)) return null;
  return {
    provider: "facebook",
    providerAccountId: id,
    email: normalizeOAuthEmail(j.email),
    // Facebook does not report verification — see the registry note.
    emailVerified: false,
    name: normalizeOAuthName(j.name),
  };
}

/**
 * GitHub's `/user` payload may omit the email (the account may keep it
 * private), so the primary verified address comes from `/user/emails`.
 */
export function parseGithubProfile(json: unknown, emails: unknown): OAuthIdentity | null {
  const j = asRecord(json);
  const id = typeof j.id === "number" ? String(j.id) : typeof j.id === "string" ? j.id : "";
  if (!/^\d{1,20}$/.test(id)) return null;
  let email: string | null = null;
  let verified = false;
  const list = Array.isArray(emails) ? emails : [];
  const primary = list
    .map(asRecord)
    .find((e) => e.primary === true && e.verified === true) ??
    list.map(asRecord).find((e) => e.verified === true);
  if (primary) {
    email = normalizeOAuthEmail(primary.email);
    verified = email !== null;
  }
  if (!email) {
    // The /user payload's own address is not verified unless /user/emails
    // confirmed it; keep it as a label only.
    email = normalizeOAuthEmail(j.email);
  }
  return {
    provider: "github",
    providerAccountId: id,
    email,
    emailVerified: verified,
    name: normalizeOAuthName(j.name ?? j.login),
  };
}

export const GITHUB_EMAILS_ENDPOINT = GITHUB_EMAILS_URL;

// ── The decision an OAuth identity leads to ─────────────────────────────────

export type OAuthOutcome =
  /** An active account matched and it has no second factor: sign straight in. */
  | "sign_in"
  /** The account matched but has 2FA: a code is demanded before a session exists. */
  | "two_factor"
  /** The account exists but is suspended or banned. */
  | "suspended"
  /** No account matched and self-registration is closed. */
  | "registration_closed"
  /** No account matched and registration is open: show the completion form. */
  | "register";

export interface OAuthSignInState {
  accountExists: boolean;
  accountActive: boolean;
  twoFactorEnabled: boolean;
  registrationEnabled: boolean;
}

/**
 * Decide what a verified third-party identity may do.
 *
 * Two rules are absolute: a suspended account never gets in, and a 2FA account
 * is never let past its second factor just because the password step was
 * skipped — the callback stops at "two_factor" and the code is collected
 * before any session cookie is issued.
 */
export function oauthSignInDecision(s: OAuthSignInState): OAuthOutcome {
  if (s.accountExists) {
    if (!s.accountActive) return "suspended";
    if (s.twoFactorEnabled) return "two_factor";
    return "sign_in";
  }
  if (!s.registrationEnabled) return "registration_closed";
  return "register";
}

export const OAUTH_STATE_COOKIE = "gsm_oauth_state";
export const OAUTH_PENDING_COOKIE = "gsm_oauth_pending";
export const OAUTH_STATE_TTL_SECONDS = 600;
export const OAUTH_PENDING_TTL_SECONDS = 900;