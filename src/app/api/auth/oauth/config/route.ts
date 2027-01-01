import { NextResponse } from "next/server";
import { OAUTH_PROVIDERS_LIST } from "@/lib/oauth-providers";
import { getOAuthConfigs } from "@/lib/oauth-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/auth/oauth/config — which "Continue with …" buttons to show.
 *
 * Public by design: the sign-in screen needs this before anyone is signed in.
 * It answers with provider ids, labels and brand colours only — never a client
 * id, a secret or a redirect URI — so a visitor learns nothing they could not
 * derive from the buttons existing.
 */
export async function GET() {
  try {
    const configs = await getOAuthConfigs();
    return NextResponse.json({
      providers: OAUTH_PROVIDERS_LIST.filter((p) => configs[p.id]?.configured).map((p) => ({
        id: p.id,
        label: p.label,
        buttonLabel: p.buttonLabel,
        color: p.color,
        onColor: p.onColor,
      })),
    });
  } catch {
    // Fresh install with no settings table yet: no provider is configured.
    return NextResponse.json({ providers: [] });
  }
}
