import type { BoxdProviderCostReport } from "@entry-agents/sandbox";

type OwnerReference = { machineId: string; userId: string };
type CostGroup = {
  count: number;
  deletedCount: number;
  costMicro: number;
  deletedCostMicro: number;
  vcpuHours: number;
  ramGibHours: number;
  diskGibHours: number;
};
const empty = (): CostGroup => ({
  count: 0,
  deletedCount: 0,
  costMicro: 0,
  deletedCostMicro: 0,
  vcpuHours: 0,
  ramGibHours: 0,
  diskGibHours: 0,
});

/** Only exact current persisted physical machine ID is evidence of Entry
 * attribution. Deleted/cleared handles may remain unclassified; never guess
 * from a name or a provider's owner label. Hosting wins even if mislinked. */
export function summarizeBoxdProviderCosts(
  report: BoxdProviderCostReport,
  references: OwnerReference[],
  hostingId?: string,
) {
  const owners = new Map<string, Set<string>>();
  for (const row of references) {
    const set = owners.get(row.machineId) ?? new Set<string>();
    set.add(row.userId);
    owners.set(row.machineId, set);
  }
  const groups = {
    workspace: empty(),
    hosting: empty(),
    unattributed: empty(),
  };
  let liveCount = 0;
  const liveCosts: {
    id: string;
    costMicro: number;
    complete: boolean;
    category: keyof typeof groups;
  }[] = [];
  for (const m of report.machines) {
    const category =
      hostingId && m.id === hostingId
        ? "hosting"
        : owners.get(m.id)?.size === 1
          ? "workspace"
          : "unattributed";
    const group = groups[category];
    group.count++;
    group.costMicro += m.costMicro;
    group.vcpuHours += m.vcpuHours;
    group.ramGibHours += m.ramGibHours;
    group.diskGibHours += m.diskGibHours;
    if (m.status === "deleted") {
      group.deletedCount++;
      group.deletedCostMicro += m.costMicro;
    } else {
      liveCount++;
      if (liveCosts.length < 200)
        liveCosts.push({
          id: m.id,
          costMicro: m.costMicro,
          complete: m.complete,
          category,
        });
    }
  }
  return {
    window: report.window,
    fetchedAt: report.fetchedAt,
    currency: report.currency,
    rates: report.rates,
    totalCostMicro: report.totalCostMicro,
    meteringComplete: report.meteringComplete,
    charges: report.charges,
    hostingConfigured: Boolean(hostingId),
    groups,
    liveCosts,
    liveCostsTruncated: liveCount > liveCosts.length,
  };
}
export type BoxdCostPresentation = ReturnType<
  typeof summarizeBoxdProviderCosts
>;
