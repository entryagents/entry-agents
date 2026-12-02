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
  const { data, error, isLoading, mutate } = useSWR<SessionsResponse>(
    "/api/settings/sessions",
    fetcher,
  );
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const sessions = data?.sessions ?? [];
  const otherSessionsCount = sessions.filter((s) => !s.isCurrent).length;

  async function handleRevoke(sessionId: string) {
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
    <section
      id="sessions"
      className="rounded-xl border border-border/70 bg-card p-5"
    >
      <div className="flex flex-col gap-3 border-b border-border/60 pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <h2 className="text-base font-medium text-foreground">
            Active sessions
          </h2>
          <p className="text-sm text-muted-foreground">
            Devices currently signed in to your account
          </p>
        </div>
        {otherSessionsCount > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={revokingId !== null}
            onClick={() => handleRevoke("other")}
            className="w-fit transition-colors"
          >
            {revokingId === "other" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <LogOut className="mr-2 h-4 w-4" />
            )}
            Revoke other sessions
          </Button>
        ) : null}
      </div>

      <div className="divide-y divide-border/60">
        {isLoading ? (
          <div className="space-y-3 pt-4">
            <Skeleton className="h-14 w-full rounded-lg" />
            <Skeleton className="h-14 w-full rounded-lg" />
          </div>
        ) : error ? (
          <p className="pt-4 text-sm text-muted-foreground">
            Could not load active sessions.
          </p>
        ) : sessions.length === 0 ? (
          <p className="pt-4 text-sm text-muted-foreground">
            No active sessions found.
          </p>
        ) : (
          sessions.map((session) => {
            const isRevoking = revokingId === session.id;
            return (
              <div
                key={session.id}
                className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40">
                    <DeviceIcon deviceType={session.deviceType} />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {formatDeviceTitle(session)}
                      </span>
                      {session.isCurrent ? (
                        <span className="rounded-md border border-border/70 bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
                          Current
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
                  className="w-fit shrink-0 text-muted-foreground hover:text-destructive transition-colors"
                >
                  {isRevoking ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : null}
                  {session.isCurrent ? "Sign out" : "Revoke"}
                </Button>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
