import { describeCronExpression } from "./cron-describe";

export type ScheduleType = "interval" | "daily" | "weekly" | "cron";

export type ScheduleConfig = {
  intervalMinutes?: number;
  hour?: number;
  minute?: number;
  daysOfWeek?: number[];
  cronExpression?: string;
};

const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 60 * 24 * 30; // 30 days

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

const ZONED_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = ZONED_FORMATTER_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    if (ZONED_FORMATTER_CACHE.size > 64) {
      ZONED_FORMATTER_CACHE.clear();
    }
    ZONED_FORMATTER_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

function getZonedParts(
  date: Date,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
  second: number;
} {
  const fmt = getZonedFormatter(timeZone);
  const parts = fmt.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    weekday: weekdayMap[map.weekday ?? "Sun"] ?? 0,
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

/**
 * Returns the smallest minute offset (> fromOffset) at which the local date
 * in `tz` differs from the date at `fromOffset`. Exact for DST days because it
 * probes real zoned parts: an exponential search bounds the jump, then a
 * binary search lands on the first minute of the next local day.
 */
function findNextLocalDayStart(
  startMs: number,
  fromOffset: number,
  tz: string,
  maxMinutes: number,
): number {
  const dayKeyAt = (offset: number) => {
    const q = getZonedParts(new Date(startMs + offset * 60_000), tz);
    return `${q.year}-${q.month}-${q.day}`;
  };
  const currentKey = dayKeyAt(fromOffset);
  const limit = Math.min(maxMinutes, fromOffset + 26 * 60);
  let lo = fromOffset;
  let hi = fromOffset;
  let probe = 60;
  while (hi < limit && dayKeyAt(hi) === currentKey) {
    lo = hi;
    hi = Math.min(limit, fromOffset + probe);
    probe *= 2;
  }
  if (hi >= limit && dayKeyAt(hi) === currentKey) {
    return limit;
  }
  // Binary search the first offset whose date differs.
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKeyAt(mid) === currentKey) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
): Set<number> | null {
  const result = new Set<number>();
  const segments = field.split(",").map((s) => s.trim());
  for (const seg of segments) {
    if (!seg) return null;
    if (seg === "*") {
      for (let v = min; v <= max; v++) result.add(v);
      continue;
    }
    const stepMatch = seg.match(/^(\*|(\d+)(?:-(\d+))?)\/(\d+)$/);
    if (stepMatch) {
      const step = Number(stepMatch[4]);
      if (!Number.isInteger(step) || step <= 0) return null;
      const start = stepMatch[1] === "*" ? min : Number(stepMatch[2]);
      const end =
        stepMatch[1] === "*"
          ? max
          : stepMatch[3] !== undefined
            ? Number(stepMatch[3])
            : max;
      if (start < min || end > max || start > end) return null;
      for (let v = start; v <= end; v += step) result.add(v);
      continue;
    }
    const rangeMatch = seg.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < min || end > max || start > end) return null;
      for (let v = start; v <= end; v++) result.add(v);
      continue;
    }
    if (/^\d+$/.test(seg)) {
      const val = Number(seg);
      if (val < min || val > max) return null;
      result.add(val);
      continue;
    }
    return null;
  }
  return result.size > 0 ? result : null;
}

