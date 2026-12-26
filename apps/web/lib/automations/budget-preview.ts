import type { ScheduleConfig, ScheduleType } from "./schedule";

/** Scheduled executions in a 30-day window, excluding manual retries. A
 * weekly pattern uses an upper bound (up to five of each day in 30 days).
 * Arbitrary cron schedules need a proper schedule enumeration; don't invent
 * a monthly number for them. */
export function estimateScheduledModelBudget(params: {
  type: ScheduleType;
  schedule: ScheduleConfig;
  centsPerRun: number | null;
}): { runs: number; cents: number } | null {
  const cap = params.centsPerRun;
  if (cap === null || !Number.isInteger(cap) || cap < 1 || cap > 5000)
    return null;
  let runs: number;
  switch (params.type) {
    case "daily":
      runs = 30;
      break;
    case "weekly": {
      const count = new Set(params.schedule.daysOfWeek).size;
      if (count === 0 || count > 7) return null;
      runs = Math.min(30, count * 5);
      break;
    }
    case "interval": {
      const minutes = params.schedule.intervalMinutes;
      if (
        !minutes ||
        !Number.isInteger(minutes) ||
        minutes < 15 ||
        minutes > 43200
      )
        return null;
      runs = Math.ceil(43200 / minutes);
      break;
    }
    default:
      return null;
  }
  return { runs, cents: runs * cap };
}

export function parseOptionalRunBudget(
  value: string,
): number | null | undefined {
  if (!value.trim()) return null;
  if (!/^\d+$/.test(value.trim())) return undefined;
  const cents = Number(value);
  return Number.isInteger(cents) && cents >= 1 && cents <= 5000
    ? cents
    : undefined;
}
