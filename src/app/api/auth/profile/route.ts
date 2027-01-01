import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { users, gameServers, forumPosts } from "@/db/schema";
import { getCurrentUser, verifyPassword, hashPassword, getTokenFromHeaders } from "@/lib/auth";
import { eq, sql } from "drizzle-orm";
import { apiError, isUniqueViolation } from "@/lib/api-error";
import {
  normalizeEmail,
  normalizeProfileText,
  normalizeWebsite,
  checkPassword,
} from "@/lib/user-fields";

async function ensureThemeConfigColumn() {
  await db.execute(sql`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS theme_config JSONB
  `);
}

// GET /api/auth/profile — Get own full profile
export async function GET(req: NextRequest) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    await ensureThemeConfigColumn();

    const [user] = await db
      .select({
        id: users.id,
        username: users.username,
        email: users.email,
        role: users.role,
        status: users.status,
        bio: users.bio,
        location: users.location,
        website: users.website,
        themeConfig: users.themeConfig,
        maxServers: users.maxServers,
        twoFactorEnabled: users.twoFactorEnabled,
        lastLoginAt: users.lastLoginAt,
        lastLoginIp: users.lastLoginIp,
        loginCount: users.loginCount,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.id, auth.userId))
      .limit(1);

    if (!user) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const [serverCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(gameServers)
      .where(eq(gameServers.userId, auth.userId));

    const [postCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(forumPosts)
      .where(eq(forumPosts.userId, auth.userId));

    const myServers = await db
      .select({ id: gameServers.id, name: gameServers.name, status: gameServers.status })
      .from(gameServers)
      .where(eq(gameServers.userId, auth.userId));

    // Which third-party providers are linked to this account. Read-only here:
    // linking a provider to an existing account is an OAuth callback's job, so
    // the panel never has to trust a browser-supplied "link this account" flag.
    let linkedProviders: string[] = [];
    try {
      const { listLinkedProviders } = await import("@/lib/oauth-store");
      linkedProviders = await listLinkedProviders(auth.userId);
    } catch {
      linkedProviders = [];
    }

    return NextResponse.json({
      profile: user,
      serverCount: serverCount?.count || 0,
      postCount: postCount?.count || 0,
      servers: myServers,
      linkedProviders,
    });
  } catch (e: unknown) {
    return apiError(e, "Unknown", 500);
  }
}

// PATCH /api/auth/profile — Update own profile
export async function PATCH(req: NextRequest) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    await ensureThemeConfigColumn();

    const body = (await req.json()) as Record<string, unknown>;
    const updateData: Record<string, unknown> = { updatedAt: new Date() };

    // Fields the user can edit on their own profile. Every value is validated
    // here rather than in the browser: the same inputs used to reach the
    // database verbatim, so an over-long or malformed value surfaced as a raw
    // 500 and `website: "javascript:…"` became a clickable link in the panel's
    // own origin (rendered as <a href> in the profile panel).
    if (body.bio !== undefined) {
      const bio = normalizeProfileText(body.bio, "bio");
      if (!bio.ok) return NextResponse.json({ error: bio.error }, { status: 400 });
      updateData.bio = bio.value;
    }
    if (body.location !== undefined) {
      const location = normalizeProfileText(body.location, "location");
      if (!location.ok) return NextResponse.json({ error: location.error }, { status: 400 });
      updateData.location = location.value;
    }
    if (body.website !== undefined) {
      const website = normalizeWebsite(body.website);
      if (!website.ok) return NextResponse.json({ error: website.error }, { status: 400 });
      updateData.website = website.value;
    }
    if (body.email !== undefined) {
      const email = normalizeEmail(body.email);
      if (!email.ok) return NextResponse.json({ error: email.error }, { status: 400 });
      updateData.email = email.value;
    }
    if (body.themeConfig !== undefined) {
      // Stored as JSONB and replayed into inline styles; only an object is
      // meaningful, and it is bounded so a giant payload cannot sit on every
      // profile read.
      if (body.themeConfig !== null && (typeof body.themeConfig !== "object" || Array.isArray(body.themeConfig))) {
        return NextResponse.json({ error: "themeConfig must be an object" }, { status: 400 });
      }
      if (JSON.stringify(body.themeConfig)?.length > 4_096) {
        return NextResponse.json({ error: "themeConfig is too large" }, { status: 400 });
      }
      updateData.themeConfig = body.themeConfig;
    }

    // Password change requires current password, and must clear the same bar
    // registration and the reset flow enforce — the profile form only checked
    // for six characters in the browser and the route checked nothing at all.
    let passwordChanged = false;
    if (body.newPassword !== undefined && String(body.newPassword ?? "") !== "") {
      if (!body.currentPassword) {
        return NextResponse.json({ error: "Current password required" }, { status: 400 });
      }
      const pwCheck = checkPassword(body.newPassword);
      if (!pwCheck.ok) return NextResponse.json({ error: pwCheck.error }, { status: 400 });
      const [user] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, auth.userId)).limit(1);
      if (!user) return NextResponse.json({ error: "Not found" }, { status: 404 });

      const valid = await verifyPassword(String(body.currentPassword), user.passwordHash);
      if (!valid) {
        return NextResponse.json({ error: "Current password is incorrect" }, { status: 403 });
      }
      updateData.passwordHash = await hashPassword(pwCheck.value);
      passwordChanged = true;
    }

    let updated;
    try {
      [updated] = await db
        .update(users)
        .set(updateData)
        .where(eq(users.id, auth.userId))
        .returning({
          id: users.id,
          username: users.username,
          email: users.email,
          bio: users.bio,
          location: users.location,
          website: users.website,
          themeConfig: users.themeConfig,
        });
    } catch (e: unknown) {
      // Two accounts cannot share an email; the unique index arbitrates the
      // race the UI cannot see. Say so instead of a bare 500.
      if (isUniqueViolation(e)) {
        return NextResponse.json({ error: "That email is already in use" }, { status: 409 });
      }
      throw e;
    }

    // A password change that leaves the old sessions alive is half a password
    // change: a token copied off another machine stays valid for its full
    // seven days. Cut every other session, keep the browser that asked.
    if (passwordChanged) {
      const { revokeSessionsForUser } = await import("@/lib/session-store");
      await revokeSessionsForUser(auth.userId, getTokenFromHeaders(req.headers));
    }

    return NextResponse.json({ profile: updated });
  } catch (e: unknown) {
    return apiError(e, "Unknown", 500);
  }
}
