"use client";

import { useEffect, useState, useCallback } from "react";
import {
  applyThemePreference,
  DEFAULT_CUSTOM_THEME,
  LAYOUT_OPTIONS,
  normalizeCustomTheme,
  persistThemePreference,
  THEME_OPTIONS,
  type CustomThemePalette,
  type LayoutMode,
  type ThemeName,
} from "@/lib/theme";
import { cssColorName, randomColorName } from "@/lib/color-names";

interface Profile {
  id: number;
  username: string;
  email: string;
  role: string;
  status: string;
  bio: string | null;
  location: string | null;
  website: string | null;
  themeConfig: unknown;
  maxServers: number | null;
  twoFactorEnabled: boolean | null;
  lastLoginAt: string | null;
  lastLoginIp: string | null;
  loginCount: number | null;
  createdAt: string;
}

interface MyServer {
  id: number;
  name: string;
  status: string;
}

export default function ProfilePanel() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [serverCount, setServerCount] = useState(0);
  const [postCount, setPostCount] = useState(0);
  const [servers, setServers] = useState<MyServer[]>([]);
  const [linkedProviders, setLinkedProviders] = useState<string[]>([]);
  const [editMode, setEditMode] = useState(false);
  const [form, setForm] = useState({ email: "", bio: "", location: "", website: "" });
  const [pwForm, setPwForm] = useState({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const [showPwChange, setShowPwChange] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeName>("nebula-dark");
  const [layoutMode, setLayoutMode] = useState<LayoutMode>("cozy");
  const [customTheme, setCustomTheme] = useState<CustomThemePalette>(DEFAULT_CUSTOM_THEME);
  const [themeSaving, setThemeSaving] = useState(false);
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [loading, setLoading] = useState(false);

  const loadProfile = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/profile");
      const data = await res.json();
      if (data.profile) {
        setProfile(data.profile);
        setServerCount(data.serverCount || 0);
        setPostCount(data.postCount || 0);
        setServers(data.servers || []);
        setLinkedProviders(Array.isArray(data.linkedProviders) ? (data.linkedProviders as string[]) : []);
        setForm({
          email: data.profile.email,
          bio: data.profile.bio || "",
          location: data.profile.location || "",
          website: data.profile.website || "",
        });

        const cfg = data.profile.themeConfig && typeof data.profile.themeConfig === "object"
          ? (data.profile.themeConfig as Record<string, unknown>)
          : {};
        const savedTheme = cfg.theme === "custom-user" || cfg.theme === "nebula-dark" || cfg.theme === "cloud-light" || cfg.theme === "ember-sun" || cfg.theme === "forest-command"
          ? (cfg.theme as ThemeName)
          : "nebula-dark";
        const savedLayout = cfg.layout === "compact" || cfg.layout === "cozy" || cfg.layout === "spacious"
          ? (cfg.layout as LayoutMode)
          : "cozy";
        const savedCustomTheme = normalizeCustomTheme(cfg.customTheme);

        setThemeMode(savedTheme);
        setLayoutMode(savedLayout);
        setCustomTheme(savedCustomTheme);
      }
    } catch { /* ignore */ }
  }, []);

  function applyThemeLive(nextTheme: ThemeName, nextLayout: LayoutMode, nextCustomTheme: CustomThemePalette) {
    const preference = { theme: nextTheme, layout: nextLayout, customTheme: nextCustomTheme };
    applyThemePreference(preference);
    persistThemePreference(preference);
  }

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadProfile();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadProfile]);

  async function saveProfile(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setMessage(null);
    try {
      const res = await fetch("/api/auth/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: "error", text: data.error || "Failed" });
      } else {
        setMessage({ type: "success", text: "Profile updated" });
        setEditMode(false);
        loadProfile();
      }
    } catch (e) {
      setMessage({ type: "error", text: e instanceof Error ? e.message : "Failed" });
    } finally {
      setLoading(false);
    }
  }

  async function changePassword(e: React.FormEvent) {
    e.preventDefault();
    if (pwForm.newPassword !== pwForm.confirmPassword) {
      setMessage({ type: "error", text: "Passwords do not match" });
      return;
    }
    if (pwForm.newPassword.length < 6) {
      setMessage({ type: "error", text: "Password must be at least 6 characters" });
      return;
    }
    setLoading(true);
    setMessage(null);
    try {
      const res = await fetch("/api/auth/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: pwForm.currentPassword, newPassword: pwForm.newPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: "error", text: data.error || "Failed" });
      } else {
        setMessage({ type: "success", text: "Password changed successfully" });
        setPwForm({ currentPassword: "", newPassword: "", confirmPassword: "" });
        setShowPwChange(false);
      }
    } catch (e) {
      setMessage({ type: "error", text: e instanceof Error ? e.message : "Failed" });
    } finally {
      setLoading(false);
    }
  }

  async function saveThemeSettings() {
    setThemeSaving(true);
    setMessage(null);
    try {
      const themeConfig = {
        theme: themeMode,
        layout: layoutMode,
        customTheme,
      };

      applyThemeLive(themeMode, layoutMode, customTheme);

      const res = await fetch("/api/auth/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ themeConfig }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: "error", text: data.error || "Failed to save theme" });
        return;
      }

      setMessage({ type: "success", text: "Theme saved to your profile" });
    } catch (e) {
      setMessage({ type: "error", text: e instanceof Error ? e.message : "Failed to save theme" });
    } finally {
      setThemeSaving(false);
    }
  }

  function resetThemeBuilder() {
    setThemeMode("nebula-dark");
    setLayoutMode("cozy");
    setCustomTheme(DEFAULT_CUSTOM_THEME);
    applyThemeLive("nebula-dark", "cozy", DEFAULT_CUSTOM_THEME);
  }

  if (!profile) {
    return <div className="text-center py-12"><div className="inline-block w-8 h-8 border-4 border-accent border-t-transparent rounded-full animate-spin" /></div>;
  }

  const roleBadge = profile.role === "admin" ? "bg-danger/15 text-danger" : profile.role === "moderator" ? "bg-purple/15 text-purple" : "bg-accent/15 text-accent";

  return (
    <div className="animate-fade-in panel-view space-y-6 max-w-4xl">
      <h2 className="text-2xl font-bold">👤 My Profile</h2>

      {message && (
        <div className={`p-4 rounded-lg text-sm ${message.type === "success" ? "bg-success/15 text-success" : "bg-danger/15 text-danger"}`}>
          {message.text}
        </div>
      )}

      {/* Profile card */}
      <div className="gaming-surface rounded-xl p-6">
        <div className="flex items-start gap-6">
          <div className="w-20 h-20 rounded-full bg-accent/20 flex items-center justify-center text-accent text-3xl font-bold flex-shrink-0">
            {profile.username[0].toUpperCase()}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-3 mb-1">
              <h3 className="text-xl font-bold">{profile.username}</h3>
              <span className={`px-2 py-0.5 rounded text-xs font-medium ${roleBadge}`}>{profile.role}</span>
              <span className={`px-2 py-0.5 rounded text-xs font-medium ${profile.status === "active" ? "bg-success/15 text-success" : "bg-warning/15 text-warning"}`}>{profile.status}</span>
            </div>
            <p className="text-text-muted text-sm">{profile.email}</p>
            {profile.bio && <p className="text-text-secondary text-sm mt-2">{profile.bio}</p>}
            <div className="flex gap-4 mt-3 text-xs text-text-muted">
              {profile.location && <span>📍 {profile.location}</span>}
              {profile.website && <a href={profile.website} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">🔗 {profile.website}</a>}
            </div>
          </div>
          <button onClick={() => setEditMode(!editMode)} className="px-4 py-2 bg-accent/15 text-accent rounded-lg text-sm font-medium">
            {editMode ? "Cancel" : "Edit Profile"}
          </button>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <MiniStat label="Servers" value={`${serverCount}/${profile.maxServers ?? 5}`} icon="🎮" />
        <MiniStat label="Forum Posts" value={String(postCount)} icon="💬" />
        <MiniStat label="Logins" value={String(profile.loginCount ?? 0)} icon="🔑" />
        <MiniStat label="Member Since" value={new Date(profile.createdAt).toLocaleDateString()} icon="📅" />
      </div>

      {/* Edit form */}
      {editMode && (
        <form onSubmit={saveProfile} className="gaming-surface rounded-xl p-6 space-y-4">
          <h3 className="font-semibold">Edit Profile</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-text-muted mb-1">Email</label>
              <input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className="w-full px-3 py-2 gaming-chip rounded-lg text-sm" />
            </div>
            <div>
              <label className="block text-xs text-text-muted mb-1">Location</label>
              <input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} className="w-full px-3 py-2 gaming-chip rounded-lg text-sm" placeholder="City, Country" />
            </div>
            <div>
              <label className="block text-xs text-text-muted mb-1">Website</label>
              <input value={form.website} onChange={(e) => setForm({ ...form, website: e.target.value })} className="w-full px-3 py-2 gaming-chip rounded-lg text-sm" placeholder="https://..." />
            </div>
          </div>
          <div>
            <label className="block text-xs text-text-muted mb-1">Bio</label>
            <textarea value={form.bio} onChange={(e) => setForm({ ...form, bio: e.target.value })} rows={3} className="w-full px-3 py-2 gaming-chip rounded-lg text-sm resize-y" placeholder="Tell us about yourself..." />
          </div>
          <button type="submit" disabled={loading} className="px-6 py-2 bg-success hover:opacity-90 disabled:opacity-50 text-white rounded-lg text-sm font-medium">
            {loading ? "Saving..." : "Save Profile"}
          </button>
        </form>
      )}

      {/* Password change */}
      <div className="gaming-surface rounded-xl p-6">
        <button onClick={() => setShowPwChange(!showPwChange)} className="flex items-center gap-2 text-sm font-medium text-text-primary">
          🔒 Change Password <span className="text-text-muted text-xs">{showPwChange ? "▼" : "▶"}</span>
        </button>
        {showPwChange && (
          <form onSubmit={changePassword} className="mt-4 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs text-text-muted mb-1">Current Password</label>
                <input type="password" value={pwForm.currentPassword} onChange={(e) => setPwForm({ ...pwForm, currentPassword: e.target.value })} className="w-full px-3 py-2 gaming-chip rounded-lg text-sm" required />
              </div>
              <div>
                <label className="block text-xs text-text-muted mb-1">New Password</label>
                <input type="password" value={pwForm.newPassword} onChange={(e) => setPwForm({ ...pwForm, newPassword: e.target.value })} className="w-full px-3 py-2 gaming-chip rounded-lg text-sm" required />
              </div>
              <div>
                <label className="block text-xs text-text-muted mb-1">Confirm New Password</label>
                <input type="password" value={pwForm.confirmPassword} onChange={(e) => setPwForm({ ...pwForm, confirmPassword: e.target.value })} className="w-full px-3 py-2 gaming-chip rounded-lg text-sm" required />
              </div>
            </div>
            <button type="submit" disabled={loading} className="px-6 py-2 bg-warning/80 hover:bg-warning text-white rounded-lg text-sm font-medium disabled:opacity-50">
              {loading ? "Changing..." : "Change Password"}
            </button>
          </form>
        )}
      </div>

      {/* Theme generator */}
      <div className="gaming-surface rounded-xl p-6 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="font-semibold">Theme Generator</h3>
            <p className="text-xs text-text-muted">Create your own color palette and save it to your account.</p>
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={resetThemeBuilder} className="px-3 py-1.5 gaming-chip rounded-lg text-xs">Reset</button>
            <button type="button" onClick={() => void saveThemeSettings()} disabled={themeSaving} className="px-3 py-1.5 bg-accent hover:bg-accent-hover disabled:opacity-50 text-white rounded-lg text-xs font-medium">
              {themeSaving ? "Saving..." : "Save Theme"}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs text-text-muted mb-1">Theme Type</label>
            <select
              value={themeMode}
              onChange={(e) => {
                const nextTheme = e.target.value as ThemeName;
                setThemeMode(nextTheme);
                applyThemeLive(nextTheme, layoutMode, customTheme);
              }}
              className="w-full px-3 py-2 gaming-chip rounded-lg text-sm"
            >
              {THEME_OPTIONS.map((t) => (
                <option key={t.id} value={t.id}>{t.label}</option>
              ))}
              <option value="custom-user">Custom Theme</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-text-muted mb-1">Layout Density</label>
            <select
              value={layoutMode}
              onChange={(e) => {
                const nextLayout = e.target.value as LayoutMode;
                setLayoutMode(nextLayout);
                applyThemeLive(themeMode, nextLayout, customTheme);
              }}
              className="w-full px-3 py-2 gaming-chip rounded-lg text-sm"
            >
              {LAYOUT_OPTIONS.map((layout) => (
                <option key={layout.id} value={layout.id}>{layout.label}</option>
              ))}
            </select>
          </div>
        </div>

        {themeMode === "custom-user" && (
          <>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
              <ColorField label="Background" value={customTheme.bgPrimary} onChange={(value) => {
                const next = { ...customTheme, bgPrimary: value };
                setCustomTheme(next);
                applyThemeLive("custom-user", layoutMode, next);
              }} />
              <ColorField label="Surface" value={customTheme.bgCard} onChange={(value) => {
                const next = { ...customTheme, bgCard: value };
                setCustomTheme(next);
                applyThemeLive("custom-user", layoutMode, next);
              }} />
              <ColorField label="Border" value={customTheme.border} onChange={(value) => {
                const next = { ...customTheme, border: value };
                setCustomTheme(next);
                applyThemeLive("custom-user", layoutMode, next);
              }} />
              <ColorField label="Text" value={customTheme.textPrimary} onChange={(value) => {
                const next = { ...customTheme, textPrimary: value };
                setCustomTheme(next);
                applyThemeLive("custom-user", layoutMode, next);
              }} />
              <ColorField label="Accent" value={customTheme.accent} onChange={(value) => {
                const next = { ...customTheme, accent: value };
                setCustomTheme(next);
                applyThemeLive("custom-user", layoutMode, next);
              }} />
              <ColorField label="Success" value={customTheme.success} onChange={(value) => {
                const next = { ...customTheme, success: value };
                setCustomTheme(next);
                applyThemeLive("custom-user", layoutMode, next);
              }} />
              <ColorField label="Warning" value={customTheme.warning} onChange={(value) => {
                const next = { ...customTheme, warning: value };
                setCustomTheme(next);
                applyThemeLive("custom-user", layoutMode, next);
              }} />
              <ColorField label="Danger" value={customTheme.danger} onChange={(value) => {
                const next = { ...customTheme, danger: value };
                setCustomTheme(next);
                applyThemeLive("custom-user", layoutMode, next);
              }} />
              <ColorField label="Glow" value={customTheme.auroraA} onChange={(value) => {
                const next = { ...customTheme, auroraA: value };
                setCustomTheme(next);
                applyThemeLive("custom-user", layoutMode, next);
              }} allowRgba />
            </div>

            <div className="flex items-center gap-3">
              <label className="text-xs text-text-muted">Color Scheme</label>
              <select
                value={customTheme.scheme}
                onChange={(e) => {
                  const next: CustomThemePalette = { ...customTheme, scheme: e.target.value === "light" ? "light" : "dark" };
                  setCustomTheme(next);
                  applyThemeLive("custom-user", layoutMode, next);
                }}
                className="px-3 py-1.5 gaming-chip rounded-lg text-xs"
              >
                <option value="dark">Dark</option>
                <option value="light">Light</option>
              </select>
            </div>
          </>
        )}
      </div>

      {/* My servers */}
      {servers.length > 0 && (
        <div className="gaming-surface rounded-xl p-6">
          <h3 className="font-semibold mb-4">🎮 My Servers ({servers.length})</h3>
          <div className="space-y-2">
            {servers.map((s) => (
              <div key={s.id} className="flex items-center justify-between bg-bg-secondary rounded-lg p-3">
                <span className="font-medium text-sm">{s.name}</span>
                <span className={`px-2 py-0.5 rounded text-xs font-medium ${s.status === "running" ? "bg-success/15 text-success" : "bg-bg-tertiary text-text-muted"}`}>{s.status}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Security info */}
      <div className="gaming-surface rounded-xl p-6">
        <h3 className="font-semibold mb-4">🔐 Security</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
          <div className="md:col-span-2">
            <TwoFactorManager enabled={Boolean(profile.twoFactorEnabled)} onChanged={() => void loadProfile()} />
          </div>
          {linkedProviders.length > 0 && (
            <div>
              <p className="text-text-muted text-xs mb-1">Sign-in methods</p>
              <p className="text-sm">Password, {linkedProviders.join(", ")}</p>
            </div>
          )}
          <div>
            <p className="text-text-muted text-xs mb-1">Last Login</p>
            <p>{profile.lastLoginAt ? new Date(profile.lastLoginAt).toLocaleString() : "—"}</p>
          </div>
          <div>
            <p className="text-text-muted text-xs mb-1">Last Login IP</p>
            <p className="font-mono text-xs">{profile.lastLoginIp || "—"}</p>
          </div>
          <div>
            <p className="text-text-muted text-xs mb-1">Total Logins</p>
            <p>{profile.loginCount ?? 0}</p>
          </div>
        </div>
      </div>

      <SessionManager />
    </div>
  );
}

/**
 * Full 2FA lifecycle: setup (QR + secret), verify-to-enable, single-use
 * recovery codes shown exactly once, and disable. Kept self-contained so the
 * flow cannot drift from the /api/auth/2fa routes it talks to.
 */
function TwoFactorManager({ enabled, onChanged }: { enabled: boolean; onChanged: () => void }) {
  const [stage, setStage] = useState<"idle" | "setup" | "codes">("idle");
  const [qr, setQr] = useState("");
  const [secret, setSecret] = useState("");
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  async function beginSetup() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/auth/2fa/setup", { method: "POST" });
      const data = await res.json();
      if (!res.ok) { setMsg({ kind: "err", text: data.error || "Setup failed" }); return; }
      setQr(data.qrCode);
      setSecret(data.secret);
      setCode("");
      setStage("setup");
    } catch {
      setMsg({ kind: "err", text: "Network error" });
    } finally {
      setBusy(false);
    }
  }

  async function confirmEnable() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/auth/2fa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, action: "enable" }),
      });
      const data = await res.json();
      if (!res.ok) { setMsg({ kind: "err", text: data.error || "Could not enable 2FA" }); return; }
      setRecoveryCodes(data.recoveryCodes || []);
      setStage("codes");
      onChanged();
    } catch {
      setMsg({ kind: "err", text: "Network error" });
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/auth/2fa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, action: "disable" }),
      });
      const data = await res.json();
      if (!res.ok) { setMsg({ kind: "err", text: data.error || "Could not disable 2FA" }); return; }
      setMsg({ kind: "ok", text: "Two-factor authentication disabled." });
      setCode("");
      setStage("idle");
      onChanged();
    } catch {
      setMsg({ kind: "err", text: "Network error" });
    } finally {
      setBusy(false);
    }
  }

  const inputCls = "w-full px-3 py-2 bg-bg-secondary border border-border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-accent";

  return (
    <div className="space-y-3">
      <p className="text-text-muted text-xs mb-1">Two-Factor Authentication</p>
      <p className={enabled ? "text-success text-sm" : "text-text-muted text-sm"}>
        {enabled ? "✅ Enabled" : "❌ Not enabled"}
      </p>

      {!enabled && stage === "idle" && (
        <button onClick={() => void beginSetup()} disabled={busy} className="px-3 py-2 bg-accent/15 text-accent rounded-lg text-xs font-medium disabled:opacity-40">
          {busy ? "Preparing…" : "Set up 2FA"}
        </button>
      )}

      {!enabled && stage === "setup" && (
        <div className="space-y-3 bg-bg-secondary rounded-lg p-4">
          <p className="text-xs text-text-muted">Scan the QR code with your authenticator app (or enter the secret), then confirm with the 6-digit code.</p>
          {qr && <img src={qr} alt="2FA QR code" className="w-40 h-40 rounded-lg bg-white p-2" />}
          <p className="font-mono text-xs break-all text-text-secondary">{secret}</p>
          <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6-digit code" inputMode="numeric" className={inputCls} />
          <div className="flex gap-2">
            <button onClick={() => void confirmEnable()} disabled={busy || code.length !== 6} className="px-3 py-2 bg-accent text-white rounded-lg text-xs font-medium disabled:opacity-40">Confirm &amp; Enable</button>
            <button onClick={() => setStage("idle")} className="px-3 py-2 bg-bg-card border border-border rounded-lg text-xs text-text-muted">Cancel</button>
          </div>
        </div>
      )}

      {!enabled && stage === "codes" && (
        <div className="space-y-3 bg-bg-secondary rounded-lg p-4">
          <p className="text-sm font-medium text-success">2FA enabled. Save these recovery codes — they are shown only once.</p>
          <p className="text-xs text-text-muted">Each code works one time if you lose access to your authenticator.</p>
          <div className="grid grid-cols-2 gap-2 font-mono text-sm">
            {recoveryCodes.map((c) => (
              <span key={c} className="bg-bg-card border border-border rounded px-2 py-1.5 text-text-primary">{c}</span>
            ))}
          </div>
          <button
            onClick={() => { void navigator.clipboard.writeText(recoveryCodes.join("\n")).catch(() => undefined); setMsg({ kind: "ok", text: "Recovery codes copied." }); }}
            className="px-3 py-2 bg-bg-card border border-border rounded-lg text-xs text-text-secondary"
          >
            Copy all codes
          </button>
          <button onClick={() => setStage("idle")} className="block px-3 py-2 bg-accent text-white rounded-lg text-xs font-medium">I have saved them</button>
        </div>
      )}

      {enabled && (
        <div className="space-y-2 bg-bg-secondary rounded-lg p-4">
          <p className="text-xs text-text-muted">To disable 2FA, enter a current code from your authenticator (or a recovery code).</p>
          <input value={code} onChange={(e) => setCode(e.target.value.slice(0, 12))} placeholder="Code" className={inputCls} />
          <button onClick={() => void disable()} disabled={busy || code.length < 6} className="px-3 py-2 bg-danger/15 text-danger rounded-lg text-xs font-medium disabled:opacity-40">
            {busy ? "Working…" : "Disable 2FA"}
          </button>
        </div>
      )}

      {msg && <p className={`text-xs ${msg.kind === "ok" ? "text-success" : "text-danger"}`}>{msg.text}</p>}
    </div>
  );
}

