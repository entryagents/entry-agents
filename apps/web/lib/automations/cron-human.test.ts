import { describe, expect, test } from "bun:test";
import {
  CRON_PRESETS,
  describeCronExpression,
  explainCronFields,
  previewCronSchedule,
} from "./cron-human";
import { describeSchedule, validateSchedule } from "./schedule";

describe("cron-human (plain-English automation schedule helper)", () => {
  test("all built-in presets pass schedule validation and translate to plain English", () => {
    for (const preset of CRON_PRESETS) {
      expect(
        validateSchedule("cron", { cronExpression: preset.expression }, "UTC")
          .ok,
      ).toBe(true);
      const summary = describeCronExpression(preset.expression, "UTC");
      expect(summary).toBe(`${preset.label} (UTC)`);
    }
  });

  test("translates common, multi-day, monthly, and specific-date cron expressions clearly", () => {
    expect(describeCronExpression("0 9 * * 1-5")).toBe(
      "Every weekday at 9:00 AM",
    );
    expect(describeCronExpression("0 9 * * 0,6")).toBe(
      "Every weekend at 9:00 AM",
    );
    expect(describeCronExpression("30 14 * * 1,3,5")).toBe(
      "Every Mon, Wed, Fri at 2:30 PM",
    );
    expect(describeCronExpression("0 9,17 * * *")).toBe(
      "Every day at 9:00 AM and 5:00 PM",
    );
    expect(describeCronExpression("*/15 * * * 1-5")).toBe(
      "Every 15 minutes on weekdays (mon–fri)",
    );
    expect(describeCronExpression("0 */4 * * *")).toBe("Every 4 hours");
    expect(describeCronExpression("15 * * * *")).toBe("Every hour at :15");
    expect(describeCronExpression("0 9 1 * *")).toBe(
      "On the 1st of every month at 9:00 AM",
    );
    expect(describeCronExpression("0 10 15 1 *")).toBe(
      "On Jan 15th at 10:00 AM",
    );
    expect(describeCronExpression("0 0 * * *")).toBe("Every day at 12:00 AM");
    expect(describeCronExpression("0 12 * * *")).toBe("Every day at 12:00 PM");
  });

  test("describeSchedule renders plain English instead of raw Cron syntax for cron schedules", () => {
    expect(
      describeSchedule("cron", { cronExpression: "0 9 * * 1-5" }, "UTC"),
    ).toBe("Every weekday at 9:00 AM (UTC)");
    expect(
      describeSchedule(
        "cron",
        { cronExpression: "0 */6 * * *" },
        "America/New_York",
      ),
    ).toBe("Every 6 hours (America/New_York)");
  });

  test("explainCronFields annotates all 5 fields and flags invalid tokens", () => {
    const valid = explainCronFields("0 9 * * 1-5");
    expect(valid).toHaveLength(5);
    expect(valid.every((f) => f.valid)).toBe(true);
    expect(valid[0]?.meaning).toBe("On the hour (:00)");
    expect(valid[1]?.meaning).toBe("9 AM");
    expect(valid[4]?.meaning).toBe("Weekdays (Mon–Fri)");

    const invalid = explainCronFields("99 9 * *");
    expect(invalid[0]?.valid).toBe(false);
    expect(invalid[4]?.valid).toBe(false);
    expect(invalid[4]?.meaning).toBe("Missing");
  });

  test("previewCronSchedule computes next 3 strictly increasing runs and rejects <15m cadences", () => {
    const base = new Date("2026-06-05T10:00:00.000Z"); // Friday 10:00 UTC
    const ok = previewCronSchedule("0 9 * * 1-5", "UTC", 3, base);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.summary).toBe("Every weekday at 9:00 AM (UTC)");
      expect(ok.nextRuns.map((d) => d.toISOString())).toEqual([
        "2026-06-08T09:00:00.000Z", // Mon
        "2026-06-09T09:00:00.000Z", // Tue
        "2026-06-10T09:00:00.000Z", // Wed
      ]);
    }

    const tooFast = previewCronSchedule("*/5 * * * *", "UTC", 3, base);
    expect(tooFast.ok).toBe(false);
    if (!tooFast.ok) {
      expect(tooFast.error).toContain("15 minutes");
    }
  });

  test("handles malformed expressions safely without throwing", () => {
    expect(describeCronExpression("")).toBeNull();
    expect(describeCronExpression("not a cron")).toBeNull();
    expect(describeCronExpression("0 9 * * 9")).toBeNull();
  });
  test("expands single-value-with-step fields (e.g. 5/15) consistently with parseCronField", () => {
    const desc = describeCronExpression("5/15 * * * *");
    expect(desc).toContain(":05, :20, :35, :50");
    const fields = explainCronFields("5/15 * * * *");
    expect(fields[0]?.valid).toBe(true);
    expect(fields[0]?.meaning).toBe(":05, :20, :35, :50");
  });

  test("explicitly communicates AND semantics when both day-of-month and weekday are restricted", () => {
    const desc = describeCronExpression("0 9 1 * 1");
    expect(desc).toContain("AND");
    expect(desc).toContain("Monday");
    expect(desc).toContain("1st");
  });

  test("rejects impossible calendar dates like Feb 31 instead of fabricating next runs", () => {
    const res = previewCronSchedule(
      "0 9 31 2 *",
      "UTC",
      3,
      new Date("2026-01-01T00:00:00Z"),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("No upcoming run");
    }
  });

  test("finds real leap-day runs (Feb 29) instead of fabricating tomorrow", () => {
    const res = previewCronSchedule(
      "0 9 29 2 *",
      "UTC",
      1,
      new Date("2026-01-01T00:00:00Z"),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.nextRuns[0]?.toISOString()).toBe("2028-02-29T09:00:00.000Z");
    }
  });

  test("does not skip the immediate next minute when fromDate has non-zero seconds", () => {
    const res = previewCronSchedule(
      "*/15 * * * *",
      "UTC",
      1,
      new Date("2026-06-05T10:14:30.000Z"),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.nextRuns[0]?.toISOString()).toBe("2026-06-05T10:15:00.000Z");
    }
  });

  test("finds the next day's 00:00 after a DST spring-forward day", () => {
    // Sunday 00:30 NY on the 23-hour spring-forward day: Monday 00:00
    // (04:00Z, EDT) must be found, not skipped past by day arithmetic.
    const res = previewCronSchedule(
      "0 0 * * 1",
      "America/New_York",
      1,
      new Date("2026-03-08T05:30:00Z"),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.nextRuns[0]?.toISOString()).toBe("2026-03-09T04:00:00.000Z");
    }
  });

  test("rejects sub-15-minute cadences even with a short minute list", () => {
    const res = previewCronSchedule("0,10,20 * * * *", "UTC", 1);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("15 minutes");
    }
  });

  test("preview surfaces an invalid timezone instead of coercing to UTC", () => {
    const res = previewCronSchedule("0 9 * * *", "Not/AZone", 1);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("Invalid IANA timezone");
    }
  });

  test("stays correct across a DST spring-forward day", () => {
    // 2026-03-08 is a spring-forward day in America/New_York (23h day).
    // Midnight Sunday must still be found, not skipped by day arithmetic.
    const res = previewCronSchedule(
      "0 0 * * 0",
      "America/New_York",
      1,
      new Date("2026-03-07T12:00:00Z"),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      // 00:00 local on the spring-forward day is still EST (the jump happens
      // at 02:00), so it is 05:00Z -- and it must not be skipped.
      expect(res.nextRuns[0]?.toISOString()).toBe("2026-03-08T05:00:00.000Z");
    }
  });

  test("accepts rare-but-valid leap-day-on-Monday schedules", () => {
    const res = previewCronSchedule(
      "0 9 29 2 1",
      "UTC",
      1,
      new Date("2026-01-01T00:00:00Z"),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      // Feb 29 falling on a Monday -- the next one is in 2044.
      expect(res.nextRuns[0]?.getUTCFullYear()).toBe(2044);
    }
  });

  test("describes day-of-month and month steps grammatically", () => {
    const dom = describeCronExpression("0 9 */2 * *");
    // The day field resets monthly, so the wording lists the real days
    // rather than claiming a continuous two-day cadence.
    expect(dom).toContain("days 1, 3, 5");
    expect(dom).not.toContain("On the Every");
    const month = describeCronExpression("0 9 1 */2 *");
    expect(month).toContain("Every 2 months on the 1st");
    expect(month).not.toContain("On Every");
  });

  test("returns ok: false for invalid timezones instead of silently coercing to UTC", () => {
    const res = previewCronSchedule(
      "0 9 * * *",
      "Mars/Olympus_Mons",
      3,
      new Date("2026-01-01T00:00:00Z"),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("Invalid IANA timezone");
    }
  });
});
