import { NextRequest, NextResponse } from "next/server";
import { verifyOAuthTwoFactor } from "@/lib/oauth-flow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/auth/oauth/2fa — present a TOTP or recovery code for a third-party
// sign-in. No session exists until this succeeds.
export async function POST(req: NextRequest) {
  try {
    return await verifyOAuthTwoFactor(req);
  } catch {
    return NextResponse.json({ error: "Could not verify the code" }, { status: 500 });
  }
}