function ColorField({
  label,
  value,
  onChange,
  allowRgba,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  allowRgba?: boolean;
}) {
  const fallbackHex = /^#[0-9A-F]{6}$/i.test(value) ? value : "#000000";
  const named = cssColorName(value);

  /** Roll a pleasant color; rgba fields keep their alpha. */
  function roll() {
    const c = randomColorName();
    if (!allowRgba) {
      onChange(c.hex);
      return;
    }
    const match = /^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(value.trim());
    const alpha = match?.[1] ?? "0.14";
    const rgb = c.css.replace(/^rgb\(|\)$/g, "");
    onChange(`rgba(${rgb}, ${alpha})`);
  }

  return (
    <div className="space-y-1">
      <label className="block text-xs text-text-muted">{label}</label>
      <div className="flex gap-2 items-center">
        <input
          type="color"
          value={fallbackHex}
          onChange={(e) => onChange(e.target.value)}
          className="h-9 w-10 rounded cursor-pointer bg-transparent border border-border"
        />
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="flex-1 px-2 py-1.5 gaming-chip rounded-lg text-xs font-mono"
          placeholder={allowRgba ? "#RRGGBB or rgba(...)" : "#RRGGBB"}
        />
        <button
          type="button"
          title="Generate a color name"
          onClick={roll}
          className="h-9 w-9 rounded-lg bg-bg-secondary border border-border hover:border-accent/40 text-sm leading-none shrink-0"
        >
          🎲
        </button>
      </div>
      {named && (
        <p className="text-[10px] text-text-muted mt-0.5">✨ {named.name}</p>
      )}
    </div>
  );
}

