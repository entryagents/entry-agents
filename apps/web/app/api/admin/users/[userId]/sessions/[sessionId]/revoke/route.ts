import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { authSessions } from "@/lib/db/schema";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

export async function POST(
  _req: Request,
  context: { params: Promise<{ userId: string; sessionId: string }> },
) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const admin = await isUserAdmin(session.user.id);
  if (!admin) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const { userId, sessionId } = await context.params;
  if (!userId || !sessionId) {
    return Response.json(
      { error: "Missing userId or sessionId" },
      { status: 400 },
    );
  }

  const deleted = await db
    .delete(authSessions)
    .where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId)))
    .returning({ id: authSessions.id });

  if (deleted.length === 0) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }

  return Response.json({ ok: true, revokedSessionId: sessionId });
}
