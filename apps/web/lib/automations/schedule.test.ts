import { describe, expect, test } from "bun:test";
import {
  computeNextRunAt,
  describeSchedule,
  validateSchedule,
} from "./schedule";

describe("automation schedule engine", () => {
  test("validates minimum 15 minute interval", () => {
    expect(validateSchedule("interval", { intervalMinutes: 5 }, "UTC").ok).toBe(
      false,
    );
    expect(
      validateSchedule("interval", { intervalMinutes: 15 }, "UTC").ok,
    ).toBe(true);
  });

  test("rejects invalid timezone", () => {
    expect(
      validateSchedule("daily", { hour: 9, minute: 0 }, "Mars/Olympus").ok,
    ).toBe(false);
  });

  test("computes interval next run", () => {
    const base = new Date("2026-06-01T10:00:00Z");
    const next = computeNextRunAt(
      "interval",
      { intervalMinutes: 30 },
      "UTC",
      base,
    );
    expect(next.toISOString()).toBe("2026-06-01T10:30:00.000Z");
  });

  test("computes daily next run in UTC", () => {
    const base = new Date("2026-06-01T08:15:00Z");
    const next = computeNextRunAt(
      "daily",
      { hour: 9, minute: 30 },
      "UTC",
      base,
    );
    expect(next.toISOString()).toBe("2026-06-01T09:30:00.000Z");
  });

  test("computes daily next run wraps to next day when time passed", () => {
    const base = new Date("2026-06-01T10:00:00Z");
    const next = computeNextRunAt("daily", { hour: 9, minute: 0 }, "UTC", base);
    expect(next.toISOString()).toBe("2026-06-02T09:00:00.000Z");
  });

  test("computes weekly schedule for Monday and Friday", () => {
    // 2026-06-02 is Tuesday
    const base = new Date("2026-06-02T12:00:00Z");
    const next = computeNextRunAt(
      "weekly",
      { hour: 8, minute: 0, daysOfWeek: [1, 5] },
      "UTC",
      base,
    );
    expect(next.toISOString()).toBe("2026-06-05T08:00:00.000Z");
  });

  test("validates and computes cron expression", () => {
    expect(
      validateSchedule("cron", { cronExpression: "*/5 * * * *" }, "UTC").ok,
    ).toBe(false);
    expect(
      validateSchedule("cron", { cronExpression: "0 14 * * 1-5" }, "UTC").ok,
    ).toBe(true);
    const base = new Date("2026-06-06T10:00:00Z"); // Saturday
    const next = computeNextRunAt(
      "cron",
      { cronExpression: "0 14 * * 1-5" },
      "UTC",
      base,
    );
    expect(next.toISOString()).toBe("2026-06-08T14:00:00.000Z"); // Monday
    expect(describeSchedule("interval", { intervalMinutes: 120 })).toBe(
      "Every 2 hours",
    );
  });
});
