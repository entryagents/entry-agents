import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  recordedPeriodEndAt,
  matchesSubscriberPlanFilter,
  SUBSCRIBER_PLAN_FILTERS,
} from "./subscription-reporting.ts";
import {
  PLAN_IDS,
  getPlanDefinition,
  shouldAutoRevertToFree,
} from "../billing/plans.ts";

test("subscriber filters show every current cadence and legacy identifier under its displayed tier", () => {
  const expected = {
    free: ["free"],
    sprint: ["sprint_weekly", "sprint_monthly", "plus"],
    builder: ["builder_weekly", "builder_monthly", "entry", "pro", "goat"],
    scale: ["scale_weekly", "scale_monthly", "max"],
  };
  const ids = [...PLAN_IDS, "goat"];
  assert.deepEqual(
    SUBSCRIBER_PLAN_FILTERS.map(({ value, label }) => [value, label]),
    [
      ["all", "All"],
      ["free", "Free"],
      ["sprint", "Sprint"],
      ["builder", "Builder"],
      ["scale", "Scale"],
    ],
  );
  assert.deepEqual(
    ids.filter((id) => matchesSubscriberPlanFilter(id, "all")),
    ids,
  );
  for (const { value } of SUBSCRIBER_PLAN_FILTERS) {
    if (value === "all") continue;
    assert.deepEqual(
      ids.filter((id) => matchesSubscriberPlanFilter(id, value)),
      expected[value],
    );
  }
});

test("unknown legacy ids and an expired pass projected to Free follow displayed entitlement", () => {
  assert.equal(matchesSubscriberPlanFilter("unknown", "free"), true);
  assert.equal(matchesSubscriberPlanFilter("unknown", "builder"), false);
  assert.equal(matchesSubscriberPlanFilter("unknown", "all"), true);
  // The server's displayed free projection overrides its former paid tier.
  const priorPlanId = "builder_monthly";
  const anchor = new Date("2026-11-27T12:00:00Z");
  const now = Date.parse("2026-12-28T12:00:00Z");
  const passExpired = shouldAutoRevertToFree(priorPlanId, anchor, now);
  assert.equal(passExpired, true);
  const displayedPlanId = getPlanDefinition(
    passExpired ? "free" : priorPlanId,
  ).id;
  assert.equal(matchesSubscriberPlanFilter(displayedPlanId, "free"), true);
  assert.equal(matchesSubscriberPlanFilter(displayedPlanId, "builder"), false);
  assert.equal(matchesSubscriberPlanFilter(displayedPlanId, "all"), true);
  // The existing admin exception displays the recorded paid tier even after end.
  assert.equal(matchesSubscriberPlanFilter(priorPlanId, "builder"), true);
});

test("records the exact pass end, including weekly and expired dates", () => {
  for (const end of [
    "2026-12-20T08:00:00.000Z",
    "2027-01-03T08:00:00.000Z",
    "2027-01-31T08:00:00.000Z",
  ]) {
    assert.equal(recordedPeriodEndAt(end), end);
    assert.equal(recordedPeriodEndAt(new Date(end)), end);
  }
});

test("legacy grants without explicit periods stay unknown; invalid dates stay unknown", () => {
  assert.equal(recordedPeriodEndAt(null), null);
  assert.equal(recordedPeriodEndAt(undefined), null);
  assert.equal(recordedPeriodEndAt("invalid"), null);
});

test("admin table, CSV and deep telemetry consume only recorded end", () => {
  const overview = readFileSync(
    new URL("subscriptions.ts", import.meta.url),
    "utf8",
  );
  const deep = readFileSync(
    new URL("../db/admin-user-deep-telemetry.ts", import.meta.url),
    "utf8",
  );
  const client = readFileSync(
    new URL(
      "../../app/settings/admin/subscriptions/subscriptions-client.tsx",
      import.meta.url,
    ),
    "utf8",
  );
  const page = readFileSync(
    new URL("../../app/settings/admin/subscriptions/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(overview, /recordedPeriodEndAt\(u\.currentPeriodEnd\)/);
  assert.match(deep, /recordedPeriodEndAt\(userRow\.currentPeriodEnd\)/);
  assert.match(client, /recorded_period_end/);
  assert.match(
    client,
    /matchesSubscriberPlanFilter\(sub\.planId, planFilter\)/,
  );
  assert.match(client, /SUBSCRIBER_PLAN_FILTERS\.map/);
  assert.match(client, /formatShortDate\(sub\.recordedPeriodEndAt\)/);
  assert.match(client, /Period ends are not scheduled charges/);
  assert.doesNotMatch(overview + deep + client, /nextRenewalAt|next_renewal/);
  assert.doesNotMatch(page, /Estimated MRR|Active paid passes/);
});

test("credit flow is not presented as cash revenue or profit", () => {
  const analytics = readFileSync(
    new URL("../db/admin-deep-analytics.ts", import.meta.url),
    "utf8",
  );
  const economics = readFileSync(
    new URL(
      "../../app/settings/admin/components/admin-economics-panel.tsx",
      import.meta.url,
    ),
    "utf8",
  );
  assert.doesNotMatch(
    analytics + economics,
    /estimatedMrrCents|estimatedRevenue30dUsd|grossMarginPct|netContribution30dUsd|mrrUsd/,
  );
  assert.match(analytics, /PLAN_IDS.map/);
  assert.match(economics, /Recorded LLM cost/);
  assert.match(economics, /Revenue and margin not verified/);
});
