"use client";

import type { ReactNode } from "react";
import useSWR from "swr";
import type { AuthAccountsResponse } from "@/app/api/auth/accounts/route";
import { Button } from "@/components/ui/button";
import { fetcher } from "@/lib/swr";

/** Both sign-in provider rows share one authoritative owner-scoped snapshot. */
export function ProviderAccountsGate({
  children,
}: {
  readonly children: ReactNode;
}) {
  const { data, error, isLoading, isValidating, mutate } =
    useSWR<AuthAccountsResponse>("/api/auth/accounts", fetcher);
  const verified =
    Array.isArray(data?.providers) && Array.isArray(data?.accounts);
  if (isLoading && !verified)
    return (
      <p role="status" className="px-5 py-4 text-xs text-muted-foreground">
        Checking Vercel and Google connections…
      </p>
    );
  if (error || !verified)
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-xs text-muted-foreground"
      >
        <p className="min-w-0 flex-1">
          {verified
            ? "Could not refresh Vercel and Google connections."
            : "Vercel and Google connection status is unavailable."}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isValidating}
          onClick={() => void mutate().catch(() => {})}
        >
          {isValidating ? "Refreshing…" : "Retry"}
        </Button>
      </div>
    );
  return children;
}
