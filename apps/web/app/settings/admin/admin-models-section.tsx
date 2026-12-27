"use client";

import { AlertTriangle, Loader2, Lock } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  getProviderDisplayName,
  ProviderIcon,
} from "@/components/provider-icons";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  getAdminFreeTierGateStatus,
  getAdminFreeTierModel,
  getAdminModelCatalog,
  setAdminFreeTierModel,
  setAdminModelDisabled,
  setAdminTitleModel,
  type AdminModelCatalogRow,
} from "@/lib/admin/actions";
import { cn } from "@/lib/utils";

function formatCostPerMillion(row: AdminModelCatalogRow): string {
  const input = row.cost?.input;
  const output = row.cost?.output;
  if (typeof input !== "number" && typeof output !== "number") {
    return "—";
  }
  const fmt = (n: number | undefined) =>
    typeof n === "number" ? `$${n.toFixed(2)}` : "—";
  return `${fmt(input)} in / ${fmt(output)} out`;
}

function formatContextWindow(contextWindow: number | undefined): string {
  if (!contextWindow) return "—";
  return Math.round(contextWindow).toLocaleString("en-US");
}

interface ModelRowProps {
  row: AdminModelCatalogRow;
  pending: boolean;
  onToggle: (modelId: string, disabled: boolean) => void;
}

function ModelRow({ row, pending, onToggle }: ModelRowProps) {
  const isOn = !row.hardBlocked && !row.adminDisabled;

  const statusBadge = row.hardBlocked ? (
    <Badge
      variant="outline"
      className="gap-1 border-muted-foreground/30 text-muted-foreground"
    >
      <Lock className="size-3" />
      Locked
    </Badge>
  ) : row.adminDisabled ? (
    <Badge
      variant="outline"
      className="border-destructive/30 bg-destructive/10 text-destructive"
    >
      Disabled
    </Badge>
  ) : (
    <Badge
      variant="outline"
      className="border-emerald-500/30 bg-emerald-500/10 text-emerald-500"
    >
      Live
    </Badge>
  );

  const row_ = (
    <div
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-md border px-3 py-2.5 transition-colors sm:flex-nowrap",
        row.adminDisabled && "bg-destructive/5",
        row.hardBlocked && "opacity-60",
      )}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate font-medium text-sm">{row.name}</span>
          {statusBadge}
          {row.circuitBreakerOpen && !row.hardBlocked && !row.adminDisabled ? (
            <Badge
              variant="outline"
              className="border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
            >
              Breaker open
            </Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span className="font-mono">{row.id}</span>
          <span>{formatCostPerMillion(row)} / 1M tok</span>
          <span>{formatContextWindow(row.contextWindow)} ctx</span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {pending && (
          <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
        )}
        <Switch
          checked={isOn}
          disabled={row.hardBlocked || pending}
          onCheckedChange={(checked) => onToggle(row.id, !checked)}
          aria-label={`Toggle ${row.name}`}
        />
      </div>
    </div>
  );

  if (row.hardBlocked) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{row_}</TooltipTrigger>
        <TooltipContent>
          Disabled in code (billing or policy) -- needs a code change, not a
          toggle.
        </TooltipContent>
      </Tooltip>
    );
  }

  return row_;
}

/**
 * Admin-only model kill switch: every model the gateway offers, grouped
 * by provider with real brand icons, live pricing, and an instant on/off
 * toggle backed by the model_overrides DB table (see
 * lib/db/model-overrides.ts) -- flipping a switch here takes effect for
 * every user's next chat turn, no deploy required. Hard-blocked models
 * (billing issues, banned brand names) show as locked and can't be
 * toggled from here.
 */
