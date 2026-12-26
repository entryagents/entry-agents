"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  StructuredLimitErrorCode,
  UpgradeLimitReason,
} from "@/components/billing/upgrade-limit-modal";

const LIMIT_CODES = [
  "MODEL_PLAN_REQUIRED",
  "FREE_DAILY_LIMIT_REACHED",
  "PLAN_WINDOW_LIMIT_REACHED",
  "PLAN_BALANCE_EXHAUSTED",
  "SANDBOX_CAP_REACHED",
  "SANDBOX_CONCURRENCY_LIMIT_REACHED",
  "SCALE_REQUIRED_FOR_HEAVY_VM",
] as const satisfies readonly StructuredLimitErrorCode[];

export function getStructuredLimitCode(
  value: unknown,
): StructuredLimitErrorCode | null {
  return LIMIT_CODES.find((code) => code === value) ?? null;
}

export function getAutomaticUpgradeCode(
  value: unknown,
): StructuredLimitErrorCode | null {
  const code = getStructuredLimitCode(value);
  return code === "SANDBOX_CONCURRENCY_LIMIT_REACHED" ? null : code;
}

export const OPEN_UPGRADE_MODAL_EVENT = "entry:open-upgrade-limit-modal";

export interface OpenUpgradeModalEventDetail {
  reason?: UpgradeLimitReason;
  errorCode?: StructuredLimitErrorCode;
  detailMessage?: string | null;
  /** Originates only from an actual current user action and typed HTTP response. */
  automatic?: boolean;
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
    case "scale_weekly":
    case "scale_monthly":
    case "max":
      return "scale_limit";
    default:
      return "free_daily_limit";
  }
}

/**
 * Maps a structured billing/sandbox limit code to the
 * exact UpgradeLimitModal conversion tier. Pure & unit-testable.
 */
export function resolveUpgradeModalFromError(input: {
  planId: string | null | undefined;
  errorCode?: StructuredLimitErrorCode | string | null;
  /** Untrusted display text is never an entitlement signal. */
  errorMessage?: string | null;
}): UpgradeLimitReason | null {
  const code = getStructuredLimitCode(input.errorCode);

  if (code === "SCALE_REQUIRED_FOR_HEAVY_VM") return "scale_heavy_vm";
  if (code === "FREE_DAILY_LIMIT_REACHED" || code === "MODEL_PLAN_REQUIRED")
    return "free_daily_limit";
  if (code) return resolveUpgradeReasonForPlan(input.planId);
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
}

export function useUpgradeLimitModal({
  planId,
  creditGateReason,
}: UseUpgradeLimitModalParams) {
  const [open, setOpen] = useState(false);
  const [reasonOverride, setReasonOverride] =
    useState<UpgradeLimitReason | null>(null);
  const [detailMessage, setDetailMessage] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<StructuredLimitErrorCode | null>(
    null,
  );

  const seenAutomatic = useRef(new Set<string>());
  const defaultReason = resolveUpgradeReasonForPlan(planId);
  const reason = reasonOverride ?? defaultReason;

  // Only a current, explicitly attempted action can request an automatic offer.
  // Historical messages and render/refresh effects never invoke this path.

  const openModal = useCallback(
    (
      customDetail?: string | null,
      customReason?: UpgradeLimitReason,
      code?: StructuredLimitErrorCode | null,
    ) => {
      setErrorCode(code ?? null);
      if (customReason) {
        setReasonOverride(customReason);
      } else {
        setReasonOverride(null);
      }
      setDetailMessage(
        customDetail !== undefined ? customDetail : (creditGateReason ?? null),
      );
      setOpen(true);
    },
    [creditGateReason],
  );

  const openAfterBlockedAttempt = useCallback(
    (code: unknown, detail?: string | null) => {
      const typed = getAutomaticUpgradeCode(code);
      // A concurrency 429 can also mean reclaim is temporarily unsafe.
      // It is not evidence that buying a pass would solve the problem.
      if (!typed) return;
      const key = `${planId ?? "unknown"}:${typed}`;
      if (seenAutomatic.current.has(key)) return;
      if (!planId) return;
      seenAutomatic.current.add(key);
      setErrorCode(typed);
      setDetailMessage(detail ?? null);
      setReasonOverride(
        resolveUpgradeModalFromError({ planId, errorCode: typed }),
      );
      setOpen(true);
    },
    [planId],
  );

  useEffect(() => {
    const handleCustomOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenUpgradeModalEventDetail>).detail;
      if (detail?.automatic) {
        openAfterBlockedAttempt(detail.errorCode, detail.detailMessage);
        return;
      }
      const mapped =
        detail?.reason ??
        resolveUpgradeModalFromError({
          planId,
          errorCode: detail?.errorCode,
        }) ??
        defaultReason;
      setReasonOverride(mapped);
      setDetailMessage(detail?.detailMessage ?? null);
      setErrorCode(getStructuredLimitCode(detail?.errorCode));
      setOpen(true);
    };

    window.addEventListener(OPEN_UPGRADE_MODAL_EVENT, handleCustomOpen);
    return () => {
      window.removeEventListener(OPEN_UPGRADE_MODAL_EVENT, handleCustomOpen);
    };
  }, [defaultReason, planId, openAfterBlockedAttempt]);

  const closeModal = useCallback(() => {
    setOpen(false);
  }, []);

  return {
    open,
    reason,
    detailMessage,
    errorCode,
    openModal,
    openAfterBlockedAttempt,
    closeModal,
  };
}
