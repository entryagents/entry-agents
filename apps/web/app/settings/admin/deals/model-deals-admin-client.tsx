"use client";

import { useCallback, useEffect, useState } from "react";
import { RotateCcw, Save, Server } from "lucide-react";
import Link from "next/link";
import type { DealPlanTier, ModelDealsConfig } from "@/lib/billing/model-deals";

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

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/model-deals", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setConfig((await res.json()) as ModelDealsConfig);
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
      setNotice("Saved model deals and auto-route settings live");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch("/api/admin/model-deals", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset: true }),
      });
      const json = (await res.json()) as {
        config?: ModelDealsConfig;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      if (json.config) setConfig(json.config);
      setNotice("Reset to default model deals");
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

  const updateRule = (
    modelIdx: number,
    tier: DealPlanTier,
    patch: { enabled?: boolean; stretchMultiplier?: number },
  ) => {
    setConfig((prev) => {
      if (!prev) return prev;
      const nextDeals = prev.deals.map((deal, idx) => {
        if (idx !== modelIdx) return deal;
        const current = deal.byPlan[tier] ?? deal.defaultRule;
        const nextMult = patch.stretchMultiplier ?? current.stretchMultiplier;
        return {
          ...deal,
          byPlan: {
            ...deal.byPlan,
            [tier]: {
              ...current,
              ...patch,
              badge:
                nextMult === 0
                  ? "Free ($0)"
                  : nextMult === 1
                    ? "1x"
                    : `${nextMult}x Stretch`,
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
          Formula: billed_cost = stretch === 0 ? 0 : gateway_cost / stretch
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

      {/* Smart Auto-Route Settings */}
      <section className="rounded-xl border border-border/80 bg-card p-5">
        <h2 className="text-sm font-medium text-foreground">
          Smart Auto-Route (Planner + Flash executor)
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Routes step 0 of multi-step paid coding tasks to the planner, pins
          execution steps to Flash for cache hits, and swaps Flash model during
          DeepSeek peak UTC hours.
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
            <span className="text-muted-foreground">Off-peak Flash model</span>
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
            <span className="text-muted-foreground">Peak UTC Flash model</span>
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
              Per-plan model deals and stretch multipliers
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              0 = free ($0 billed), 1.0 = pass-through, 2.5 = 2.5x credit
              stretch. Changes go live immediately across billing and pricing.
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
            const baseStretch = Number(formData.get("stretch") ?? "1") || 0;
            if (!rawId) return;
            if (config.deals.some((d) => d.modelId === rawId)) {
              setError(`Model "${rawId}" is already in the table`);
              return;
            }
            const defaultRule = {
              enabled: true,
              stretchMultiplier: baseStretch,
              badge:
                baseStretch === 0
                  ? "Free ($0)"
                  : baseStretch === 1
                    ? "1x"
                    : `${baseStretch}x Stretch`,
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
            <span className="text-muted-foreground">Default stretch</span>
            <input
              name="stretch"
              type="number"
              step="0.1"
              min="0"
              max="20"
              defaultValue="1.5"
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
              {config.deals.map((deal, idx) => (
                <tr key={deal.modelId} className="hover:bg-muted/20">
                  <td className="px-5 py-3">
                    <div className="font-medium text-foreground">
                      {deal.label}
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      {deal.modelId}
                    </div>
                  </td>
                  {TIERS.map((tier) => {
                    const rule = deal.byPlan[tier.id] ?? deal.defaultRule;
                    return (
                      <td key={tier.id} className="px-3 py-2.5 text-center">
                        <div className="inline-flex items-center gap-1.5">
                          <input
                            type="checkbox"
                            aria-label={`Enable ${deal.label} on ${tier.label}`}
                            checked={rule.enabled}
                            onChange={(e) =>
                              updateRule(idx, tier.id, {
                                enabled: e.target.checked,
                              })
                            }
                          />
                          <input
                            type="number"
                            step="0.1"
                            min="0"
                            max="20"
                            disabled={!rule.enabled}
                            value={rule.stretchMultiplier}
                            onChange={(e) =>
                              updateRule(idx, tier.id, {
                                stretchMultiplier: Number(e.target.value) || 0,
                              })
                            }
                            className="h-7 w-14 rounded-md border border-border bg-background px-1.5 text-right font-mono text-xs text-foreground disabled:opacity-40"
                          />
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
                          deals: config.deals.filter((_, i) => i !== idx),
                        })
                      }
                      className="rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
