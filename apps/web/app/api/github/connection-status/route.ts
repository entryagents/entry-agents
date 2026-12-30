import { NextResponse } from "next/server";
import { getInstallationsByUserId } from "@/lib/db/installations";
import type { GitHubConnectionStatusResponse } from "@/lib/github/status";
import {
  isGitHubInstallationsAuthError,
  syncUserInstallations,
} from "@/lib/github/sync";
import { getUserGitHubToken } from "@/lib/github/token";
import { getGitHubUsernameStrict, hasGitHubAccount } from "@/lib/github/users";
import { getServerSession } from "@/lib/session/get-server-session";

export async function GET() {
  const session = await getServerSession();

  if (!session?.user?.id) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const userId = session.user.id;
  const reply = (status: Omit<GitHubConnectionStatusResponse, "userId">) =>
    NextResponse.json(
      { userId, ...status },
      { headers: { "Cache-Control": "private, no-store" } },
    );

  const [linked, installations] = await Promise.all([
    hasGitHubAccount(session.user.id),
    getInstallationsByUserId(session.user.id),
  ]);

  if (!linked) {
    return reply({
      status: "not_connected",
      reason: null,
      hasInstallations: installations.length > 0,
      syncedInstallationsCount: installations.length,
    });
  }

  const token = await getUserGitHubToken(session.user.id);
  if (!token) {
    return reply({
      status: "reconnect_required",
      reason: "token_unavailable",
      hasInstallations: installations.length > 0,
      syncedInstallationsCount: null,
    });
  }

  try {
    const username = await getGitHubUsernameStrict(session.user.id);
    if (!username) {
      return reply({
        status: "reconnect_required",
        reason: "sync_auth_failed",
        hasInstallations: installations.length > 0,
        syncedInstallationsCount: null,
      });
    }

    const syncedInstallationsCount = await syncUserInstallations(
      session.user.id,
      token,
      username,
    );
    const reconnectRequired =
      installations.length > 0 && syncedInstallationsCount === 0;

    return reply({
      status: reconnectRequired ? "reconnect_required" : "connected",
      reason: reconnectRequired ? "installations_missing" : null,
      hasInstallations: syncedInstallationsCount > 0,
      syncedInstallationsCount,
    });
  } catch (error) {
    if (isGitHubInstallationsAuthError(error)) {
      return reply({
        status: "reconnect_required",
        reason: "sync_auth_failed",
        hasInstallations: installations.length > 0,
        syncedInstallationsCount: null,
      });
    }

    console.error("Failed to validate GitHub connection status:", error);

    return reply({
      status: "connected",
      reason: null,
      hasInstallations: installations.length > 0,
      syncedInstallationsCount: installations.length,
    });
  }
}
