"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { UpgradeLimitReason } from "@/components/billing/upgrade-limit-modal";

const LIMIT_ERROR_PATTERN =
  /\b(daily\s+prompt|5-hour|7-day|usage\s+limit|credit|out\s+of\s+credit|concurrent|sandbox\s+hour|vm\s+limit|extra\s+credits)\b/i;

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
  const [detailMessage, setDetailMessage] = useState<string | null>(null);
  const lastTriggeredKeyRef = useRef<string | null>(null);

  const reason = resolveUpgradeReasonForPlan(planId);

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
    setDetailMessage(candidate);
    setOpen(true);
  }, [creditGateReason, chatErrorMessage]);

  const openModal = useCallback((customDetail?: string | null) => {
    if (customDetail !== undefined) {
      setDetailMessage(customDetail);
    }
    setOpen(true);
  }, []);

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
