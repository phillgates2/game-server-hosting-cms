"use client";

import { useEffect, useRef, useState } from "react";

interface AuthUser {
  id: number;
  username: string;
  role: string;
}

interface OAuthProviderButton {
  id: string;
  label: string;
  buttonLabel: string;
  color: string;
  onColor: string;
}

interface PendingRegistration {
  provider: string;
  label: string;
  suggestedUsername: string;
  email: string | null;
  ageVerificationEnabled: boolean;
  minimumAccountAge: number;
}

interface Props {
  onLogin: (user: AuthUser) => void;
}

type Mode = "login" | "register" | "forgot" | "reset";

export default function LoginForm({ onLogin }: Props) {
  const [mode, setMode] = useState<Mode>("login");
  const [form, setForm] = useState({ username: "", email: "", password: "", dateOfBirth: "" });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  // Set once the server reports the account has 2FA enabled, which reveals the
  // code field and keeps it visible while the user retries.
  const [twoFactorRequired, setTwoFactorRequired] = useState(false);
  const [twoFactorCode, setTwoFactorCode] = useState("");
  // "Set up two-factor authentication now" on the registration form.
  const [enableTwoFactor, setEnableTwoFactor] = useState(false);
  // Password-reset state.
  const [forgotIdentifier, setForgotIdentifier] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [newPassword, setNewPassword] = useState("");

  // Third-party sign-in: which providers this panel has configured.
  const [providers, setProviders] = useState<OAuthProviderButton[]>([]);
  // The two follow-up screens the OAuth callback can land on.
  const [oauthStage, setOauthStage] = useState<"none" | "register" | "two_factor">("none");
  const [pending, setPending] = useState<PendingRegistration | null>(null);
  const [oauthCode, setOauthCode] = useState("");
  const [oauthUser, setOauthUser] = useState<AuthUser | null>(null);

  // Terms of Service acceptance. The version fetched with the form is the one
  // the reader is agreeing to; if the operator republishes the documents while
  // the form is open the server answers 409 and the checkbox is reset, so a
  // consent is never recorded against text the person was not shown.
  const [legalVersion, setLegalVersion] = useState("");
  const [acceptedTerms, setAcceptedTerms] = useState(false);

  // Registration-time 2FA setup: the secret comes back exactly once, already
  // stored but not enabled until a code confirms it.
  const [twoFactorSetup, setTwoFactorSetup] = useState<{ qrCode: string; secret: string } | null>(
    null
  );
  const [setupCode, setSetupCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);

  // Read the URL once (reset tokens, OAuth outcomes, OAuth availability).
  // Deferred like the rest of the panel's mount-time reads: the lint rule
  // rightly rejects synchronous setState straight inside an effect.
  const didInit = useRef(false);
  useEffect(() => {
    if (didInit.current) return;
    didInit.current = true;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams(window.location.search);
      const token = params.get("reset");
      if (token && /^[a-f0-9]{64}$/.test(token)) {
        setResetToken(token);
        setMode("reset");
      }

      // Third-party sign-in outcomes land as /?oauth=<code> from the callback.
      const oauth = params.get("oauth");
      if (oauth) {
        const messages: Record<string, string> = {
          ok: "Signed in.",
          denied: "Third-party sign-in was cancelled.",
          error: "Third-party sign-in failed. Try again, or use your password.",
          unknown_provider: "That sign-in provider is not available on this panel.",
          not_configured: "That sign-in method is not configured on this panel.",
          no_email: "The provider did not share an email address, so it cannot sign in here.",
          suspended: "That account is suspended or banned.",
          no_register: "Self-registration is disabled on this panel, so no new account was created.",
          registration_closed: "Self-registration is disabled on this panel, so no new account was created.",
          age_gate: "New accounts must declare a date of birth (Australian minimum-age law).",
          "2fa": "That account has two-factor authentication enabled — sign in with your password and a code.",
        };
        if (oauth === "register") {
          // Finish a third-party registration: username, terms, and a date of
          // birth when the age gate is on.
          setOauthStage("register");
          fetch("/api/auth/oauth/pending", { cache: "no-store" })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
              if (d && d.pending) setPending(d as PendingRegistration);
              else {
                setOauthStage("none");
                setError("That sign-in has expired. Start again from the sign-in screen.");
              }
            })
            .catch(() => setOauthStage("none"));
        } else if (oauth === "two_factor") {
          // The provider verified the person, but the account has 2FA: no
          // session exists until a code is presented.
          setOauthStage("two_factor");
        } else {
          const msg = messages[oauth] ?? "Third-party sign-in failed.";
          if (oauth === "ok") setNotice(msg);
          else setError(msg);
        }
        window.history.replaceState({}, "", window.location.pathname);
      }

      fetch("/api/auth/oauth/config", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : { providers: [] }))
        .then((d) => setProviders(Array.isArray(d?.providers) ? (d.providers as OAuthProviderButton[]) : []))
        .catch(() => setProviders([]));

      // The published version of the terms/privacy documents. Failure is not
      // fatal: the server skips the acceptance check when it cannot resolve a
      // version either, so a settings-table problem cannot block signups.
      fetch("/api/legal/public", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : { version: "" }))
        .then((d) => setLegalVersion(typeof d?.version === "string" ? d.version : ""))
        .catch(() => setLegalVersion(""));
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");

    const endpoint = mode === "login" ? "/api/auth/login" : "/api/auth/register";
    const body =
      mode === "login"
        ? { username: form.username, password: form.password, ...(twoFactorCode ? { twoFactorCode } : {}) }
        : { ...form, acceptedTerms, legalVersion, enableTwoFactor };

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.twoFactorRequired) {
          setTwoFactorRequired(true);
          setTwoFactorCode("");
        }
        // The terms changed under the open form: re-read them, and require a
        // fresh tick against the new version.
        if (res.status === 409 && data.code === "stale") {
          setAcceptedTerms(false);
          fetch("/api/legal/public", { cache: "no-store" })
            .then((r) => (r.ok ? r.json() : { version: "" }))
            .then((d) => setLegalVersion(typeof d?.version === "string" ? d.version : ""))
            .catch(() => {});
        }
        setError(data.error || "Authentication failed");
      } else {
        setTwoFactorRequired(false);
        setTwoFactorCode("");
        if (data.twoFactorSetup) {
          // Registration succeeded and a secret was minted: show the QR and
          // let the person confirm it before dropping into the panel. The
          // session already exists, so "Skip" is always available.
          setTwoFactorSetup(data.twoFactorSetup);
          setOauthUser(data.user);
          setSetupCode("");
        } else {
          onLogin(data.user);
        }
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  }

  /** Confirm the 2FA secret minted during registration. */
  async function confirmSetup(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/2fa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "enable", code: setupCode }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Could not enable two-factor authentication");
        return;
      }
      setRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
      setTwoFactorSetup(null);
    } catch {
      setError("Network error");
    } finally {
      setLoading(false);
    }
  }

  /** The OAuth callback stopped here: present a code before any session exists. */
  async function submitOAuthCode(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/oauth/2fa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: oauthCode }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Invalid two-factor code");
        return;
      }
      onLogin(data.user);
    } catch {
      setError("Network error");
    } finally {
      setLoading(false);
    }
  }

  /** Finish a third-party registration: username, terms, date of birth. */
  async function submitOAuthRegistration(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/oauth/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: form.username,
          dateOfBirth: form.dateOfBirth,
          acceptedTerms,
          legalVersion,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && data.code === "stale") {
          setAcceptedTerms(false);
          fetch("/api/legal/public", { cache: "no-store" })
            .then((r) => (r.ok ? r.json() : { version: "" }))
            .then((d) => setLegalVersion(typeof d?.version === "string" ? d.version : ""))
            .catch(() => {});
        }
        setError(data.error || "Could not finish the registration");
        return;
      }
      onLogin(data.user);
    } catch {
      setError("Network error");
    } finally {
      setLoading(false);
    }
  }

  async function handleForgot(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: forgotIdentifier }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Could not send the reset email.");
      } else {
        setNotice(data.message || "If that account exists, a reset link has been sent.");
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  }

  async function handleReset(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: resetToken, password: newPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Could not send the reset email.");
      } else {
        setNotice("Password updated — sign in with your new password.");
        setMode("login");
        setForm((f) => ({ ...f, password: "" }));
        setResetToken("");
        setNewPassword("");
        // Drop the one-time token from the address bar.
        window.history.replaceState({}, "", window.location.pathname);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  }

  const heading =
    oauthStage === "register"
      ? `Finish creating your account${pending ? ` with ${pending.label}` : ""}`
      : oauthStage === "two_factor"
        ? "Confirm it's you"
        : twoFactorSetup
          ? "Secure your account"
          : mode === "login"
            ? "Sign in to manage your servers"
            : mode === "register"
              ? "Create your account to access the panel"
              : mode === "forgot"
                ? "Get a password reset link"
                : "Choose a new password";

  const inputCls =
    "w-full px-4 py-2.5 bg-bg-secondary border border-border rounded-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-accent";

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="w-full max-w-md animate-fade-in space-y-5">
        <div className="text-center">
          <div className="inline-block">
            <h1 className="text-4xl font-bold mb-2">🎮</h1>
            <h2 className="text-2xl font-bold text-text-primary">GameServer Manager</h2>
          </div>
          <p className="text-text-secondary text-sm mt-1">{heading}</p>
        </div>

        <div className="bg-bg-card border border-border rounded-2xl overflow-hidden shadow-2xl">
          {/* ── Third-party registration completion ───────────────────── */}
          {oauthStage === "register" && (
            <form onSubmit={submitOAuthRegistration} className="p-6 space-y-4">
              <div className="bg-accent/10 border border-accent/20 rounded-lg p-3 text-xs text-text-secondary">
                <p className="font-medium text-text-primary mb-1">
                  {pending ? `Signed in with ${pending.label}` : "Third-party sign-in"}
                </p>
                <p>
                  {pending?.email
                    ? `Your account will use ${pending.email}.`
                    : "Your account will use the email address the provider shared."}{" "}
                  Choose a username and accept the terms to finish.
                </p>
              </div>

              <div>
                <label className="block text-sm font-medium text-text-secondary mb-1">Username</label>
                <input
                  type="text"
                  value={form.username}
                  onChange={(e) => setForm({ ...form, username: e.target.value })}
                  className={inputCls}
                  required
                  minLength={3}
                  maxLength={64}
                  pattern="[A-Za-z0-9_.\-]{3,64}"
                  placeholder={pending?.suggestedUsername || "Choose a username"}
                  autoFocus
                />
                <p className="text-[10px] text-text-muted mt-1">
                  3–64 characters: letters, numbers, dot, dash and underscore.
                </p>
              </div>

              {pending?.ageVerificationEnabled && (
                <div>
                  <label className="block text-sm font-medium text-text-secondary mb-1">Date of birth</label>
                  <input
                    type="date"
                    value={form.dateOfBirth}
                    onChange={(e) => setForm({ ...form, dateOfBirth: e.target.value })}
                    className={inputCls}
                    required
                    autoComplete="bday"
                    max={new Date().toISOString().slice(0, 10)}
                  />
                  <p className="text-[10px] text-text-muted mt-1">
                    Australian law (Online Safety Amendment Act 2024) requires you to be at least{" "}
                    {pending.minimumAccountAge || 16} to hold an account.
                  </p>
                </div>
              )}

              <div className="rounded-lg border border-border bg-bg-secondary p-3">
                <label className="flex items-start gap-2.5 text-xs text-text-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={acceptedTerms}
                    onChange={(e) => setAcceptedTerms(e.target.checked)}
                    required
                    className="mt-0.5 h-4 w-4 accent-[var(--color-accent)] flex-shrink-0"
                  />
                  <span>
                    I am at least 16, and I agree to the{" "}
                    <a href="/terms" target="_blank" rel="noreferrer" className="text-accent hover:underline">
                      Terms of Service
                    </a>{" "}
                    and{" "}
                    <a href="/privacy" target="_blank" rel="noreferrer" className="text-accent hover:underline">
                      Privacy Policy
                    </a>
                    .
                  </span>
                </label>
                {legalVersion && (
                  <p className="text-[10px] text-text-muted mt-1.5 pl-6">
                    You are accepting <span className="font-mono">v{legalVersion}</span>. The version you accept,
                    and when, is recorded.
                  </p>
                )}
              </div>

              {error && (
                <div className="bg-danger/10 border border-danger/30 text-danger text-sm rounded-lg p-3">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full py-3 bg-accent hover:bg-accent-hover disabled:opacity-50 text-white rounded-lg font-medium transition-colors"
              >
                {loading ? "Creating account…" : "Create account"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setOauthStage("none");
                  setError("");
                }}
                className="w-full py-2 text-sm text-text-muted hover:text-text-primary transition-colors"
              >
                ← Back to sign in
              </button>
            </form>
          )}

          {/* ── OAuth second factor ─────────────────────────────────────── */}
          {oauthStage === "two_factor" && (
            <form onSubmit={submitOAuthCode} className="p-6 space-y-4">
              <div className="bg-bg-secondary border border-border rounded-lg p-3 text-xs text-text-secondary">
                <p>
                  Your account has two-factor authentication enabled. Enter the 6-digit code from your
                  authenticator app (or a recovery code) to finish signing in.
                </p>
              </div>

              <div>
                <label className="block text-sm font-medium text-text-secondary mb-1">Two-Factor Code</label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={oauthCode}
                  onChange={(e) => setOauthCode(e.target.value.replace(/\D/g, ""))}
                  className="w-full px-4 py-2.5 bg-bg-secondary border border-border rounded-lg text-text-primary tracking-[0.4em] text-center font-mono focus:outline-none focus:ring-2 focus:ring-accent"
                  placeholder="000000"
                  autoFocus
                  required
                />
                <p className="text-[10px] text-text-muted mt-1">
                  The provider verified your identity; this step proves it is still you.
                </p>
              </div>

              {error && (
                <div className="bg-danger/10 border border-danger/30 text-danger text-sm rounded-lg p-3">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full py-3 bg-accent hover:bg-accent-hover disabled:opacity-50 text-white rounded-lg font-medium transition-colors"
              >
                {loading ? "Checking…" : "Verify and sign in"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setOauthStage("none");
                  setError("");
                }}
                className="w-full py-2 text-sm text-text-muted hover:text-text-primary transition-colors"
              >
                ← Back to sign in
              </button>
            </form>
          )}

          {/* ── Registration-time 2FA setup ─────────────────────────────── */}
          {oauthStage === "none" && twoFactorSetup && (
            <div className="p-6 space-y-4">
              {recoveryCodes.length > 0 ? (
                <>
                  <div className="bg-success/10 border border-success/30 rounded-lg p-3 text-xs text-text-secondary">
                    <p className="font-medium text-text-primary mb-1">Two-factor authentication is on</p>
                    <p>
                      Save these recovery codes somewhere safe. Each works once, and they are the only way
                      back in if you lose your authenticator.
                    </p>
                  </div>
                  <div className="bg-bg-secondary border border-border rounded-lg p-3 font-mono text-xs grid grid-cols-2 gap-1.5">
                    {recoveryCodes.map((code) => (
                      <span key={code} className="text-text-primary">
                        {code}
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (oauthUser) onLogin(oauthUser);
                    }}
                    className="w-full py-3 bg-accent hover:bg-accent-hover text-white rounded-lg font-medium transition-colors"
                  >
                    Continue to the panel
                  </button>
                </>
              ) : (
                <form onSubmit={confirmSetup} className="space-y-4">
                  <div className="bg-bg-secondary border border-border rounded-lg p-3 text-xs text-text-secondary">
                    <p className="font-medium text-text-primary mb-1">Add a second step to your sign-in</p>
                    <p>
                      Scan the code with your authenticator app (Google Authenticator, 1Password, Authy…),
                      then enter the 6-digit code it shows.
                    </p>
                  </div>
                  <div className="flex justify-center">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={twoFactorSetup.qrCode}
                      alt="Two-factor QR code"
                      className="w-44 h-44 rounded-xl bg-white p-2"
                    />
                  </div>
                  <p className="text-[10px] text-text-muted break-all">
                    Or enter this key manually:{" "}
                    <span className="font-mono text-text-secondary">{twoFactorSetup.secret}</span>
                  </p>
                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-1">Code</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="[0-9]*"
                      maxLength={6}
                      value={setupCode}
                      onChange={(e) => setSetupCode(e.target.value.replace(/\D/g, ""))}
                      className="w-full px-4 py-2.5 bg-bg-secondary border border-border rounded-lg text-text-primary tracking-[0.4em] text-center font-mono focus:outline-none focus:ring-2 focus:ring-accent"
                      placeholder="000000"
                      autoFocus
                      required
                    />
                  </div>
                  {error && (
                    <div className="bg-danger/10 border border-danger/30 text-danger text-sm rounded-lg p-3">
                      {error}
                    </div>
                  )}
                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full py-3 bg-accent hover:bg-accent-hover disabled:opacity-50 text-white rounded-lg font-medium transition-colors"
                  >
                    {loading ? "Checking…" : "Verify and enable"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (oauthUser) onLogin(oauthUser);
                    }}
                    className="w-full py-2 text-sm text-text-muted hover:text-text-primary transition-colors"
                  >
                    Skip for now — I will enable it later
                  </button>
                </form>
              )}
            </div>
          )}

          {/* ── Password sign-in / registration ─────────────────────────── */}
          {oauthStage === "none" && !twoFactorSetup && (mode === "login" || mode === "register") && (
            <div className="grid grid-cols-2">
              <button
                onClick={() => {
                  setMode("login");
                  setError("");
                  setNotice("");
                }}
                className={`py-3 text-sm font-medium transition-colors ${
                  mode === "login"
                    ? "bg-accent text-white"
                    : "bg-bg-secondary text-text-muted hover:text-text-primary"
                }`}
              >
                Sign In
              </button>
              <button
                onClick={() => {
                  setMode("register");
                  setError("");
                  setNotice("");
                }}
                className={`py-3 text-sm font-medium transition-colors ${
                  mode === "register"
                    ? "bg-accent text-white"
                    : "bg-bg-secondary text-text-muted hover:text-text-primary"
                }`}
              >
                Register
              </button>
            </div>
          )}

          {oauthStage === "none" && !twoFactorSetup && (mode === "login" || mode === "register") && (
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              {mode === "register" && (
                <div className="bg-accent/10 border border-accent/20 rounded-lg p-3 text-xs text-text-secondary">
                  <p className="font-medium text-text-primary mb-1">First account tip</p>
                  <p>
                    The first account created after installation becomes the main administrator automatically.
                  </p>
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-text-secondary mb-1">Username</label>
                <input
                  type="text"
                  value={form.username}
                  onChange={(e) => setForm({ ...form, username: e.target.value })}
                  className={inputCls}
                  required
                  placeholder={mode === "login" ? "Enter your username" : "Choose a username"}
                />
              </div>

              {mode === "register" && (
                <div>
                  <label className="block text-sm font-medium text-text-secondary mb-1">Email</label>
                  <input
                    type="email"
                    value={form.email}
                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                    className={inputCls}
                    required
                    placeholder="you@example.com"
                  />
                </div>
              )}

              {mode === "register" && (
                <div>
                  <label className="block text-sm font-medium text-text-secondary mb-1">Date of birth</label>
                  <input
                    type="date"
                    value={form.dateOfBirth}
                    onChange={(e) => setForm({ ...form, dateOfBirth: e.target.value })}
                    className={inputCls}
                    required
                    autoComplete="bday"
                    max={new Date().toISOString().slice(0, 10)}
                  />
                  <p className="text-[10px] text-text-muted mt-1">
                    Australian law (Online Safety Amendment Act 2024) requires you to be at least 16 to hold an
                    account.
                  </p>
                </div>
              )}

              {mode === "register" && (
                <div className="rounded-lg border border-border bg-bg-secondary p-3">
                  <label className="flex items-start gap-2.5 text-xs text-text-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={acceptedTerms}
                      onChange={(e) => setAcceptedTerms(e.target.checked)}
                      required
                      className="mt-0.5 h-4 w-4 accent-[var(--color-accent)] flex-shrink-0"
                    />
                    <span>
                      I am at least 16, and I agree to the{" "}
                      <a href="/terms" target="_blank" rel="noreferrer" className="text-accent hover:underline">
                        Terms of Service
                      </a>{" "}
                      and{" "}
                      <a href="/privacy" target="_blank" rel="noreferrer" className="text-accent hover:underline">
                        Privacy Policy
                      </a>
                      .
                    </span>
                  </label>
                  {legalVersion && (
                    <p className="text-[10px] text-text-muted mt-1.5 pl-6">
                      You are accepting <span className="font-mono">v{legalVersion}</span>. The version you
                      accept, and when, is recorded.
                    </p>
                  )}
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-sm font-medium text-text-secondary">Password</label>
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="text-xs text-accent hover:underline"
                  >
                    {showPassword ? "Hide" : "Show"}
                  </button>
                </div>
                <input
                  type={showPassword ? "text" : "password"}
                  value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                  className={inputCls}
                  required
                  placeholder={mode === "login" ? "Enter your password" : "Choose a strong password"}
                  minLength={mode === "register" ? 8 : undefined}
                />
                {mode === "register" && (
                  <p className="text-[10px] text-text-muted mt-1">Use at least 8 characters.</p>
                )}
                {mode === "login" && (
                  <button
                    type="button"
                    onClick={() => {
                      setMode("forgot");
                      setError("");
                      setNotice("");
                    }}
                    className="text-xs text-accent hover:underline mt-1"
                  >
                    Forgot your password?
                  </button>
                )}
              </div>

              {mode === "register" && (
                <label className="flex items-start gap-2.5 text-xs text-text-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={enableTwoFactor}
                    onChange={(e) => setEnableTwoFactor(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-[var(--color-accent)] flex-shrink-0"
                  />
                  <span>
                    Set up two-factor authentication now (recommended — a QR code follows).
                  </span>
                </label>
              )}

              {mode === "login" && twoFactorRequired && (
                <div>
                  <label className="block text-sm font-medium text-text-secondary mb-1">
                    Two-Factor Code
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]*"
                    maxLength={6}
                    value={twoFactorCode}
                    onChange={(e) => setTwoFactorCode(e.target.value.replace(/\D/g, ""))}
                    className="w-full px-4 py-2.5 bg-bg-secondary border border-border rounded-lg text-text-primary tracking-[0.4em] text-center font-mono focus:outline-none focus:ring-2 focus:ring-accent"
                    placeholder="000000"
                    autoFocus
                    required
                  />
                  <p className="text-[10px] text-text-muted mt-1">
                    Enter the 6-digit code from your authenticator app.
                  </p>
                </div>
              )}

              {error && (
                <div className="bg-danger/10 border border-danger/30 text-danger text-sm rounded-lg p-3">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full py-3 bg-accent hover:bg-accent-hover disabled:opacity-50 text-white rounded-lg font-medium transition-colors"
              >
                {loading ? "Please wait..." : mode === "login" ? "Sign In" : "Create Account"}
              </button>

              {providers.length > 0 && (
                <>
                  <div className="flex items-center gap-3 text-[10px] text-text-muted">
                    <span className="h-px flex-1 bg-border" />
                    or
                    <span className="h-px flex-1 bg-border" />
                  </div>
                  <div className="space-y-2">
                    {providers.map((p) => (
                      <a
                        key={p.id}
                        href={`/api/auth/oauth/${encodeURIComponent(p.id)}`}
                        className="block w-full py-3 text-center rounded-lg font-medium transition-opacity hover:opacity-90 border border-border"
                        style={{ backgroundColor: p.color, color: p.onColor }}
                      >
                        {mode === "register" ? p.buttonLabel.replace(/^Continue/, "Sign up") : p.buttonLabel}
                      </a>
                    ))}
                  </div>
                  {mode === "register" && (
                    <p className="text-[10px] text-text-muted text-center">
                      Third-party sign-up asks you to confirm a username and accept the terms before an account
                      is created.
                    </p>
                  )}
                </>
              )}
            </form>
          )}

          {oauthStage === "none" && !twoFactorSetup && mode === "forgot" && (
            <form onSubmit={handleForgot} className="p-6 space-y-4">
              <div className="bg-bg-secondary border border-border rounded-lg p-3 text-xs text-text-secondary">
                <p>
                  Enter your <strong>username or email address</strong>. If the account exists, a one-time reset
                  link (valid for one hour) will be emailed to it.
                </p>
              </div>
              <div>
                <label className="block text-sm font-medium text-text-secondary mb-1">
                  Username or email
                </label>
                <input
                  type="text"
                  value={forgotIdentifier}
                  onChange={(e) => setForgotIdentifier(e.target.value)}
                  className={inputCls}
                  required
                  placeholder="you, or you@example.com"
                />
              </div>
              {error && (
                <div className="bg-danger/10 border border-danger/30 text-danger text-sm rounded-lg p-3">
                  {error}
                </div>
              )}
              {notice && (
                <div className="bg-success/10 border border-success/30 text-success text-sm rounded-lg p-3">
                  {notice}
                </div>
              )}
              <button
                type="submit"
                disabled={loading}
                className="w-full py-3 bg-accent hover:bg-accent-hover disabled:opacity-50 text-white rounded-lg font-medium transition-colors"
              >
                {loading ? "Please wait..." : "Send Reset Link"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("login");
                  setError("");
                  setNotice("");
                }}
                className="w-full py-2 text-sm text-text-muted hover:text-text-primary transition-colors"
              >
                ← Back to sign in
              </button>
            </form>
          )}

          {oauthStage === "none" && !twoFactorSetup && mode === "reset" && (
            <form onSubmit={handleReset} className="p-6 space-y-4">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-sm font-medium text-text-secondary">New password</label>
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="text-xs text-accent hover:underline"
                  >
                    {showPassword ? "Hide" : "Show"}
                  </button>
                </div>
                <input
                  type={showPassword ? "text" : "password"}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className={inputCls}
                  required
                  minLength={8}
                  placeholder="Choose a new password"
                  autoFocus
                />
                <p className="text-[10px] text-text-muted mt-1">At least 8 characters. The link works once.</p>
              </div>
              {error && (
                <div className="bg-danger/10 border border-danger/30 text-danger text-sm rounded-lg p-3">
                  {error}
                </div>
              )}
              <button
                type="submit"
                disabled={loading || newPassword.length < 8}
                className="w-full py-3 bg-accent hover:bg-accent-hover disabled:opacity-50 text-white rounded-lg font-medium transition-colors"
              >
                {loading ? "Please wait..." : "Set New Password"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("login");
                  setError("");
                  setNotice("");
                }}
                className="w-full py-2 text-sm text-text-muted hover:text-text-primary transition-colors"
              >
                ← Back to sign in
              </button>
            </form>
          )}
        </div>

        {notice && mode === "login" && oauthStage === "none" && !twoFactorSetup && (
          <div className="bg-success/10 border border-success/30 text-success text-sm rounded-xl p-3">
            {notice}
          </div>
        )}

        <div className="bg-bg-card border border-border rounded-xl p-4 text-xs text-text-muted space-y-1">
          <p className="font-medium text-text-primary">Need help?</p>
          <p>
            1. Install a game template in <strong>Games</strong>.
          </p>
          <p>
            2. Add a machine in <strong>Nodes</strong>.
          </p>
          <p>
            3. Create a server in <strong>Servers</strong>.
          </p>
        </div>
      </div>
    </div>
  );
}