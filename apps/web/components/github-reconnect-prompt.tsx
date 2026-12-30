"use client";

import { useCallback, useState } from "react";
import { useGitHubConnectionStatus } from "@/hooks/use-github-connection-status";
import { useSession } from "@/hooks/use-session";
import { GitHubReconnectDialog } from "./github-reconnect-dialog";

export function GitHubReconnectPrompt({ pathname }: { pathname: string }) {
  const { session, error, loading } = useSession();
  const viewerId = error ? null : session?.user?.id;
  if (loading || !viewerId) return null;
  // A distinct identity or route owns a distinct dismissal. No stale dialog
  // or dismissal from the previous account may cross this boundary.
  return <VerifiedReconnectPrompt key={JSON.stringify([viewerId, pathname])} />;
}

function VerifiedReconnectPrompt() {
  const { reconnectRequired, reason, isLoading } = useGitHubConnectionStatus();
  const [dismissed, setDismissed] = useState(false);

  const handleDismiss = useCallback(() => setDismissed(true), []);

  if (isLoading || !reconnectRequired || dismissed) {
    return null;
  }

  return (
    <GitHubReconnectDialog open reason={reason} onDismiss={handleDismiss} />
  );
}
