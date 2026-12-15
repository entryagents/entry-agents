import { tool } from "ai";
import { z } from "zod";

export const datetimeCalcInputSchema = z.object({
  action: z.enum(["now", "convert_tz", "add", "diff", "business_days"]),
  isoDate: z.string().optional(),
  isoDateB: z.string().optional(),
  timezone: z.string().default("UTC"),
  amount: z.number().optional(),
  unit: z.enum(["minutes", "hours", "days", "weeks"]).optional(),
});

export type DatetimeCalcInput = z.infer<typeof datetimeCalcInputSchema>;

function formatInTz(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    dateStyle: "full",
    timeStyle: "long",
  }).format(date);
}

export const datetimeCalcTool = tool({
  description:
    "Sandbox-free date, time, timezone conversion, duration difference, and business-day calculator.",
  inputSchema: datetimeCalcInputSchema,
  execute: async ({ action, isoDate, isoDateB, timezone, amount, unit }) => {
    try {
      const base = isoDate ? new Date(isoDate) : new Date();
      if (Number.isNaN(base.getTime())) {
        return { error: `Invalid isoDate: ${isoDate}` };
      }

      if (action === "now" || action === "convert_tz") {
        return {
          isoUtc: base.toISOString(),
          timezone,
          formatted: formatInTz(base, timezone),
          unixSeconds: Math.floor(base.getTime() / 1000),
        };
      }

      if (action === "add") {
        const mult: Record<string, number> = {
          minutes: 60_000,
          hours: 3_600_000,
          days: 86_400_000,
          weeks: 7 * 86_400_000,
        };
        const deltaMs = (amount ?? 0) * (mult[unit ?? "days"] ?? 86_400_000);
        const result = new Date(base.getTime() + deltaMs);
        return {
          fromIso: base.toISOString(),
          resultIso: result.toISOString(),
          formatted: formatInTz(result, timezone),
        };
      }

      const end = isoDateB ? new Date(isoDateB) : new Date();
      if (Number.isNaN(end.getTime())) {
        return { error: `Invalid isoDateB: ${isoDateB}` };
      }

      if (action === "diff") {
        const diffMs = end.getTime() - base.getTime();
        return {
          diffMs,
          diffMinutes: Math.round((diffMs / 60_000) * 100) / 100,
          diffHours: Math.round((diffMs / 3_600_000) * 100) / 100,
          diffDays: Math.round((diffMs / 86_400_000) * 100) / 100,
        };
      }

      const startDay = new Date(Math.min(base.getTime(), end.getTime()));
      const endDay = new Date(Math.max(base.getTime(), end.getTime()));
      let count = 0;
      const cur = new Date(
        Date.UTC(
          startDay.getUTCFullYear(),
          startDay.getUTCMonth(),
          startDay.getUTCDate(),
        ),
      );
      const stop = new Date(
        Date.UTC(
          endDay.getUTCFullYear(),
          endDay.getUTCMonth(),
          endDay.getUTCDate(),
        ),
      );
      let guard = 0;
      while (cur <= stop && guard < 10_000) {
        const dow = cur.getUTCDay();
        if (dow !== 0 && dow !== 6) count++;
        cur.setUTCDate(cur.getUTCDate() + 1);
        guard++;
      }
      return {
        startIso: startDay.toISOString().slice(0, 10),
        endIso: endDay.toISOString().slice(0, 10),
        businessDays: count,
      };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
  toModelOutput: ({ output }) => ({
    type: "text" as const,
    value: JSON.stringify(output).slice(0, 2000),
  }),
});
