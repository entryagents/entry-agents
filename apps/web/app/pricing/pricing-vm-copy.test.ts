import { describe, expect, it } from "bun:test";
import { ACTIVE_PLAN_IDS, PLAN_CATALOG } from "@/lib/billing/plans";
import { formatPlanVmBullet, formatPlanVmMatrixCell } from "./pricing-vm-copy";

describe("pricing VM copy", () => {
  const expected = {
    free: ["1 shared VM (1 vCPU · 4 GB · 100 GB)", "1 shared VM"],
    sprint_weekly: ["1 shared VM (1 vCPU · 4 GB · 100 GB)", "1 shared VM"],
    sprint_monthly: ["1 shared VM (1 vCPU · 4 GB · 100 GB)", "1 shared VM"],
    builder_weekly: ["3 concurrent VMs (1 vCPU · 4 GB · 100 GB)", "3"],
    builder_monthly: ["3 concurrent VMs (1 vCPU · 4 GB · 100 GB)", "3"],
    scale_weekly: [
      "6 concurrent VMs (8 vCPUs) · 1 / 2 / 4 vCPU up to 16 GB",
      "6 VMs (8 active vCPUs)",
    ],
    scale_monthly: [
      "6 concurrent VMs (8 vCPUs) · 1 / 2 / 4 vCPU up to 16 GB",
      "6 VMs (8 active vCPUs)",
    ],
  } satisfies Partial<
    Record<(typeof ACTIVE_PLAN_IDS)[number], [string, string]>
  >;

  it("covers every active plan", () => {
    expect(ACTIVE_PLAN_IDS.map(String).sort()).toEqual(
      Object.keys(expected).sort(),
    );
  });

  for (const [planId, [bullet, matrix]] of Object.entries(expected)) {
    it(`renders the catalog VM allowance for ${planId}`, () => {
      const plan = PLAN_CATALOG[planId as keyof typeof PLAN_CATALOG];
      expect(formatPlanVmBullet(plan)).toBe(bullet);
      expect(formatPlanVmMatrixCell(plan)).toBe(matrix);
    });
  }
});
