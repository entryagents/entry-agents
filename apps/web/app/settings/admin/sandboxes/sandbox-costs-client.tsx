"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Clock,
  DollarSign,
  HardDrive,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-react";
import { SandboxPolicyControls } from "./sandbox-policy-controls";

type SandboxCostsResponse = {
  fetchedAt: string;
  retentionDays: number;
  rates: {
    vcpuPerHr: number;
    ramGibPerHr: number;
    diskGibPerHr: number;
    diskGibPerDay: number;
  };
  summary: {
    totalMachines: number;
    runningMachines: number;
    idleMachines: number;
    orphanedMachines: number;
    totalSnapshots: number;
    expiredSnapshots: number;
    orphanedSnapshots: number;
    totalSnapshotGib: number;
    vmBurnPerHrUsd: number;
    snapshotBurnPerDayUsd: number;
    projectedMonthlyVmUsd: number;
    projectedMonthlySnapshotUsd: number;
    projectedMonthlyR2Usd: number;
    projectedMonthlyTotalUsd: number;
    r2Configured: boolean;
    r2Bucket: string | null;
    r2ObjectCount: number;
    r2TotalGb: number;
    r2FreeTierGb: number;
  };
  perUser: Array<{
    username: string;
    plan: string;
    isAdmin: boolean;
    maxSnapshots: number;
    activeVms: number;
    runningVms: number;
    snapshotCount: number;
    snapshotGib: number;
    vmCostPerHr: number;
    snapshotCostPerMonth: number;
    projectedMonthlyUsd: number;
  }>;
  machines: Array<{
    id: string;
    name: string;
    status: string;
    vcpu: number;
    memoryMb: number;
    diskGb: number;
    createdAt: string | null;
    ownerUsername: string | null;
    ownerPlan: string | null;
    sessionId: string | null;
    projectName: string | null;
    isOrphaned: boolean;
    idleTier?: "primary" | "secondary" | null;
    billingMode?: "included" | "overflow" | "blocked" | null;
    computePerHr: number;
    diskPerHr: number;
    totalPerHr: number;
    projectedPerMonth: number;
  }>;
  snapshots: Array<{
    id: string;
    name: string;
    status: string;
    createdAt: string | null;
    sizeGib: number;
    isEstimatedSize: boolean;
    ageDays: number;
    daysRemaining: number;
    isExpired: boolean;
    isOrphaned: boolean;
    ownerUsername: string | null;
    ownerPlan: string | null;
    sessionCount: number;
    projectName: string | null;
    costPerDay: number;
    costPer14Days: number;
    costPerMonth: number;
  }>;
  r2Workspaces: Array<{
    key: string;
    sizeMb: number;
    lastModified: string | null;
  }>;
};

function formatUsd(amount: number, decimals = 2): string {
  return `$${amount.toFixed(decimals)}`;
}

