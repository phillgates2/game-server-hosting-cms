import { NextRequest } from "next/server";
import { handleOAuthCallback } from "@/lib/oauth-flow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/auth/discord/callback — Discord sends the user back.
 *
 * Kept at its historical path (operators have it registered in the Discord
 * portal); the logic is the shared third-party flow.
 */
export async function GET(req: NextRequest) {
  return handleOAuthCallback(req, "discord");
}