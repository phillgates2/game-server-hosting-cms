import { NextRequest } from "next/server";
import { startOAuth } from "@/lib/oauth-flow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/auth/discord — begin "Sign in with Discord".
 *
 * The path is kept because it is what existing deployments registered with
 * Discord; the flow itself lives in `oauth-flow.ts` and is shared with Google,
 * Facebook and GitHub.
 */
export async function GET(req: NextRequest) {
  return startOAuth(req, "discord");
}