export function validateSchedule(
  scheduleType: ScheduleType,
  config: ScheduleConfig,
  timezone = "UTC",
  options?: { skipFindability?: boolean },
): { ok: true } | { ok: false; error: string } {
  if (!isValidTimezone(timezone)) {
    return { ok: false, error: `Invalid IANA timezone: ${timezone}` };
  }

  if (scheduleType === "interval") {
    const mins = config.intervalMinutes;
    if (
      typeof mins !== "number" ||
      !Number.isInteger(mins) ||
      mins < MIN_INTERVAL_MINUTES ||
      mins > MAX_INTERVAL_MINUTES
    ) {
      return {
        ok: false,
        error: `Interval must be between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES} minutes.`,
      };
    }
    return { ok: true };
  }

  if (scheduleType === "daily" || scheduleType === "weekly") {
    const hour = config.hour ?? 9;
    const minute = config.minute ?? 0;
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
      return { ok: false, error: "Hour must be an integer between 0 and 23." };
    }
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
      return {
        ok: false,
        error: "Minute must be an integer between 0 and 59.",
      };
    }
    if (scheduleType === "weekly") {
      const days = config.daysOfWeek ?? [];
      if (
        !Array.isArray(days) ||
        days.length === 0 ||
        days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)
      ) {
        return {
          ok: false,
          error: "Weekly schedule must select at least one day (0=Sun..6=Sat).",
        };
      }
    }
    return { ok: true };
  }

  if (scheduleType === "cron") {
    const expr = (config.cronExpression ?? "").trim();
    const parts = expr.split(/\s+/);
    if (parts.length !== 5) {
      return {
        ok: false,
        error:
          "Cron expression must have 5 fields: minute hour day-of-month month day-of-week.",
      };
    }
    const mins = parseCronField(parts[0]!, 0, 59);
    const hours = parseCronField(parts[1]!, 0, 23);
    const doms = parseCronField(parts[2]!, 1, 31);
    const months = parseCronField(parts[3]!, 1, 12);
    const dows = parseCronField(parts[4]!, 0, 7);
    if (!mins || !hours || !doms || !months || !dows) {
      return { ok: false, error: `Invalid cron expression: ${expr}` };
    }
    // An explicit sub-15-minute step is always rejected, even on restricted
    // weekdays, because it violates the minimum cadence by definition.
    const minuteStepMatch = parts[0]!.match(/^\*\/(\d+)$/);
    if (minuteStepMatch && Number(minuteStepMatch[1]) < MIN_INTERVAL_MINUTES) {
      return {
        ok: false,
        error: `Minimum automation cadence is every ${MIN_INTERVAL_MINUTES} minutes.`,
      };
    }
    // Enforce >= 15 minute minimum cadence to prevent runaway loops. Any
    // multi-minute set that runs every hour of every day is checked -- not
    // just sets larger than 4 -- and the wraparound gap (last -> first + 60)
    // is included, so "0,10,20 * * * *" cannot bypass the guard.
    if (
      mins.size > 1 &&
      hours.size === 24 &&
      doms.size === 31 &&
      months.size === 12
    ) {
      const sorted = Array.from(mins).sort((a, b) => a - b);
      const gaps: number[] = [];
      for (let i = 1; i < sorted.length; i++) {
        gaps.push(sorted[i]! - sorted[i - 1]!);
      }
      gaps.push(sorted[0]! + 60 - sorted[sorted.length - 1]!);
      if (gaps.some((gap) => gap < MIN_INTERVAL_MINUTES)) {
        return {
          ok: false,
          error: `Minimum automation cadence is every ${MIN_INTERVAL_MINUTES} minutes.`,
        };
      }
    }
    // 28-year window: a full Gregorian leap cycle, so leap-day + weekday
    // combinations whose next match is decades out (e.g. Feb 29 on a Monday,
    // next in 2044) are never rejected as "no upcoming run". The day-skip
    // scan makes this cheap; genuinely impossible dates (Feb 31) still fail.
    if (
      !options?.skipFindability &&
      !findNextCronRunAt(expr, timezone, new Date(), 366 * 28 + 2)
    ) {
      return {
        ok: false,
        error:
          "No upcoming run found for this cron expression (for example, a date that does not exist on the calendar).",
      };
    }
    return { ok: true };
  }

  return { ok: false, error: "Unsupported schedule type." };
}

/**
 * Finds the next matching timestamp for a 5-field cron expression within the
 * scan window (defaults to ~4 years so leap-day schedules like Feb 29 resolve),
 * or returns null when the expression cannot match (e.g. Feb 31).
 */
