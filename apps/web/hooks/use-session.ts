"use client";

import useSWR from "swr";
import type { SessionUserInfo } from "@/lib/session/types";
import { fetcher } from "@/lib/swr";

export function useSession() {
  const swr = useSWR<SessionUserInfo>("/api/auth/info", fetcher, {
    revalidateOnFocus: true,
  });

  const { data, isLoading } = swr;
  return {
    session: data ?? null,
    loading: isLoading,
    // Preserve SWR's narrow state subscriptions for consumers that don't need
    // validation or error details during a routine identity refresh.
    get validating() {
      return swr.isValidating;
    },
    get error() {
      return swr.error;
    },
    isAuthenticated: !!data?.user,
    isAdmin: data?.isAdmin ?? false,
    hasGitHub: data?.hasGitHub ?? false,
    hasGitHubAccount: data?.hasGitHubAccount ?? false,
    hasGitHubInstallations: data?.hasGitHubInstallations ?? false,
  };
}
