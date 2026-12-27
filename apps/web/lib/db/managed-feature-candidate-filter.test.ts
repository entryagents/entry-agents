import { expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { PLAN_CATALOG, PLAN_IDS } from "@/lib/billing/plans";
import { managedFeatureCandidateFilter } from "./managed-feature-candidate-filter";

test("bounded reconciliation candidates include every paid plan and exempt admins, not free", () => {
  const query = new PgDialect().sqlToQuery(
    managedFeatureCandidateFilter("automations"),
  );
  expect(query.sql).toContain('"users"."is_admin" = true');
  expect(query.sql).toContain("interval '7 days'");
  expect(query.sql).toContain("interval '1 month'");
  for (const id of PLAN_IDS) {
    expect(query.params.includes(id)).toBe(
      PLAN_CATALOG[id].managedFeatures.automations,
    );
  }
  expect(query.params).toContain("goat");
});
