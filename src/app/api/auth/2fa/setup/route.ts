import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { eq } from "drizzle-orm";
import { apiError } from "@/lib/api-error";
import { issueTotpSecret } from "@/lib/totp";

// POST /api/auth/2fa/setup — Generate TOTP secret and QR code
export async function POST(req: NextRequest) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const [user] = await db.select({ username: users.username, twoFactorEnabled: users.twoFactorEnabled }).from(users).where(eq(users.id, auth.userId)).limit(1);
    if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 });

    const { secret, uri, qrCode } = await issueTotpSecret(user.username);

    // Store the secret temporarily: nothing accepts a code until verify
    // turns the feature on.
    await db
      .update(users)
      .set({ twoFactorSecret: secret, updatedAt: new Date() })
      .where(eq(users.id, auth.userId));

    return NextResponse.json({ secret, qrCode, uri });
  } catch (e: unknown) {
    return apiError(e, "Failed", 500);
  }
}
