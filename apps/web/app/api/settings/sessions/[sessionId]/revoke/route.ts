import { and, eq, ne } from "drizzle-orm";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth/config";
import { db } from "@/lib/db/client";
import { authSessions } from "@/lib/db/schema";

interface RouteContext {
  params: Promise<{ sessionId: string }>;
}

export async function POST(_request: Request, context: RouteContext) {
  const reqHeaders = await headers();
  const baSession = await auth.api.getSession({ headers: reqHeaders });

  if (!baSession?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { sessionId } = await context.params;
  if (!sessionId || typeof sessionId !== "string") {
    return NextResponse.json(
      { error: "Session ID is required" },
      { status: 400 },
    );
  }

  if (sessionId === "other") {
    const currentSessionId = baSession.session?.id;
    if (!currentSessionId) {
      return NextResponse.json(
        { error: "Current session not found" },
        { status: 400 },
      );
    }

    const deleted = await db
      .delete(authSessions)
      .where(
        and(
          eq(authSessions.userId, baSession.user.id),
          ne(authSessions.id, currentSessionId),
        ),
      )
      .returning({ id: authSessions.id });

    return NextResponse.json({
      ok: true,
      revokedCount: deleted.length,
    });
  }

  const deleted = await db
    .delete(authSessions)
    .where(
      and(
        eq(authSessions.id, sessionId),
        eq(authSessions.userId, baSession.user.id),
      ),
    )
    .returning({ id: authSessions.id });

  if (deleted.length === 0) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }

  return NextResponse.json({
    ok: true,
    revokedCount: deleted.length,
    revokedCurrent: sessionId === baSession.session?.id,
  });
}
