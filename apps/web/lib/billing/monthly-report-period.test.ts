import { expect, test } from "bun:test";
import { currentReportingMonth } from "./monthly-report-period";

test("UTC calendar month is independent of pass anchor and crosses year boundary", () => {
  const { start, end } = currentReportingMonth(
    new Date("2026-12-27T22:47:00Z"),
  );
  expect(start.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  expect(end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
});
test("leap-year February and local offset near rollover", () => {
  const { start, end } = currentReportingMonth(
    new Date("2028-03-01T00:30:00+01:00"),
  );
  expect(start.toISOString()).toBe("2028-02-01T00:00:00.000Z");
  expect(end.toISOString()).toBe("2028-03-01T00:00:00.000Z");
});
