"use client";

import {
  formatCreditValueMultiplier,
  type DealPlanTier,
} from "@/lib/billing/model-deals";
import { Search } from "lucide-react";
import { useMemo, useState } from "react";
import {
  getProviderDisplayName,
  getProviderFromModelId,
  ProviderIcon,
} from "@/components/provider-icons";
import {
  compareCatalogModels,
  formatPlanAdjustedPrice,
  hasKnownBasePrices,
  isFree,
  type CatalogModel,
} from "./catalog-display";

function formatContext(tokens: number | undefined): string {
  if (!tokens) return "—";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions % 1 === 0 ? millions.toFixed(0) : millions.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

const PLAN_OPTIONS: { id: DealPlanTier; label: string }[] = [
  { id: "free", label: "Free" },
  { id: "sprint_weekly", label: "Sprint 7-day" },
  { id: "sprint_monthly", label: "Sprint monthly" },
  { id: "builder_weekly", label: "Builder 7-day" },
  { id: "builder_monthly", label: "Builder monthly" },
  { id: "scale_weekly", label: "Scale 7-day" },
  { id: "scale_monthly", label: "Scale monthly" },
];

export function PricingTable({
  models,
  modelDealPolicyKnown = true,
}: {
  readonly models: CatalogModel[];
  readonly modelDealPolicyKnown?: boolean;
}) {
  const [selectedPlan, setSelectedPlan] = useState<DealPlanTier | "base">(
    "base",
  );
  const [query, setQuery] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<string>("all");

  const providers = useMemo(() => {
    const set = new Set<string>();
    for (const m of models) {
      set.add(getProviderFromModelId(m.id));
    }
    return ["all", ...Array.from(set).toSorted()];
  }, [models]);

  const sorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...models]
      .filter((m) => {
        const provider = getProviderFromModelId(m.id);
        if (selectedProvider !== "all" && provider !== selectedProvider) {
          return false;
        }
        if (!q) return true;
        return (
          m.name.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          getProviderDisplayName(provider).toLowerCase().includes(q)
        );
      })
      .sort(compareCatalogModels);
  }, [models, query, selectedProvider]);

  return (
    <div className="space-y-4">
      {/* Search & Provider Filter Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
          {providers.map((prov) => {
            const active = selectedProvider === prov;
            return (
              <button
                key={prov}
                type="button"
                onClick={() => setSelectedProvider(prov)}
                aria-pressed={active}
                className={`shrink-0 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors duration-150 ${
                  active
                    ? "border-(--l-fg) bg-(--l-fg) text-(--l-bg)"
                    : "border-(--l-border) bg-(--l-surface) text-(--l-fg-2) hover:text-(--l-fg)"
                }`}
              >
                {prov === "all"
                  ? `All (${models.length})`
                  : getProviderDisplayName(prov)}
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-64">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-(--l-fg-3)"
            strokeWidth={1.5}
          />
          <input
            type="search"
            aria-label="Filter models"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter models..."
            className="h-9 w-full rounded-lg border border-(--l-border) bg-(--l-surface) pl-8 pr-3 text-xs text-(--l-fg) placeholder:text-(--l-fg-3) focus:border-(--l-fg) focus:outline-none"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs text-(--l-fg-2)">
        <label htmlFor="model-price-plan">Show rates for</label>
        <select
          id="model-price-plan"
          value={selectedPlan}
          disabled={!modelDealPolicyKnown}
          onChange={(event) =>
            setSelectedPlan(event.target.value as DealPlanTier | "base")
          }
          className="h-9 rounded-lg border border-(--l-border) bg-(--l-surface) px-3"
        >
          <option value="base">Base gateway prices</option>
          {PLAN_OPTIONS.map((plan) => (
            <option key={plan.id} value={plan.id}>
              {plan.label}
            </option>
          ))}
        </select>
        {!modelDealPolicyKnown && (
          <span role="status">Plan credit rates temporarily unavailable.</span>
        )}
      </div>
      <p className="text-xs leading-relaxed text-(--l-fg-3)">
        {selectedPlan === "base" ? "Base prices" : "Adjusted credit charges"}{" "}
        are in USD per million tokens. A dash means no rate is listed, not zero.
        When no separate cache rate is listed, the input rate applies.
        Context-based pricing tiers may apply. Enabled models are not a
        guarantee of live uptime or access under your plan. A 0.5× credit value
        charges twice the base rate; 2× charges half.
      </p>

      {/* Responsive Table — exact column count matches visible cells at every breakpoint */}
      <div className="overflow-hidden rounded-xl border border-(--l-border) bg-(--l-surface)">
        <div className="hidden gap-x-3 sm:grid border-b border-(--l-border) bg-(--l-surface-2) px-3.5 py-3 text-xs font-medium text-(--l-fg-3) sm:grid-cols-[minmax(0,2fr)_repeat(4,minmax(68px,1fr))] sm:gap-x-4 sm:px-6 lg:grid-cols-[minmax(0,2.2fr)_repeat(5,minmax(76px,1fr))]">
          <div>Model</div>
          <div className="text-right">Context</div>
          <div className="text-right">Input</div>
          <div className="text-right">Output</div>
          <div className="hidden text-right sm:block">Cache read</div>
          <div className="hidden text-right lg:block">Cache write</div>
        </div>

        {sorted.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-(--l-fg-3)">
            {models.length === 0
              ? "No models are currently listed."
              : query.trim()
                ? `No models match “${query}”`
                : "No models match this provider."}
          </div>
        ) : (
          sorted.map((model) => {
            const provider = getProviderFromModelId(model.id);
            const free = isFree(model);
            const hasPrice = hasKnownBasePrices(model);
            const multiplier =
              selectedPlan === "base"
                ? undefined
                : model.creditValues?.[selectedPlan];
            const price = (value: unknown) =>
              formatPlanAdjustedPrice(value, multiplier);
            return (
              <div
                key={model.id}
                className="grid grid-cols-3 items-center gap-x-3 gap-y-2 border-b border-(--l-border) px-3.5 py-3.5 last:border-b-0 sm:grid-cols-[minmax(0,2fr)_repeat(4,minmax(68px,1fr))] sm:gap-x-4 sm:px-6 sm:py-4 lg:grid-cols-[minmax(0,2.2fr)_repeat(5,minmax(76px,1fr))]"
              >
                <div className="col-span-full flex min-w-0 items-center gap-2.5 sm:col-span-1 sm:gap-3">
                  <ProviderIcon
                    provider={provider}
                    className="size-4 shrink-0 opacity-90 sm:size-5"
                  />
                  <div className="min-w-0">
                    <div className="break-words text-xs font-medium sm:text-sm">
                      {model.name}
                    </div>
                    <div className="truncate text-[11px] text-(--l-fg-3)">
                      {getProviderDisplayName(provider)}
                    </div>
                    <div className="flex flex-wrap gap-1 text-[10px] text-(--l-fg-2)">
                      <span className="rounded bg-(--l-fg-6) px-1.5 py-0.5">
                        {model.availability === "enabled"
                          ? "Enabled"
                          : model.availability === "unavailable"
                            ? "Unavailable"
                            : "Status unknown"}
                      </span>
                      {selectedPlan === "base" &&
                        Object.values(model.creditValues ?? {}).some(
                          (value) => value !== 1,
                        ) && (
                          <span className="rounded bg-(--l-fg-6) px-1.5 py-0.5">
                            Plan rates vary
                          </span>
                        )}
                      {multiplier !== undefined && multiplier !== 1 && (
                        <span className="rounded bg-(--l-fg-6) px-1.5 py-0.5">
                          {formatCreditValueMultiplier(multiplier)}
                        </span>
                      )}
                      {(!hasPrice || free) && (
                        <span className="rounded bg-(--l-fg-6) px-1.5 py-0.5">
                          {free ? "Free tokens" : "Price unknown"}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <div className="font-mono text-xs tabular-nums text-(--l-fg-2) sm:text-right sm:text-sm">
                  <span className="block font-sans text-[11px] text-(--l-fg-3) sm:hidden">
                    Context
                  </span>
                  {formatContext(model.context_window)}
                </div>
                <div className="font-mono text-xs tabular-nums text-(--l-fg-2) sm:text-right sm:text-sm">
                  <span className="block font-sans text-[11px] text-(--l-fg-3) sm:hidden">
                    Input
                  </span>
                  {price(model.cost?.input)}
                </div>
                <div className="font-mono text-xs tabular-nums text-(--l-fg-2) sm:text-right sm:text-sm">
                  <span className="block font-sans text-[11px] text-(--l-fg-3) sm:hidden">
                    Output
                  </span>
                  {price(model.cost?.output)}
                </div>
                <div className="hidden text-right font-mono text-xs tabular-nums text-(--l-fg-2) sm:block sm:text-sm">
                  {price(model.cost?.cache_read)}
                </div>
                <div className="hidden text-right font-mono text-xs tabular-nums text-(--l-fg-2) lg:block sm:text-sm">
                  {price(model.cost?.cache_write)}
                </div>
                <div className="col-span-full mt-1 flex flex-wrap sm:justify-end gap-x-4 gap-y-1 text-[11px] text-(--l-fg-3) lg:hidden">
                  <span className="sm:hidden">
                    Cache read: {price(model.cost?.cache_read)}
                  </span>
                  <span>Cache write: {price(model.cost?.cache_write)}</span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
