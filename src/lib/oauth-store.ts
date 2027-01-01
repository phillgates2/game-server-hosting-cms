/**
 * Database side of third-party sign-in: the identity link table and the
 * per-provider client credentials.
 *
 * Kept out of the route files for the usual reason — the routes then only
 * decide *what* to do, and every query that matters (which account does this
 * provider id belong to, which provider is configured) is unit-testable
 * without a request pipeline.
 */

import { db } from "@/db";
import { oauthIdentities, settings, users } from "@/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { oncePerProcess } from "./once-per-process";
import {
  OAUTH_PROVIDERS_LIST,
  oauthProvider,
  type OAuthProviderId,
} from "./oauth-providers";

/**
 * `oauth_identities` postdates the installer for most installations, so it is
 * created lazily — the same pattern as `auth_sessions` and
 * `server_collaborators`. Once per process: an ALTER/CREATE takes a lock even
 * when the table already exists.
 */
export const ensureOAuthIdentitiesTable = oncePerProcess(async () => {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS oauth_identities (
      id SERIAL PRIMARY KEY,
      provider VARCHAR(16) NOT NULL,
      provider_account_id VARCHAR(64) NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email VARCHAR(254),
      created_at TIMESTAMP DEFAULT NOW() NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS oauth_identities_provider_account_uniq
    ON oauth_identities (provider, provider_account_id)
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS oauth_identities_user_id_idx
    ON oauth_identities (user_id)
  `);
});

export interface LinkedIdentity {
  userId: number;
  email: string | null;
}

/** Which panel account (if any) already owns this provider account. */
export async function findLinkedIdentity(
  provider: OAuthProviderId,
  providerAccountId: string
): Promise<LinkedIdentity | null> {
  await ensureOAuthIdentitiesTable();
  const [row] = await db
    .select({ userId: oauthIdentities.userId, email: oauthIdentities.email })
    .from(oauthIdentities)
    .where(
      and(
        eq(oauthIdentities.provider, provider),
        eq(oauthIdentities.providerAccountId, providerAccountId)
      )
    )
    .limit(1);
  return row ?? null;
}

/** Record (or refresh) the link. The unique index makes a race harmless. */
export async function linkIdentity(input: {
  provider: OAuthProviderId;
  providerAccountId: string;
  userId: number;
  email: string | null;
}): Promise<void> {
  await ensureOAuthIdentitiesTable();
  await db
    .insert(oauthIdentities)
    .values({
      provider: input.provider,
      providerAccountId: input.providerAccountId,
      userId: input.userId,
      email: input.email,
    })
    .onConflictDoUpdate({
      target: [oauthIdentities.provider, oauthIdentities.providerAccountId],
      set: { userId: input.userId, email: input.email },
    });
}

/** The account matching a *verified* email, or null. */
export async function findUserIdByVerifiedEmail(email: string): Promise<number | null> {
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`LOWER(${users.email}) = ${email.toLowerCase()}`)
    .limit(1);
  return row?.id ?? null;
}

/** Providers already linked to an account (for the profile screen). */
export async function listLinkedProviders(userId: number): Promise<string[]> {
  await ensureOAuthIdentitiesTable();
  const rows = await db
    .select({ provider: oauthIdentities.provider })
    .from(oauthIdentities)
    .where(eq(oauthIdentities.userId, userId));
  return rows.map((r) => r.provider);
}

// ── Client credentials ──────────────────────────────────────────────────────

export interface OAuthProviderConfig {
  id: OAuthProviderId;
  clientId: string;
  clientSecret: string;
  /** Both halves present: this provider can be used to sign in. */
  configured: boolean;
  /** Where the values came from: the settings table wins over the environment. */
  source: "settings" | "env" | "none";
}

const SETTING_KEYS = OAUTH_PROVIDERS_LIST.flatMap((p) => [
  p.settingsKeyId,
  p.settingsKeySecret,
]);

async function readSettings(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings)
      .where(inArray(settings.key, SETTING_KEYS));
    for (const row of rows) {
      const value = (row.value ?? "").trim();
      if (value) map.set(row.key, value);
    }
  } catch {
    // A settings-table problem must not break sign-in: fall through to env.
  }
  return map;
}

/** Every provider's credentials, resolved env → settings (settings wins). */
export async function getOAuthConfigs(): Promise<Record<string, OAuthProviderConfig>> {
  const stored = await readSettings();
  const out: Record<string, OAuthProviderConfig> = {};
  for (const def of OAUTH_PROVIDERS_LIST) {
    const id = stored.get(def.settingsKeyId) ?? process.env[def.envClientId]?.trim() ?? "";
    const secret =
      stored.get(def.settingsKeySecret) ?? process.env[def.envClientSecret]?.trim() ?? "";
    out[def.id] = {
      id: def.id,
      clientId: id,
      clientSecret: secret,
      configured: Boolean(id && secret),
      source: stored.has(def.settingsKeyId) || stored.has(def.settingsKeySecret)
        ? "settings"
        : id || secret
          ? "env"
          : "none",
    };
  }
  return out;
}

export async function getOAuthConfig(id: OAuthProviderId): Promise<OAuthProviderConfig> {
  const all = await getOAuthConfigs();
  return all[id] ?? { id, clientId: "", clientSecret: "", configured: false, source: "none" };
}

/** Providers the operator has actually configured, in registry order. */
export async function getConfiguredProviderIds(): Promise<OAuthProviderId[]> {
  const all = await getOAuthConfigs();
  return OAUTH_PROVIDERS_LIST.filter((p) => all[p.id]?.configured).map((p) => p.id);
}

async function putSetting(key: string, value: string | null): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value: value ?? "" })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: value ?? "", updatedAt: new Date() },
    });
}

/**
 * Save one or both halves of a provider's credentials.
 *
 * An empty secret means "leave it alone" — the settings screen never reads a
 * secret back, so a form that round-trips without retyping must not wipe it.
 */
export async function saveOAuthCredentials(
  id: OAuthProviderId,
  input: { clientId?: string; clientSecret?: string }
): Promise<void> {
  const def = oauthProvider(id);
  if (input.clientId !== undefined) {
    await putSetting(def.settingsKeyId, input.clientId.trim());
  }
  if (input.clientSecret !== undefined && input.clientSecret.trim() !== "") {
    await putSetting(def.settingsKeySecret, input.clientSecret.trim());
  }
}

/** Remove a provider's stored credentials (the env layer stays authoritative). */
export async function clearOAuthCredentials(id: OAuthProviderId): Promise<void> {
  const def = oauthProvider(id);
  await putSetting(def.settingsKeyId, null);
  await putSetting(def.settingsKeySecret, null);
}