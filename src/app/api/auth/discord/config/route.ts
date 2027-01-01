import { NextResponse } from "next/server";
import { getOAuthConfig } from "@/lib/oauth-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/auth/discord/config — is "Sign in with Discord" available?
 *
 * Public by design and answers a boolean only. Kept for the older sign-in
 * screen; new clients ask `/api/auth/oauth/config` for every provider at once.
 */
export async function GET() {
  try {
    const cfg = await getOAuthConfig("discord");
    return NextResponse.json({ enabled: cfg.configured });
  } catch {
    return NextResponse.json({ enabled: false });
  }
}
