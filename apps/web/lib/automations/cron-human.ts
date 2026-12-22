import {
  CRON_PRESETS,
  type CronFieldBreakdown,
  type CronPreset,
  describeCronExpression,
  explainCronFields,
} from "./cron-describe";
import {
  findNextCronRunAt,
  isValidTimezone,
  validateSchedule,
} from "./schedule";

export {
  CRON_PRESETS,
  describeCronExpression,
  explainCronFields,
  type CronFieldBreakdown,
  type CronPreset,
};

/**
 * Computes the next `count` upcoming run timestamps for a valid cron expression.
 * Returns `{ ok: false, error }` when the expression, timezone, or matching date
 * window is invalid.
 */
export function previewCronSchedule(
  expression: string,
  timezone = "UTC",
  count = 3,
  fromDate: Date = new Date(),
):
  | {
      ok: true;
      summary: string;
      nextRuns: Date[];
      fields: CronFieldBreakdown[];
    }
  | {
      ok: false;
      error: string;
      fields: CronFieldBreakdown[];
    } {
  const fields = explainCronFields(expression);
  if (!isValidTimezone(timezone)) {
    return {
      ok: false,
      error: `Invalid IANA timezone: ${timezone}`,
      fields,
    };
  }

  // Cadence/syntax validation (includes the 28-year findability check) must
  // agree with what saving accepts; the preview below reuses its scan window.
  // Syntax/cadence only here: the preview's own scans below determine
  // findability, so validateSchedule must not repeat a 28-year scan.
  const validation = validateSchedule(
    "cron",
    { cronExpression: expression },
    timezone,
    { skipFindability: true },
  );
  if (!validation.ok) {
    return { ok: false, error: validation.error, fields };
  }

  const summary =
    describeCronExpression(expression, timezone) ??
    `Cron "${expression.trim()}" (${timezone})`;
  const nextRuns: Date[] = [];
  let cursor = fromDate;
  for (let i = 0; i < count; i++) {
    // Same 28-year (full leap cycle) window validateSchedule uses, so a valid
    // rare expression that validated is never dropped in the preview.
    const next = findNextCronRunAt(expression, timezone, cursor, 366 * 28 + 2);
    if (!next) {
      if (nextRuns.length === 0) {
        return {
          ok: false,
          error:
            "No upcoming run found for this cron expression (for example, a date that does not exist on the calendar).",
          fields,
        };
      }
      break;
    }
    nextRuns.push(next);
    cursor = next;
  }

  return {
    ok: true,
    summary,
    nextRuns,
    fields,
  };
}
