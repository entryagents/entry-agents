"use client";

import {
  Globe,
  Loader2,
  LogOut,
  Monitor,
  Smartphone,
  Tablet,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { fetcher } from "@/lib/swr";

interface UserSessionItem {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  ipAddress: string | null;
  country: string | null;
  city: string | null;
  deviceType: string | null;
  browser: string | null;
  os: string | null;
  isCurrent: boolean;
}

interface SessionsResponse {
  sessions: UserSessionItem[];
}

function DeviceIcon({ deviceType }: { deviceType: string | null }) {
  const normalized = (deviceType ?? "").toLowerCase();
  if (normalized === "mobile") {
    return <Smartphone className="h-4 w-4 text-muted-foreground" />;
  }
  if (normalized === "tablet") {
    return <Tablet className="h-4 w-4 text-muted-foreground" />;
  }
  if (normalized === "desktop" || normalized === "laptop") {
    return <Monitor className="h-4 w-4 text-muted-foreground" />;
  }
  return <Globe className="h-4 w-4 text-muted-foreground" />;
}

function formatDeviceTitle(session: UserSessionItem): string {
  const parts = [session.browser, session.os].filter((part): part is string =>
    Boolean(part && part.trim().length > 0),
  );
  if (parts.length > 0) {
    return parts.join(" on ");
  }
  return "Web browser";
}

function formatLocation(session: UserSessionItem): string {
  const parts = [session.city, session.country].filter((part): part is string =>
    Boolean(part && part.trim().length > 0),
  );
  if (parts.length > 0) {
    return parts.join(", ");
  }
  return "Unknown location";
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function ActiveSessionsSection() {
  const router = useRouter();
  const { data, error, isLoading, isValidating, mutate } =
    useSWR<SessionsResponse>("/api/settings/sessions", fetcher);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const hasSessionList = Array.isArray(data?.sessions);
  const verified = hasSessionList && !error && !isLoading;
  const sessions = verified && data ? data.sessions : [];
  const otherSessionsCount = sessions.filter((s) => !s.isCurrent).length;

  async function handleRevoke(sessionId: string) {
    if (!verified || revokingId !== null) return;
    setRevokingId(sessionId);
    try {
      const res = await fetch(
        `/api/settings/sessions/${encodeURIComponent(sessionId)}/revoke`,
        { method: "POST" },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(body.error ?? "Failed to revoke session");
      }
      const result = (await res.json()) as {
        revokedCount?: number;
        revokedCurrent?: boolean;
      };
      if (result.revokedCurrent) {
        toast.success("Signed out of this session");
        router.push("/");
        router.refresh();
        return;
      }
      toast.success(
        sessionId === "other"
          ? "Revoked all other sessions"
          : "Session revoked",
      );
      await mutate();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to revoke session",
      );
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <div
      id="sessions"
      className="overflow-hidden rounded-xl border border-border/70 bg-card"
    >
      {otherSessionsCount > 0 ? (
        <div className="flex flex-col gap-3 border-b border-border/60 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-muted-foreground">
            Devices currently signed in to your account
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={revokingId !== null}
            onClick={() => handleRevoke("other")}
            className="h-8 w-fit rounded-lg text-xs transition-colors"
          >
            {revokingId === "other" ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <LogOut className="mr-1.5 size-3.5" strokeWidth={1.6} />
            )}
            Revoke other sessions
          </Button>
        </div>
      ) : null}

      <div className="divide-y divide-border/60">
        {isLoading ? (
          <div className="space-y-3 px-5 py-4">
            <Skeleton className="h-12 w-full rounded-lg" />
            <Skeleton className="h-12 w-full rounded-lg" />
          </div>
        ) : !verified ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-xs text-muted-foreground"
          >
            <p className="min-w-0 flex-1">
              {hasSessionList
                ? "Could not refresh active sessions."
                : "Could not load active sessions."}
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
        ) : sessions.length === 0 ? (
          <p className="px-5 py-4 text-xs text-muted-foreground">
            No active sessions found
          </p>
        ) : (
          sessions.map((session) => {
            const isRevoking = revokingId === session.id;
            return (
              <div
                key={session.id}
                className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted/50">
                    <DeviceIcon deviceType={session.deviceType} />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {formatDeviceTitle(session)}
                      </span>
                      {session.isCurrent ? (
                        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span
                            className="size-1.5 rounded-full bg-emerald-500"
                            aria-hidden="true"
                          />
                          <span>Current</span>
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                      <span>{formatLocation(session)}</span>
                      {session.ipAddress ? (
                        <>
                          <span>·</span>
                          <span className="font-mono tabular-nums">
                            {session.ipAddress}
                          </span>
                        </>
                      ) : null}
                      <span>·</span>
                      <span className="tabular-nums">
                        Last active {formatTimestamp(session.updatedAt)}
                      </span>
                    </div>
                  </div>
                </div>

                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={revokingId !== null}
                  onClick={() => handleRevoke(session.id)}
                  className="h-8 w-fit shrink-0 rounded-lg pl-11 text-xs text-muted-foreground transition-colors hover:text-destructive sm:pl-3"
                >
                  {isRevoking ? (
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  ) : null}
                  {session.isCurrent ? "Sign out" : "Revoke"}
                </Button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
