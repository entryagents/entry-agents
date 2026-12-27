"use client";

import { useCallback, useEffect, useState } from "react";
import { RotateCcw, Save, Server } from "lucide-react";
import Link from "next/link";
import {
  previewBulkModelCreditEdit,
  type BulkCreditScope,
} from "@/lib/billing/model-credit-bulk";
import {
  effectiveModelCreditMultiplier,
  formatCreditValueMultiplier,
  isValidCreditValueMultiplier,
  type DealPlanTier,
  type ModelDealsConfig,
} from "@/lib/billing/model-deals";

const TIERS: Array<{ id: DealPlanTier; label: string }> = [
  { id: "free", label: "Free" },
  { id: "sprint_weekly", label: "Sprint 7d" },
  { id: "sprint_monthly", label: "Sprint 28d" },
  { id: "builder_weekly", label: "Builder 7d" },
  { id: "builder_monthly", label: "Builder 28d" },
  { id: "scale_weekly", label: "Scale 7d" },
  { id: "scale_monthly", label: "Scale 28d" },
];

export function ModelDealsAdminClient() {
  const [config, setConfig] = useState<ModelDealsConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enabledIds, setEnabledIds] = useState<ReadonlySet<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [filter, setFilter] = useState("");
  const [bulkScope, setBulkScope] = useState<BulkCreditScope>("paid");
  const [bulkRate, setBulkRate] = useState("0.5");

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/model-deals", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as ModelDealsConfig & {
        enabledModelIds?: string[];
      };
      setConfig(data);
      setEnabledIds(
        new Set(
          Array.isArray(data.enabledModelIds) ? data.enabledModelIds : [],
        ),
      );
      setSelectedIds(new Set());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load deals");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const handleSave = async () => {
    if (!config) return;
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch("/api/admin/model-deals", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          updatedAt: config.updatedAt,
          autoRoute: config.autoRoute,
          deals: config.deals,
        }),
      });
      const json = (await res.json()) as {
        config?: ModelDealsConfig;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      if (json.config) setConfig(json.config);
      setSelectedIds(new Set());
      setNotice(
        "Saved. New turns use these rates; running turns keep their quoted rates.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!config) return;
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch("/api/admin/model-deals", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset: true, updatedAt: config.updatedAt }),
      });
      const json = (await res.json()) as {
        config?: ModelDealsConfig;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      if (json.config) setConfig(json.config);
      setNotice("Reset to default model deals");
      await loadConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset");
    } finally {
      setSaving(false);
    }
  };

  if (loading && !config) {
    return (
      <div className="rounded-xl border border-border/80 bg-card p-6 text-sm text-muted-foreground">
        Loading model deals configuration...
      </div>
    );
  }

  if (!config) {
    return (
      <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-6 text-sm text-destructive">
        {error ?? "Could not load configuration"}
      </div>
    );
  }

  const query = filter.trim().toLowerCase();
  const visibleDeals = config.deals
    .map((deal, idx) => ({ deal, idx }))
    .filter(
      ({ deal }) =>
        !query ||
        `${deal.label} ${deal.modelId} ${deal.category}`
          .toLowerCase()
          .includes(query),
    );
  const visibleEnabled = visibleDeals
    .filter(({ deal }) => enabledIds.has(deal.modelId))
    .map(({ deal }) => deal.modelId);
  const selectedVisibleCount = visibleEnabled.filter((id) =>
    selectedIds.has(id),
  ).length;
  const allVisibleSelected =
    visibleEnabled.length > 0 && selectedVisibleCount === visibleEnabled.length;
  const candidateRate = bulkRate.trim() ? Number(bulkRate) : null;
  const preview = previewBulkModelCreditEdit(
    config,
    selectedIds,
    enabledIds,
    bulkScope,
    candidateRate,
  );
  const canApply = !saving && !loading && preview.changedRuleCount > 0;
  const toggleVisible = (checked: boolean) =>
    setSelectedIds((previous) => {
      const next = new Set(previous);
      for (const id of visibleEnabled) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  const toggleModel = (modelId: string, checked: boolean) => {
    if (!enabledIds.has(modelId)) return;
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (checked) next.add(modelId);
      else next.delete(modelId);
      return next;
    });
  };
  const applyBulk = () => {
    if (!canApply) return;
    setConfig(
      (previous) =>
        previous &&
        previewBulkModelCreditEdit(
          previous,
          selectedIds,
          enabledIds,
          bulkScope,
          candidateRate,
        ).config,
    );
    setNotice(
      `${preview.changedModelCount} models updated in the draft. Save changes to publish.`,
    );
    setError(null);
    // Prevent an accidental second operation against an old selection/rate.
    setSelectedIds(new Set());
  };

  const updateRule = (
    modelIdx: number,
    tier: DealPlanTier,
    patch: { enabled?: boolean; creditValueMultiplier?: number },
  ) => {
    setConfig((prev) => {
      if (!prev) return prev;
      const nextDeals = prev.deals.map((deal, idx) => {
        if (idx !== modelIdx) return deal;
        const current = deal.byPlan[tier] ?? deal.defaultRule;
        const nextMult =
          patch.creditValueMultiplier ??
          effectiveModelCreditMultiplier(current);
        return {
          ...deal,
          byPlan: {
            ...deal.byPlan,
            [tier]: {
              ...current,
              ...patch,
              badge: formatCreditValueMultiplier(nextMult),
            },
          },
        };
      });
      return { ...prev, deals: nextDeals };
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-muted-foreground tabular-nums">
          Credit charged = base model cost ÷ credit value (0 = sponsored)
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/settings/admin/sandboxes"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            <Server className="h-3.5 w-3.5 text-muted-foreground" />
            <span>Active VM leases</span>
          </Link>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleReset()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            <RotateCcw className="h-3.5 w-3.5 text-muted-foreground" />
            <span>Reset defaults</span>
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            <span>{saving ? "Saving..." : "Save changes"}</span>
          </button>
        </div>
      </div>

      {notice && (
        <div className="rounded-lg border border-border bg-muted/40 px-4 py-2.5 text-xs text-foreground">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-xs text-destructive">
          {error}
        </div>
      )}

      <fieldset
        disabled={saving || loading}
        className="min-w-0 space-y-6 border-0 p-0"
      >
        {/* Smart Auto-Route Settings */}
        <section className="rounded-xl border border-border/80 bg-card p-5">
          <h2 className="text-sm font-medium text-foreground">
            Smart Auto-Route (Planner + Flash executor)
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Routes step 0 of multi-step paid coding tasks to the planner, pins
            execution steps to Flash for cache hits, and swaps Flash model
            during DeepSeek peak UTC hours.
          </p>
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Planner model</span>
              <select
                value={config.autoRoute.plannerModelId}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    autoRoute: {
                      ...config.autoRoute,
                      plannerModelId: e.target.value,
                    },
                  })
                }
                className="h-8 w-full rounded-lg border border-border bg-background px-2 font-mono text-xs text-foreground"
              >
                <option value="">Select gateway model</option>
                {config.deals.map((d) => (
                  <option key={d.modelId} value={d.modelId}>
                    {d.label} ({d.modelId})
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">
                Off-peak Flash model
              </span>
              <select
                value={config.autoRoute.offPeakFlashModelId}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    autoRoute: {
                      ...config.autoRoute,
                      offPeakFlashModelId: e.target.value,
                    },
                  })
                }
                className="h-8 w-full rounded-lg border border-border bg-background px-2 font-mono text-xs text-foreground"
              >
                <option value="">Select gateway model</option>
                {config.deals.map((d) => (
                  <option key={d.modelId} value={d.modelId}>
                    {d.label} ({d.modelId})
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">
                Peak UTC Flash model
              </span>
              <select
                value={config.autoRoute.peakFlashModelId}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    autoRoute: {
                      ...config.autoRoute,
                      peakFlashModelId: e.target.value,
                    },
                  })
                }
                className="h-8 w-full rounded-lg border border-border bg-background px-2 font-mono text-xs text-foreground"
              >
                <option value="">Select gateway model</option>
                {config.deals.map((d) => (
                  <option key={d.modelId} value={d.modelId}>
                    {d.label} ({d.modelId})
                  </option>
                ))}
              </select>
            </label>
            <div className="space-y-1 text-xs">
              <label className="flex items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={config.autoRoute.respectDeepSeekPeakUtc}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      autoRoute: {
                        ...config.autoRoute,
                        respectDeepSeekPeakUtc: e.target.checked,
                      },
                    })
                  }
                />
                <span>DeepSeek Peak UTC window</span>
              </label>
              <div className="flex items-center gap-1.5 pt-0.5">
                <input
                  type="number"
                  min={0}
                  max={23}
                  aria-label="Peak start UTC hour"
                  disabled={!config.autoRoute.respectDeepSeekPeakUtc}
                  value={config.autoRoute.peakStartUtcHour}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      autoRoute: {
                        ...config.autoRoute,
                        peakStartUtcHour: Math.max(
                          0,
                          Math.min(23, Number(e.target.value) || 0),
                        ),
                      },
                    })
                  }
                  className="h-8 w-14 rounded-lg border border-border bg-background px-2 text-right font-mono text-xs text-foreground disabled:opacity-40"
                />
                <span className="text-muted-foreground">to</span>
                <input
                  type="number"
                  min={0}
                  max={24}
                  aria-label="Peak end UTC hour"
                  disabled={!config.autoRoute.respectDeepSeekPeakUtc}
                  value={config.autoRoute.peakEndUtcHour}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      autoRoute: {
                        ...config.autoRoute,
                        peakEndUtcHour: Math.max(
                          0,
                          Math.min(24, Number(e.target.value) || 0),
                        ),
                      },
                    })
                  }
                  className="h-8 w-14 rounded-lg border border-border bg-background px-2 text-right font-mono text-xs text-foreground disabled:opacity-40"
                />
                <span className="text-muted-foreground">UTC</span>
              </div>
            </div>
          </div>
        </section>

        {/* Per-Plan Stretch Multiplier Matrix */}
        <section className="rounded-xl border border-border/80 bg-card">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/80 px-5 py-3.5">
            <div>
              <h2 className="text-sm font-medium text-foreground">
                Model credit value by plan
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                0.5×: $10 credit buys $5 of base model usage. 1×: base rate.
                2.5×: $10 buys $25. 0: sponsored. Saved rates apply to new
                turns; previously quoted turns are unchanged. The deal checkbox
                is not the model access switch.
              </p>
            </div>
          </div>

          {/* Add any model deal row */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const formData = new FormData(form);
              const rawId = String(formData.get("modelId") ?? "").trim();
              const rawLabel = String(formData.get("label") ?? "").trim();
              const category = String(formData.get("category") ?? "flash") as
                | "free"
                | "flash"
                | "mid"
                | "frontier";
              const rawStretch = String(formData.get("stretch") ?? "").trim();
              const baseStretch = Number(rawStretch);
              if (!rawId) return;
              if (!rawStretch || !isValidCreditValueMultiplier(baseStretch)) {
                setError(
                  "Use 0 for sponsored credit, or a multiplier from 0.05 to 20.",
                );
                return;
              }
              if (
                config.deals.some(
                  (d) => d.modelId.toLowerCase() === rawId.toLowerCase(),
                )
              ) {
                setError(`Model "${rawId}" is already in the table`);
                return;
              }
              const defaultRule = {
                enabled: true,
                stretchMultiplier: rawId.toLowerCase().endsWith(":free")
                  ? 0
                  : 1,
                creditValueMultiplier: baseStretch,
                badge: formatCreditValueMultiplier(baseStretch),
              };
              const byPlan = Object.fromEntries(
                TIERS.map((t) => [t.id, { ...defaultRule }]),
              );
              setConfig({
                ...config,
                deals: [
                  ...config.deals,
                  {
                    modelId: rawId,
                    label: rawLabel || rawId,
                    category,
                    defaultRule,
                    byPlan,
                  },
                ],
              });
              setError(null);
              form.reset();
            }}
            className="flex flex-wrap items-end gap-2 border-b border-border/60 bg-muted/20 px-5 py-3 text-xs"
          >
            <label className="min-w-[180px] flex-1 space-y-1">
              <span className="text-muted-foreground">Add model ID</span>
              <input
                name="modelId"
                type="text"
                placeholder="e.g. deepseek-v4.2-flash"
                className="h-8 w-full rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground"
              />
            </label>
            <label className="min-w-[150px] flex-1 space-y-1">
              <span className="text-muted-foreground">Display label</span>
              <input
                name="label"
                type="text"
                placeholder="e.g. DeepSeek V4.2 Flash"
                className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
              />
            </label>
            <label className="w-28 space-y-1">
              <span className="text-muted-foreground">Category</span>
              <select
                name="category"
                defaultValue="flash"
                className="h-8 w-full rounded-lg border border-border bg-background px-2 text-xs text-foreground"
              >
                <option value="flash">Flash</option>
                <option value="mid">Mid</option>
                <option value="frontier">Frontier</option>
                <option value="free">Free</option>
              </select>
            </label>
            <label className="w-24 space-y-1">
              <span className="text-muted-foreground">Credit value ×</span>
              <input
                name="stretch"
                type="number"
                step="0.05"
                min="0"
                max="20"
                required
                defaultValue="1"
                className="h-8 w-full rounded-lg border border-border bg-background px-2 text-right font-mono text-xs text-foreground"
              />
            </label>
            <button
              type="submit"
              className="inline-flex h-8 items-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              Add model
            </button>
          </form>

          <div className="space-y-2 border-b border-border/60 px-3 py-3 text-xs sm:px-5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <input
                type="search"
                aria-label="Filter model deals"
                placeholder="Filter models…"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-2 sm:max-w-64"
              />
              <label className="inline-flex min-h-9 items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  ref={(element) => {
                    if (element)
                      element.indeterminate =
                        selectedVisibleCount > 0 && !allVisibleSelected;
                  }}
                  disabled={!visibleEnabled.length}
                  onChange={(event) => toggleVisible(event.target.checked)}
                />
                Select visible enabled ({visibleEnabled.length})
              </label>
              <span role="status" className="font-medium tabular-nums">
                {preview.selectedCount} selected
                {preview.selectedCount > selectedVisibleCount &&
                  ` (${preview.selectedCount - selectedVisibleCount} hidden)`}
              </span>
              {preview.selectedCount > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="min-h-9 rounded-md px-2 text-muted-foreground hover:bg-muted"
                >
                  Clear
                </button>
              )}
            </div>
            {preview.selectedCount > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted/40 p-2">
                <label className="flex min-w-0 flex-1 items-center gap-2 sm:flex-none">
                  <span>Apply to</span>
                  <select
                    value={bulkScope}
                    aria-label="Bulk credit target"
                    onChange={(event) =>
                      setBulkScope(event.target.value as BulkCreditScope)
                    }
                    className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-2"
                  >
                    <option value="paid">All paid plans</option>
                    <option value="all">All plans (including Free)</option>
                    <option value="default">
                      Default (no explicit override)
                    </option>
                    {TIERS.map((tier) => (
                      <option key={tier.id} value={tier.id}>
                        {tier.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  <span>Value ×</span>
                  <input
                    type="number"
                    aria-label="Bulk model credit value"
                    aria-invalid={!isValidCreditValueMultiplier(candidateRate)}
                    value={bulkRate}
                    onChange={(event) => setBulkRate(event.target.value)}
                    min="0"
                    max="20"
                    step="0.05"
                    className="h-9 w-20 rounded-md border border-border bg-background px-2 font-mono aria-invalid:border-destructive"
                  />
                </label>
                <button
                  type="button"
                  disabled={!canApply}
                  onClick={applyBulk}
                  className="min-h-9 rounded-md bg-foreground px-3 font-medium text-background disabled:opacity-40"
                >
                  Apply to draft
                </button>
                <p
                  aria-live="polite"
                  className="basis-full text-muted-foreground"
                >
                  {!isValidCreditValueMultiplier(candidateRate)
                    ? "Enter 0 (sponsored) or a value from 0.05 to 20."
                    : `${preview.changedModelCount} of ${preview.selectedCount} selected models · ${preview.changedRuleCount} rate rules change · ${formatCreditValueMultiplier(candidateRate)}. Save to publish.`}
                </p>
              </div>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border/60 text-muted-foreground">
                  <th className="px-5 py-2.5 font-medium">Model</th>
                  {TIERS.map((t) => (
                    <th
                      key={t.id}
                      className="px-3 py-2.5 text-center font-medium whitespace-nowrap"
                    >
                      {t.label}
                    </th>
                  ))}
                  <th className="px-3 py-2.5 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50 tabular-nums">
                {visibleDeals.length === 0 && (
                  <tr>
                    <td
                      colSpan={TIERS.length + 2}
                      className="p-5 text-muted-foreground"
                    >
                      No matching models.
                    </td>
                  </tr>
                )}
                {visibleDeals.map(({ deal, idx }) => (
                  <tr key={deal.modelId} className="hover:bg-muted/20">
                    <td className="px-5 py-3">
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          aria-label={`Select ${deal.label} for bulk credit editing`}
                          checked={
                            selectedIds.has(deal.modelId) &&
                            enabledIds.has(deal.modelId)
                          }
                          disabled={!enabledIds.has(deal.modelId)}
                          onChange={(event) =>
                            toggleModel(deal.modelId, event.target.checked)
                          }
                        />
                        <div className="font-medium text-foreground">
                          {deal.label}
                        </div>
                        {!enabledIds.has(deal.modelId) && (
                          <span className="whitespace-nowrap text-[10px] text-muted-foreground">
                            Not enabled
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] text-muted-foreground">
                        {deal.modelId}
                      </div>
                      <div className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
                        <span>Default</span>
                        <MultiplierInput
                          label={`${deal.label} default credit value`}
                          value={effectiveModelCreditMultiplier(
                            deal.defaultRule,
                          )}
                          onCommit={(value) =>
                            setConfig(
                              (prev) =>
                                prev && {
                                  ...prev,
                                  deals: prev.deals.map((item, index) =>
                                    index === idx
                                      ? {
                                          ...item,
                                          defaultRule: {
                                            ...item.defaultRule,
                                            creditValueMultiplier: value,
                                            badge:
                                              formatCreditValueMultiplier(
                                                value,
                                              ),
                                          },
                                        }
                                      : item,
                                  ),
                                },
                            )
                          }
                        />
                        <button
                          type="button"
                          title="Apply this model’s default credit value to paid plans only"
                          onClick={() =>
                            setConfig(
                              (prev) =>
                                prev && {
                                  ...prev,
                                  deals: prev.deals.map((item, index) => {
                                    if (index !== idx) return item;
                                    const value =
                                      effectiveModelCreditMultiplier(
                                        item.defaultRule,
                                      );
                                    return {
                                      ...item,
                                      byPlan: {
                                        ...item.byPlan,
                                        ...Object.fromEntries(
                                          TIERS.filter(
                                            (tier) => tier.id !== "free",
                                          ).map((tier) => [
                                            tier.id,
                                            {
                                              ...(item.byPlan[tier.id] ??
                                                item.defaultRule),
                                              creditValueMultiplier: value,
                                              badge:
                                                formatCreditValueMultiplier(
                                                  value,
                                                ),
                                            },
                                          ]),
                                        ),
                                      },
                                    };
                                  }),
                                },
                            )
                          }
                          className="rounded px-1.5 py-1 hover:bg-muted"
                        >
                          Apply to paid
                        </button>
                      </div>
                    </td>
                    {TIERS.map((tier) => {
                      const rule = deal.byPlan[tier.id] ?? deal.defaultRule;
                      return (
                        <td key={tier.id} className="px-3 py-2.5 text-center">
                          <div className="inline-flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              aria-label={`Show ${deal.label} deal on ${tier.label}`}
                              checked={rule.enabled}
                              onChange={(e) =>
                                updateRule(idx, tier.id, {
                                  enabled: e.target.checked,
                                })
                              }
                            />
                            <MultiplierInput
                              label={`${deal.label} credit value on ${tier.label}`}
                              value={effectiveModelCreditMultiplier(rule)}
                              onCommit={(value) =>
                                updateRule(idx, tier.id, {
                                  creditValueMultiplier: value,
                                })
                              }
                            />
                          </div>
                          <div className="mt-0.5 whitespace-nowrap text-[10px] text-muted-foreground">
                            {formatCreditValueMultiplier(
                              effectiveModelCreditMultiplier(rule),
                            )}
                          </div>
                        </td>
                      );
                    })}
                    <td className="px-3 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() =>
                          setConfig({
                            ...config,
                            deals: config.deals.map((item, i) => {
                              if (i !== idx) return item;
                              const value = item.modelId
                                .toLowerCase()
                                .endsWith(":free")
                                ? 0
                                : 1;
                              return {
                                ...item,
                                defaultRule: {
                                  ...item.defaultRule,
                                  creditValueMultiplier: value,
                                  badge: formatCreditValueMultiplier(value),
                                },
                                byPlan: Object.fromEntries(
                                  TIERS.map((tier) => [
                                    tier.id,
                                    {
                                      ...(item.byPlan[tier.id] ??
                                        item.defaultRule),
                                      creditValueMultiplier: value,
                                      badge: formatCreditValueMultiplier(value),
                                    },
                                  ]),
                                ),
                              };
                            }),
                          })
                        }
                        className="rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                      >
                        Reset rates
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </fieldset>
    </div>
  );
}

function MultiplierInput({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: number;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const candidate = Number(draft);
  const valid = draft.trim() !== "" && isValidCreditValueMultiplier(candidate);
  return (
    <input
      type="number"
      aria-label={label}
      aria-invalid={!valid}
      title="0 (sponsored), or 0.05–20"
      step="0.05"
      min="0"
      max="20"
      value={draft}
      onChange={(event) => {
        setDraft(event.target.value);
      }}
      onBlur={() => {
        if (!valid) setDraft(String(value));
        else if (candidate !== value) onCommit(candidate);
      }}
      className="h-7 w-14 rounded-md border border-border bg-background px-1.5 text-right font-mono text-xs text-foreground aria-invalid:border-destructive"
    />
  );
}
