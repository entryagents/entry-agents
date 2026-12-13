"use client";

import { AlertCircle, Loader2, RefreshCw, Unlink } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";
import type { AuthAccountsResponse } from "@/app/api/auth/accounts/route";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useSession } from "@/hooks/use-session";
import { authClient } from "@/lib/auth/client";
import { fetcher } from "@/lib/swr";

function VercelIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 76 65"
      fill="currentColor"
    >
      <path d="M37.5274 0L75.0548 65H0L37.5274 0Z" />
    </svg>
  );
}

export function VercelSectionSkeleton() {
  return (
    <div className="flex items-center justify-between gap-4 px-5 py-4">
      <div className="flex items-center gap-3">
        <Skeleton className="size-9 rounded-full" />
        <div className="space-y-1.5">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-3 w-44" />
        </div>
      </div>
      <Skeleton className="h-8 w-24 rounded-lg" />
    </div>
  );
}

/**
 * Clean single-row Vercel connection item inside the unified Accounts ledger.
 */
export function VercelSection() {
  const { session, loading } = useSession();
  const {
    data,
    isLoading: accountsLoading,
    mutate,
  } = useSWR<AuthAccountsResponse>("/api/auth/accounts", fetcher);
  const [linking, setLinking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const user = session?.user;

  const vercelAccount = data?.accounts?.find((a) => a.providerId === "vercel");
  const linked =
    Boolean(vercelAccount) || (data?.providers.includes("vercel") ?? false);
  const canDisconnect = (data?.providers.length ?? 0) > 1;
  const tokenExpired = vercelAccount?.tokenExpired ?? false;

  async function connectVercel() {
    setLinking(true);
    try {
      const result = await authClient.linkSocial({
        provider: "vercel",
        callbackURL: "/settings/accounts",
        errorCallbackURL: "/settings/accounts",
      });
      if (result?.error) {
        toast.error(result.error.message || "Failed to connect Vercel account");
        return;
      }
      await mutate();
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to connect Vercel account",
      );
    } finally {
      setLinking(false);
    }
  }

  async function disconnectVercel() {
    if (!canDisconnect || !vercelAccount?.id) return;
    setUnlinking(true);
    try {
      const result = await authClient.unlinkAccount({
        accountId: vercelAccount.id,
      });
      if (result?.error) {
        toast.error(
          result.error.message || "Failed to disconnect Vercel account",
        );
        return;
      }
      toast.success("Vercel account disconnected");
      await mutate();
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to disconnect Vercel account",
      );
    } finally {
      setUnlinking(false);
    }
  }

  if (loading || accountsLoading) {
    return <VercelSectionSkeleton />;
  }

  if (!user) {
    return null;
  }

  const identityLabel = vercelAccount?.username
    ? `@${vercelAccount.username}`
    : vercelAccount?.name || null;
  const secondaryText = linked
    ? tokenExpired
      ? "Session expired · Reconnect to deploy"
      : vercelAccount?.email || "Deploy workspace apps to Vercel"
    : "Deploy workspace apps directly to Vercel";

  return (
    <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-3">
        <Avatar className="size-9 shrink-0 rounded-full border border-border/70">
          <AvatarImage
            src={vercelAccount?.avatarUrl ?? undefined}
            alt={identityLabel ?? "Vercel"}
          />
          <AvatarFallback className="rounded-full bg-muted/60 text-foreground">
            <VercelIcon className="size-3.5" />
          </AvatarFallback>
        </Avatar>

        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">Vercel</span>
            {identityLabel ? (
              <span className="truncate font-mono text-xs text-muted-foreground">
                {identityLabel}
              </span>
            ) : null}
            {linked ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  className={`size-1.5 rounded-full ${
                    tokenExpired ? "bg-amber-500" : "bg-emerald-500"
                  }`}
                  aria-hidden="true"
                />
                <span>{tokenExpired ? "Expired" : "Connected"}</span>
              </span>
            ) : null}
          </div>
          <p
            className={`flex items-center gap-1 truncate text-xs ${
              tokenExpired
                ? "text-amber-600 dark:text-amber-400"
                : "text-muted-foreground"
            }`}
          >
            {tokenExpired ? (
              <AlertCircle className="size-3 shrink-0" strokeWidth={1.6} />
            ) : null}
            <span className="truncate">{secondaryText}</span>
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2 pl-12 sm:pl-0">
        {linked ? (
          <>
            <Button
              type="button"
              variant={tokenExpired ? "default" : "outline"}
              size="sm"
              disabled={linking || unlinking}
              onClick={() => void connectVercel()}
              className="h-8 rounded-lg text-xs"
            >
              {linking ? (
                <Loader2 className="mr-1.5 size-3 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 size-3" strokeWidth={1.6} />
              )}
              Reconnect
            </Button>
            <Tooltip>
              <TooltipTrigger asChild>
                <span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={!canDisconnect || unlinking || linking}
                    onClick={() => void disconnectVercel()}
                    className="h-8 rounded-lg text-xs text-muted-foreground hover:text-destructive"
                  >
                    {unlinking ? (
                      <Loader2 className="mr-1.5 size-3 animate-spin" />
                    ) : (
                      <Unlink className="mr-1.5 size-3" strokeWidth={1.6} />
                    )}
                    Disconnect
                  </Button>
                </span>
              </TooltipTrigger>
              {!canDisconnect ? (
                <TooltipContent side="bottom">
                  Link another provider before disconnecting your only sign-in
                  method
                </TooltipContent>
              ) : null}
            </Tooltip>
          </>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={linking}
            onClick={() => void connectVercel()}
            className="h-8 rounded-lg text-xs"
          >
            {linking ? (
              <Loader2 className="mr-1.5 size-3 animate-spin" />
            ) : null}
            Connect
          </Button>
        )}
      </div>
    </div>
  );
}
