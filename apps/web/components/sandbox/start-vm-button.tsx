"use client";

import { AlertCircle, Loader2, Play } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { parseQueuedWorkspaceStart } from "./sandbox-admission-client";
import { useSandboxAdmission } from "./use-sandbox-admission";
import { SandboxAdmissionNotice } from "./sandbox-admission-notice";
import { dispatchOpenUpgradeModal } from "@/app/sessions/[sessionId]/chats/[chatId]/hooks/use-upgrade-limit-modal";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

interface StartVmButtonProps {
  sessionId: string;
  repoUrl?: string | null;
  branch?: string | null;
  onStarted?: () => void;
}

export function StartVmButton({
  sessionId,
  repoUrl,
  branch,
  onStarted,
}: StartVmButtonProps) {
  const router = useRouter();
  const [starting, setStarting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showUsagePlan, setShowUsagePlan] = useState(false);

  const admissionState = useSandboxAdmission(sessionId, true, () =>
    router.refresh(),
  );
  const handleStartVm = useCallback(
    async (queueId?: string) => {
      if (starting) return;
      setStarting(true);
      setErrorMessage(null);
      setShowUsagePlan(false);

      try {
        const response = await fetch("/api/sandbox", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId,
            ...(queueId ? { queueId } : {}),
            ...(repoUrl ? { repoUrl } : {}),
            ...(branch ? { branch } : {}),
          }),
        });
        const data = (await response.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          sandboxState?: unknown;
        };

        const queued = parseQueuedWorkspaceStart(response.status, data);
        if (queued) {
          admissionState.recordQueuedStart(queued);
          return;
        }
        if (!response.ok || data.error) {
          const msg =
            data.error || `Failed to start VM (HTTP ${response.status})`;
          setErrorMessage(msg);
          toast.error(msg);
          const accountLimit =
            response.status === 402 &&
            (data.code === "SANDBOX_CAP_REACHED" ||
              data.code === "PLAN_BALANCE_EXHAUSTED");
          setShowUsagePlan(accountLimit);
          if (
            accountLimit &&
            (data.code === "SANDBOX_CAP_REACHED" ||
              data.code === "PLAN_BALANCE_EXHAUSTED")
          ) {
            dispatchOpenUpgradeModal({
              automatic: true,
              errorCode: data.code,
              detailMessage: msg,
            });
          }
          return;
        }

        toast.success("VM started and ready");
        onStarted?.();
        router.refresh();
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : "Network error while starting VM";
        setErrorMessage(msg);
        toast.error(msg);
      } finally {
        setStarting(false);
      }
    },
    [admissionState, branch, onStarted, repoUrl, router, sessionId, starting],
  );

  if (admissionState.admission) {
    return (
      <SandboxAdmissionNotice
        admission={admissionState.admission}
        workerStartFailed={admissionState.workerStartFailed}
        statusError={admissionState.statusError}
        cancelling={admissionState.cancelling}
        cancelError={admissionState.cancelError}
        onCancel={() => void admissionState.cancel()}
        onRetry={() => void handleStartVm(admissionState.admission?.queueId)}
      />
    );
  }

  return (
    <div className="inline-flex items-center gap-1.5">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => void handleStartVm()}
            disabled={starting}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11.5px] font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] disabled:opacity-60 cursor-pointer ${
              errorMessage
                ? "border-rose-500/40 bg-rose-500/10 text-rose-600 hover:bg-rose-500/15 dark:text-rose-400"
                : "border-border/80 bg-background text-foreground hover:bg-muted/70"
            }`}
            aria-label="Start workspace VM"
          >
            {starting ? (
              <Loader2 className="size-3 animate-spin" strokeWidth={1.7} />
            ) : errorMessage ? (
              <AlertCircle className="size-3" strokeWidth={1.7} />
            ) : (
              <Play className="size-3" strokeWidth={1.7} />
            )}
            <span>
              {starting
                ? "Starting VM"
                : errorMessage
                  ? "Retry VM"
                  : "Start VM"}
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-xs text-xs">
          {errorMessage
            ? errorMessage
            : "Boot the Linux sandbox VM now so terminal, files, and agent share the live workspace"}
        </TooltipContent>
      </Tooltip>
      {showUsagePlan && (
        <Link
          href="/pricing"
          className="text-xs text-muted-foreground underline hover:text-foreground"
        >
          View plans
        </Link>
      )}
    </div>
  );
}
