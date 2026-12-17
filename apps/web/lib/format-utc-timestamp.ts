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
  hour12: false,
  timeZone: "UTC",
});

function toValidDate(value: Date | number | string): Date | null {
  const date = value instanceof Date ? value : new Date(value);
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
