import { and, desc, eq, gt } from "drizzle-orm";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth/config";
import { db } from "@/lib/db/client";
import { authSessions } from "@/lib/db/schema";

export async function GET() {
  const reqHeaders = await headers();
  const baSession = await auth.api.getSession({ headers: reqHeaders });

  if (!baSession?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  const rows = await db
    .select({
      id: authSessions.id,
      createdAt: authSessions.createdAt,
      updatedAt: authSessions.updatedAt,
      expiresAt: authSessions.expiresAt,
      ipAddress: authSessions.ipAddress,
      country: authSessions.country,
      city: authSessions.city,
      deviceType: authSessions.deviceType,
      browser: authSessions.browser,
      os: authSessions.os,
    })
    .from(authSessions)
    .where(
      and(
        eq(authSessions.userId, baSession.user.id),
        gt(authSessions.expiresAt, now),
      ),
    )
    .orderBy(desc(authSessions.updatedAt));

  const currentSessionId = baSession.session?.id ?? null;

  return NextResponse.json({
    sessions: rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      ipAddress: row.ipAddress,
      country: row.country,
      city: row.city,
      deviceType: row.deviceType,
      browser: row.browser,
      os: row.os,
      isCurrent: row.id === currentSessionId,
    })),
  });
}
