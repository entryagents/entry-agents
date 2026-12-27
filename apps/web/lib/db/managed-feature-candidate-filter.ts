import { sql } from "drizzle-orm";
import { PLAN_IDS, PLAN_CATALOG } from "@/lib/billing/plans";
import type { ManagedFeature } from "@/lib/billing/managed-feature-access";
import { users } from "./schema";

/**
 * Candidate selection only: avoid letting ineligible owners occupy every
 * bounded cron reconciliation slot. The runner rechecks the owner's current
 * entitlement before starting any workflow.
 *
 * The existing expiry policy uses a UTC calendar month (month-end clamp)
 * for monthly plans, exactly seven days for weekly plans, and preserves
 * legacy/manual entitlements without a cycle anchor.
 */
export function managedFeatureCandidateFilter(feature: ManagedFeature) {
  const enabled = PLAN_IDS.filter(
    (id) => PLAN_CATALOG[id].managedFeatures[feature],
  );
  const weekly = enabled.filter((id) => PLAN_CATALOG[id].cadence === "weekly");
  const monthly: string[] = enabled.filter(
    (id) => PLAN_CATALOG[id].cadence === "monthly",
  );
  if (monthly.includes("entry")) monthly.push("goat");
  const values = (ids: readonly string[]) =>
    sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    );
  const nowUtc = new Date().toISOString();
  return sql`(
    ${users.isAdmin} = true OR
    (${users.plan} IN (${values(weekly)}) AND
      (${users.billingCycleAnchor} IS NULL OR ${users.billingCycleAnchor} + interval '7 days' >= ${nowUtc}::timestamp)) OR
    (${users.plan} IN (${values(monthly)}) AND
      (${users.billingCycleAnchor} IS NULL OR ${users.billingCycleAnchor} + interval '1 month' >= ${nowUtc}::timestamp))
  )`;
}
