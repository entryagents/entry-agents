import { describe, expect, test } from "bun:test";
import {
  estimateScheduledModelBudget,
  parseOptionalRunBudget,
} from "./budget-preview";

describe("automation model budget clarity", () => {
  test("estimates daily, interval and upper-bound weekly schedules", () => {
    expect(
      estimateScheduledModelBudget({
        type: "daily",
        schedule: {},
        centsPerRun: 10,
      }),
    ).toEqual({ runs: 30, cents: 300 });
    expect(
      estimateScheduledModelBudget({
        type: "interval",
        schedule: { intervalMinutes: 60 },
        centsPerRun: 10,
      }),
    ).toEqual({ runs: 720, cents: 7200 });
    expect(
      estimateScheduledModelBudget({
        type: "weekly",
        schedule: { daysOfWeek: [1, 3, 5] },
        centsPerRun: 10,
      }),
    ).toEqual({ runs: 15, cents: 150 });
  });
  test("refuses unknown cron totals, invalid cap or invalid interval", () => {
    expect(
      estimateScheduledModelBudget({
        type: "cron",
        schedule: {},
        centsPerRun: 10,
      }),
    ).toBeNull();
    expect(
      estimateScheduledModelBudget({
        type: "daily",
        schedule: {},
        centsPerRun: null,
      }),
    ).toBeNull();
    expect(
      estimateScheduledModelBudget({
        type: "interval",
        schedule: { intervalMinutes: 1 },
        centsPerRun: 10,
      }),
    ).toBeNull();
  });
  test("no cap is explicit; malformed decimal, negative and oversized values are invalid", () => {
    expect(parseOptionalRunBudget("")).toBeNull();
    expect(parseOptionalRunBudget("10")).toBe(10);
    for (const value of ["0", "-1", "1.5", "10abc", "5001"])
      expect(parseOptionalRunBudget(value)).toBeUndefined();
  });
});
