"use client";

import { Check, Minus } from "lucide-react";
import { formatUsdCents } from "@/lib/format-usd";
import type { PlanRow } from "./plans-catalog";

interface PricingMatrixProps {
  visiblePlans: PlanRow[];
  cadence: "weekly" | "monthly";
  getFlashStretchLabel: (plan: PlanRow) => string;
}

interface MatrixRowDef {
  label: string;
  hint?: string;
  render: (plan: PlanRow) => string | boolean;
}

interface MatrixCategory {
  title: string;
  rows: MatrixRowDef[];
}

function renderCellValue(val: string | boolean) {
  if (val === true) {
    return (
      <span className="inline-flex items-center text-emerald-600 dark:text-emerald-400">
        <Check className="h-4 w-4" strokeWidth={1.75} aria-label="Included" />
      </span>
    );
  }
  if (val === false) {
    return (
      <span className="inline-flex items-center text-muted-foreground/50">
        <Minus
          className="h-3.5 w-3.5"
          strokeWidth={1.75}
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
  getFlashStretchLabel,
}: PricingMatrixProps) {
  const cycleSuffix = cadence === "weekly" ? "/ 7d" : "/ 28d";

  const categories: MatrixCategory[] = [
    {
      title: "Credits and models",
      rows: [
        {
          label: "Plan price",
          render: (p) =>
            p.cadence === "free"
              ? "$0"
              : `${formatUsdCents(p.priceUsdCents)} ${cycleSuffix}`,
        },
        {
          label: "Base credit balance",
          hint: "100% of plan price",
          render: (p) => formatUsdCents(p.creditGrantCents),
        },
        {
          label: "Flash model stretch",
          render: (p) => getFlashStretchLabel(p),
        },
        {
          label: "All frontier models",
          render: (p) => p.modelAccess === "all",
        },
        {
          label: ":free models at $0",
          render: () => true,
        },
        {
          label: "Pacing and burst",
          render: (p) => {
            if (p.tier === "free")
              return `${p.dailyPromptLimit ?? 5} prompts / day`;
            if (p.tier === "sprint") return "Cycle balance";
            if (p.id === "builder_monthly") return "25% weekly · 20% 5h burst";
            if (p.tier === "builder") return "20% 5h burst";
            return "No weekly lock · 35% 5h burst";
          },
        },
      ],
    },
    {
      title: "Cloud Linux sandboxes",
      rows: [
        {
          label: "Concurrent active VMs",
          render: (p) =>
            p.maxConcurrentVms === 1
              ? "1 VM"
              : `${p.maxConcurrentVms} concurrent VMs`,
        },
        {
          label: "Compute specification",
          render: (p) =>
            p.tier === "scale"
              ? "1 vCPU / 2 GiB + 2 vCPU / 4 GiB toggle"
              : "1 vCPU / 2 GiB",
        },
        {
          label: "Included sandbox hours ($0)",
          hint: "1-vCPU-equivalent per cycle",
          render: (p) => `${p.sandboxHoursCap} hrs`,
        },
        {
          label: "Balance overflow compute",
          hint: "No separate sandbox bill",
          render: (p) =>
            p.tier === "free"
              ? "Hard cap"
              : p.tier === "scale"
                ? "$0.12/hr (1 vCPU) · $0.24/hr (2 vCPU)"
                : "$0.12/hr from balance",
        },
        {
          label: "Zero-boot virtual_bash",
          render: () => true,
        },
        {
          label: "Idle auto-destroy",
          render: (p) => {
            if (p.tier === "free") return "120s";
            if (p.tier === "sprint") return "180s";
            if (p.tier === "builder") return "180s primary · 60s extra";
            return "300s primary · 90s extra";
          },
        },
      ],
    },
    {
      title: "Workflows and persistence",
      rows: [
        {
          label: "Background chat run limit",
          render: (p) => p.backgroundRunLabel,
        },
        {
          label: "R2 workspace snapshots",
          render: (p) => `${p.snapshotRetentionDays} days`,
        },
        {
          label: "Never-expiring Extra Credits",
          render: (p) => p.tier !== "free",
        },
      ],
    },
  ];

  return (
    <section className="mt-16" aria-labelledby="compare-plans-heading">
      <div className="mb-6 flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2
            id="compare-plans-heading"
            className="text-xl font-medium tracking-tight text-foreground"
          >
            Full plan comparison
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {cadence === "weekly" ? "7-day sprint" : "28-day monthly"} limits,
            compute specs, and retention across every tier
          </p>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          All prices in USD · No separate VM invoice
        </span>
      </div>

      <div className="overflow-hidden border border-border/80 bg-background">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border/80 bg-muted/30">
                <th className="sticky left-0 z-10 w-[30%] bg-muted/30 px-4 py-3.5 font-medium text-muted-foreground backdrop-blur-xs sm:px-6">
                  Capability
                </th>
                {visiblePlans.map((plan) => (
                  <th
                    key={plan.id}
                    className={`w-[17.5%] px-4 py-3.5 font-medium ${
                      plan.tier === "builder"
                        ? "bg-muted/50 text-foreground"
                        : "text-foreground"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span>{plan.name}</span>
                      <span className="font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
                        {formatUsdCents(plan.priceUsdCents)}
                      </span>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60 tabular-nums">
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
      <tr className="bg-muted/20">
        <td
          colSpan={visiblePlans.length + 1}
          className="px-4 py-2.5 text-xs font-medium text-foreground sm:px-6"
        >
          {category.title}
        </td>
      </tr>
      {category.rows.map((row) => (
        <tr
          key={row.label}
          className="transition-colors duration-150 hover:bg-muted/20"
        >
          <td className="sticky left-0 z-10 bg-background px-4 py-3.5 text-foreground sm:px-6">
            <div className="font-normal">{row.label}</div>
            {row.hint ? (
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {row.hint}
              </div>
            ) : null}
          </td>
          {visiblePlans.map((plan) => (
            <td
              key={plan.id}
              className={`px-4 py-3.5 text-muted-foreground ${
                plan.tier === "builder" ? "bg-muted/20 text-foreground" : ""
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
