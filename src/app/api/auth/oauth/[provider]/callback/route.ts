import { NextRequest, NextResponse } from "next/server";
import { isOAuthProvider } from "@/lib/oauth-providers";
import { handleOAuthCallback } from "@/lib/oauth-flow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/auth/oauth/[provider]/callback — the provider sends the user back.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ provider: string }> }
) {
  const { provider } = await params;
  if (!isOAuthProvider(provider)) {
    return NextResponse.redirect(new URL("/?oauth=unknown_provider", req.nextUrl.origin));
  }
  return handleOAuthCallback(req, provider);
}
