import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { apiError } from "@/lib/api-error";
import { OAUTH_PROVIDERS_LIST, isOAuthProvider, oauthRedirectUri } from "@/lib/oauth-providers";
import {
  clearOAuthCredentials,
  getOAuthConfigs,
  saveOAuthCredentials,
} from "@/lib/oauth-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function requireAdmin(req: NextRequest) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return null;
  return (await hasPermission(auth.userId, "panel.settings", auth.keyScope)) ? auth : null;
}

/**
 * GET /api/settings/oauth
 *
 * One entry per provider: what is configured, where its redirect URL must be
 * registered, and — never — the secret itself. The client only learns whether
 * a secret is stored, because the form round-trips without retyping it.
 */
export async function GET(req: NextRequest) {
  if (!(await requireAdmin(req))) {
    return NextResponse.json({ error: "Permission denied" }, { status: 403 });
  }
  try {
    const configs = await getOAuthConfigs();
    const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || "";
    const proto = req.headers.get("x-forwarded-proto") || new URL(req.url).protocol.replace(":", "");
    const origin = host ? `${proto}://${host}` : new URL(req.url).origin;
    return NextResponse.json({
      providers: OAUTH_PROVIDERS_LIST.map((p) => ({
        id: p.id,
        label: p.label,
        buttonLabel: p.buttonLabel,
        color: p.color,
        onColor: p.onColor,
        portalUrl: p.portalUrl,
        portalHint: p.portalHint,
        scopes: p.scopes,
        clientId: configs[p.id]?.clientId ?? "",
        hasSecret: Boolean(configs[p.id]?.clientSecret),
        configured: Boolean(configs[p.id]?.configured),
        source: configs[p.id]?.source ?? "none",
        redirectUri: oauthRedirectUri(origin, p.id),
      })),
    });
  } catch (e: unknown) {
    return apiError(e, "Could not read the sign-in providers", 500);
  }
}

/**
 * POST /api/settings/oauth
 *
 * Body: `{ provider, clientId?, clientSecret?, clear? }`.
 *
 * Only the fields present are written. An empty `clientSecret` keeps the
 * stored one (the form never reads it back); `clear: true` removes both halves
 * so a provider can be turned off again.
 */
export async function POST(req: NextRequest) {
  if (!(await requireAdmin(req))) {
    return NextResponse.json({ error: "Permission denied" }, { status: 403 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const provider = body.provider;
  if (!isOAuthProvider(provider)) {
    return NextResponse.json({ error: "Unknown provider" }, { status: 400 });
  }

  try {
    if (body.clear === true) {
      await clearOAuthCredentials(provider);
      return NextResponse.json({ ok: true, cleared: true });
    }

    const patch: { clientId?: string; clientSecret?: string } = {};
    if (body.clientId !== undefined) {
      const clientId = String(body.clientId ?? "").trim();
      if (clientId.length > 255) {
        return NextResponse.json({ error: "clientId is too long" }, { status: 400 });
      }
      patch.clientId = clientId;
    }
    if (body.clientSecret !== undefined) {
      const secret = String(body.clientSecret ?? "").trim();
      if (secret.length > 512) {
        return NextResponse.json({ error: "clientSecret is too long" }, { status: 400 });
      }
      // Empty means "unchanged": the settings screen never shows the secret.
      if (secret !== "") patch.clientSecret = secret;
    }
    if (patch.clientId === undefined && patch.clientSecret === undefined) {
      return NextResponse.json({ error: "Nothing to save" }, { status: 400 });
    }

    await saveOAuthCredentials(provider, patch);
    return NextResponse.json({ ok: true });
  } catch (e: unknown) {
    return apiError(e, "Could not save the sign-in provider", 500);
  }
}
