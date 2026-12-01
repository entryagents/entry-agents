"use client";

import { AlertTriangle, Download } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { getAdminSignups } from "@/lib/admin/actions";
import { getPlanDefinition } from "@/lib/billing/plans";
import type { AdminSignupRow } from "@/lib/db/admin-directory";

function formatDate(date: Date): string {
  return new Date(date).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function initialsFor(row: AdminSignupRow): string {
  const source = row.name ?? row.username;
  return source.slice(0, 2).toUpperCase();
}

function planBadgeClassName(planId: string): string {
  const canonical = getPlanDefinition(planId).id;
  switch (canonical) {
    case "entry":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
    case "plus":
      return "border-border bg-muted text-foreground";
    default:
      return "border-border bg-muted text-muted-foreground";
  }
}

function csvEscape(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/** Most recently created accounts, for the admin Users tab. */
export function AdminSignupsSection() {
  const [data, setData] = useState<AdminSignupRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [planFilter, setPlanFilter] = useState<
    "all" | "entry" | "plus" | "free"
  >("all");

  useEffect(() => {
    let cancelled = false;

    getAdminSignups()
      .then((rows) => {
        if (!cancelled) setData(rows);
      })
      .catch(() => {
        if (!cancelled) setError("Failed to load recent signups");
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const filtered = useMemo(() => {
    if (!data) return [];
    if (planFilter === "all") return data;
    return data.filter((row) => getPlanDefinition(row.plan).id === planFilter);
  }, [data, planFilter]);

  function handleExportCsv() {
    if (filtered.length === 0) return;
    const header = [
      "id",
      "username",
      "name",
      "email",
      "plan",
      "city",
      "country",
      "device",
      "os",
      "github",
      "vercel",
      "is_admin",
      "joined_at",
    ];
    const lines = [
      header.join(","),
      ...filtered.map((row) =>
        [
          row.id,
          row.username,
          row.name ?? "",
          row.email ?? "",
          getPlanDefinition(row.plan).name,
          row.lastCity ?? "",
          row.lastCountry ?? "",
          row.lastDeviceType ?? "",
          row.lastOs ?? "",
          row.githubConnected ? "yes" : "no",
          row.vercelConnected ? "yes" : "no",
          row.isAdmin ? "yes" : "no",
          new Date(row.createdAt).toISOString(),
        ]
          .map(csvEscape)
          .join(","),
      ),
    ];
    const blob = new Blob([lines.join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `entry-users-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Card className="rounded-xl border-border/80">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle className="text-base font-medium">All users</CardTitle>
          <CardDescription className="text-xs">
            {data
              ? `${filtered.length.toLocaleString("en-US")} of ${data.length.toLocaleString("en-US")} registered accounts, newest first`
              : "All registered accounts, ordered by newest first"}
          </CardDescription>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-muted/20 p-0.5 text-xs">
            {(
              [
                { id: "all", label: "All" },
                { id: "entry", label: "Builder" },
                { id: "plus", label: "Plus" },
                { id: "free", label: "Free" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setPlanFilter(opt.id)}
                className={`rounded-md px-2 py-1 font-medium transition-colors duration-150 ${
                  planFilter === opt.id
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExportCsv}
            disabled={filtered.length === 0}
            className="h-8 gap-1.5 text-xs"
          >
            <Download className="size-3.5" strokeWidth={1.5} />
            Export CSV
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {error ? (
          <div className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            <AlertTriangle className="size-4" strokeWidth={1.5} />
            {error}
          </div>
        ) : data ? (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>User</TableHead>
                  <TableHead>Plan</TableHead>
                  <TableHead>Location / Device</TableHead>
                  <TableHead>Joined</TableHead>
                  <TableHead>Connections</TableHead>
                  <TableHead className="text-right">Role</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>
                      <Link
                        href={`/settings/admin/users/${row.id}`}
                        className="flex items-center gap-2.5 hover:underline"
                      >
                        <Avatar className="size-7">
                          {row.avatarUrl && (
                            <AvatarImage
                              src={row.avatarUrl}
                              alt={row.name ?? row.username}
                            />
                          )}
                          <AvatarFallback className="text-[10px]">
                            {initialsFor(row)}
                          </AvatarFallback>
                        </Avatar>
                        <div className="flex min-w-0 flex-col">
                          <span className="truncate text-sm font-medium">
                            {row.name ?? row.username}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {row.email ?? `@${row.username}`}
                          </span>
                        </div>
                      </Link>
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant="outline"
                        className={`text-xs font-normal ${planBadgeClassName(row.plan)}`}
                      >
                        {getPlanDefinition(row.plan).name}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-xs">
                      <div className="font-mono text-foreground">
                        {[row.lastCity, row.lastCountry]
                          .filter(Boolean)
                          .join(", ") || "—"}
                      </div>
                      {row.lastDeviceType || row.lastOs ? (
                        <div className="text-muted-foreground">
                          {[row.lastDeviceType, row.lastOs]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className="font-mono text-xs tabular-nums text-muted-foreground">
                      {formatDate(row.createdAt)}
                    </TableCell>
                    <TableCell>
                      <div className="flex gap-1.5">
                        {row.githubConnected && (
                          <Badge
                            variant="outline"
                            className="text-xs font-normal"
                          >
                            GitHub
                          </Badge>
                        )}
                        {row.vercelConnected && (
                          <Badge
                            variant="outline"
                            className="text-xs font-normal"
                          >
                            Vercel
                          </Badge>
                        )}
                        {!row.githubConnected && !row.vercelConnected && (
                          <span className="text-xs text-muted-foreground">
                            —
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      {row.isAdmin && (
                        <Badge
                          variant="secondary"
                          className="text-xs font-normal"
                        >
                          Admin
                        </Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <div className="py-6 text-sm text-muted-foreground">Loading…</div>
        )}
      </CardContent>
    </Card>
  );
}