export function SandboxCostsClient() {
  const [data, setData] = useState<SandboxCostsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/sandbox-costs", {
        cache: "no-store",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const json = (await res.json()) as SandboxCostsResponse;
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load costs");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const runAction = async (
    key: string,
    payload:
      | { action: "reap_expired" }
      | { action: "purge_all_snapshots" }
      | { action: "purge_orphaned_machines" }
      | { action: "delete_r2_object"; key: string }
      | { action: "delete_snapshot"; name: string }
      | { action: "delete_machine"; machineId: string },
    successMessage: string,
  ) => {
    setBusyKey(key);
    setActionNotice(null);
    try {
      const res = await fetch("/api/admin/sandbox-costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        deletedNames?: string[];
        deletedCount?: number;
      };
      if (!res.ok) {
        throw new Error(json.error ?? `HTTP ${res.status}`);
      }
      if (payload.action === "reap_expired") {
        setActionNotice(
          `Reaped ${json.deletedNames?.length ?? 0} expired snapshot(s)`,
        );
      } else if (payload.action === "purge_all_snapshots") {
        setActionNotice(
          `Purged ${json.deletedCount ?? 0} snapshot(s) from Boxd`,
        );
      } else if (payload.action === "purge_orphaned_machines") {
        setActionNotice(
          `Purged ${json.deletedCount ?? 0} orphaned VM(s) from Boxd`,
        );
      } else {
        setActionNotice(successMessage);
      }
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusyKey(null);
    }
  };

  if (loading && !data) {
    return (
      <div className="rounded-xl border border-border/80 bg-card p-6 text-sm text-muted-foreground">
        Loading live Boxd compute and snapshot costs...
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-6 text-sm text-destructive">
        {error}
      </div>
    );
  }

  if (!data) return null;

  const { summary } = data;

  return (
    <div className="space-y-6">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <Clock className="h-3.5 w-3.5" />
          <span>
            Updated {new Date(data.fetchedAt).toLocaleTimeString()} · Rates:
            vCPU {formatUsd(data.rates.vcpuPerHr, 3)}/hr · RAM{" "}
            {formatUsd(data.rates.ramGibPerHr, 3)}/GiB-hr · Disk{" "}
            {formatUsd(data.rates.diskGibPerDay, 4)}/GiB-day
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={
              busyKey === "purge_orphaned_machines" ||
              summary.orphanedMachines === 0
            }
            onClick={() =>
              runAction(
                "purge_orphaned_machines",
                { action: "purge_orphaned_machines" },
                "Orphaned VMs purged",
              )
            }
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:border-destructive/40 hover:text-destructive disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
            <span>
              {busyKey === "purge_orphaned_machines"
                ? "Purging VMs..."
                : `Purge orphaned VMs (${summary.orphanedMachines})`}
            </span>
          </button>
          <button
            type="button"
            disabled={
              busyKey === "purge_all_snapshots" || summary.totalSnapshots === 0
            }
            onClick={() =>
              runAction(
                "purge_all_snapshots",
                { action: "purge_all_snapshots" },
                "All snapshots purged",
              )
            }
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:border-destructive/40 hover:text-destructive disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
            <span>
              {busyKey === "purge_all_snapshots"
                ? "Purging snapshots..."
                : `Purge all snapshots (${summary.totalSnapshots})`}
            </span>
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadData()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-muted-foreground ${loading ? "animate-spin" : ""}`}
            />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {actionNotice && (
        <div className="rounded-lg border border-border bg-muted/40 px-4 py-2.5 text-xs text-foreground">
          {actionNotice}
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-xs text-destructive">
          {error}
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border/80 bg-card p-5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Live Boxd VMs</span>
            <Server className="h-4 w-4" />
          </div>
          <div className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
            {summary.totalMachines}
          </div>
          <div className="mt-1 text-xs text-muted-foreground tabular-nums">
            {summary.runningMachines} running · {summary.idleMachines} idle
            {summary.orphanedMachines > 0
              ? ` · ${summary.orphanedMachines} orphaned`
              : ""}
          </div>
        </div>

        <div className="rounded-xl border border-border/80 bg-card p-5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Live compute burn</span>
            <DollarSign className="h-4 w-4" />
          </div>
          <div className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
            {formatUsd(summary.vmBurnPerHrUsd, 4)}/hr
          </div>
          <div className="mt-1 text-xs text-muted-foreground tabular-nums">
            {formatUsd(summary.projectedMonthlyVmUsd)}/mo if steady
          </div>
        </div>

        <div className="rounded-xl border border-border/80 bg-card p-5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Cloudflare R2 storage</span>
            <HardDrive className="h-4 w-4" />
          </div>
          <div className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
            {summary.r2ObjectCount}
          </div>
          <div className="mt-1 text-xs text-muted-foreground tabular-nums">
            {summary.r2Configured
              ? `${summary.r2TotalGb.toFixed(2)} / ${summary.r2FreeTierGb} GB free · ${formatUsd(summary.projectedMonthlyR2Usd)}/mo`
              : "R2 not configured"}
          </div>
        </div>

        <div className="rounded-xl border border-border/80 bg-card p-5">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Projected monthly infra</span>
            <DollarSign className="h-4 w-4" />
          </div>
          <div className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
            {formatUsd(summary.projectedMonthlyTotalUsd)}
          </div>
          <div className="mt-1 text-xs text-muted-foreground tabular-nums">
            VMs {formatUsd(summary.projectedMonthlyVmUsd)} + R2{" "}
            {formatUsd(summary.projectedMonthlyR2Usd)}
            {summary.totalSnapshots > 0
              ? ` + Boxd snaps ${formatUsd(summary.projectedMonthlySnapshotUsd)}`
              : ""}
          </div>
        </div>
      </div>

      {/* Per-user cost & snapshot cap table */}
      <section className="rounded-xl border border-border/80 bg-card">
        <div className="border-b border-border/80 px-5 py-3.5">
          <h2 className="text-sm font-medium text-foreground">
            Per-user sandbox and snapshot usage
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Builder accounts are capped at 5 saved snapshots (14-day retention)
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border/60 text-muted-foreground">
                <th className="px-5 py-2.5 font-medium">User</th>
                <th className="px-4 py-2.5 font-medium">Plan</th>
                <th className="px-4 py-2.5 text-right font-medium">
                  Active VMs
                </th>
                <th className="px-4 py-2.5 text-right font-medium">
                  Snapshots
                </th>
                <th className="px-4 py-2.5 text-right font-medium">Storage</th>
                <th className="px-5 py-2.5 text-right font-medium">
                  Est. monthly
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50 tabular-nums">
              {data.perUser.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-5 py-6 text-center text-muted-foreground"
                  >
                    No active VMs or saved snapshots
                  </td>
                </tr>
              ) : (
                data.perUser.map((u) => (
                  <tr key={u.username} className="hover:bg-muted/20">
                    <td className="px-5 py-2.5 font-medium text-foreground">
                      {u.username}
                      {u.isAdmin ? (
                        <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                          admin
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {u.plan}
                    </td>
                    <td className="px-4 py-2.5 text-right text-foreground">
                      {u.activeVms} ({u.runningVms} running)
                    </td>
                    <td className="px-4 py-2.5 text-right text-foreground">
                      <span
                        className={
                          u.snapshotCount >= u.maxSnapshots
                            ? "font-medium text-amber-600 dark:text-amber-400"
                            : ""
                        }
                      >
                        {u.snapshotCount} / {u.maxSnapshots}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right text-muted-foreground">
                      {u.snapshotGib.toFixed(1)} GiB
                    </td>
                    <td className="px-5 py-2.5 text-right font-medium text-foreground">
                      {formatUsd(u.projectedMonthlyUsd)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Live Admin Sandbox Policy Controls */}
      <SandboxPolicyControls />

      {/* Live Boxd VMs */}
      <section className="rounded-xl border border-border/80 bg-card">
        <div className="border-b border-border/80 px-5 py-3.5">
          <h2 className="text-sm font-medium text-foreground">
            Live Boxd machines ({data.machines.length})
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border/60 text-muted-foreground">
                <th className="px-5 py-2.5 font-medium">Machine</th>
                <th className="px-4 py-2.5 font-medium">Owner</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 font-medium">Spec</th>
                <th className="px-4 py-2.5 font-medium">Mode / Tier</th>
                <th className="px-4 py-2.5 text-right font-medium">Rate</th>
                <th className="px-5 py-2.5 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50 tabular-nums">
              {data.machines.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-5 py-6 text-center text-muted-foreground"
                  >
                    No live Boxd machines
                  </td>
                </tr>
              ) : (
                data.machines.map((m) => (
                  <tr key={m.id} className="hover:bg-muted/20">
                    <td className="px-5 py-2.5 font-mono text-[11px] text-foreground">
                      {m.name}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {m.ownerUsername ? (
                        <span>
                          {m.ownerUsername}
                          {m.projectName ? ` · ${m.projectName}` : ""}
                        </span>
                      ) : (
                        <span className="text-amber-600 dark:text-amber-400">
                          Orphaned
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-foreground">{m.status}</td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      <span
                        className={
                          m.vcpu >= 2
                            ? "font-medium text-emerald-600 dark:text-emerald-400"
                            : ""
                        }
                      >
                        {m.vcpu} vCPU
                      </span>{" "}
                      · {(m.memoryMb / 1024).toFixed(0)} GiB · {m.diskGb} GB
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {m.billingMode ? (
                          <span
                            className={`inline-flex rounded px-1.5 py-0.5 text-[11px] font-medium ${
                              m.billingMode === "overflow"
                                ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                                : m.billingMode === "blocked"
                                  ? "bg-destructive/15 text-destructive"
                                  : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                            }`}
                          >
                            {m.billingMode}
                          </span>
                        ) : null}
                        {m.idleTier ? (
                          <span className="inline-flex rounded border border-border/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            {m.idleTier}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-right text-foreground">
                      {formatUsd(m.totalPerHr, 4)}/hr
                    </td>
                    <td className="px-5 py-2.5 text-right">
                      <button
                        type="button"
                        disabled={busyKey === `vm:${m.id}`}
                        onClick={() =>
                          runAction(
                            `vm:${m.id}`,
                            { action: "delete_machine", machineId: m.id },
                            `Deleted machine ${m.name}`,
                          )
                        }
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive disabled:opacity-50"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>Delete</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Live Boxd Snapshots */}
      <section className="rounded-xl border border-border/80 bg-card">
        <div className="border-b border-border/80 px-5 py-3.5">
          <h2 className="text-sm font-medium text-foreground">
            Saved Boxd snapshots ({data.snapshots.length})
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border/60 text-muted-foreground">
                <th className="px-5 py-2.5 font-medium">Snapshot</th>
                <th className="px-4 py-2.5 font-medium">Owner</th>
                <th className="px-4 py-2.5 text-right font-medium">Size</th>
                <th className="px-4 py-2.5 text-right font-medium">
                  Retention
                </th>
                <th className="px-4 py-2.5 text-right font-medium">
                  Cost (14d)
                </th>
                <th className="px-5 py-2.5 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50 tabular-nums">
              {data.snapshots.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-5 py-6 text-center text-muted-foreground"
                  >
                    No saved snapshots on Boxd
                  </td>
                </tr>
              ) : (
                data.snapshots.map((s) => (
                  <tr key={s.id} className="hover:bg-muted/20">
                    <td className="px-5 py-2.5 font-mono text-[11px] text-foreground">
                      {s.name}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {s.ownerUsername ? (
                        <span>
                          {s.ownerUsername}
                          {s.projectName ? ` · ${s.projectName}` : ""}
                        </span>
                      ) : (
                        <span className="text-amber-600 dark:text-amber-400">
                          Orphaned
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right text-muted-foreground">
                      {s.sizeGib.toFixed(2)} GiB
                      {s.isEstimatedSize ? " (est)" : ""}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {s.isExpired ? (
                        <span className="text-destructive">Expired</span>
                      ) : (
                        <span className="text-foreground">
                          {s.daysRemaining.toFixed(1)}d left
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right text-foreground">
                      {formatUsd(s.costPer14Days, 3)}
                    </td>
                    <td className="px-5 py-2.5 text-right">
                      <button
                        type="button"
                        disabled={busyKey === `snap:${s.name}`}
                        onClick={() =>
                          runAction(
                            `snap:${s.name}`,
                            { action: "delete_snapshot", name: s.name },
                            `Deleted snapshot ${s.name}`,
                          )
                        }
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive disabled:opacity-50"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>Delete</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
      {/* Cloudflare R2 Workspaces */}
      <section className="rounded-xl border border-border/80 bg-card">
        <div className="border-b border-border/80 px-5 py-3.5">
          <h2 className="text-sm font-medium text-foreground">
            Cloudflare R2 workspaces ({data.r2Workspaces.length})
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Bucket {summary.r2Bucket ?? "unconfigured"} ·{" "}
            {summary.r2TotalGb.toFixed(3)} GB used of {summary.r2FreeTierGb} GB
            free tier ($0.015/GB-mo above 10 GB)
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border/60 text-muted-foreground">
                <th className="px-5 py-2.5 font-medium">Archive key</th>
                <th className="px-4 py-2.5 text-right font-medium">Size</th>
                <th className="px-4 py-2.5 text-right font-medium">
                  Last saved
                </th>
                <th className="px-5 py-2.5 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50 tabular-nums">
              {data.r2Workspaces.length === 0 ? (
                <tr>
                  <td
                    colSpan={4}
                    className="px-5 py-6 text-center text-muted-foreground"
                  >
                    No workspace archives in Cloudflare R2 yet
                  </td>
                </tr>
              ) : (
                data.r2Workspaces.map((obj) => (
                  <tr key={obj.key} className="hover:bg-muted/20">
                    <td className="px-5 py-2.5 font-mono text-[11px] text-foreground">
                      {obj.key}
                    </td>
                    <td className="px-4 py-2.5 text-right text-muted-foreground">
                      {obj.sizeMb.toFixed(2)} MB
                    </td>
                    <td className="px-4 py-2.5 text-right text-muted-foreground">
                      {obj.lastModified
                        ? new Date(obj.lastModified).toLocaleString()
                        : "—"}
                    </td>
                    <td className="px-5 py-2.5 text-right">
                      <button
                        type="button"
                        disabled={busyKey === `r2:${obj.key}`}
                        onClick={() =>
                          runAction(
                            `r2:${obj.key}`,
                            { action: "delete_r2_object", key: obj.key },
                            `Deleted R2 archive ${obj.key}`,
                          )
                        }
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive disabled:opacity-50"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>Delete</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
