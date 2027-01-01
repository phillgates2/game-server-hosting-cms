import { NextRequest, NextResponse } from "next/server";
import { verifyPendingToken } from "@/lib/auth";
import { getAuthPolicy } from "@/lib/auth-policy";
import { isOAuthProvider, oauthProvider } from "@/lib/oauth-providers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/auth/oauth/pending — what the sign-in screen needs to finish a
 * third-party registration.
 *
 * The hand-off itself lives in an httpOnly cookie, so the page cannot read it;
 * it asks here instead. The answer carries the provider's label, the
 * suggested username and whether a date of birth will be required — never a
 * token, and never the provider's account id.
 */
export async function GET(req: NextRequest) {
  const raw = req.cookies.get("gsm_oauth_pending")?.value;
  const pending = raw
    ? verifyPendingToken<{
        provider?: string;
        email?: string | null;
        name?: string | null;
        suggestedUsername?: string;
        emailVerified?: boolean;
      }>(raw, "oauth_register")
    : null;
  if (!pending || !isOAuthProvider(pending.provider)) {
    return NextResponse.json({ pending: false }, { status: 404 });
  }
  const policy = await getAuthPolicy();
  return NextResponse.json({
    pending: true,
    provider: pending.provider,
    label: oauthProvider(pending.provider).label,
    suggestedUsername: pending.suggestedUsername ?? "",
    email: pending.email ?? null,
    name: pending.name ?? null,
    registrationEnabled: policy.registrationEnabled,
    ageVerificationEnabled: policy.ageVerificationEnabled,
    minimumAccountAge: policy.minimumAccountAge,
  });
}
