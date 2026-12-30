"use client";

import useSWR from "swr";
import type { GitHubConnectionStatusResponse } from "@/lib/github/status";
import { fetcherNoStore } from "@/lib/swr";
import { useSession } from "./use-session";

interface UseGitHubConnectionStatusOptions {
  enabled?: boolean;
}

export function useGitHubConnectionStatus(
  options?: UseGitHubConnectionStatusOptions,
) {
  const { session, error: sessionError, hasGitHub } = useSession();
  const viewerId = sessionError ? null : (session?.user?.id ?? null);
  const enabled = options?.enabled ?? true;
  const shouldFetch = enabled && Boolean(viewerId) && hasGitHub;

  const {
    data: receipt,
    error,
    isLoading,
    mutate,
  } = useSWR<GitHubConnectionStatusResponse>(
    shouldFetch ? (["/api/github/connection-status", viewerId] as const) : null,
    async ([url, expectedViewer]: readonly [string, string | null]) => {
      const result = await fetcherNoStore<GitHubConnectionStatusResponse>(url);
      if (result.userId !== expectedViewer) {
        throw new Error(
          "GitHub connection status account could not be verified",
        );
      }
      return result;
    },
    {
      dedupingInterval: 30_000,
      revalidateOnFocus: true,
      keepPreviousData: false,
    },
  );

  const data =
    shouldFetch && !error && receipt?.userId === viewerId ? receipt : undefined;
  return {
    data: data ?? null,
    status: data?.status ?? (shouldFetch ? null : "not_connected"),
    reason: data?.reason ?? null,
    hasInstallations: data?.hasInstallations ?? false,
    reconnectRequired: data?.status === "reconnect_required",
    isLoading: shouldFetch && isLoading,
    error: error instanceof Error ? error.message : null,
    refresh: mutate,
  };
}
