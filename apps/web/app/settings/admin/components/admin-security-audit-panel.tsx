"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  Download,
  Globe,
  KeyRound,
  Network,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import type { AdminSecurityAuditPayload } from "@/lib/db/admin-security-audit";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatShortDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function AdminSecurityAuditPanel() {
  const [data, setData] = useState<AdminSecurityAuditPayload | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/security-audit", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: AdminSecurityAuditPayload | null) => {
        if (!cancelled && json) setData(json);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading && !data) {
    return <div className="h-48 rounded-xl border border-border bg-card p-4" />;
  }

  if (!data) return null;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Active auth sessions
            </span>
            <KeyRound
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.activeAuthSessions)}
          </p>
          <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
            {formatCount(data.uniqueActiveIps)} unique IPs
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Shared IP clusters
            </span>
            <Network
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p
            className={`mt-2 font-mono text-2xl font-medium tabular-nums ${
              data.sharedIpClusters.length > 0
                ? "text-amber-600 dark:text-amber-400"
                : "text-foreground"
            }`}
          >
            {formatCount(data.sharedIpClusters.length)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            IPs used by 2+ distinct accounts
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Multi-country accounts
            </span>
            <Globe className="size-4 text-muted-foreground" strokeWidth={1.5} />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.multiCountryUsers.length)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Users seen across 2+ countries
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Admin accounts
            </span>
            <ShieldCheck
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
          </div>
          <p className="mt-2 font-mono text-2xl font-medium tabular-nums text-foreground">
            {formatCount(data.adminAccounts.length)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Accounts with elevated privileges
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Shared IP clusters */}
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-6">
          <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <ShieldAlert
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <div>
                <h3 className="text-sm font-medium text-foreground">
                  Multi-account IP clusters
                </h3>
                <p className="text-xs text-muted-foreground">
                  Shared IP addresses across multiple user accounts
                </p>
              </div>
            </div>
            {data.sharedIpClusters.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const header = [
                    "ip_address",
                    "account_count",
                    "usernames",
                    "country",
                    "last_seen_at",
                  ];
                  const csvRows = [
                    header.join(","),
                    ...data.sharedIpClusters.map((c) =>
                      [
                        JSON.stringify(c.ipAddress),
                        c.accountCount,
                        JSON.stringify(c.usernames.join("; ")),
                        JSON.stringify(c.country ?? ""),
                        c.lastSeenAt ?? "",
                      ].join(","),
                    ),
                  ];
                  const blob = new Blob([csvRows.join("\n")], {
                    type: "text/csv;charset=utf-8",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `entry-shared-ip-clusters-${new Date().toISOString().slice(0, 10)}.csv`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
              >
                <Download className="size-3.5" strokeWidth={1.5} />
                Export CSV
              </button>
            ) : null}
          </div>

          {data.sharedIpClusters.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              No shared IP clusters detected
            </div>
          ) : (
            <div className="max-h-64 overflow-x-auto overflow-y-auto">
              <table className="w-full min-w-[420px] text-left text-xs">
                <thead className="sticky top-0 border-b border-border bg-muted/30 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">IP address</th>
                    <th className="px-3 py-2 font-medium">Accounts</th>
                    <th className="px-3 py-2 font-medium">Country</th>
                    <th className="px-4 py-2 text-right font-medium">Seen</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {data.sharedIpClusters.map((c) => (
                    <tr key={c.ipAddress} className="hover:bg-muted/20">
                      <td className="px-4 py-2 font-mono text-foreground">
                        {c.ipAddress}
                      </td>
                      <td className="px-3 py-2">
                        <span className="font-mono font-medium tabular-nums text-amber-600 dark:text-amber-400">
                          {formatCount(c.accountCount)}
                        </span>
                        <div className="mt-0.5 flex flex-wrap gap-1">
                          {c.usernames.slice(0, 4).map((name, idx) => {
                            const uid = c.userIds[idx];
                            return uid ? (
                              <Link
                                key={uid}
                                href={`/settings/admin/users/${uid}`}
                                className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-foreground hover:underline"
                              >
                                {name}
                              </Link>
                            ) : (
                              <span
                                key={name}
                                className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                              >
                                {name}
                              </span>
                            );
                          })}
                        </div>
                      </td>
                      <td className="px-3 py-2 font-mono text-muted-foreground">
                        {c.country ?? "—"}
                      </td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums text-muted-foreground">
                        {formatShortDate(c.lastSeenAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Admin accounts roster */}
        <div className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-6">
          <div className="flex items-center gap-2 border-b border-border px-4 py-3">
            <ShieldCheck
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                Admin accounts &amp; last access
              </h3>
              <p className="text-xs text-muted-foreground">
                Privileged accounts with their last observed IP and location
              </p>
            </div>
          </div>

          <div className="max-h-64 overflow-x-auto overflow-y-auto">
            <table className="w-full min-w-[420px] text-left text-xs">
              <thead className="sticky top-0 border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Admin</th>
                  <th className="px-3 py-2 font-medium">Last IP</th>
                  <th className="px-3 py-2 font-medium">Location</th>
                  <th className="px-4 py-2 text-right font-medium">Login</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {data.adminAccounts.map((a) => (
                  <tr key={a.id} className="hover:bg-muted/20">
                    <td className="px-4 py-2">
                      <Link
                        href={`/settings/admin/users/${a.id}`}
                        className="font-medium text-foreground hover:underline"
                      >
                        {a.username}
                      </Link>
                      {a.email ? (
                        <div className="text-[11px] text-muted-foreground">
                          {a.email}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 font-mono tabular-nums text-muted-foreground">
                      {a.lastIpAddress ?? "—"}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {[a.lastCity, a.lastCountry].filter(Boolean).join(", ") ||
                        "—"}
                    </td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums text-muted-foreground">
                      {formatShortDate(a.lastLoginAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {data.multiCountryUsers.length > 0 ? (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <Globe
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
              <div>
                <h3 className="text-sm font-medium text-foreground">
                  Multi-country access (
                  {formatCount(data.multiCountryUsers.length)})
                </h3>
                <p className="text-xs text-muted-foreground">
                  Accounts authenticated from two or more distinct countries
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                const header = [
                  "user_id",
                  "username",
                  "email",
                  "countries",
                  "last_seen_at",
                ];
                const csvRows = [
                  header.join(","),
                  ...data.multiCountryUsers.map((u) =>
                    [
                      u.userId,
                      JSON.stringify(u.username),
                      JSON.stringify(u.email ?? ""),
                      JSON.stringify(u.countries.join("; ")),
                      u.lastSeenAt ?? "",
                    ].join(","),
                  ),
                ];
                const blob = new Blob([csvRows.join("\n")], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `entry-multi-country-users-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <Download className="size-3.5" strokeWidth={1.5} />
              Export CSV
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[480px] text-left text-xs">
              <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">User</th>
                  <th className="px-3 py-2 font-medium">Countries</th>
                  <th className="px-4 py-2 text-right font-medium">
                    Last seen
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {data.multiCountryUsers.map((u) => (
                  <tr key={u.userId} className="hover:bg-muted/20">
                    <td className="px-4 py-2">
                      <Link
                        href={`/settings/admin/users/${u.userId}`}
                        className="font-medium text-foreground hover:underline"
                      >
                        {u.username}
                      </Link>
                      {u.email ? (
                        <div className="text-[11px] text-muted-foreground">
                          {u.email}
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-1">
                        {u.countries.map((c) => (
                          <span
                            key={c}
                            className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                          >
                            {c}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums text-muted-foreground">
                      {formatShortDate(u.lastSeenAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  );
}
