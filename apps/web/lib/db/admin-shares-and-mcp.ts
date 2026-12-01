import { desc, eq, sql } from "drizzle-orm";
import { db } from "./client";
import {
  chats,
  mcpServers,
  projects,
  sessions,
  shares,
  userSecrets,
  users,
} from "./schema";

export interface AdminShareRow {
  id: string;
  chatId: string;
  chatTitle: string;
  userId: string;
  username: string;
  userEmail: string | null;
  createdAt: string;
}

export interface AdminMcpServerRow {
  id: string;
  userId: string;
  username: string;
  name: string;
  transport: string;
  enabled: boolean;
  lastToolCount: number | null;
  lastConnectionError: string | null;
  createdAt: string;
}

export interface AdminProjectRow {
  id: string;
  name: string;
  repoOwner: string | null;
  repoName: string | null;
  defaultBranch: string | null;
  userId: string;
  username: string;
  createdAt: string;
}

export interface AdminSharesAndMcpPayload {
  totalShares: number;
  totalMcpServers: number;
  enabledMcpServers: number;
  erroredMcpServers: number;
  totalProjects: number;
  totalSecrets: number;
  usersWithSecrets: number;
  recentShares: AdminShareRow[];
  recentMcpServers: AdminMcpServerRow[];
  recentProjects: AdminProjectRow[];
}

export async function getAdminSharesAndMcp(): Promise<AdminSharesAndMcpPayload> {
  const [
    shareCountRes,
    mcpStatsRes,
    projectCountRes,
    secretStatsRes,
    recentSharesRows,
    recentMcpRows,
    recentProjectRows,
  ] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` }).from(shares),
    db
      .select({
        total: sql<number>`count(*)::int`,
        enabled: sql<number>`count(*) filter (where ${mcpServers.enabled} = true)::int`,
        errored: sql<number>`count(*) filter (where ${mcpServers.lastConnectionError} is not null)::int`,
      })
      .from(mcpServers),
    db.select({ count: sql<number>`count(*)::int` }).from(projects),
    db
      .select({
        total: sql<number>`count(*)::int`,
        users: sql<number>`count(distinct ${userSecrets.userId})::int`,
      })
      .from(userSecrets),
    db
      .select({
        id: shares.id,
        chatId: shares.chatId,
        chatTitle: chats.title,
        userId: sessions.userId,
        username: users.username,
        userEmail: users.email,
        createdAt: shares.createdAt,
      })
      .from(shares)
      .innerJoin(chats, eq(shares.chatId, chats.id))
      .innerJoin(sessions, eq(chats.sessionId, sessions.id))
      .innerJoin(users, eq(sessions.userId, users.id))
      .orderBy(desc(shares.createdAt))
      .limit(40),
    db
      .select({
        id: mcpServers.id,
        userId: mcpServers.userId,
        username: users.username,
        name: mcpServers.name,
        transport: mcpServers.transport,
        enabled: mcpServers.enabled,
        lastToolCount: mcpServers.lastToolCount,
        lastConnectionError: mcpServers.lastConnectionError,
        createdAt: mcpServers.createdAt,
      })
      .from(mcpServers)
      .innerJoin(users, eq(mcpServers.userId, users.id))
      .orderBy(desc(mcpServers.createdAt))
      .limit(40),
    db
      .select({
        id: projects.id,
        name: projects.name,
        repoOwner: projects.repoOwner,
        repoName: projects.repoName,
        defaultBranch: projects.defaultBranch,
        userId: projects.userId,
        username: users.username,
        createdAt: projects.createdAt,
      })
      .from(projects)
      .innerJoin(users, eq(projects.userId, users.id))
      .orderBy(desc(projects.createdAt))
      .limit(40),
  ]);

  return {
    totalShares: Number(shareCountRes[0]?.count ?? 0),
    totalMcpServers: Number(mcpStatsRes[0]?.total ?? 0),
    enabledMcpServers: Number(mcpStatsRes[0]?.enabled ?? 0),
    erroredMcpServers: Number(mcpStatsRes[0]?.errored ?? 0),
    totalProjects: Number(projectCountRes[0]?.count ?? 0),
    totalSecrets: Number(secretStatsRes[0]?.total ?? 0),
    usersWithSecrets: Number(secretStatsRes[0]?.users ?? 0),
    recentShares: recentSharesRows.map((r) => ({
      id: r.id,
      chatId: r.chatId,
      chatTitle: r.chatTitle || "Untitled chat",
      userId: r.userId,
      username: r.username,
      userEmail: r.userEmail,
      createdAt: r.createdAt.toISOString(),
    })),
    recentMcpServers: recentMcpRows.map((r) => ({
      id: r.id,
      userId: r.userId,
      username: r.username,
      name: r.name,
      transport: r.transport,
      enabled: r.enabled,
      lastToolCount: r.lastToolCount,
      lastConnectionError: r.lastConnectionError,
      createdAt: r.createdAt.toISOString(),
    })),
    recentProjects: recentProjectRows.map((r) => ({
      id: r.id,
      name: r.name,
      repoOwner: r.repoOwner,
      repoName: r.repoName,
      defaultBranch: r.defaultBranch,
      userId: r.userId,
      username: r.username,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}
