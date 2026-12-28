import { expect, test } from "bun:test";
import type { BoxdProviderCostReport } from "@entry-agents/sandbox";
import { summarizeBoxdProviderCosts } from "./boxd-cost-presentation";
test("22,060 historical rows aggregate without exposing deleted IDs or double counting hosting/shared references", () => {
  const machines = Array.from({ length: 22_060 }, (_, i) => ({
    id: `id-${i}`,
    status: i < 205 ? "running" : "deleted",
    costMicro: 100,
    complete: true,
    vcpuHours: 0.5,
    ramGibHours: 2,
    diskGibHours: 3,
  }));
  const report: BoxdProviderCostReport = {
    window: { start: "2026-12-01T00:00:00Z", end: "2026-12-28T17:00:00Z" },
    fetchedAt: "2026-12-28T17:00:01Z",
    currency: "usd",
    rates: {
      vcpuHourMicro: 47000,
      ramGibHourMicro: 14000,
      diskGibHourMicro: 96,
    },
    totalCostMicro: 2_206_000,
    meteringComplete: false,
    machines,
    charges: { status: "complete", amountMicro: 2_100_000 },
  };
  const result = summarizeBoxdProviderCosts(
    report,
    [
      { machineId: "id-0", userId: "fake-owner" },
      { machineId: "id-1", userId: "u" },
      { machineId: "id-1", userId: "u" },
      { machineId: "id-2", userId: "u" },
      { machineId: "id-2", userId: "v" },
      { machineId: "id-500", userId: "u" },
    ],
    "id-0",
  );
  expect(result.groups.hosting).toMatchObject({ count: 1, costMicro: 100 });
  expect(result.groups.workspace).toMatchObject({
    count: 2,
    costMicro: 200,
    deletedCount: 1,
  });
  expect(result.groups.unattributed.count).toBe(22057);
  expect(
    Object.values(result.groups).reduce((sum, g) => sum + g.costMicro, 0),
  ).toBe(report.totalCostMicro);
  expect(result.liveCosts).toHaveLength(200);
  expect(result.liveCostsTruncated).toBe(true);
  expect(JSON.stringify(result)).not.toContain("id-500");
  expect(JSON.stringify(result)).not.toContain("fake-owner");
});
