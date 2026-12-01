"use client";

import { AlertTriangle, CheckCircle2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type {
  ProviderHealthCheck,
  ProviderHealthStatus,
} from "@/app/api/admin/provider-health/route";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { cn } from "@/lib/utils";

function statusMeta(status: ProviderHealthStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case "ok":
      return {
        label: "Healthy",
        className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-500",
      };
    case "out_of_credits":
      return {
        label: "Out of credits",
        className: "border-destructive/40 bg-destructive/15 text-destructive",
      };
    case "auth_error":
      return {
        label: "Auth error",
        className: "border-destructive/30 bg-destructive/10 text-destructive",
      };
    case "rate_limited":
      return {
        label: "Rate limited",
        className: "border-amber-500/30 bg-amber-500/10 text-amber-500",
      };
    default:
      return {
        label: "Error",
        className: "border-destructive/30 bg-destructive/10 text-destructive",
      };
  }
}

export function AdminProviderHealthCard() {
  const [providers, setProviders] = useState<ProviderHealthCheck[] | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/provider-health", {
        cache: "no-store",
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        providers?: ProviderHealthCheck[];
      };
      setProviders(data.providers ?? []);
    } catch {
      setError("Failed to probe upstream providers");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const outOfCredits = (providers ?? []).filter(
    (p) => p.status === "out_of_credits",
  );

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div>
          <CardTitle className="text-base font-medium">
            Upstream provider credits &amp; status
          </CardTitle>
          <CardDescription>
            Live credit and auth check across configured model providers
          </CardDescription>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={loading}
          onClick={() => void load()}
          className="h-8 gap-1.5 text-xs"
        >
          <RefreshCw
            className={cn("size-3.5", loading && "animate-spin")}
            strokeWidth={1.5}
          />
          {loading ? "Checking" : "Re-check"}
        </Button>
      </CardHeader>

      <CardContent className="space-y-3">
        {outOfCredits.length > 0 ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
            <AlertTriangle
              className="mt-0.5 size-4 shrink-0"
              strokeWidth={1.5}
            />
            <div>
              <p className="font-medium">
                {outOfCredits.map((p) => p.name).join(", ")} out of credits
              </p>
              <p className="mt-0.5 text-xs text-destructive/80">
                Top up the provider account to restore affected models.
              </p>
            </div>
          </div>
        ) : null}

        {error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : loading && !providers ? (
          <p className="text-sm text-muted-foreground">
            Probing configured providers…
          </p>
        ) : providers && providers.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No upstream providers configured
          </p>
        ) : (
          <div className="divide-y divide-border/60 rounded-lg border border-border/60">
            {(providers ?? []).map((provider) => {
              const meta = statusMeta(provider.status);
              return (
                <div
                  key={provider.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      {provider.status === "ok" ? (
                        <CheckCircle2
                          className="size-4 shrink-0 text-emerald-500"
                          strokeWidth={1.5}
                        />
                      ) : (
                        <AlertTriangle
                          className="size-4 shrink-0 text-destructive"
                          strokeWidth={1.5}
                        />
                      )}
                      <span className="font-medium text-foreground">
                        {provider.name}
                      </span>
                      <Badge
                        variant="outline"
                        className={cn("text-xs font-normal", meta.className)}
                      >
                        {meta.label}
                      </Badge>
                    </div>
                    {provider.detail ? (
                      <p className="mt-1 truncate pl-6 font-mono text-xs text-muted-foreground">
                        {provider.detail}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex items-center gap-3 font-mono text-xs tabular-nums text-muted-foreground">
                    {typeof provider.balanceUsd === "number" ? (
                      <span className="text-foreground">
                        ${provider.balanceUsd.toFixed(2)} left
                      </span>
                    ) : null}
                    {provider.latencyMs !== null ? (
                      <span>{provider.latencyMs}ms</span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
