import { expect, test } from "bun:test";
import { presentGatewayEstimate } from "@/components/gateway-dashboard-types";
import {
  databaseGatewayCostCoverage,
  parseGatewayCostCoverage,
} from "./cost-coverage";

const complete = { completeEstimate: 10, partialLowerBound: 0, unknown: 0 };
const mixed = { completeEstimate: 5, partialLowerBound: 2, unknown: 3 };
const unknown = { completeEstimate: 0, partialLowerBound: 0, unknown: 10 };

test("legacy and malformed usage coverage cannot manufacture a numeric zero", () => {
  for (const coverage of [
    undefined,
    null,
    { completeEstimate: 10, partialLowerBound: 1, unknown: 0 },
    { completeEstimate: "10", partialLowerBound: 0, unknown: 0 },
    { completeEstimate: NaN, partialLowerBound: 0, unknown: 10 },
  ])
    expect(parseGatewayCostCoverage(10, coverage)).toBeUndefined();
  expect(databaseGatewayCostCoverage("10", "5", "2")).toEqual(mixed);
  expect(
    databaseGatewayCostCoverage("10", undefined, undefined),
  ).toBeUndefined();
  expect(databaseGatewayCostCoverage("10", "5", undefined)).toBeUndefined();
  expect(databaseGatewayCostCoverage("10", "5", "6")).toBeUndefined();
  expect(databaseGatewayCostCoverage("10", null, "0")).toBeUndefined();
});

test("complete or empty zero stays visible; positive legacy estimates remain labeled", () => {
  expect(
    presentGatewayEstimate({
      requests: 10,
      estimatedSpend: 0,
      costCoverage: complete,
    }),
  ).toMatchObject({
    value: "$0.00",
    amount: 0,
    status: "complete",
    label: "All attempts priced",
  });
  expect(
    presentGatewayEstimate({ requests: 0, estimatedSpend: 0 }),
  ).toMatchObject({ value: "$0.00", status: "empty" });
  expect(
    presentGatewayEstimate({ requests: 10, estimatedSpend: 1.25 }),
  ).toMatchObject({
    value: "$1.25",
    status: "unknown",
    label: "Coverage unavailable",
  });
  expect(
    presentGatewayEstimate({
      requests: 10,
      estimatedSpend: 1.25,
      costCoverage: mixed,
    }),
  ).toMatchObject({
    value: "$1.25",
    status: "partial",
    label: "Incomplete coverage",
  });
  expect(
    presentGatewayEstimate({
      requests: 10,
      estimatedSpend: 0.000001,
      costCoverage: mixed,
    }).value,
  ).toBe("<$0.0001");
});

test("unresolved zero, bad spend and invalid counter rows have no chart or CSV amount", () => {
  for (const coverage of [undefined, mixed, unknown])
    expect(
      presentGatewayEstimate({
        requests: 10,
        estimatedSpend: 0,
        costCoverage: coverage,
      }),
    ).toMatchObject({ value: "—", amount: null });
  for (const estimatedSpend of [null, NaN, Infinity, -1])
    expect(
      presentGatewayEstimate({
        requests: 10,
        estimatedSpend,
        costCoverage: complete,
      }),
    ).toMatchObject({ value: "—", amount: null, status: "unavailable" });
  expect(
    presentGatewayEstimate({
      requests: 10,
      estimatedSpend: 0,
      costCoverage: unknown,
    }).label,
  ).toBe("Coverage unknown");
  expect(
    presentGatewayEstimate({
      requests: 10,
      estimatedSpend: 0,
      costCoverage: mixed,
    }).detail,
  ).toContain("not a provider invoice");
});
