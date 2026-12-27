import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import { AutomationsHubClient } from "@/components/automations/automations-hub-client";
import {
  listAutomationsByUserId,
  listRecentAutomationRunsByUser,
} from "@/lib/db/automations";
import { getUserConnectedRepos } from "@/lib/github/connected-repos";
import { getServerSession } from "@/lib/session/get-server-session";

export const metadata: Metadata = {
  title: "Automations | Entry",
  description:
    "Schedule durable background automations that run in isolated chats and notify you by email.",
};

export const dynamic = "force-dynamic";

export default async function AutomationsPage() {
  const session = await getServerSession();
  if (!session?.user?.id) {
    redirect("/");
  }

  const [automations, recentRuns, connectedRepos, access] = await Promise.all([
    listAutomationsByUserId(session.user.id),
    listRecentAutomationRunsByUser(session.user.id, 50),
    getUserConnectedRepos(session.user.id).catch(() => []),
    getUserManagedFeatureAccess(session.user.id, "automations"),
  ]);

  return (
    <AutomationsHubClient
      initialAutomations={automations.map((a) => ({
        ...a,
        nextRunAt: a.nextRunAt ? a.nextRunAt.toISOString() : null,
        lastRunAt: a.lastRunAt ? a.lastRunAt.toISOString() : null,
        createdAt: a.createdAt.toISOString(),
        updatedAt: a.updatedAt.toISOString(),
      }))}
      initialRuns={recentRuns.map((r) => ({
        ...r,
        startedAt: r.startedAt ? r.startedAt.toISOString() : null,
        completedAt: r.completedAt ? r.completedAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
      }))}
      connectedRepos={connectedRepos}
      initialAccess={access}
    />
  );
}
