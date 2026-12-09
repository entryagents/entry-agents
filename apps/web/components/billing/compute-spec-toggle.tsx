"use client";

import {
  ArrowDownCircle,
  Check,
  Cpu,
  Loader2,
  Lock,
  RotateCcw,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { dispatchOpenUpgradeModal } from "@/app/sessions/[sessionId]/chats/[chatId]/hooks/use-upgrade-limit-modal";
import type { BoxdSizeId, SandboxSizeMode } from "@/lib/billing/sandbox-limits";
import type { SandboxRunwaySnapshot } from "@/lib/billing/sandbox-runway";
import { cn } from "@/lib/utils";

interface ComputeSpecToggleProps {
  projectId: string | null | undefined;
  hasLiveSandbox?: boolean;
}

interface SandboxSizeResponse {
  projectId: string;
  sandboxSize: BoxdSizeId;
  sandboxSizeMode: SandboxSizeMode;
  vcpus: number;
  ramGib: number;
  diskGb: number;
  allowedSizes: BoxdSizeId[];
  heavyVmAllowed: boolean;
  planId: string;
  autoStepDownOnOverflow: boolean;
  runway: SandboxRunwaySnapshot | null;
  billingMode: "included" | "overflow" | "blocked";
}

const SIZE_OPTIONS: Array<{
  id: BoxdSizeId;
  title: string;
  weightLabel: string;
  overflowLabel: string;
}> = [
  {
    id: "1x4",
    title: "1 vCPU · 4 GB",
    weightLabel: "1×",
    overflowLabel: "$0.12/hr overflow",
  },
  {
    id: "2x8",
    title: "2 vCPU · 8 GB",
    weightLabel: "2×",
    overflowLabel: "$0.24/hr overflow",
  },
  {
    id: "4x16",
    title: "4 vCPU · 16 GB",
    weightLabel: "4×",
    overflowLabel: "$0.48/hr overflow",
  },
];

export function ComputeSpecToggle({
  projectId,
  hasLiveSandbox = false,
}: ComputeSpecToggleProps) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<SandboxSizeResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const alertedMilestonesRef = useRef<Set<string>>(new Set());

  const fetchSize = useCallback(async () => {
    if (!projectId) return;
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/sandbox-size`,
        { cache: "no-store" },
      );
      if (res.ok) {
        setInfo((await res.json()) as SandboxSizeResponse);
      }
    } catch {
      // Non-fatal
    }
  }, [projectId]);

  useEffect(() => {
    void fetchSize();
  }, [fetchSize]);

  const applySize = useCallback(
    async (
      nextSize: BoxdSizeId,
      opts?: {
        mode?: SandboxSizeMode;
        restartNow?: boolean;
        silentToast?: boolean;
      },
    ) => {
      if (!projectId) return;
      const heavyAllowed = info?.heavyVmAllowed ?? false;
      if (nextSize !== "1x4" && !heavyAllowed) {
        setOpen(false);
        dispatchOpenUpgradeModal({
          reason: "scale_heavy_vm",
          errorCode: "SCALE_REQUIRED_FOR_HEAVY_VM",
          detailMessage:
            "2 vCPU · 8 GB and 4 vCPU · 16 GB Heavy VMs are available on Scale ($8/wk or $25/mo).",
        });
        return;
      }

      const nextMode: SandboxSizeMode =
        nextSize === "1x4"
          ? "session_boost"
          : (opts?.mode ?? info?.sandboxSizeMode ?? "session_boost");

      setSaving(true);
      setStatusMessage(null);
      try {
        const res = await fetch(
          `/api/projects/${encodeURIComponent(projectId)}/sandbox-size`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sandboxSize: nextSize,
              sandboxSizeMode: nextMode,
              restartNow: Boolean(opts?.restartNow),
            }),
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          code?: string;
          error?: string;
          sandboxSize?: BoxdSizeId;
          sandboxSizeMode?: SandboxSizeMode;
          vcpus?: number;
          ramGib?: number;
          restarted?: boolean;
          runway?: SandboxRunwaySnapshot | null;
          billingMode?: "included" | "overflow" | "blocked";
        };
        if (res.status === 403 && data.code === "SCALE_REQUIRED_FOR_HEAVY_VM") {
          setOpen(false);
          dispatchOpenUpgradeModal({
            reason: "scale_heavy_vm",
            errorCode: "SCALE_REQUIRED_FOR_HEAVY_VM",
            detailMessage: data.error,
          });
          return;
        }
        if (!res.ok) {
          setStatusMessage(data.error ?? "Could not update compute size");
          return;
        }

        const resolvedSize = data.sandboxSize ?? nextSize;
        const resolvedMode = data.sandboxSizeMode ?? nextMode;
        setInfo((prev) =>
          prev
            ? {
                ...prev,
                sandboxSize: resolvedSize,
                sandboxSizeMode: resolvedMode,
                vcpus: data.vcpus ?? prev.vcpus,
                ramGib: data.ramGib ?? prev.ramGib,
                runway: data.runway !== undefined ? data.runway : prev.runway,
                billingMode: data.billingMode ?? prev.billingMode,
              }
            : prev,
        );
        setStatusMessage(
          data.restarted
            ? "Workspace snapshotted to R2. Next command boots on the new size."
            : "Saved. Applies on next VM wake.",
        );

        // First-class boost toast with Keep Pinned / Revert Now actions
        if (!opts?.silentToast && resolvedSize !== "1x4") {
          const spec = SIZE_OPTIONS.find((s) => s.id === resolvedSize);
          const runwayLabel =
            data.runway?.bySize[resolvedSize]?.includedLabel ??
            info?.runway?.bySize[resolvedSize]?.includedLabel;
          const modeNote =
            resolvedMode === "session_boost"
              ? "Auto-reverts to 1 vCPU when workspace sleeps."
              : "Pinned as project default.";
          toast.message(
            `Boosted to ${spec?.title ?? resolvedSize} (${spec?.weightLabel ?? ""} burn)${runwayLabel ? ` — ${runwayLabel} included left` : ""}`,
            {
              description: modeNote,
              action: {
                label: "Revert to 1 vCPU",
                onClick: () => {
                  void applySize("1x4", {
                    restartNow: hasLiveSandbox,
                    silentToast: true,
                  });
                },
              },
            },
          );
        }
      } finally {
        setSaving(false);
      }
    },
    [projectId, info, hasLiveSandbox],
  );

  // Deduplicated included-pool milestone alerts (80%, 95%, 100%)
  useEffect(() => {
    if (!info?.runway || !projectId) return;
    const { usedPercent, inOverflow, bySize } = info.runway;
    const currentSize = info.sandboxSize;
    const isHeavy = currentSize !== "1x4";
    const keyBase = `${projectId}:${info.runway.includedWeightedSecondsTotal}`;

    if (inOverflow && !alertedMilestonesRef.current.has(`${keyBase}:100`)) {
      alertedMilestonesRef.current.add(`${keyBase}:100`);
      toast.info("Included sandbox hours complete", {
        description:
          "Running from your credit balance ($0.12/hr on 1 vCPU · $0.48/hr on 4 vCPU).",
        ...(isHeavy
          ? {
              action: {
                label: "Switch to 1 vCPU",
                onClick: () =>
                  void applySize("1x4", {
                    restartNow: hasLiveSandbox,
                    silentToast: true,
                  }),
              },
            }
          : {}),
      });
    } else if (
      usedPercent >= 95 &&
      !inOverflow &&
      isHeavy &&
      !alertedMilestonesRef.current.has(`${keyBase}:95`)
    ) {
      alertedMilestonesRef.current.add(`${keyBase}:95`);
      toast.warning(
        `95% of included sandbox hours used — ${bySize[currentSize].includedLabel} left on ${bySize[currentSize].vcpu} vCPU, or ${bySize["1x4"].includedLabel} on 1 vCPU`,
        {
          action: {
            label: "Switch to 1 vCPU",
            onClick: () =>
              void applySize("1x4", {
                restartNow: hasLiveSandbox,
                silentToast: true,
              }),
          },
        },
      );
    } else if (
      usedPercent >= 80 &&
      usedPercent < 95 &&
      isHeavy &&
      !alertedMilestonesRef.current.has(`${keyBase}:80`)
    ) {
      alertedMilestonesRef.current.add(`${keyBase}:80`);
      toast.warning(
        `80% of included sandbox hours used — ${bySize[currentSize].includedLabel} left on ${bySize[currentSize].vcpu} vCPU, or ${bySize["1x4"].includedLabel} on 1 vCPU`,
        {
          action: {
            label: "Switch to 1 vCPU",
            onClick: () =>
              void applySize("1x4", {
                restartNow: hasLiveSandbox,
                silentToast: true,
              }),
          },
        },
      );
    }
  }, [info, projectId, hasLiveSandbox, applySize]);

  if (!projectId) {
    return null;
  }

  const currentSize: BoxdSizeId = info?.sandboxSize ?? "1x4";
  const currentMode: SandboxSizeMode = info?.sandboxSizeMode ?? "session_boost";
  const heavyAllowed = info?.heavyVmAllowed ?? false;
  const isHeavy = currentSize !== "1x4";
  const currentOption =
    SIZE_OPTIONS.find((s) => s.id === currentSize) ?? SIZE_OPTIONS[0];
  const currentRunwayLabel =
    info?.runway?.bySize[currentSize]?.includedLabel ?? null;
  const standardRunwayLabel =
    info?.runway?.bySize["1x4"]?.includedLabel ?? null;

  const pillLabel = isHeavy
    ? `${currentOption.id === "4x16" ? "4 vCPU (4×)" : "2 vCPU (2×)"}${currentRunwayLabel && !info?.runway?.inOverflow ? ` · ${currentRunwayLabel} left` : ""}`
    : "1 vCPU · 4 GB";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-[11px] font-medium tabular-nums transition-colors cursor-pointer",
            isHeavy
              ? "border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300"
              : "border-border/70 bg-background/70 text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
          aria-label={`Compute spec: ${pillLabel}`}
        >
          {isHeavy ? (
            <Zap className="size-3 shrink-0" strokeWidth={1.75} />
          ) : (
            <Cpu className="size-3 shrink-0" strokeWidth={1.6} />
          )}
          <span>{pillLabel}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-80 rounded-xl border border-border bg-popover p-3 text-xs shadow-lg"
      >
        <div className="px-1 pb-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">Sandbox compute</span>
            {info?.runway?.inOverflow ? (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                Balance overflow
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            100 GB disk included. Draws from included vCPU-hours first, then
            your balance.
          </p>
        </div>

        {/* 1-click Drop to 1 vCPU whenever boosted */}
        {isHeavy ? (
          <div className="mb-2.5">
            <button
              type="button"
              disabled={saving}
              onClick={() =>
                void applySize("1x4", {
                  restartNow: hasLiveSandbox,
                  silentToast: true,
                })
              }
              className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-500/15 cursor-pointer disabled:opacity-50 dark:text-amber-200"
            >
              <span className="inline-flex items-center gap-1.5">
                <ArrowDownCircle
                  className="size-3.5 shrink-0"
                  strokeWidth={1.75}
                />
                <span>Drop to 1 vCPU</span>
              </span>
              {standardRunwayLabel ? (
                <span className="font-mono text-[10px] tabular-nums opacity-85">
                  {standardRunwayLabel} left
                </span>
              ) : null}
            </button>
          </div>
        ) : null}

        <div className="space-y-1">
          {SIZE_OPTIONS.map((opt) => {
            const locked = opt.id !== "1x4" && !heavyAllowed;
            const selected = currentSize === opt.id;
            const sizeRunway = info?.runway?.bySize[opt.id];
            const runwayText = sizeRunway
              ? info?.runway?.inOverflow
                ? `${sizeRunway.overflowLabel} from balance`
                : `${sizeRunway.includedLabel} left`
              : null;

            return (
              <button
                key={opt.id}
                type="button"
                disabled={saving}
                onClick={() => void applySize(opt.id, { mode: currentMode })}
                className={cn(
                  "flex w-full items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer",
                  selected
                    ? "border-foreground/25 bg-muted/60 text-foreground"
                    : "border-transparent hover:bg-muted/40 text-muted-foreground",
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    <span>
                      {opt.title} ({opt.weightLabel})
                    </span>
                    {locked ? (
                      <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        <Lock className="size-2.5" strokeWidth={1.75} />
                        Scale
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
                    <span>{opt.overflowLabel}</span>
                    {runwayText ? (
                      <span className="font-mono text-[10px] text-foreground/80">
                        {runwayText}
                      </span>
                    ) : null}
                  </div>
                </div>
                {selected ? (
                  <Check className="mt-0.5 size-3.5 shrink-0 text-foreground" />
                ) : null}
              </button>
            );
          })}
        </div>

        {/* Session Boost vs Pin toggle (Scale only) */}
        {heavyAllowed ? (
          <div className="mt-2.5 space-y-1.5 border-t border-border/60 pt-2.5">
            <label className="flex cursor-pointer items-start gap-2 px-1 text-[11px] text-muted-foreground">
              <input
                type="checkbox"
                checked={currentMode === "session_boost"}
                disabled={saving}
                onChange={(e) => {
                  const nextMode: SandboxSizeMode = e.target.checked
                    ? "session_boost"
                    : "pinned";
                  if (isHeavy) {
                    void applySize(currentSize, {
                      mode: nextMode,
                      silentToast: true,
                    });
                  } else {
                    setInfo((prev) =>
                      prev ? { ...prev, sandboxSizeMode: nextMode } : prev,
                    );
                  }
                }}
                className="mt-0.5 rounded border-border"
              />
              <span>
                <strong className="font-medium text-foreground">
                  Session Boost
                </strong>{" "}
                — auto-reverts to 1 vCPU when workspace sleeps (uncheck to pin
                as project default)
              </span>
            </label>

            {hasLiveSandbox ? (
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  void applySize(currentSize, {
                    mode: currentMode,
                    restartNow: true,
                    silentToast: true,
                  })
                }
                className="flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted cursor-pointer disabled:opacity-50"
              >
                {saving ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <RotateCcw className="size-3" strokeWidth={1.75} />
                )}
                <span>Snapshot &amp; Apply Now</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {statusMessage ? (
          <p className="mt-2 px-1 text-[11px] text-muted-foreground">
            {statusMessage}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