export function findNextCronRunAt(
  cronExpression: string,
  timezone = "UTC",
  fromDate: Date = new Date(),
  maxDays = 366 * 4 + 2,
): Date | null {
  const tz = isValidTimezone(timezone) ? timezone : "UTC";
  const expr = cronExpression.trim();
  const parts = expr.split(/\s+/);
  if (parts.length !== 5) {
    return null;
  }
  const mins = parseCronField(parts[0] ?? "", 0, 59);
  const hours = parseCronField(parts[1] ?? "", 0, 23);
  const doms = parseCronField(parts[2] ?? "", 1, 31);
  const months = parseCronField(parts[3] ?? "", 1, 12);
  const rawDows = parseCronField(parts[4] ?? "", 0, 7);
  if (!mins || !hours || !doms || !months || !rawDows) {
    return null;
  }
  const dows = new Set(Array.from(rawDows).map((d) => (d === 7 ? 0 : d)));

  // Cheap impossibility pre-check: if no day-of-month the expression allows
  // can ever exist in an allowed month (e.g. Feb 31), give up immediately
  // instead of scanning the whole window.
  const maxDayByMonth: Record<number, number> = {
    1: 31,
    2: 29,
    3: 31,
    4: 30,
    5: 31,
    6: 30,
    7: 31,
    8: 31,
    9: 30,
    10: 31,
    11: 30,
    12: 31,
  };
  const anyPossibleDay = [...months].some((month) =>
    [...doms].some((day) => day <= (maxDayByMonth[month] ?? 31)),
  );
  if (!anyPossibleDay) {
    return null;
  }

  // Start at the next whole minute WITHOUT adding an extra minute: when
  // fromDate has non-zero seconds (e.g. 10:14:30), the 10:15 run must still be
  // a candidate. Adding 60s before rounding up would jump to 10:16 and skip it.
  const startMs = Math.floor(fromDate.getTime() / 60_000) * 60_000 + 60_000;
  const maxMinutes = maxDays * 24 * 60;
  // Caches the local date of the day whose start we last located, so the
  // midnight search runs once per day instead of once per candidate.
  let locatedDayKey = "";
  let nextDayStartOffset = 0;
  for (let offsetMin = 0; offsetMin < maxMinutes; offsetMin++) {
    const candidate = new Date(startMs + offsetMin * 60_000);
    const p = getZonedParts(candidate, tz);
    if (!months.has(p.month) || !doms.has(p.day) || !dows.has(p.weekday)) {
      // Jump to the EXACT start of the next local day: elapsed-millisecond
      // arithmetic assumes a fixed 24h day (DST days are 23h/25h), and a
      // safety margin can overshoot a matching 00:xx run.
      const dayKey = `${p.year}-${p.month}-${p.day}`;
      if (dayKey !== locatedDayKey) {
        locatedDayKey = dayKey;
        nextDayStartOffset = findNextLocalDayStart(
          startMs,
          offsetMin,
          tz,
          maxMinutes,
        );
      }
      offsetMin = Math.max(offsetMin, nextDayStartOffset - 1);
      continue;
    }
    if (!hours.has(p.hour)) {
      offsetMin += 59 - p.minute;
      continue;
    }
    if (!mins.has(p.minute)) {
      continue;
    }
    return candidate;
  }

  return null;
}

/** Compare only the fields that determine the schedule, not JSON key order or
 * the form's explicit representation of existing defaults. */
