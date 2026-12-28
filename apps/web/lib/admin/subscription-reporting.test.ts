import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { recordedPeriodEndAt } from "./subscription-reporting.ts";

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
