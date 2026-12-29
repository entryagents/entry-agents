"use client";

import { useCallback, useEffect, useState } from "react";
import { Clock, HardDrive, RefreshCw, Server, Trash2 } from "lucide-react";
import type { BoxdCostPresentation } from "@/lib/sandbox/boxd-cost-presentation";
import { SandboxPolicyControls } from "./sandbox-policy-controls";

type SandboxCostsResponse = {
  fetchedAt: string;
  retentionDays: number;
  summary: {
    totalMachines: number;
    hostingMachines?: number;
    machineInventoryAvailable?: boolean;
    snapshotInventoryAvailable?: boolean;
    r2InventoryAvailable?: boolean;
    runningMachines: number;
    idleMachines: number;
    orphanedMachines: number;
    totalSnapshots: number;
    expiredSnapshots: number;
    orphanedSnapshots: number;
    totalSnapshotGib: number;
    projectedMonthlyR2Usd: number;
    r2Configured: boolean;
    r2Bucket: string | null;
    r2ObjectCount: number;
    r2TotalGb: number;
    r2FreeTierGb: number;
  };
  retainedCapacity?: Array<
    import("@/lib/sandbox/retained-capacity-diagnostics").RetainedCapacityDiagnostic
  >;
  perUser: Array<{
    username: string;
    plan: string;
    isAdmin: boolean;
    maxSnapshots: number;
    activeVms: number;
    runningVms: number;
    snapshotCount: number;
    snapshotGib: number;
  }>;
  machines: Array<{
    id: string;
    name: string;
    status: string;
    vcpu: number | null;
    memoryMb: number | null;
    diskGb: number | null;
    createdAt: string | null;
    ownerUsername: string | null;
    ownerPlan: string | null;
    sessionId: string | null;
    projectName: string | null;
    isOrphaned: boolean;
    isHosting?: boolean;
    idleTier?: "primary" | "secondary" | null;
    billingMode?: "included" | "overflow" | "blocked" | null;
  }>;
  snapshots: Array<{
    id: string;
    name: string;
    status: string;
    createdAt: string | null;
    sizeGib: number | null;
    isEstimatedSize: boolean;
    ageDays: number;
    daysRemaining: number;
    isExpired: boolean;
    isOrphaned: boolean;
    ownerUsername: string | null;
    ownerPlan: string | null;
    sessionCount: number;
    projectName: string | null;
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

type ProviderCostsResponse = {
  provider: (BoxdCostPresentation & { attributionAvailable: boolean }) | null;
  window: { start: string; end: string };
  retailDebitCents: number | null;
  configured: boolean;
};

function formatProviderMoney(
  micro: number,
  currency: "usd" | "eur",
  decimals = 2,
) {
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(micro / 1_000_000);
}

function ProviderCosts({
  data,
  loading,
}: {
  data: ProviderCostsResponse | null;
  loading: boolean;
}) {
  const p = data?.provider;
  const money = (n: number, decimals = 2) =>
    p && Number.isSafeInteger(n)
      ? formatProviderMoney(n, p.currency, decimals)
      : "—";
  return (
    <section className="rounded-xl border border-border/80 bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
        <div>
          <h2 className="text-sm font-medium text-foreground">
            Boxd provider costs
          </h2>
          <p className="mt-0.5 text-[11px] text-muted-foreground sm:text-xs">
            {data
              ? `${new Date(data.window.start).toLocaleDateString("en", { month: "short", day: "numeric", timeZone: "UTC" })} – ${new Date(data.window.end).toLocaleDateString("en", { month: "short", day: "numeric", timeZone: "UTC" })} · UTC · month to date`
              : "Month to date"}
          </p>
        </div>
        {p ? (
          <span className="text-[11px] text-muted-foreground sm:text-xs">
            {p.currency.toUpperCase()} ·{" "}
            {p.meteringComplete ? "Metered through window" : "Metering pending"}
          </span>
        ) : null}
      </div>
      <div className="grid grid-cols-3 divide-x divide-border/60">
        <div className="min-w-0 px-2.5 py-2.5 sm:px-4 sm:py-3">
          <p className="text-[11px] text-muted-foreground sm:text-xs">
            Metered estimate
          </p>
          <p className="mt-1 text-base font-medium tabular-nums sm:text-xl">
            {p ? money(p.totalCostMicro) : loading ? "Loading…" : "Unavailable"}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground sm:text-xs">
            Current provider rates
          </p>
        </div>
        <div className="min-w-0 px-2.5 py-2.5 sm:px-4 sm:py-3">
          <p className="text-[11px] text-muted-foreground sm:text-xs">
            Posted Boxd charges
          </p>
          <p className="mt-1 text-base font-medium tabular-nums sm:text-xl">
            {p && p.charges.amountMicro !== null
              ? money(p.charges.amountMicro)
              : "—"}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground sm:text-xs">
            {p?.charges.status === "partial"
              ? "Partial ledger · not total"
              : p?.charges.status === "complete"
                ? "Org usage charges"
                : "Ledger unavailable"}
          </p>
        </div>
        <div className="min-w-0 px-2.5 py-2.5 sm:px-4 sm:py-3">
          <p className="text-[11px] text-muted-foreground sm:text-xs">
            Entry overflow booked
          </p>
          <p className="mt-1 text-base font-medium tabular-nums sm:text-xl">
            {data?.retailDebitCents != null
              ? formatUsd(data.retailDebitCents / 100)
              : "—"}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground sm:text-xs">
            USD credit debits, not provider cost
          </p>
        </div>
      </div>
      {p ? (
        <>
          <div className="border-t border-border/60 px-4 py-2 text-[11px] text-muted-foreground sm:text-xs tabular-nums">
            vCPU {money(p.rates.vcpuHourMicro, 6)}/h · RAM{" "}
            {money(p.rates.ramGibHourMicro, 6)}/GiB-h · Disk{" "}
            {money(p.rates.diskGibHourMicro, 6)}/GiB-h
          </div>
          <div className="overflow-x-auto">
            <table className="w-full whitespace-nowrap text-xs tabular-nums">
              <thead className="border-y border-border/60 text-left text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Allocation</th>
                  <th className="px-3 py-2 text-right font-medium">vCPU-h</th>
                  <th className="px-3 py-2 text-right font-medium">
                    RAM estimate
                  </th>
                  <th className="px-3 py-2 text-right font-medium">
                    Disk estimate
                  </th>
                  <th className="px-4 py-2 text-right font-medium">Estimate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {(
                  [
                    ["workspace", "Tracked workspaces"],
                    ["hosting", "Entry hosting"],
                    ["unattributed", "Unattributed"],
                  ] as const
                ).map(([key, label]) => {
                  const g = p.groups[key];
                  return (
                    <tr key={key}>
                      <td className="px-4 py-2.5">
                        <span className="font-medium">{label}</span>
                        <span className="ml-1.5 text-muted-foreground">
                          {g.count.toLocaleString()}{" "}
                          {g.count === 1 ? "VM" : "VMs"}
                          {g.deletedCount
                            ? ` · ${g.deletedCount.toLocaleString()} deleted`
                            : ""}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div>
                          {money(
                            Math.round(g.vcpuHours * p.rates.vcpuHourMicro),
                            4,
                          )}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {g.vcpuHours.toFixed(2)} vCPU-h
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div>
                          {money(
                            Math.round(g.ramGibHours * p.rates.ramGibHourMicro),
                            4,
                          )}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {g.ramGibHours.toFixed(2)} GiB-h
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div>
                          {money(
                            Math.round(
                              g.diskGibHours * p.rates.diskGibHourMicro,
                            ),
                            4,
                          )}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {g.diskGibHours.toFixed(2)} GiB-h
                        </div>
                      </td>
                      <td className="px-4 py-2 text-right font-medium">
                        {money(g.costMicro, 4)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="border-t border-border/60 px-4 py-2 text-[11px] text-muted-foreground sm:text-xs">
            Deleted VMs:{" "}
            {money(
              Object.values(p.groups).reduce(
                (sum, g) => sum + g.deletedCostMicro,
                0,
              ),
              4,
            )}{" "}
            included in estimates.{" "}
            {p.attributionAvailable
              ? "Unattributed machines lack an exact owner match."
              : "Workspace attribution unavailable."}{" "}
            Components use hours × rates. Posted charges overlap estimates.
          </p>
        </>
      ) : !loading ? (
        <p className="border-t border-border/60 px-4 py-2 text-[11px] text-muted-foreground sm:text-xs">
          {data && !data.configured
            ? "Boxd billing scope and hosting machine are not configured."
            : "Provider telemetry unavailable. No cost is inferred."}
        </p>
      ) : null}
    </section>
  );
}

export function SandboxCostsClient() {
  const [data, setData] = useState<SandboxCostsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [providerData, setProviderData] =
    useState<ProviderCostsResponse | null>(null);
  const [providerLoading, setProviderLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const loadProvider = useCallback(async () => {
    setProviderLoading(true);
    try {
      const res = await fetch("/api/admin/boxd-provider-costs", {
        cache: "no-store",
      });
      if (!res.ok) throw new Error("Unavailable");
      setProviderData((await res.json()) as ProviderCostsResponse);
    } catch {
      setProviderData(null);
    } finally {
      setProviderLoading(false);
    }
  }, []);
  const loadData = useCallback(async () => {
    void loadProvider();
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
  }, [loadProvider]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const runAction = async (
    key: string,
    payload:
      | { action: "reap_expired" }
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
      };
      if (!res.ok) {
        throw new Error(json.error ?? `HTTP ${res.status}`);
      }
      if (payload.action === "reap_expired") {
        setActionNotice(
          `Reaped ${json.deletedNames?.length ?? 0} expired snapshot(s)`,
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
      <div className="space-y-3">
        <ProviderCosts data={providerData} loading={providerLoading} />
        <div className="rounded-xl border border-border/80 bg-card p-4 text-sm text-muted-foreground">
          Loading sandbox inventory…
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="space-y-3">
        <ProviderCosts data={providerData} loading={providerLoading} />
        <div className="rounded-xl border border-border/80 bg-card p-4 text-sm text-muted-foreground">
          {error}
        </div>
      </div>
    );
  }

  if (!data) return null;

  const { summary } = data;
  const provider = providerData?.provider;
  const liveCosts = new Map(provider?.liveCosts.map((m) => [m.id, m]));

  return (
    <div className="space-y-6">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <Clock className="h-3.5 w-3.5" />
          <span>
            Updated{" "}
            {new Date(data.fetchedAt).toLocaleTimeString(undefined, {
              hour: "2-digit",
              minute: "2-digit",
            })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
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

      <p className="text-xs leading-relaxed text-muted-foreground">
        Bulk snapshot and orphaned VM deletion is disabled. Verified workspace
        ownership and backups are required before recovery deletion.
      </p>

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

      <ProviderCosts data={providerData} loading={providerLoading} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-border/80 bg-card px-4 py-3">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Non-host VM inventory</span>
            <Server className="h-4 w-4" />
          </div>
          <div className="mt-1 text-xl font-medium tabular-nums">
            {summary.machineInventoryAvailable === false
              ? "Unavailable"
              : summary.totalMachines}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {summary.machineInventoryAvailable !== false
              ? `${summary.runningMachines} running · ${summary.idleMachines} idle · ${summary.hostingMachines ?? 0} hosting excluded`
              : "Provider inventory unavailable"}
          </div>
        </div>
        <div className="rounded-xl border border-border/80 bg-card px-4 py-3">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Cloudflare R2 storage</span>
            <HardDrive className="h-4 w-4" />
          </div>
          <div className="mt-1 text-xl font-medium tabular-nums">
            {summary.r2InventoryAvailable === false
              ? "Unavailable"
              : summary.r2ObjectCount}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {summary.r2Configured && summary.r2InventoryAvailable !== false
              ? `${summary.r2TotalGb.toFixed(2)} GB · ${formatUsd(summary.projectedMonthlyR2Usd)}/mo storage estimate`
              : "R2 inventory unavailable"}
          </div>
        </div>
      </div>
      {data.retainedCapacity?.length ? (
        <details className="rounded-xl border border-border bg-card p-4">
          <summary className="cursor-pointer text-sm font-medium">
            Retained workspace references · capacity diagnostics
          </summary>
          <p className="mt-2 text-xs text-muted-foreground">
            Plan VM/vCPU limits are separate from Boxd organization capacity. An
            unlisted ID is not verified deleted; admission may retain it until
            recovery is proven. Counts exclude pending queue reservations.
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3 font-medium">Owner</th>
                  <th className="py-2 pr-3 font-medium">Boxd IDs</th>
                  <th className="py-2 pr-3 font-medium">Listed / unlisted</th>
                  <th className="py-2 pr-3 font-medium">Unbound names</th>
                  <th className="py-2 pr-3 font-medium">Unknown size</th>
                  <th className="py-2 pr-3 font-medium">Retired refs</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {data.retainedCapacity.map((owner) => (
                  <tr key={owner.userId}>
                    <td className="py-2 pr-3">
                      {owner.username}
                      <span className="block text-muted-foreground">
                        Plan cap: {owner.localMaxVms} VMs /{" "}
                        {owner.localMaxVcpus} vCPUs
                      </span>
                      {owner.protectedHostingRefs ? (
                        <span className="block text-muted-foreground">
                          Protected host reference
                        </span>
                      ) : null}
                      {owner.conflictingOwnerIds ? (
                        <span className="block text-muted-foreground">
                          Conflicting owner reference
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2 pr-3 tabular-nums">
                      {owner.exactBoxdIds}
                    </td>
                    <td className="py-2 pr-3 tabular-nums">
                      {owner.listedExactIds === null
                        ? "Unavailable"
                        : `${owner.listedExactIds} / ${owner.unlistedExactIds}`}
                    </td>
                    <td className="py-2 pr-3 tabular-nums">
                      {owner.unresolvedBoxdNames}
                    </td>
                    <td className="py-2 pr-3 tabular-nums">
                      {owner.unknownBoxdSize}
                    </td>
                    <td className="py-2 pr-3 tabular-nums">
                      {owner.retiredSessionRefs}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
      {/* Per-user cost & snapshot cap table */}
      <section className="rounded-xl border border-border/80 bg-card">
        <div className="border-b border-border/80 px-5 py-3.5">
          <h2 className="text-sm font-medium text-foreground">
            Per-user sandbox and snapshot usage
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Live workspace and saved snapshot inventory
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
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50 tabular-nums">
              {data.perUser.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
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
                <th className="px-4 py-2.5 text-right font-medium">
                  MTD estimate
                </th>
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
                    {summary.machineInventoryAvailable === false
                      ? "Machine inventory unavailable"
                      : "No live Boxd machines"}
                  </td>
                </tr>
              ) : (
                data.machines.map((m) => (
                  <tr key={m.id} className="hover:bg-muted/20">
                    <td className="px-5 py-2.5 font-mono text-[11px] text-foreground">
                      {m.name}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {m.isHosting ? (
                        <span className="font-medium text-foreground">
                          Entry hosting
                        </span>
                      ) : m.ownerUsername ? (
                        <span>
                          {m.ownerUsername}
                          {m.projectName ? ` · ${m.projectName}` : ""}
                        </span>
                      ) : (
                        <span className="text-amber-600 dark:text-amber-400">
                          Unattributed
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-foreground">{m.status}</td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      <span
                        className={
                          (m.vcpu ?? 0) >= 2
                            ? "font-medium text-emerald-600 dark:text-emerald-400"
                            : ""
                        }
                      >
                        {m.vcpu ?? "—"} vCPU
                      </span>{" "}
                      ·{" "}
                      {m.memoryMb === null
                        ? "—"
                        : (m.memoryMb / 1024).toFixed(0)}{" "}
                      GiB · {m.diskGb === null ? "—" : m.diskGb.toFixed(0)} GiB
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
                      {provider && liveCosts.has(m.id)
                        ? formatProviderMoney(
                            liveCosts.get(m.id)!.costMicro,
                            provider.currency,
                            4,
                          )
                        : "—"}
                    </td>
                    <td className="px-5 py-2.5 text-right">
                      <button
                        type="button"
                        disabled={m.isHosting || busyKey === `vm:${m.id}`}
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
                        <span>{m.isHosting ? "Protected" : "Delete"}</span>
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

                <th className="px-5 py-2.5 text-right font-medium">
                  Protection
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50 tabular-nums">
              {data.snapshots.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-5 py-6 text-center text-muted-foreground"
                  >
                    {summary.snapshotInventoryAvailable === false
                      ? "Snapshot inventory unavailable"
                      : "No saved snapshots on Boxd"}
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
                          Unattributed
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right text-muted-foreground">
                      {s.sizeGib === null
                        ? "Unavailable"
                        : `${s.sizeGib.toFixed(2)} GiB`}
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

                    <td className="px-5 py-2.5 text-right">
                      <span className="text-[11px] text-muted-foreground">
                        Verification required
                      </span>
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
                <th className="px-5 py-2.5 text-right font-medium">
                  Protection
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50 tabular-nums">
              {data.r2Workspaces.length === 0 ? (
                <tr>
                  <td
                    colSpan={4}
                    className="px-5 py-6 text-center text-muted-foreground"
                  >
                    {summary.r2InventoryAvailable === false
                      ? "Archive inventory unavailable"
                      : "No workspace archives in Cloudflare R2 yet"}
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
                      <span className="text-[11px] text-muted-foreground">
                        {obj.key.includes("/verified/")
                          ? "Protected"
                          : "Verification required"}
                      </span>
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
