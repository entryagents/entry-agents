"use client";

import { AlertTriangle } from "lucide-react";
import { useEffect, useState } from "react";
import { getAdminStats } from "@/lib/admin/actions";
import type { AdminPlatformStats } from "@/lib/db/admin-platform-stats";
import { AdminStatCard } from "./admin-stat-card";

export function AdminPlatformStatsSection() {
  const [data, setData] = useState<AdminPlatformStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    getAdminStats()
      .then((stats) => {
        if (!cancelled) setData(stats);
      })
      .catch(() => {
        if (!cancelled) setError("Failed to load platform stats.");
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  if (isLoading) {
    return <div className="py-6 text-sm text-muted-foreground">Loading…</div>;
  }

  if (error || !data) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
        <AlertTriangle className="h-4 w-4" />
        {error ?? "Failed to load platform stats."}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <h2 className="text-base font-semibold">Platform</h2>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <AdminStatCard
          label="Total users"
          value={data.totalUsers.toLocaleString("en-US")}
          description={`+${data.newUsersLast7d} last 7d`}
        />
        <AdminStatCard
          label="Admins"
          value={data.totalAdmins.toLocaleString("en-US")}
        />
        <AdminStatCard
          label="Sessions"
          value={data.totalSessions.toLocaleString("en-US")}
          description={`${data.activeSessions} running`}
        />
        <AdminStatCard
          label="Chats"
          value={data.totalChats.toLocaleString("en-US")}
        />
        <AdminStatCard
          label="GitHub connected"
          value={data.githubConnectedUsers.toLocaleString("en-US")}
        />
        <AdminStatCard
          label="Vercel connected"
          value={data.vercelConnectedUsers.toLocaleString("en-US")}
        />
      </div>
    </div>
  );
}
