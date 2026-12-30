import { expect, test } from "bun:test";
import {
  sameAutomationSchedule,
  type ScheduleType,
  type ScheduleConfig,
} from "./schedule";

const schedule = (
  scheduleType: ScheduleType,
  scheduleConfig: ScheduleConfig,
  timezone = "UTC",
) => ({ scheduleType, scheduleConfig, timezone });

test("schedule equivalence accepts normalized existing defaults, irrelevant fields and day order", () => {
  expect(
    sameAutomationSchedule(
      schedule("interval", {}),
      schedule("interval", { intervalMinutes: 60, hour: 3 }),
    ),
  ).toBe(true);
  expect(
    sameAutomationSchedule(
      schedule("daily", {}),
      schedule("daily", { minute: 0, hour: 9 }),
    ),
  ).toBe(true);
  expect(
    sameAutomationSchedule(
      schedule("weekly", { daysOfWeek: [3, 1, 3] }),
      schedule("weekly", { hour: 9, minute: 0, daysOfWeek: [1, 3] }),
    ),
  ).toBe(true);
  expect(
    sameAutomationSchedule(
      schedule("cron", { cronExpression: "0  9  * * *" }),
      schedule("cron", { cronExpression: "0 9 * * *" }),
    ),
  ).toBe(true);
});
test("schedule equivalence distinguishes actual due-time semantics", () => {
  expect(
    sameAutomationSchedule(
      schedule("daily", { hour: 8 }),
      schedule("daily", { hour: 9 }),
    ),
  ).toBe(false);
  expect(
    sameAutomationSchedule(
      schedule("weekly", { daysOfWeek: [1, 3] }),
      schedule("weekly", { daysOfWeek: [1, 4] }),
    ),
  ).toBe(false);
  expect(
    sameAutomationSchedule(
      schedule("cron", { cronExpression: "0 9 * * *" }),
      schedule("cron", { cronExpression: "0 10 * * *" }),
    ),
  ).toBe(false);
  expect(
    sameAutomationSchedule(
      schedule("interval", { intervalMinutes: 30 }),
      schedule("interval", { intervalMinutes: 60 }),
    ),
  ).toBe(false);
  expect(
    sameAutomationSchedule(
      schedule("daily", {}),
      schedule("daily", {}, "Africa/Lagos"),
    ),
  ).toBe(false);
  expect(
    sameAutomationSchedule(schedule("daily", {}), schedule("weekly", {})),
  ).toBe(false);
});
