"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  StructuredLimitErrorCode,
  UpgradeLimitReason,
} from "@/components/billing/upgrade-limit-modal";

const LIMIT_ERROR_PATTERN =
  /\b(FREE_DAILY_LIMIT_REACHED|PLAN_WINDOW_LIMIT_REACHED|PLAN_BALANCE_EXHAUSTED|SANDBOX_CAP_REACHED|SANDBOX_CONCURRENCY_LIMIT_REACHED|SCALE_REQUIRED_FOR_HEAVY_VM|daily\s+prompt|5-hour|7-day|usage\s+limit|credit|out\s+of\s+credit|concurrent|sandbox\s+hour|vm\s+limit|extra\s+credits|heavy\s+vm)\b/i;

export const OPEN_UPGRADE_MODAL_EVENT = "entry:open-upgrade-limit-modal";

export interface OpenUpgradeModalEventDetail {
  reason?: UpgradeLimitReason;
  errorCode?: StructuredLimitErrorCode;
  detailMessage?: string | null;
}

export function resolveUpgradeReasonForPlan(
  planId: string | null | undefined,
): UpgradeLimitReason {
  switch (planId) {
    case "sprint_weekly":
    case "sprint_monthly":
    case "plus":
      return "sprint_weekly_or_vm_limit";
    case "builder_weekly":
    case "builder_monthly":
    case "entry":
    case "pro":
    case "goat":
      return "builder_limit";
    default:
      return "free_daily_limit";
  }
}

/**
 * Maps any structured billing/sandbox limit error code or error message to the
 * exact UpgradeLimitModal conversion tier. Pure & unit-testable.
 */
export function resolveUpgradeModalFromError(input: {
  planId: string | null | undefined;
  errorCode?: StructuredLimitErrorCode | string | null;
  errorMessage?: string | null;
}): UpgradeLimitReason | null {
  const code = input.errorCode?.trim();
  const msg = input.errorMessage?.trim() ?? "";

  if (
    code === "SCALE_REQUIRED_FOR_HEAVY_VM" ||
    msg.includes("SCALE_REQUIRED_FOR_HEAVY_VM")
  ) {
    return "scale_heavy_vm";
  }
  if (
    code === "FREE_DAILY_LIMIT_REACHED" ||
    msg.includes("FREE_DAILY_LIMIT_REACHED")
  ) {
    return "free_daily_limit";
  }
  if (
    code === "PLAN_WINDOW_LIMIT_REACHED" ||
    code === "PLAN_BALANCE_EXHAUSTED" ||
    code === "SANDBOX_CAP_REACHED" ||
    code === "SANDBOX_CONCURRENCY_LIMIT_REACHED" ||
    LIMIT_ERROR_PATTERN.test(msg)
  ) {
    return resolveUpgradeReasonForPlan(input.planId);
  }
  return null;
}

export function dispatchOpenUpgradeModal(detail: OpenUpgradeModalEventDetail) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenUpgradeModalEventDetail>(OPEN_UPGRADE_MODAL_EVENT, {
      detail,
    }),
  );
}

interface UseUpgradeLimitModalParams {
  planId: string | null | undefined;
  creditGateReason?: string | null;
  chatErrorMessage?: string | null;
}

export function useUpgradeLimitModal({
  planId,
  creditGateReason,
  chatErrorMessage,
}: UseUpgradeLimitModalParams) {
  const [open, setOpen] = useState(false);
  const [reasonOverride, setReasonOverride] =
    useState<UpgradeLimitReason | null>(null);
  const [detailMessage, setDetailMessage] = useState<string | null>(null);
  const lastTriggeredKeyRef = useRef<string | null>(null);

  const defaultReason = resolveUpgradeReasonForPlan(planId);
  const reason = reasonOverride ?? defaultReason;

  useEffect(() => {
    const candidate =
      creditGateReason?.trim() ||
      (chatErrorMessage && LIMIT_ERROR_PATTERN.test(chatErrorMessage)
        ? chatErrorMessage.trim()
        : null);

    if (!candidate) {
      return;
    }

    if (lastTriggeredKeyRef.current === candidate) {
      return;
    }

    lastTriggeredKeyRef.current = candidate;
    const mapped = resolveUpgradeModalFromError({
      planId,
      errorMessage: candidate,
    });
    setReasonOverride(mapped);
    setDetailMessage(
      candidate.replace(
        /^(?:FREE_DAILY_LIMIT_REACHED|PLAN_WINDOW_LIMIT_REACHED|PLAN_BALANCE_EXHAUSTED|SANDBOX_CAP_REACHED|SCALE_REQUIRED_FOR_HEAVY_VM):\s*/i,
        "",
      ),
    );
    setOpen(true);
  }, [planId, creditGateReason, chatErrorMessage]);

  useEffect(() => {
    const handleCustomOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenUpgradeModalEventDetail>).detail;
      const mapped =
        detail?.reason ??
        resolveUpgradeModalFromError({
          planId,
          errorCode: detail?.errorCode,
          errorMessage: detail?.detailMessage,
        }) ??
        defaultReason;
      setReasonOverride(mapped);
      setDetailMessage(detail?.detailMessage ?? null);
      setOpen(true);
    };

    window.addEventListener(OPEN_UPGRADE_MODAL_EVENT, handleCustomOpen);
    return () => {
      window.removeEventListener(OPEN_UPGRADE_MODAL_EVENT, handleCustomOpen);
    };
  }, [defaultReason, planId]);

  const openModal = useCallback(
    (customDetail?: string | null, customReason?: UpgradeLimitReason) => {
      if (customReason) {
        setReasonOverride(customReason);
      } else {
        setReasonOverride(null);
      }
      if (customDetail !== undefined) {
        setDetailMessage(customDetail);
      }
      setOpen(true);
    },
    [],
  );

  const closeModal = useCallback(() => {
    setOpen(false);
  }, []);

  return {
    open,
    reason,
    detailMessage,
    openModal,
    closeModal,
  };
}