export function AdminModelsSection() {
  const [data, setData] = useState<AdminModelCatalogRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const [titleModelId, setTitleModelState] = useState<string | null>();
  const [titleLoadError, setTitleLoadError] = useState(false);
  const [titleAttempt, setTitleAttempt] = useState(0);
  const [titlePending, setTitlePending] = useState(false);
  const [freeTierModelId, setFreeTierModelState] = useState<string | null>();
  const [freeTierLoadError, setFreeTierLoadError] = useState(false);
  const [freeTierAttempt, setFreeTierAttempt] = useState(0);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [freeTierPending, setFreeTierPending] = useState(false);

  useEffect(() => {
    let cancelled = false;

    setError(null);
    getAdminModelCatalog()
      .then((rows) => {
        if (!cancelled) setData(rows);
      })
      .catch(() => {
        if (!cancelled) setError("Failed to load model catalog.");
      });

    return () => {
      cancelled = true;
    };
  }, [catalogAttempt]);

  useEffect(() => {
    let cancelled = false;
    setTitleLoadError(false);
    getAdminFreeTierGateStatus()
      .then((settings) => {
        if (!cancelled) setTitleModelState(settings.titleModelId);
      })
      .catch(() => {
        if (!cancelled) setTitleLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [titleAttempt]);

  useEffect(() => {
    let cancelled = false;
    setFreeTierLoadError(false);
    getAdminFreeTierModel()
      .then((modelId) => {
        if (!cancelled) setFreeTierModelState(modelId);
      })
      .catch(() => {
        if (!cancelled) setFreeTierLoadError(true);
      });

    return () => {
      cancelled = true;
    };
  }, [freeTierAttempt]);

  const grouped = useMemo(() => {
    if (!data) return [];
    const map = new Map<string, AdminModelCatalogRow[]>();
    for (const row of data) {
      const list = map.get(row.provider) ?? [];
      list.push(row);
      map.set(row.provider, list);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [data]);

  async function handleToggle(modelId: string, disabled: boolean) {
    if (!data) return;

    setPendingIds((prev) => new Set(prev).add(modelId));
    setData((prev) =>
      prev
        ? prev.map((row) =>
            row.id === modelId ? { ...row, adminDisabled: disabled } : row,
          )
        : prev,
    );

    try {
      await setAdminModelDisabled(modelId, disabled);
      toast.success(disabled ? `${modelId} disabled` : `${modelId} enabled`);
    } catch (err) {
      // revert optimistic update
      setData((prev) =>
        prev
          ? prev.map((row) =>
              row.id === modelId ? { ...row, adminDisabled: !disabled } : row,
            )
          : prev,
      );
      toast.error(
        err instanceof Error ? err.message : "Failed to update model.",
      );
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(modelId);
        return next;
      });
    }
  }

  async function handleTitleModelChange(next: string) {
    if (titleModelId === undefined || titlePending || !data) return;
    const value = next === "__default__" ? null : next;
    const previous = titleModelId;
    setTitleModelState(value);
    setTitlePending(true);
    try {
      await setAdminTitleModel(value);
      toast.success(
        value
          ? `Chat titles will use ${value}`
          : "Chat titles back on the default model",
      );
    } catch (err) {
      setTitleModelState(previous);
      toast.error(
        err instanceof Error
          ? err.message
          : "Failed to update the title model.",
      );
    } finally {
      setTitlePending(false);
    }
  }

  async function handleFreeTierModelChange(next: string) {
    if (freeTierModelId === undefined || freeTierPending || !data) return;
    const value = next === "__none__" ? null : next;
    const previous = freeTierModelId;
    setFreeTierModelState(value);
    setFreeTierPending(true);
    try {
      await setAdminFreeTierModel(value);
      toast.success(
        value === "__all__"
          ? "Free tier unlocked for all models"
          : value
            ? `Free tier model set to ${value}`
            : "No free tier model selected (all models locked on Free plan)",
      );
    } catch (err) {
      setFreeTierModelState(previous);
      toast.error(
        err instanceof Error
          ? err.message
          : "Failed to update free tier model.",
      );
    } finally {
      setFreeTierPending(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Models</CardTitle>
        <CardDescription>
          Every model on the gateway, grouped by provider. Flip a switch to
          instantly hide a model from every user -- no deploy needed.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border/60 p-3">
          <div className="min-w-0 max-w-xl">
            <p className="text-sm font-semibold">Chat title model</p>
            <p className="text-xs text-muted-foreground">
              Names new chats only. Defaults to the latest live gateway model
              when unset. Applies to the next chat with no deploy, so a title
              model whose gateway route disappears can be swapped immediately
              instead of silently breaking title generation.
            </p>
          </div>
          <Select
            value={
              titleModelId === undefined ? "" : (titleModelId ?? "__default__")
            }
            onValueChange={handleTitleModelChange}
            disabled={titlePending || !data || titleModelId === undefined}
          >
            <SelectTrigger className="w-60" aria-label="Chat title model">
              <SelectValue
                placeholder={titleLoadError ? "Unavailable" : "Loading…"}
              />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__default__">
                Default (latest gateway model)
              </SelectItem>
              {(data ?? []).map((row) => (
                <SelectItem key={row.id} value={row.id}>
                  {row.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {titleLoadError && (
            <button
              type="button"
              className="min-h-8 text-xs underline"
              onClick={() => setTitleAttempt((n) => n + 1)}
            >
              Retry chat title model
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border/60 p-3">
          <div className="min-w-0 max-w-xl">
            <p className="text-sm font-semibold">Free tier model</p>
            <p className="text-xs text-muted-foreground">
              Controls what model users on the Free plan have access to. Every
              free tier model comes exclusively from this admin setting — select
              any model on the gateway, allow all models, or lock all models.
            </p>
          </div>
          <Select
            value={
              freeTierModelId === undefined
                ? ""
                : (freeTierModelId ?? "__none__")
            }
            onValueChange={handleFreeTierModelChange}
            disabled={freeTierPending || !data || freeTierModelId === undefined}
          >
            <SelectTrigger className="w-60" aria-label="Free tier model">
              <SelectValue
                placeholder={freeTierLoadError ? "Unavailable" : "Loading…"}
              />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__">
                None (lock all models on Free plan)
              </SelectItem>
              <SelectItem value="__all__">All models (unrestricted)</SelectItem>
              {(data ?? []).map((row) => (
                <SelectItem key={row.id} value={row.id}>
                  {row.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {freeTierLoadError && (
            <button
              type="button"
              className="min-h-8 text-xs underline"
              onClick={() => setFreeTierAttempt((n) => n + 1)}
            >
              Retry free tier model
            </button>
          )}
        </div>

        {error ? (
          <div className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            <AlertTriangle className="h-4 w-4" />
            {error}
            <button
              type="button"
              className="ml-auto min-h-8 text-xs underline"
              onClick={() => setCatalogAttempt((n) => n + 1)}
            >
              Retry catalog
            </button>
          </div>
        ) : data ? (
          grouped.length === 0 ? (
            <p className="py-6 text-sm text-muted-foreground">
              No models returned by the gateway.
            </p>
          ) : (
            grouped.map(([provider, rows]) => (
              <div key={provider} className="space-y-2">
                <div className="flex items-center gap-2">
                  <ProviderIcon provider={provider} className="size-4" />
                  <h3 className="text-sm font-semibold">
                    {getProviderDisplayName(provider)}
                  </h3>
                  <span className="text-xs text-muted-foreground">
                    {rows.length} model{rows.length === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="space-y-1.5">
                  {rows.map((row) => (
                    <ModelRow
                      key={row.id}
                      row={row}
                      pending={pendingIds.has(row.id)}
                      onToggle={handleToggle}
                    />
                  ))}
                </div>
              </div>
            ))
          )
        ) : (
          <div className="py-6 text-sm text-muted-foreground">Loading…</div>
        )}
      </CardContent>
    </Card>
  );
}
