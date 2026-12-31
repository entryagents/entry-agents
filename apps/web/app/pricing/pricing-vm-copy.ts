import type { PlanDefinition } from "@/lib/billing/plans";

type VmPlan = Pick<PlanDefinition, "tier" | "maxConcurrentVms"> & {
  maxConcurrentVcpus?: number;
};

export function formatPlanVmBullet(plan: VmPlan): string {
  const count =
    plan.maxConcurrentVms === 1
      ? "1 shared VM"
      : `${plan.maxConcurrentVms} concurrent VMs`;
  return plan.tier === "scale"
    ? `${count} (${plan.maxConcurrentVcpus ?? 8} vCPUs) · 1 / 2 / 4 vCPU up to 16 GB`
    : `${count} (1 vCPU · 4 GB · 100 GB)`;
}

export function formatPlanVmMatrixCell(plan: VmPlan): string {
  if (plan.maxConcurrentVms === 1) return "1 shared VM";
  return plan.tier === "scale"
    ? `${plan.maxConcurrentVms} VMs (${plan.maxConcurrentVcpus ?? 8} active vCPUs)`
    : String(plan.maxConcurrentVms);
}
