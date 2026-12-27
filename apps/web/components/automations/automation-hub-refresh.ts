type Schedule = {
  status: "active" | "paused" | "auto_paused";
  nextRunAt: string | null;
};

const ACTIVE_REFRESH_MS = 15_000;
const IDLE_REFRESH_MAX_MS = 300_000;
const SCHEDULE_GRACE_MS = 3_000;
const OVERDUE_REFRESH_MS = 30_000;

/** null means no active schedule; Infinity means an unknown next run. */
export function automationScheduleDeadline(
  schedules: readonly Schedule[],
): number | null {
  let next: number | null = null;
  for (const schedule of schedules) {
    if (schedule.status !== "active") continue;
    next ??= Infinity;
    if (!schedule.nextRunAt) continue;
    const timestamp = Date.parse(schedule.nextRunAt);
    if (Number.isFinite(timestamp)) next = Math.min(next, timestamp);
  }
  return next;
}

/** No periodic requests for a hub with neither active runs nor schedules. */
export function automationRefreshDelay(
  hasActiveRuns: boolean,
  deadline: number | null,
  now: number,
): number | null {
  if (hasActiveRuns) return ACTIVE_REFRESH_MS;
  if (deadline === null) return null;
  if (deadline <= now) return OVERDUE_REFRESH_MS;
  return Math.min(
    IDLE_REFRESH_MAX_MS,
    Math.max(ACTIVE_REFRESH_MS, deadline - now + SCHEDULE_GRACE_MS),
  );
}

/** Only the newest list request can write success, failure or loading state. */
export function createLatestRefresh() {
  let version = 0;
  return {
    start() {
      const request = ++version;
      return () => request === version;
    },
    invalidate() {
      version++;
    },
  };
}

type RefreshSchedulerOptions = {
  delay: () => number | null;
  available: () => boolean;
  reload: () => Promise<void>;
  setTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
};

/** Shared timer and wake handling, isolated for deterministic regression tests. */
export function createAutomationRefreshScheduler({
  delay,
  available,
  reload,
  setTimer,
  clearTimer,
}: RefreshSchedulerOptions) {
  let stopped = false;
  let inFlight = false;
  let interrupted = false;
  let pendingWake = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clear() {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  }

  function schedule() {
    clear();
    if (stopped || inFlight || !available()) return;
    const ms = delay();
    if (ms !== null) timer = setTimer(() => void wake(), ms);
  }

  function pause() {
    clear();
    if (inFlight) interrupted = true;
  }

  async function wake() {
    clear();
    if (stopped) return;
    if (!available()) {
      pause();
      return;
    }
    if (inFlight) {
      // Only a real interruption invalidates a pending refresh; ordinary
      // duplicate wake events coalesce into the existing request.
      if (interrupted) pendingWake = true;
      return;
    }
    interrupted = false;
    pendingWake = false;
    inFlight = true;
    try {
      await reload();
    } finally {
      inFlight = false;
      if (pendingWake && !stopped && available()) {
        await wake();
      } else {
        schedule();
      }
    }
  }

  return {
    schedule,
    pause,
    wake,
    stop() {
      stopped = true;
      clear();
    },
  };
}
