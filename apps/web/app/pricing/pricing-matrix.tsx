"use client";

import { Check, Minus } from "lucide-react";
import type { DisplayCurrency, PlanRow, OverflowRates } from "./plans-catalog";

interface PricingMatrixProps {
  visiblePlans: PlanRow[];
  cadence: "weekly" | "monthly";
  currency: DisplayCurrency;
  formatPlanPrice: (plan: PlanRow) => string;
  formatPrice: (cents: number) => string;
  getFlashStretchLabel: (plan: PlanRow) => string;
  overflowRates: OverflowRates;
}

interface MatrixRowDef {
  label: string;
  render: (plan: PlanRow) => string | boolean;
}

interface MatrixCategory {
  title: string;
  rows: MatrixRowDef[];
}

function renderCellValue(val: string | boolean) {
  if (val === true) {
    return (
      <span className="inline-flex items-center text-(--l-fg)">
        <Check className="h-4 w-4" strokeWidth={1.6} aria-label="Included" />
      </span>
    );
  }
  if (val === false) {
    return (
      <span className="inline-flex items-center text-(--l-fg-4)">
        <Minus
          className="h-3.5 w-3.5"
          strokeWidth={1.6}
          aria-label="Not included"
        />
      </span>
    );
  }
  return <span>{val}</span>;
}

export function PricingMatrix({
  visiblePlans,
  cadence,
  currency,
  formatPlanPrice,
  formatPrice,
  getFlashStretchLabel,
  overflowRates,
}: PricingMatrixProps) {
  const cycleSuffix = cadence === "weekly" ? "/ 7-day pass" : "/ monthly pass";

  const categories: MatrixCategory[] = [
    {
      title: "Models and credits",
      rows: [
        {
          label: "Price",
          render: (p) =>
            p.cadence === "free"
              ? formatPrice(0)
              : `${formatPlanPrice(p)} ${cycleSuffix}`,
        },
        {
          label: "Included model credit",
          render: (p) => formatPrice(p.creditGrantCents),
        },
        {
          label: "Model access",
          render: (p) =>
            p.modelAccess === "all"
              ? "All live models (/model)"
              : "Starter models (/model)",
        },
        {
          label: "Flash model stretch",
          render: (p) => getFlashStretchLabel(p),
        },
        {
          label: "Extra credits",
          render: (p) => (p.tier === "free" ? false : "Never expire"),
        },
      ],
    },
    {
      title: "Managed agents",
      rows: [
        {
          label: "Scheduled automations",
          render: (p) => p.managedFeatures.automations,
        },
        { label: "PR reviews", render: (p) => p.managedFeatures.prReviews },
      ],
    },
    {
      title: "Cloud workspaces",
      rows: [
        {
          label: "Concurrent Linux VMs",
          render: (p) =>
            p.tier === "scale"
              ? `${p.maxConcurrentVms} VMs (${p.maxConcurrentVcpus ?? 8} active vCPUs)`
              : String(p.maxConcurrentVms),
        },
        {
          label: "Compute size",
          render: (p) =>
            p.tier === "scale"
              ? "1 / 2 / 4 vCPU (up to 16 GB · Session Boost)"
              : "1 vCPU · 4 GB · 100 GB",
        },
        {
          label: "Included VM hours",
          render: (p) =>
            p.tier === "free"
              ? `${p.sandboxHoursCap} vCPU-hrs`
              : p.tier === "scale"
                ? `${p.sandboxHoursCap} vCPU-hrs (${p.sandboxHoursCap}h / ${Math.floor(p.sandboxHoursCap / 2)}h / ${Math.floor(p.sandboxHoursCap / 4)}h)`
                : `${p.sandboxHoursCap} vCPU-hrs (extra from balance)`,
        },
        {
          label: "Balance overflow rate",
          render: (p) =>
            p.tier === "free"
              ? false
              : p.tier === "scale"
                ? `${formatPrice(overflowRates.standardCentsPerHour)} / ${formatPrice(overflowRates.heavyCentsPerHour)} / ${formatPrice(overflowRates.ultraCentsPerHour)} per hr`
                : `${formatPrice(overflowRates.standardCentsPerHour)} / hr`,
        },
        {
          label: "5-hour USD model-credit cap",
          render: (p) =>
            p.usageWindows
              ? `$${(p.usageWindows.fiveHourLimitCents / 100).toFixed(2)}`
              : "5 prompts / day",
        },
        {
          label: "7-day USD model-credit cap",
          render: (p) =>
            p.usageWindows
              ? `$${(p.usageWindows.weeklyLimitCents / 100).toFixed(2)}`
              : "—",
        },
        {
          label: "Pass USD model-credit cap",
          render: (p) =>
            p.usageWindows
              ? `$${(p.usageWindows.monthlyLimitCents / 100).toFixed(2)}`
              : "—",
        },
        {
          label: "Background run limit",
          render: (p) => p.backgroundRunLabel,
        },
        {
          label: "Workspace snapshots",
          render: (p) => `${p.snapshotRetentionDays} days`,
        },
      ],
    },
  ];

  return (
    <section className="mt-20 sm:mt-24" aria-labelledby="compare-plans-heading">
      <div className="mb-6 flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <h2
          id="compare-plans-heading"
          className="font-display text-2xl font-semibold tracking-[-0.025em] text-(--l-fg)"
        >
          Compare plans
        </h2>
        <p className="text-xs text-(--l-fg-3)">
          {cadence === "weekly" ? "7-day passes" : "Monthly passes"} · Prices in{" "}
          {currency}
        </p>
      </div>

      <div className="overflow-hidden rounded-xl border border-(--l-border) bg-(--l-surface)">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-(--l-border) bg-(--l-surface-3)">
                <th className="sticky left-0 z-10 w-[30%] bg-(--l-surface-2) px-4 py-3.5 text-xs font-medium text-(--l-fg-3) sm:px-6">
                  Feature
                </th>
                {visiblePlans.map((plan) => (
                  <th
                    key={plan.id}
                    className={`w-[17.5%] px-4 py-3.5 text-xs font-medium text-(--l-fg) ${
                      plan.tier === "builder" ? "bg-(--l-surface-3)" : ""
                    }`}
                  >
                    {plan.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-(--l-border-subtle) text-[13px] tabular-nums">
              {categories.map((cat) => (
                <CategoryBlock
                  key={cat.title}
                  category={cat}
                  visiblePlans={visiblePlans}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function CategoryBlock({
  category,
  visiblePlans,
}: {
  category: MatrixCategory;
  visiblePlans: PlanRow[];
}) {
  return (
    <>
      <tr className="bg-(--l-surface-3)">
        <td
          colSpan={visiblePlans.length + 1}
          className="px-4 py-2.5 text-xs font-medium text-(--l-fg) sm:px-6"
        >
          {category.title}
        </td>
      </tr>
      {category.rows.map((row) => (
        <tr
          key={row.label}
          className="transition-colors duration-150 hover:bg-(--l-surface-3)"
        >
          <td className="sticky left-0 z-10 bg-(--l-surface) px-4 py-3.5 text-(--l-fg-2) sm:px-6">
            {row.label}
          </td>
          {visiblePlans.map((plan) => (
            <td
              key={plan.id}
              className={`px-4 py-3.5 ${
                plan.tier === "builder"
                  ? "bg-(--l-surface-3) font-medium text-(--l-fg)"
                  : "text-(--l-fg-2)"
              }`}
            >
              {renderCellValue(row.render(plan))}
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}
