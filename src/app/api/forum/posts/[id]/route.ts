import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { forumPosts } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { eq } from "drizzle-orm";
import { apiError } from "@/lib/api-error";

/** Kept in step with the reply route (forum/threads/[id]) and thread creation. */
const MAX_POST_LENGTH = 100_000;

// PATCH /api/forum/posts/[id] — Edit post
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  try {
    const [post] = await db.select({ userId: forumPosts.userId }).from(forumPosts).where(eq(forumPosts.id, Number(id))).limit(1);
    if (!post) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const canEditAny = (await hasPermission(auth.userId, "forum.edit_any", auth.keyScope)) || (await hasPermission(auth.userId, "forum.moderate", auth.keyScope));
    const isOwner = post.userId === auth.userId;
    const canEditOwn = await hasPermission(auth.userId, "forum.edit_own", auth.keyScope);
    if (!canEditAny && !(isOwner && canEditOwn)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    // Same bounds the reply route enforces: an edit is a write like any
    // other, and an unbounded paste would store a multi-MB row.
    const { body } = await req.json();
    const nextBody = String(body ?? "").trim();
    if (!nextBody) return NextResponse.json({ error: "Body required" }, { status: 400 });
    if (nextBody.length > MAX_POST_LENGTH) {
      return NextResponse.json({ error: `body is limited to ${MAX_POST_LENGTH} characters` }, { status: 400 });
    }

    const [updated] = await db.update(forumPosts).set({ body: nextBody, updatedAt: new Date() }).where(eq(forumPosts.id, Number(id))).returning();
    return NextResponse.json({ post: updated });
  } catch (e: unknown) {
    return apiError(e, "Unknown", 500);
  }
}

// DELETE /api/forum/posts/[id] — Delete post
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  try {
    const [post] = await db.select({ userId: forumPosts.userId }).from(forumPosts).where(eq(forumPosts.id, Number(id))).limit(1);
    if (!post) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const canDeleteAny = (await hasPermission(auth.userId, "forum.delete_any", auth.keyScope)) || (await hasPermission(auth.userId, "forum.moderate", auth.keyScope));
    const isOwner = post.userId === auth.userId;
    const canDeleteOwn = await hasPermission(auth.userId, "forum.delete_own", auth.keyScope);
    if (!canDeleteAny && !(isOwner && canDeleteOwn)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    await db.delete(forumPosts).where(eq(forumPosts.id, Number(id)));
    return NextResponse.json({ ok: true });
  } catch (e: unknown) {
    return apiError(e, "Unknown", 500);
  }
}