function MiniStat({ label, value, icon }: { label: string; value: string; icon: string }) {
  return (
    <div className="gaming-surface rounded-xl p-4">
      <div className="flex items-center gap-2 mb-1">
        <span>{icon}</span>
        <span className="text-text-muted text-xs">{label}</span>
      </div>
      <p className="text-lg font-bold">{value}</p>
    </div>
  );
}

interface SessionInfo {
  id: number;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

/** Active login sessions for this account, with instant revocation. */
function SessionManager() {
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/sessions");
      if (res.ok) setSessions((await res.json()).sessions || []);
    } catch { /* panel stays usable */ } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(t);
  }, [load]);

  async function revoke(id: number, isCurrent: boolean) {
    if (isCurrent && !window.confirm("Revoke your CURRENT session? You will be logged out.")) return;
    setBusyId(id);
    try {
      const res = await fetch(`/api/auth/sessions/${id}`, { method: "DELETE" });
      if (res.ok) {
        if (isCurrent) {
          window.location.reload();
          return;
        }
        setSessions((prev) => prev.filter((s) => s.id !== id));
      }
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="gaming-surface rounded-xl p-6">
      <h3 className="font-semibold mb-4">🖥️ Active Sessions</h3>
      {!loaded ? (
        <p className="text-text-muted text-sm">Loading sessions…</p>
      ) : sessions.length === 0 ? (
        <p className="text-text-muted text-sm">No tracked sessions. (Sessions created before tracking was enabled appear on their next request.)</p>
      ) : (
        <div className="space-y-2">
          {sessions.map((s) => (
            <div key={s.id} className="flex items-center justify-between gap-3 flex-wrap rounded-lg border border-border bg-bg-secondary/40 px-3 py-2">
              <div className="min-w-0">
                <p className="text-sm font-medium flex items-center gap-2">
                  {s.current ? "🟢" : "⚪"} {s.ipAddress || "unknown IP"}
                  {s.current && <span className="text-[10px] px-1.5 py-0.5 rounded bg-success/15 text-success font-semibold">this device</span>}
                </p>
                <p className="text-xs text-text-muted truncate max-w-[420px]">{s.userAgent || "unknown client"}</p>
                <p className="text-[10px] text-text-muted mt-0.5">
                  signed in {new Date(s.createdAt).toLocaleString()} · last seen {new Date(s.lastSeenAt).toLocaleString()}
                </p>
              </div>
              <button
                onClick={() => void revoke(s.id, s.current)}
                disabled={busyId === s.id}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium shrink-0 disabled:opacity-40 ${s.current ? "bg-warning/15 text-warning hover:bg-warning/25" : "bg-danger/15 text-danger hover:bg-danger/25"}`}
              >
                {busyId === s.id ? "…" : s.current ? "Log out" : "Revoke"}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
