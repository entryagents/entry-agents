import type { PlanTierGroup } from "@/lib/billing/plans";

export const IMAGE_TIERS = [
  "free",
  "sprint",
  "builder",
  "scale",
] as const satisfies readonly PlanTierGroup[];
export const IMAGE_TIER_LABELS: Record<PlanTierGroup, string> = {
  free: "Free",
  sprint: "Sprint",
  builder: "Builder",
  scale: "Scale",
};
