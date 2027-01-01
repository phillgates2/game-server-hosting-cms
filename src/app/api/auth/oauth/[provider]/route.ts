import { NextRequest, NextResponse } from "next/server";
import { isOAuthProvider } from "@/lib/oauth-providers";
import { startOAuth } from "@/lib/oauth-flow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/auth/oauth/[provider] — begin a third-party sign-in.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;
  if (!isOAuthProvider(provider)) {
    // Unknown provider: back to the sign-in screen, not a 404 page.
    return NextResponse.redirect(new URL("/?oauth=unknown_provider", req.nextUrl.origin));
  }
  return startOAuth(req, provider);
}