export function sameAutomationSchedule(
  left: {
    scheduleType: ScheduleType;
    scheduleConfig: ScheduleConfig;
    timezone: string;
  },
  right: {
    scheduleType: ScheduleType;
    scheduleConfig: ScheduleConfig;
    timezone: string;
  },
): boolean {
  if (
    left.scheduleType !== right.scheduleType ||
    left.timezone !== right.timezone
  )
    return false;
  const a = left.scheduleConfig;
  const b = right.scheduleConfig;
  switch (left.scheduleType) {
    case "interval":
      return (a.intervalMinutes ?? 60) === (b.intervalMinutes ?? 60);
    case "daily":
      return (
        (a.hour ?? 9) === (b.hour ?? 9) && (a.minute ?? 0) === (b.minute ?? 0)
      );
    case "weekly": {
      const days = (config: ScheduleConfig) =>
        [...new Set(config.daysOfWeek?.length ? config.daysOfWeek : [1])]
          .sort((x, y) => x - y)
          .join(",");
      return (
        (a.hour ?? 9) === (b.hour ?? 9) &&
        (a.minute ?? 0) === (b.minute ?? 0) &&
        days(a) === days(b)
      );
    }
    case "cron": {
      const expression = (config: ScheduleConfig) =>
        (config.cronExpression ?? "0 9 * * *").trim().replace(/\s+/g, " ");
      return expression(a) === expression(b);
    }
  }
}

export function computeNextRunAt(
  scheduleType: ScheduleType,
  config: ScheduleConfig,
  timezone = "UTC",
  fromDate: Date = new Date(),
): Date {
  const tz = isValidTimezone(timezone) ? timezone : "UTC";

  if (scheduleType === "interval") {
    const mins = Math.max(
      MIN_INTERVAL_MINUTES,
      Math.min(MAX_INTERVAL_MINUTES, Math.floor(config.intervalMinutes ?? 60)),
    );
    return new Date(fromDate.getTime() + mins * 60_000);
  }

  if (scheduleType === "daily" || scheduleType === "weekly") {
    const targetHour = config.hour ?? 9;
    const targetMinute = config.minute ?? 0;
    const allowedDays =
      scheduleType === "weekly"
        ? new Set(config.daysOfWeek?.length ? config.daysOfWeek : [1])
        : null;

    // Scan minute-aligned candidates up to 8 days ahead (fast: jump by hour/day)
    const startMs = Math.ceil((fromDate.getTime() + 60_000) / 60_000) * 60_000;
    for (let offsetMin = 0; offsetMin < 8 * 24 * 60; offsetMin++) {
      const candidate = new Date(startMs + offsetMin * 60_000);
      const p = getZonedParts(candidate, tz);
      if (p.minute !== targetMinute) {
        const diff = (targetMinute - p.minute + 60) % 60;
        if (diff > 1) offsetMin += diff - 1;
        continue;
      }
      if (p.hour !== targetHour) {
        continue;
      }
      if (allowedDays && !allowedDays.has(p.weekday)) {
        continue;
      }
      return candidate;
    }
    return new Date(fromDate.getTime() + 24 * 60 * 60_000);
  }

  const found = findNextCronRunAt(
    config.cronExpression ?? "0 9 * * *",
    tz,
    fromDate,
  );
  return found ?? new Date(fromDate.getTime() + 24 * 60 * 60_000);
}

export function describeSchedule(
  scheduleType: ScheduleType,
  config: ScheduleConfig,
  timezone = "UTC",
): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  if (scheduleType === "interval") {
    const m = config.intervalMinutes ?? 60;
    if (m % 60 === 0) {
      const h = m / 60;
      return h === 1 ? "Every hour" : `Every ${h} hours`;
    }
    return `Every ${m} minutes`;
  }
  if (scheduleType === "daily") {
    return `Daily at ${pad(config.hour ?? 9)}:${pad(config.minute ?? 0)} (${timezone})`;
  }
  if (scheduleType === "weekly") {
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const days = (config.daysOfWeek ?? [1])
      .slice()
      .sort((a, b) => a - b)
      .map((d) => names[d] ?? String(d))
      .join(", ");
    return `Weekly (${days}) at ${pad(config.hour ?? 9)}:${pad(config.minute ?? 0)} (${timezone})`;
  }
  const expr = config.cronExpression ?? "0 9 * * *";
  return (
    describeCronExpression(expr, timezone) ?? `Cron "${expr}" (${timezone})`
  );
}
