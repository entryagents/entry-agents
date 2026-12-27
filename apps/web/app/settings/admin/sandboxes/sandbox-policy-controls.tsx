"use client";

import { Check, Loader2, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import type { SandboxPolicyConfig } from "@/lib/billing/sandbox-metering";

const PLAN_INCLUDED_FIELDS: Array<{
  key: keyof SandboxPolicyConfig["includedHoursByPlan"];
  label: string;
}> = [
  { key: "free", label: "Free (hard cap)" },
  { key: "sprint_weekly", label: "Sprint Weekly" },
  { key: "sprint_monthly", label: "Sprint Monthly" },
  { key: "builder_weekly", label: "Builder Weekly" },
  { key: "builder_monthly", label: "Builder Monthly" },
  { key: "scale_weekly", label: "Scale Weekly" },
  { key: "scale_monthly", label: "Scale Monthly" },
];

const IDLE_FIELDS: Array<{
  key: keyof SandboxPolicyConfig["idleDestroySeconds"];
  label: string;
}> = [
  { key: "free", label: "Free (sec)" },
  { key: "sprint", label: "Sprint (sec)" },
  { key: "builderPrimary", label: "Builder primary (sec)" },
  { key: "builderSecondary", label: "Builder secondary (sec)" },
  { key: "scalePrimary", label: "Scale primary (sec)" },
  { key: "scaleSecondary", label: "Scale secondary (sec)" },
];

export function SandboxPolicyControls() {
  const [config, setConfig] = useState<SandboxPolicyConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadConfig = async () => {
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/admin/sandbox-policy", {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { config: SandboxPolicyConfig };
      if (!json.config) throw new Error("Invalid sandbox policy response");
      setConfig(json.config);
    } catch (err) {
      setConfig(null);
      setError(
        err instanceof Error ? err.message : "Failed to load sandbox policy",
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadConfig();
  }, []);

  const handleSave = async () => {
    if (!config) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/admin/sandbox-policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      });
      const json = (await res.json().catch(() => ({}))) as {
        config?: SandboxPolicyConfig;
        error?: string;
      };
      if (!res.ok || !json.config) {
        throw new Error(json.error ?? `HTTP ${res.status}`);
      }
      setConfig(json.config);
      setNotice("Sandbox policy saved and live.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save policy");
    } finally {
      setSaving(false);
    }
  };

  if (!loading && !config) {
    return (
      <section className="rounded-xl border border-border bg-card p-5">
        <div className="flex items-center justify-between gap-2 text-sm">
          <p role="status" className="text-muted-foreground">
            Sandbox policy unavailable
          </p>
          <button
            type="button"
            className="min-h-8 text-xs underline"
            onClick={() => void loadConfig()}
          >
            Retry policy
          </button>
        </div>
      </section>
    );
  }
  if (loading || !config) {
    return (
      <section className="rounded-xl border border-border bg-card p-5">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading sandbox policy controls…</span>
        </div>
      </section>
    );
  }

  return (
    <section className="rounded-xl border border-border bg-card p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-foreground">
              Sandbox policy controls
            </h2>
          </div>
          <p className="text-xs text-muted-foreground">
            Live overflow rates, included 1-vCPU-equivalent hours, and tiered
            idle auto-destroy thresholds.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadConfig()}
            disabled={saving}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Reload</span>
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            <span>{saving ? "Saving…" : "Save policy"}</span>
          </button>
        </div>
      </div>

      {error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      ) : null}

      {/* Overflow Rates */}
      <div className="space-y-2">
        <h3 className="text-xs font-medium text-foreground">
          Balance overflow rates (cents / hour)
        </h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>1x4 · 1 vCPU · 4 GB (¢/hr)</span>
            <input
              type="number"
              min={1}
              max={500}
              value={config.standardOverflowCentsPerHour}
              onChange={(e) =>
                setConfig({
                  ...config,
                  standardOverflowCentsPerHour: Number(e.target.value) || 0,
                })
              }
              className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground tabular-nums"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>2x8 · 2 vCPU · 8 GB (¢/hr, Scale)</span>
            <input
              type="number"
              min={1}
              max={1000}
              value={config.heavyOverflowCentsPerHour}
              onChange={(e) =>
                setConfig({
                  ...config,
                  heavyOverflowCentsPerHour: Number(e.target.value) || 0,
                })
              }
              className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground tabular-nums"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>4x16 · 4 vCPU · 16 GB (¢/hr, Scale)</span>
            <input
              type="number"
              min={1}
              max={2000}
              value={config.ultraOverflowCentsPerHour ?? 48}
              onChange={(e) =>
                setConfig({
                  ...config,
                  ultraOverflowCentsPerHour: Number(e.target.value) || 0,
                })
              }
              className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground tabular-nums"
            />
          </label>
        </div>
      </div>

      {/* Included Hours */}
      <div className="space-y-2">
        <h3 className="text-xs font-medium text-foreground">
          Included $0 sandbox hours per cycle (1-vCPU-equivalent)
        </h3>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
          {PLAN_INCLUDED_FIELDS.map((field) => (
            <label
              key={field.key}
              className="flex flex-col gap-1 text-xs text-muted-foreground"
            >
              <span className="truncate">{field.label}</span>
              <input
                type="number"
                min={0}
                max={500}
                step={1}
                value={config.includedHoursByPlan[field.key] ?? 0}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    includedHoursByPlan: {
                      ...config.includedHoursByPlan,
                      [field.key]: Number(e.target.value) || 0,
                    },
                  })
                }
                className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground tabular-nums"
              />
            </label>
          ))}
        </div>
      </div>

      {/* Tiered Idle Destroy */}
      <div className="space-y-2">
        <h3 className="text-xs font-medium text-foreground">
          Tiered idle auto-destroy thresholds (seconds)
        </h3>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {IDLE_FIELDS.map((field) => (
            <label
              key={field.key}
              className="flex flex-col gap-1 text-xs text-muted-foreground"
            >
              <span className="truncate">{field.label}</span>
              <input
                type="number"
                min={30}
                max={3600}
                step={10}
                value={config.idleDestroySeconds[field.key]}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    idleDestroySeconds: {
                      ...config.idleDestroySeconds,
                      [field.key]: Number(e.target.value) || 30,
                    },
                  })
                }
                className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground tabular-nums"
              />
            </label>
          ))}
        </div>
      </div>
    </section>
  );
}
