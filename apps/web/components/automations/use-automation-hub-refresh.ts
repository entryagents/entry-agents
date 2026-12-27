"use client";

import { useEffect, useRef } from "react";
import {
  automationRefreshDelay,
  automationScheduleDeadline,
  createAutomationRefreshScheduler,
} from "./automation-hub-refresh";

type Schedules = Parameters<typeof automationScheduleDeadline>[0];

export function useAutomationHubRefresh({
  enabled,
  hasActiveRuns,
  schedules,
  reload,
}: {
  enabled: boolean;
  hasActiveRuns: boolean;
  schedules: Schedules;
  reload: () => Promise<void>;
}) {
  const deadline = automationScheduleDeadline(schedules);
  const current = useRef({ enabled, deadline, hasActiveRuns });
  const schedulerRef = useRef<ReturnType<
    typeof createAutomationRefreshScheduler
  > | null>(null);
  const deferredWake = useRef(false);

  useEffect(() => {
    const visibleOnline = () =>
      document.visibilityState === "visible" && navigator.onLine;
    const scheduler = createAutomationRefreshScheduler({
      delay: () =>
        automationRefreshDelay(
          current.current.hasActiveRuns,
          current.current.deadline,
          Date.now(),
        ),
      available: () => current.current.enabled && visibleOnline(),
      reload,
      setTimer: setTimeout,
      clearTimer: clearTimeout,
    });
    schedulerRef.current = scheduler;
    const onAwake = () => {
      if (!visibleOnline()) {
        scheduler.pause();
        return;
      }
      if (!current.current.enabled) {
        deferredWake.current = true;
        return;
      }
      deferredWake.current = false;
      void scheduler.wake();
    };
    const onOffline = () => scheduler.pause();
    document.addEventListener("visibilitychange", onAwake);
    window.addEventListener("online", onAwake);
    window.addEventListener("offline", onOffline);

    return () => {
      scheduler.stop();
      schedulerRef.current = null;
      document.removeEventListener("visibilitychange", onAwake);
      window.removeEventListener("online", onAwake);
      window.removeEventListener("offline", onOffline);
    };
  }, [reload]);

  // Only changing meaningful scheduling state re-arms the timer. Keep the
  // same scheduler through data changes and dialogs so a wake isn't lost.
  useEffect(() => {
    current.current = { enabled, deadline, hasActiveRuns };
    const scheduler = schedulerRef.current;
    if (!scheduler) return;
    if (!enabled) {
      scheduler.pause();
    } else if (
      deferredWake.current &&
      document.visibilityState === "visible" &&
      navigator.onLine
    ) {
      deferredWake.current = false;
      void scheduler.wake();
    } else {
      scheduler.schedule();
    }
  }, [enabled, deadline, hasActiveRuns, reload]);
}
