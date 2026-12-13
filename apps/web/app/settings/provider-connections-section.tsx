"use client";

import { Loader2, Unlink } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";
import type { AuthAccountsResponse } from "@/app/api/auth/accounts/route";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { authClient } from "@/lib/auth/client";
import { fetcher } from "@/lib/swr";

function GoogleIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.91a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z"
        fill="#4285F4"
      />
      <path
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
        fill="#34A853"
      />
      <path
        d="M5.84 14.1c-.22-.66-.35-1.36-.35-2.1s.13-1.44.35-2.1V7.06H2.18A10.97 10.97 0 0 0 1 12c0 1.77.43 3.45 1.18 4.94l3.66-2.84z"
        fill="#FBBC05"
      />
      <path
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
        fill="#EA4335"
      />
    </svg>
  );
}

export function ProviderConnectionsSection() {
  const { data, isLoading, mutate } = useSWR<AuthAccountsResponse>(
    "/api/auth/accounts",
    fetcher,
  );
  const [linking, setLinking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);

  const googleAccount = data?.accounts?.find((a) => a.providerId === "google");
  const connected =
    Boolean(googleAccount) || (data?.providers.includes("google") ?? false);
  const canDisconnect = (data?.providers.length ?? 0) > 1;

  async function connectGoogle() {
    setLinking(true);
    try {
      const result = await authClient.linkSocial({
        provider: "google",
        callbackURL: "/settings/accounts",
        errorCallbackURL: "/settings/accounts",
      });
      if (result?.error) {
        toast.error(result.error.message || "Failed to connect Google account");
        return;
      }
      await mutate();
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to connect Google account",
      );
    } finally {
      setLinking(false);
    }
  }

  async function disconnectGoogle() {
    if (!canDisconnect || !googleAccount?.id) return;
    setUnlinking(true);
    try {
      const result = await authClient.unlinkAccount({
        accountId: googleAccount.id,
      });
      if (result?.error) {
        toast.error(
          result.error.message || "Failed to disconnect Google account",
        );
        return;
      }
      toast.success("Google account disconnected");
      await mutate();
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to disconnect Google account",
      );
    } finally {
      setUnlinking(false);
    }
  }

  const displayName =
    googleAccount?.name || (connected ? "Google account" : "Not connected");
  const displayEmail =
    googleAccount?.email ||
    (connected
      ? "Linked for sign-in"
      : "Connect Google for cross-device sign-in");

  return (
    <div className="flex flex-col justify-between rounded-xl border border-border/70 bg-card">
      <div className="border-b border-border/60 px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <GoogleIcon className="size-4" />
            <span className="text-sm font-medium">Google</span>
          </div>
          {connected ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span
                className="size-1.5 rounded-full bg-emerald-500"
                aria-hidden="true"
              />
              <span>Connected</span>
            </span>
          ) : null}
        </div>
        <p className="mt-1.5 text-xs text-muted-foreground">
          Sign-in method for cross-device sessions
        </p>
      </div>

      <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <Avatar className="size-9 shrink-0 rounded-full border border-border/60">
            <AvatarImage
              src={googleAccount?.avatarUrl ?? undefined}
              alt={displayName}
            />
            <AvatarFallback className="rounded-full bg-muted">
              <GoogleIcon className="size-4" />
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-foreground">
              {displayName}
            </p>
            <p className="truncate text-xs text-muted-foreground">
              {displayEmail}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {isLoading ? (
            <span className="text-xs text-muted-foreground">Checking…</span>
          ) : connected ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={!canDisconnect || unlinking || linking}
                    onClick={() => void disconnectGoogle()}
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
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={linking}
              onClick={() => void connectGoogle()}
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
