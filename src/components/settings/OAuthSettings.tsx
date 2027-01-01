"use client";

import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Save, Trash2 } from "lucide-react";
import { Badge, BTN, INPUT } from "@/components/settings/settingsUi";
import { CopyValue } from "@/components/settings/DiscordGuide";
import { fetchWithTimeout, messageForStatus } from "@/lib/api-client";

interface ProviderConfig {
  id: string;
  label: string;
  buttonLabel: string;
  color: string;
  onColor: string;
  portalUrl: string;
  portalHint: string;
  scopes: string;
  clientId: string;
  hasSecret: boolean;
  configured: boolean;
  source: "settings" | "env" | "none";
  redirectUri: string;
}

interface Draft {
  clientId: string;
  clientSecret: string;
}

/**
 * Third-party sign-in providers.
 *
 * One card per provider, each with its own save button: the credentials are
 * independent, and a form-wide Save would either send secrets that did not
 * change or leave one provider half-configured. The secret is write-only — the
 * API never returns it, so an empty secret input means "keep what is stored".
 */
export default function OAuthSettings() {
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string>("");
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoadError(null);
    try {
      const res = await fetchWithTimeout("/api/settings/oauth", { cache: "no-store", signal });
      const data = await res.json().catch(() => null);
      if (signal?.aborted) return;
      if (!res.ok || !data || !Array.isArray(data.providers)) {
        setLoadError(messageForStatus(res.ok ? 500 : res.status, data?.error));
        return;
      }
      const list = data.providers as ProviderConfig[];
      setProviders(list);
      setDrafts((prev) => {
        const next: Record<string, Draft> = {};
        for (const p of list) {
          next[p.id] = prev[p.id] ?? { clientId: p.clientId, clientSecret: "" };
        }
        return next;
      });
    } catch {
      if (!signal?.aborted) setLoadError("Could not load the sign-in providers.");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => void load(controller.signal), 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  function setDraft(id: string, patch: Partial<Draft>) {
    setDrafts((prev) => ({ ...prev, [id]: { ...(prev[id] ?? { clientId: "", clientSecret: "" }), ...patch } }));
  }

  async function save(id: string) {
    const draft = drafts[id] ?? { clientId: "", clientSecret: "" };
    setBusy(id);
    setFeedback(null);
    try {
      const res = await fetch("/api/settings/oauth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: id, clientId: draft.clientId, clientSecret: draft.clientSecret }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setFeedback({ kind: "err", text: data?.error || "Could not save" });
        return;
      }
      setDrafts((prev) => ({ ...prev, [id]: { clientId: draft.clientId, clientSecret: "" } }));
      setFeedback({ kind: "ok", text: "Saved." });
      await load();
    } catch {
      setFeedback({ kind: "err", text: "Network error" });
    } finally {
      setBusy("");
    }
  }

  async function clear(id: string) {
    setBusy(id);
    setFeedback(null);
    try {
      const res = await fetch("/api/settings/oauth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: id, clear: true }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setFeedback({ kind: "err", text: data?.error || "Could not clear" });
        return;
      }
      setFeedback({ kind: "ok", text: "Removed the stored credentials." });
      await load();
    } catch {
      setFeedback({ kind: "err", text: "Network error" });
    } finally {
      setBusy("");
    }
  }

  if (loading) {
    return (
      <div className="bg-bg-card border border-border rounded-xl p-6 text-sm text-text-muted">
        Loading sign-in providers…
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="bg-bg-card border border-danger/30 rounded-xl p-6 space-y-3">
        <p className="text-sm text-danger">{loadError}</p>
        <button type="button" onClick={() => void load()} className={BTN.secondary}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="bg-bg-card border border-border rounded-xl p-4 sm:p-6 space-y-2">
        <h3 className="text-base font-semibold text-text-primary">Sign in with a third party</h3>
        <p className="text-xs text-text-muted">
          Every provider below appears on the sign-in and registration screens as its own button once a client
          ID and secret are saved. Each one is registered with the provider and calls back to the redirect URL
          shown on its card. Signing in with a provider never bypasses two-factor authentication: an account
          with 2FA is asked for its code before a session exists, and a new account is only created after the
          person confirms a username and accepts the current terms.
        </p>
      </div>

      {feedback && (
        <div
          className={`rounded-lg border px-3 py-2 text-xs ${
            feedback.kind === "ok"
              ? "border-success/30 bg-success/10 text-success"
              : "border-danger/30 bg-danger/10 text-danger"
          }`}
        >
          {feedback.text}
        </div>
      )}

      {providers.map((p) => {
        const draft = drafts[p.id] ?? { clientId: p.clientId, clientSecret: "" };
        const dirty =
          draft.clientId.trim() !== p.clientId || (draft.clientSecret.trim() !== "" && !p.hasSecret);
        return (
          <div key={p.id} className="bg-bg-card border border-border rounded-xl p-4 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-xs font-bold border border-border"
                  style={{ backgroundColor: p.color, color: p.onColor }}
                  aria-hidden
                >
                  {p.label.slice(0, 1)}
                </span>
                <h4 className="text-sm font-semibold text-text-primary">{p.label}</h4>
                {p.configured ? (
                  <Badge tone="success">Enabled</Badge>
                ) : p.source === "env" || p.hasSecret || p.clientId ? (
                  <Badge tone="warning">Incomplete</Badge>
                ) : (
                  <Badge>Not configured</Badge>
                )}
              </div>
              <a
                href={p.portalUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs text-accent hover:underline"
              >
                Developer portal <ExternalLink size={12} aria-hidden />
              </a>
            </div>

            <p className="text-[11px] text-text-muted">{p.portalHint}</p>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-text-secondary" htmlFor={`oauth-id-${p.id}`}>
                  Client ID
                </label>
                <input
                  id={`oauth-id-${p.id}`}
                  className={INPUT}
                  value={draft.clientId}
                  onChange={(e) => setDraft(p.id, { clientId: e.target.value })}
                  placeholder={`${p.label} client ID`}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
              <div>
                <label
                  className="mb-1 block text-xs font-medium text-text-secondary"
                  htmlFor={`oauth-secret-${p.id}`}
                >
                  Client secret
                </label>
                <input
                  id={`oauth-secret-${p.id}`}
                  type="password"
                  className={INPUT}
                  value={draft.clientSecret}
                  onChange={(e) => setDraft(p.id, { clientSecret: e.target.value })}
                  placeholder={p.hasSecret ? "•••••••• (leave blank to keep)" : "Not set"}
                  autoComplete="new-password"
                />
              </div>
            </div>

            <CopyValue
              id={`oauth-redirect-${p.id}`}
              label="Redirect URL to register"
              value={p.redirectUri}
              hint={`Scopes requested: ${p.scopes}`}
            />

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void save(p.id)}
                disabled={busy === p.id || !dirty}
                className={`${BTN.primary} inline-flex items-center gap-2`}
              >
                <Save size={14} aria-hidden />
                {busy === p.id ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                onClick={() => void clear(p.id)}
                disabled={busy === p.id || (!p.hasSecret && !p.clientId)}
                className={`${BTN.secondary} inline-flex items-center gap-2`}
              >
                <Trash2 size={14} aria-hidden />
                Remove
              </button>
              {!dirty && <span className="text-[11px] text-text-muted">No changes</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}