import { describe, expect, test } from "bun:test";
import { getPlanDefinition } from "./plans";
import {
  passResetReporting,
  rollingPlanResetTimestamp,
} from "./window-reset-reporting";

describe("pass usage-window display timestamps", () => {
  const anchor = new Date("2026-12-01T00:00:00Z");
  const now = Date.parse("2026-12-01T02:00:00Z");
  const txs = [
    { createdAt: Date.parse("2026-12-01T00:00:00Z"), amountCents: -10 },
    { createdAt: Date.parse("2026-12-01T01:00:00Z"), amountCents: -30 },
    { createdAt: now, amountCents: -40 },
  ];

  test("Sprint uses its 60c burst cap instead of the old $10 hardcoded cap", () => {
    expect(
      rollingPlanResetTimestamp(
        getPlanDefinition("sprint_weekly"),
        "fiveHour",
        txs,
        80,
      ),
    ).toBe("2026-12-01T06:00:00.000Z");
    expect(
      rollingPlanResetTimestamp(
        getPlanDefinition("builder_weekly"),
        "fiveHour",
        txs,
        80,
      ),
    ).toBe("2026-12-01T05:00:00.000Z");
  });

  test("weekly caps use active plan thresholds", () => {
    const debits = [
      { ...txs[0]!, amountCents: -30 },
      { ...txs[1]!, amountCents: -170 },
    ];
    expect(
      rollingPlanResetTimestamp(
        getPlanDefinition("sprint_monthly"),
        "weekly",
        debits,
        200,
      ),
    ).toBe("2026-12-08T01:00:00.000Z");
    expect(
      rollingPlanResetTimestamp(
        getPlanDefinition("builder_monthly"),
        "weekly",
        debits,
        200,
      ),
    ).toBe("2026-12-08T00:00:00.000Z");
  });

  test("weekly pass has no refill at or beyond expiry; monthly pass is a calendar month", () => {
    const resets = {
      resetsAt5h: "2026-12-01T05:00:00.000Z",
      resetsAt7d: "2026-12-08T00:00:00.000Z",
    };
    expect(
      passResetReporting(
        getPlanDefinition("builder_weekly"),
        anchor,
        resets,
        now,
      ),
    ).toEqual({
      ...resets,
      resetsAt7d: null,
      resetsAt30d: "2026-12-08T00:00:00.000Z",
    });
    expect(
      passResetReporting(
        getPlanDefinition("builder_monthly"),
        anchor,
        resets,
        now,
      ),
    ).toEqual({
      ...resets,
      resetsAt30d: "2027-01-01T00:00:00.000Z",
    });
    expect(
      passResetReporting(
        getPlanDefinition("sprint_monthly"),
        new Date("2027-01-31T12:00:00Z"),
        {},
        Date.parse("2027-02-01"),
      ).resetsAt30d,
    ).toBe("2027-02-28T12:00:00.000Z");
  });

  test("missing or expired anchors never invent a pass end", () => {
    expect(
      passResetReporting(getPlanDefinition("sprint_weekly"), null, {}, now)
        .resetsAt30d,
    ).toBeNull();
    expect(
      passResetReporting(
        getPlanDefinition("sprint_weekly"),
        anchor,
        {},
        Date.parse("2026-12-09"),
      ).resetsAt30d,
    ).toBeNull();
    expect(
      passResetReporting(getPlanDefinition("free"), anchor, {}, now),
    ).toEqual({
      resetsAt5h: null,
      resetsAt7d: null,
      resetsAt30d: null,
    });
  });
});
