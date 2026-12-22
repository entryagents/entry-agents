/**
 * Hydration-safe deterministic timestamp formatters.
 *
 * Next.js Server Components and SSR run in UTC on Vercel, whereas user browsers
 * run in local timezones (e.g. Africa/Lagos, America/Los_Angeles, Asia/Tokyo)
 * and locales. Calling `.toLocaleString()` or `.toLocaleTimeString()` without an
 * explicit `timeZone` + locale produces different text on server vs client,
 * triggering React Hydration Error #418 (`args[]=text`).
 */

const TIMESTAMP_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
});

const FULL_TIMESTAMP_FORMATTER = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
});

const CLOCK_FORMATTER = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  // h23 (not hour12:false): with en-US, hour12:false selects the h24 cycle,
  // which renders 00:05 as "24:05".
  hourCycle: "h23",
  timeZone: "UTC",
});

function toValidDate(value: Date | number | string): Date | null {
  let source: Date | number | string = value;
  if (typeof value === "string") {
    // A timezone-less DB timestamp is parsed as LOCAL time by browsers and
    // UTC on the server -- the exact mismatch this module exists to prevent.
    const s = value.trim();
    const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
    const hasTimezone =
      !isDateOnly &&
      (s.endsWith("Z") || /[+-]\d{2}:\d{2}$/.test(s) || /[+-]\d{2}$/.test(s));
    // Date-only strings are already parsed as UTC by `new Date`; naive
    // date-times get an explicit Z so browsers never treat them as local.
    source = hasTimezone
      ? s.replace(/([+-]\d{2})$/, "$1:00")
      : isDateOnly
        ? s
        : `${s.replace(" ", "T")}Z`;
  }
  const date = source instanceof Date ? source : new Date(source);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Deterministic UTC "Dec 17, 11:22 AM UTC" timestamp safe for SSR hydration. */
export function formatDeterministicTimestamp(
  value: Date | number | string,
  options?: { includeYear?: boolean; suffixUtc?: boolean },
): string {
  const date = toValidDate(value);
  if (!date) return "";
  const formatted = options?.includeYear
    ? FULL_TIMESTAMP_FORMATTER.format(date)
    : TIMESTAMP_FORMATTER.format(date);
  return options?.suffixUtc === false ? formatted : `${formatted} UTC`;
}

/** Deterministic UTC "HH:MM" clock label safe for SSR hydration. */
export function formatDeterministicClock(
  value: Date | number | string,
): string {
  const date = toValidDate(value);
  if (!date) return "";
  return `${CLOCK_FORMATTER.format(date)} UTC`;
}
