"use client";

import { Check, Cpu, Loader2, Lock, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { dispatchOpenUpgradeModal } from "@/app/sessions/[sessionId]/chats/[chatId]/hooks/use-upgrade-limit-modal";
import { cn } from "@/lib/utils";

interface ComputeSpecToggleProps {
  projectId: string | null | undefined;
  hasLiveSandbox?: boolean;
}

interface SandboxTierResponse {
  projectId: string;
  sandboxTier: "standard" | "heavy";
  vcpus: number;
  ramGib: number;
  heavyVmAllowed: boolean;
  planId: string;
}

export function ComputeSpecToggle({
  projectId,
  hasLiveSandbox = false,
}: ComputeSpecToggleProps) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<SandboxTierResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const fetchTier = useCallback(async () => {
    if (!projectId) return;
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/sandbox-tier`,
        { cache: "no-store" },
      );
      if (res.ok) {
        setInfo((await res.json()) as SandboxTierResponse);
      }
    } catch {
      // Non-fatal
    }
  }, [projectId]);

  useEffect(() => {
    void fetchTier();
  }, [fetchTier]);

  if (!projectId) {
    return null;
  }

  const currentTier = info?.sandboxTier ?? "standard";
  const heavyAllowed = info?.heavyVmAllowed ?? false;
  const specLabel = currentTier === "heavy" ? "2 vCPU · 4 GB" : "1 vCPU · 2 GB";

  const applyTier = async (
    nextTier: "standard" | "heavy",
    restartNow = false,
  ) => {
    if (nextTier === "heavy" && !heavyAllowed) {
      setOpen(false);
      dispatchOpenUpgradeModal({
        reason: "scale_heavy_vm",
        errorCode: "SCALE_REQUIRED_FOR_HEAVY_VM",
        detailMessage:
          "2 vCPU / 4 GiB Heavy VMs are available on Scale ($8/7d or $25/28d).",
      });
      return;
    }

    setSaving(true);
    setStatusMessage(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/sandbox-tier`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sandboxTier: nextTier, restartNow }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as {
        code?: string;
        error?: string;
        sandboxTier?: "standard" | "heavy";
        vcpus?: number;
        ramGib?: number;
        restarted?: boolean;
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
        setStatusMessage(data.error ?? "Could not update compute spec");
        return;
      }
      setInfo((prev) =>
        prev
          ? {
              ...prev,
              sandboxTier: data.sandboxTier ?? nextTier,
              vcpus: data.vcpus ?? (nextTier === "heavy" ? 2 : 1),
              ramGib: data.ramGib ?? (nextTier === "heavy" ? 4 : 2),
            }
          : prev,
      );
      setStatusMessage(
        data.restarted
          ? "Workspace snapshotted to R2. Next command boots on the new spec."
          : "Saved. Applies on next VM wake.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2 text-[11px] font-medium text-muted-foreground tabular-nums transition-colors hover:bg-muted/60 hover:text-foreground cursor-pointer"
          aria-label={`Compute spec: ${specLabel}`}
        >
          <Cpu className="size-3 shrink-0" strokeWidth={1.6} />
          <span>{specLabel}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-72 rounded-xl border border-border bg-popover p-2.5 text-xs shadow-lg"
      >
        <div className="px-1.5 pb-2">
          <div className="font-medium text-foreground">Sandbox compute</div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Per-project VM size. Uses included hours first, then wallet balance.
          </p>
        </div>

        <div className="space-y-1">
          <button
            type="button"
            disabled={saving}
            onClick={() => void applyTier("standard", false)}
            className={cn(
              "flex w-full items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer",
              currentTier === "standard"
                ? "border-foreground/25 bg-muted/60 text-foreground"
                : "border-transparent hover:bg-muted/40 text-muted-foreground",
            )}
          >
            <div>
              <div className="font-medium text-foreground">
                Standard · 1 vCPU / 2 GiB
              </div>
              <div className="text-[11px] text-muted-foreground tabular-nums">
                1× included hours · $0.12/hr overflow
              </div>
            </div>
            {currentTier === "standard" ? (
              <Check className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
            ) : null}
          </button>

          <button
            type="button"
            disabled={saving}
            onClick={() => void applyTier("heavy", false)}
            className={cn(
              "flex w-full items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer",
              currentTier === "heavy"
                ? "border-foreground/25 bg-muted/60 text-foreground"
                : "border-transparent hover:bg-muted/40 text-muted-foreground",
            )}
          >
            <div>
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <span>Heavy · 2 vCPU / 4 GiB</span>
                {!heavyAllowed ? (
                  <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    <Lock className="size-2.5" strokeWidth={1.75} />
                    Scale
                  </span>
                ) : null}
              </div>
              <div className="text-[11px] text-muted-foreground tabular-nums">
                Uses 2× included sandbox hours · $0.24/hr overflow
              </div>
            </div>
            {currentTier === "heavy" ? (
              <Check className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
            ) : null}
          </button>
        </div>

        {hasLiveSandbox && heavyAllowed ? (
          <div className="mt-2 border-t border-border/60 pt-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void applyTier(currentTier, true)}
              className="flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted cursor-pointer disabled:opacity-50"
            >
              {saving ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <RotateCcw className="size-3" strokeWidth={1.75} />
              )}
              <span>Snapshot &amp; Restart Now</span>
            </button>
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
