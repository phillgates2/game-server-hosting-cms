import { NextRequest, NextResponse } from "next/server";
import { completeOAuthRegistration } from "@/lib/oauth-flow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/auth/oauth/complete — confirm a third-party registration
// (username, terms, date of birth when the age gate is on).
export async function POST(req: NextRequest) {
  try {
    return await completeOAuthRegistration(req);
  } catch {
    return NextResponse.json({ error: "Could not complete the registration" }, { status: 500 });
  }
}
