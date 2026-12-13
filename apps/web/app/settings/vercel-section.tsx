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
    <div className="rounded-xl border border-border/70 bg-card">
      <div className="border-b border-border/60 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <VercelIcon className="h-4 w-4" />
          <span className="text-sm font-medium">Vercel</span>
        </div>
        <Skeleton className="mt-2 h-3.5 w-40" />
      </div>
      <div className="p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Skeleton className="size-9 rounded-full" />
            <div className="space-y-1.5">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-3 w-32" />
            </div>
          </div>
          <Skeleton className="h-8 w-24 rounded-md" />
        </div>
      </div>
    </div>
  );
}

/**
 * Vercel connection card on /settings/accounts.
 * Displays the actual connected Vercel username/email, supports Connect,
 * Reconnect (when OAuth token expired), and Disconnect (safely guarded when
 * Vercel is the user's only linked sign-in method).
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

  const displayName =
    vercelAccount?.username ||
    vercelAccount?.name ||
    (linked ? "Vercel account" : "Not connected");
  const displaySub = vercelAccount?.email
    ? vercelAccount.email
    : linked
      ? tokenExpired
        ? "Session expired — reconnect to deploy"
        : "Connected for deployments"
      : "Connect to deploy directly from workspace";
  const avatarSrc = vercelAccount?.avatarUrl ?? undefined;
  const fallbackChar = (displayName.charAt(0) || "V").toUpperCase();

  return (
    <div className="flex flex-col justify-between rounded-xl border border-border/70 bg-card">
      <div className="border-b border-border/60 px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <VercelIcon className="h-4 w-4" />
            <span className="text-sm font-medium">Vercel</span>
          </div>
          {linked ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span
                className={`size-1.5 rounded-full ${
                  tokenExpired ? "bg-amber-500" : "bg-emerald-500"
                }`}
                aria-hidden="true"
              />
              <span>{tokenExpired ? "Reconnect needed" : "Connected"}</span>
            </span>
          ) : null}
        </div>
        <p className="mt-1.5 text-xs text-muted-foreground">
          Deploy workspace apps directly to your Vercel projects
        </p>
      </div>

      <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <Avatar className="size-9 shrink-0 rounded-full border border-border/60">
            <AvatarImage src={avatarSrc} alt={displayName} />
            <AvatarFallback className="rounded-full bg-muted text-xs font-medium">
              {linked ? fallbackChar : <VercelIcon className="size-3.5" />}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-foreground">
              {vercelAccount?.username
                ? `@${vercelAccount.username}`
                : displayName}
            </p>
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
              <span className="truncate">{displaySub}</span>
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {linked ? (
            <>
              <Button
                type="button"
                variant={tokenExpired ? "default" : "outline"}
                size="sm"
                disabled={linking || unlinking}
                onClick={() => void connectVercel()}
                className="h-8 text-xs"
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
                      className="h-8 text-xs text-muted-foreground hover:text-destructive"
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
                    Link another account before disconnecting your only sign-in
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
              className="h-8 text-xs"
            >
              {linking ? (
                <Loader2 className="mr-1.5 size-3 animate-spin" />
              ) : null}
              Connect
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
