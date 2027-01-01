/**
 * Tests for third-party sign-in: the provider registry, the pure identity
 * parsers, the state cookie and the decision matrix.
 *
 * These pin the rules that are easy to get wrong and expensive to discover:
 * a redirect URI built from user input, a state cookie that does not travel
 * with the provider, an unverified email used to sign into somebody else's
 * account, and an OAuth callback that hands out a session past a 2FA gate.
 *
 *   npm test
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  OAUTH_PROVIDERS,
  OAUTH_PROVIDERS_LIST,
  OAUTH_STATE_COOKIE,
  buildAuthorizeUrl,
  decodeOAuthStateCookie,
  encodeOAuthStateCookie,
  isOAuthProvider,
  newOAuthState,
  normalizeOAuthEmail,
  normalizeOAuthName,
  oauthProvider,
  oauthRedirectUri,
  oauthSignInDecision,
  parseDiscordProfile,
  parseFacebookProfile,
  parseGithubProfile,
  parseGoogleProfile,
  suggestUsername,
} from "../src/lib/oauth-providers";
import { signPendingToken, verifyPendingToken, verifyToken } from "../src/lib/auth";

describe("provider registry", () => {
  test("the four providers are present, unique and https-only", () => {
    assert.deepEqual([...OAUTH_PROVIDERS].sort(), ["discord", "facebook", "github", "google"]);
    const ids = new Set(OAUTH_PROVIDERS_LIST.map((p) => p.id));
    assert.equal(ids.size, OAUTH_PROVIDERS_LIST.length);
    for (const p of OAUTH_PROVIDERS_LIST) {
      for (const url of [p.authorizeUrl, p.tokenUrl, p.profileUrl]) {
        assert.ok(url.startsWith("https://"), `${p.id} must talk to https only: ${url}`);
      }
      assert.ok(p.scopes.length > 0, `${p.id} needs scopes`);
      assert.ok(p.envClientId.length > 0 && p.envClientSecret.length > 0);
    }
  });

  test("setting keys are unique across providers", () => {
    const keys = OAUTH_PROVIDERS_LIST.flatMap((p) => [p.settingsKeyId, p.settingsKeySecret]);
    assert.equal(new Set(keys).size, keys.length);
  });

  test("discord keeps its historical callback path (registered in existing portals)", () => {
    assert.equal(oauthProvider("discord").callbackPath, "/api/auth/discord/callback");
    assert.equal(oauthRedirectUri("https://panel.example.com", "discord"), "https://panel.example.com/api/auth/discord/callback");
    assert.equal(oauthRedirectUri("https://panel.example.com/", "google"), "https://panel.example.com/api/auth/oauth/google/callback");
  });

  test("isOAuthProvider refuses anything not in the registry", () => {
    assert.equal(isOAuthProvider("google"), true);
    assert.equal(isOAuthProvider("myspace"), false);
    assert.equal(isOAuthProvider(""), false);
    assert.equal(isOAuthProvider(null), false);
    assert.equal(isOAuthProvider(42), false);
  });
});

describe("buildAuthorizeUrl", () => {
  test("carries exactly the documented parameters", () => {
    const url = new URL(
      buildAuthorizeUrl("google", {
        clientId: "cid.apps.googleusercontent.com",
        redirectUri: "https://panel.example.com/api/auth/oauth/google/callback",
        state: "a".repeat(32),
      })
    );
    assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(url.searchParams.get("client_id"), "cid.apps.googleusercontent.com");
    assert.equal(url.searchParams.get("redirect_uri"), "https://panel.example.com/api/auth/oauth/google/callback");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("state"), "a".repeat(32));
    assert.equal(url.searchParams.get("scope"), "openid email profile");
  });

  test("the redirect URI is whatever the caller was given, never re-derived", () => {
    const evil = "https://evil.example/steal";
    const url = new URL(buildAuthorizeUrl("facebook", { clientId: "x", redirectUri: evil, state: "s" }));
    // The builder is honest; the caller (oauth-flow) is what forbids this.
    assert.equal(url.searchParams.get("redirect_uri"), evil);
  });

  test("discord still asks for consent", () => {
    const url = new URL(buildAuthorizeUrl("discord", { clientId: "x", redirectUri: "https://p/cb", state: "s" }));
    assert.equal(url.searchParams.get("prompt"), "consent");
    assert.equal(url.searchParams.get("scope"), "identify email");
  });
});

describe("state cookie", () => {
  test("round-trips provider and state", () => {
    const state = newOAuthState();
    assert.match(state, /^[a-f0-9]{32}$/);
    const cookie = encodeOAuthStateCookie("github", state);
    assert.deepEqual(decodeOAuthStateCookie(cookie), { provider: "github", state });
  });

  test("rejects a mismatched provider, junk and truncated values", () => {
    const state = newOAuthState();
    assert.equal(decodeOAuthStateCookie("google"), null);
    assert.equal(decodeOAuthStateCookie("google.short"), null);
    assert.equal(decodeOAuthStateCookie("myspace." + state), null);
    assert.equal(decodeOAuthStateCookie(undefined), null);
    assert.equal(decodeOAuthStateCookie(null), null);
    assert.equal(decodeOAuthStateCookie(""), null);
    // A cookie from another provider cannot satisfy this one.
    assert.notEqual(decodeOAuthStateCookie(encodeOAuthStateCookie("discord", state))?.provider, "google");
  });

  test("the cookie name is the one the flow sets", () => {
    assert.equal(OAUTH_STATE_COOKIE, "gsm_oauth_state");
  });
});

describe("identity helpers", () => {
  test("normalizeOAuthName strips control characters and bounds the length", () => {
    assert.equal(normalizeOAuthName("  Ada   Lovelace "), "Ada Lovelace");
    assert.equal(normalizeOAuthName("bad\u0000name"), "bad name");
    assert.equal(normalizeOAuthName("x".repeat(200))?.length, 64);
    assert.equal(normalizeOAuthName(""), null);
    assert.equal(normalizeOAuthName(null), null);
    assert.equal(normalizeOAuthName("   "), null);
  });

  test("normalizeOAuthEmail lowercases and refuses junk", () => {
    assert.equal(normalizeOAuthEmail("  User@Example.COM "), "user@example.com");
    assert.equal(normalizeOAuthEmail("not-an-email"), null);
    assert.equal(normalizeOAuthEmail("a@b"), null);
    assert.equal(normalizeOAuthEmail(""), null);
  });

  test("suggestUsername derives a usable name from whatever the provider gave", () => {
    assert.equal(suggestUsername({ name: "Ada Lovelace" }), "ada_lovelace");
    assert.equal(suggestUsername({ email: "Zed@Example.com" }), "zed");
    assert.equal(
      suggestUsername({ email: "a@b.co", fallback: "12345" }),
      "12345",
      "a one-letter email local part is too short, so the next source is used"
    );
    assert.equal(suggestUsername({ name: "x", fallback: "y" }), "player_x", "nothing legal anywhere: pad instead of rejecting");
    assert.equal(suggestUsername({ name: "!!!", fallback: "abc" }), "abc");
    assert.equal(suggestUsername({ name: "x", fallback: "y" }), "player_x");
    assert.equal(suggestUsername({}), "player_user");
  });
});

describe("profile parsers", () => {
  test("discord: a verified email is marked verified, an unverified one is not", () => {
    const verified = parseDiscordProfile({ id: "123456789012345678", username: "ada", email: "a@b.co", verified: true });
    assert.deepEqual(verified, {
      provider: "discord",
      providerAccountId: "123456789012345678",
      email: "a@b.co",
      emailVerified: true,
      name: "ada",
    });
    const unverified = parseDiscordProfile({ id: "123456789012345678", username: "ada", email: "a@b.co", verified: false });
    assert.equal(unverified?.emailVerified, false);
    assert.equal(unverified?.email, "a@b.co", "still recorded as a label, just not trusted");
  });

  test("discord: an id that is not a snowflake is refused", () => {
    assert.equal(parseDiscordProfile({ id: "", username: "x" }), null);
    assert.equal(parseDiscordProfile({ id: "abc", username: "x" }), null);
    assert.equal(parseDiscordProfile(null), null);
  });

  test("google: email_verified as a string is honoured", () => {
    const p = parseGoogleProfile({ sub: "1029384756", email: "a@b.co", email_verified: "true", name: "Ada" });
    assert.equal(p?.emailVerified, true);
    assert.equal(p?.providerAccountId, "1029384756");
    assert.equal(parseGoogleProfile({ sub: "1", email: "a@b.co", email_verified: false })?.emailVerified, false);
    assert.equal(parseGoogleProfile({ email: "a@b.co" }), null, "no sub, no identity");
  });

  test("facebook: the email is never treated as verified", () => {
    const p = parseFacebookProfile({ id: "1234567890", name: "Ada", email: "a@b.co" });
    assert.equal(p?.provider, "facebook");
    assert.equal(p?.email, "a@b.co");
    assert.equal(p?.emailVerified, false, "Facebook does not report verification");
    assert.equal(parseFacebookProfile({ id: "ab" }), null);
  });

  test("github: the primary verified address from /user/emails wins", () => {
    const p = parseGithubProfile(
      { id: 42, login: "ada", name: "Ada Lovelace", email: "noreply@users.noreply.github.com" },
      [
        { email: "old@example.com", primary: false, verified: false },
        { email: "ada@example.com", primary: true, verified: true },
      ]
    );
    assert.equal(p?.providerAccountId, "42");
    assert.equal(p?.email, "ada@example.com");
    assert.equal(p?.emailVerified, true);
  });

  test("github: an unverified /user email stays a label", () => {
    const p = parseGithubProfile(
      { id: 7, login: "ada", email: "a@b.co" },
      [{ email: "a@b.co", primary: true, verified: false }]
    );
    assert.equal(p?.email, "a@b.co");
    assert.equal(p?.emailVerified, false);
    assert.equal(parseGithubProfile({ id: "not-a-number" }, []), null);
  });
});

describe("oauthSignInDecision", () => {
  const base = {
    accountExists: true,
    accountActive: true,
    twoFactorEnabled: false,
    registrationEnabled: true,
  };

  test("an active account without 2FA signs in", () => {
    assert.equal(oauthSignInDecision(base), "sign_in");
  });

  test("2FA is never bypassed: the callback stops at two_factor", () => {
    assert.equal(oauthSignInDecision({ ...base, twoFactorEnabled: true }), "two_factor");
  });

  test("a suspended or banned account is refused even with 2FA off", () => {
    assert.equal(oauthSignInDecision({ ...base, accountActive: false }), "suspended");
    assert.equal(oauthSignInDecision({ ...base, accountActive: false, twoFactorEnabled: true }), "suspended");
  });

  test("a new identity only creates an account when registration is open", () => {
    assert.equal(oauthSignInDecision({ ...base, accountExists: false }), "register");
    assert.equal(oauthSignInDecision({ ...base, accountExists: false, registrationEnabled: false }), "registration_closed");
  });
});

describe("hand-off tokens are not sessions", () => {
  test("a pending token round-trips for its own purpose only", () => {
    const token = signPendingToken("oauth_2fa", { userId: 7, provider: "google" }, 600);
    assert.deepEqual(verifyPendingToken<{ userId: number }>(token, "oauth_2fa")?.userId, 7);
    assert.equal(verifyPendingToken(token, "oauth_register"), null, "wrong purpose is refused");
  });

  test("verifyToken refuses a hand-off token, so it can never be replayed as a session", () => {
    const pending = signPendingToken("oauth_2fa", { userId: 7, provider: "google" }, 600);
    assert.equal(verifyToken(pending), null);
    const register = signPendingToken("oauth_register", { userId: 7 }, 600);
    assert.equal(verifyToken(register), null);
  });

  test("a garbage pending token is refused rather than throwing", () => {
    assert.equal(verifyPendingToken("not-a-token", "oauth_2fa"), null);
    assert.equal(verifyPendingToken("", "oauth_2fa"), null);
  });
});