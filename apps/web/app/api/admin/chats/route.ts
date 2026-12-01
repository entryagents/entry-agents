import {
  and,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  or,
  sql,
} from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db/client";
import {
  chatMessages,
  chats,
  sessions,
  users,
  workflowRuns,
} from "@/lib/db/schema";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";

async function isAuthorized(req: Request): Promise<boolean> {
  const suppliedSecret = req.headers.get("x-audit-secret");
  const expectedSecret = process.env.AUDIT_ROUTE_SECRET;
  const expectedSecretLive = process.env.AUDIT_ROUTE_SECRET_LIVE;

  if (
    suppliedSecret &&
    ((expectedSecret && suppliedSecret === expectedSecret) ||
      (expectedSecretLive && suppliedSecret === expectedSecretLive))
  ) {
    return true;
  }

  const session = await getServerSession();
  if (session?.user?.id) {
    const isAdmin = await isUserAdmin(session.user.id).catch(() => false);
    if (isAdmin) {
      return true;
    }
  }

  return false;
}

export async function GET(req: Request) {
  if (!(await isAuthorized(req))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const url = new URL(req.url);
    const search = (url.searchParams.get("search") ?? "").trim();
    const statusFilter = (url.searchParams.get("status") ?? "all").trim();
    const page = Math.max(
      1,
      Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1,
    );
    const pageSize = Math.min(
      100,
      Math.max(
        10,
        Number.parseInt(url.searchParams.get("pageSize") ?? "25", 10) || 25,
      ),
    );

    const searchPattern = search ? `%${search}%` : null;
    const searchClause = searchPattern
      ? or(
          ilike(chats.id, searchPattern),
          ilike(chats.sessionId, searchPattern),
          ilike(chats.title, searchPattern),
          ilike(chats.modelId, searchPattern),
          ilike(chats.status, searchPattern),
          ilike(users.email, searchPattern),
          ilike(users.name, searchPattern),
        )
      : undefined;

    const statusClause =
      statusFilter === "active"
        ? sql`${chats.status} IN ('queued', 'running', 'sleeping', 'resuming') OR ${chats.activeStreamId} IS NOT NULL`
        : statusFilter === "failed"
          ? eq(chats.status, "failed")
          : statusFilter === "idle"
            ? eq(chats.status, "idle")
            : undefined;

    const whereClause =
      searchClause && statusClause
        ? and(searchClause, statusClause)
        : (searchClause ?? statusClause);

    const now = new Date();
    const cutoff14d = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

    const [
      totalChatsRes,
      activeChatsRes,
      totalMessagesRes,
      totalRunsRes,
      filteredCountRes,
      recentChats,
      dailyChatsRows,
      dailyMessagesRows,
      dailyRunsRows,
    ] = await Promise.all([
      db.select({ count: count() }).from(chats),
      db
        .select({ count: count() })
        .from(chats)
        .where(
          sql`${chats.status} IN ('queued', 'running', 'sleeping', 'resuming') OR ${chats.activeStreamId} IS NOT NULL`,
        ),
      db.select({ count: count() }).from(chatMessages),
      db.select({ count: count() }).from(workflowRuns),
      db
        .select({ count: count() })
        .from(chats)
        .innerJoin(sessions, eq(sessions.id, chats.sessionId))
        .leftJoin(users, eq(users.id, sessions.userId))
        .where(whereClause),
      db
        .select({
          id: chats.id,
          sessionId: chats.sessionId,
          title: chats.title,
          status: chats.status,
          modelId: chats.modelId,
          activeStreamId: chats.activeStreamId,
          createdAt: chats.createdAt,
          updatedAt: chats.updatedAt,
          sessionTitle: sessions.title,
          userId: sessions.userId,
          userEmail: users.email,
          userName: users.name,
        })
        .from(chats)
        .innerJoin(sessions, eq(sessions.id, chats.sessionId))
        .leftJoin(users, eq(users.id, sessions.userId))
        .where(whereClause)
        .orderBy(desc(chats.updatedAt))
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      db
        .select({
          day: sql<string>`to_char(date_trunc('day', ${chats.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
          count: sql<number>`count(*)::int`,
        })
        .from(chats)
        .where(gte(chats.createdAt, cutoff14d))
        .groupBy(
          sql`to_char(date_trunc('day', ${chats.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        )
        .catch((): Array<{ day: string; count: number }> => []),
      db
        .select({
          day: sql<string>`to_char(date_trunc('day', ${chatMessages.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
          count: sql<number>`count(*)::int`,
        })
        .from(chatMessages)
        .where(gte(chatMessages.createdAt, cutoff14d))
        .groupBy(
          sql`to_char(date_trunc('day', ${chatMessages.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        )
        .catch((): Array<{ day: string; count: number }> => []),
      db
        .select({
          day: sql<string>`to_char(date_trunc('day', ${workflowRuns.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
          count: sql<number>`count(*)::int`,
        })
        .from(workflowRuns)
        .where(gte(workflowRuns.createdAt, cutoff14d))
        .groupBy(
          sql`to_char(date_trunc('day', ${workflowRuns.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
        )
        .catch((): Array<{ day: string; count: number }> => []),
    ]);

    const chatIds = recentChats.map((c) => c.id);
    const runCountsByChat = new Map<string, number>();
    const messageCountsByChat = new Map<string, number>();
    const spendByChat = new Map<string, number>();

    if (chatIds.length > 0) {
      const [runCounts, messageStats] = await Promise.all([
        db
          .select({
            chatId: workflowRuns.chatId,
            count: count(),
          })
          .from(workflowRuns)
          .where(inArray(workflowRuns.chatId, chatIds))
          .groupBy(workflowRuns.chatId),
        db
          .select({
            chatId: chatMessages.chatId,
            count: count(),
            costUsd: sql<number>`coalesce(sum(CASE WHEN (${chatMessages.metadata}->>'totalMessageCost') ~ '^[0-9]+(\.[0-9]+)?$' THEN (${chatMessages.metadata}->>'totalMessageCost')::double precision ELSE 0 END), 0)::double precision`,
          })
          .from(chatMessages)
          .where(inArray(chatMessages.chatId, chatIds))
          .groupBy(chatMessages.chatId),
      ]);

      for (const row of runCounts) {
        runCountsByChat.set(row.chatId, Number(row.count));
      }
      for (const row of messageStats) {
        messageCountsByChat.set(row.chatId, Number(row.count));
        spendByChat.set(row.chatId, Number(row.costUsd) || 0);
      }
    }

    const dailyChatMap = new Map(
      dailyChatsRows.map((r) => [r.day, Number(r.count) || 0]),
    );
    const dailyMsgMap = new Map(
      dailyMessagesRows.map((r) => [r.day, Number(r.count) || 0]),
    );
    const dailyRunMap = new Map(
      dailyRunsRows.map((r) => [r.day, Number(r.count) || 0]),
    );

    const dailyActivity14d: Array<{
      date: string;
      label: string;
      chats: number;
      messages: number;
      runs: number;
    }> = [];
    for (let i = 13; i >= 0; i -= 1) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      const iso = d.toISOString().slice(0, 10);
      dailyActivity14d.push({
        date: iso,
        label: iso.slice(5),
        chats: dailyChatMap.get(iso) ?? 0,
        messages: dailyMsgMap.get(iso) ?? 0,
        runs: dailyRunMap.get(iso) ?? 0,
      });
    }

    const totalFiltered = Number(filteredCountRes[0]?.count ?? 0);

    return NextResponse.json({
      metrics: {
        totalChats: totalChatsRes[0]?.count ?? 0,
        activeChats: activeChatsRes[0]?.count ?? 0,
        totalMessages: totalMessagesRes[0]?.count ?? 0,
        totalRuns: totalRunsRes[0]?.count ?? 0,
      },
      dailyActivity14d,
      recentChats: recentChats.map((c) => ({
        ...c,
        runCount: runCountsByChat.get(c.id) ?? 0,
        messageCount: messageCountsByChat.get(c.id) ?? 0,
        totalCostUsd: spendByChat.get(c.id) ?? 0,
      })),
      pagination: {
        page,
        pageSize,
        totalCount: totalFiltered,
        totalPages: Math.max(1, Math.ceil(totalFiltered / pageSize)),
      },
    });
  } catch (error) {
    console.error("[admin/chats] Failed to fetch chat metrics:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to fetch chat metrics",
      },
      { status: 500 },
    );
  }
}
