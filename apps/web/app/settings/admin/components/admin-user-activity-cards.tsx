"use client";

import { Bug, Compass, Mail, Plug } from "lucide-react";
import { Badge } from "@/components/ui/badge";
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
import type { AdminUserDeepTelemetry } from "@/lib/db/admin-user-deep-telemetry";

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function UserClientEventsCard({
  deep,
}: {
  deep: AdminUserDeepTelemetry;
}) {
  const events = deep.recentClientEvents ?? [];

  return (
    <Card className="rounded-xl border-border/70">
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2">
          <Compass className="size-4 text-muted-foreground" strokeWidth={1.5} />
          <CardTitle className="text-base font-medium">
            Page visits &amp; browser errors (
            {events.length.toLocaleString("en-US")})
          </CardTitle>
        </div>
        <CardDescription className="text-xs">
          Recent route navigation and uncaught client JS errors captured from
          this account
        </CardDescription>
      </CardHeader>
      <CardContent>
        {events.length === 0 ? (
          <p className="py-4 text-sm text-muted-foreground">
            No page visits recorded yet
          </p>
        ) : (
          <div className="max-h-[360px] overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Event</TableHead>
                  <TableHead>Route / details</TableHead>
                  <TableHead>Client</TableHead>
                  <TableHead className="text-right">Time</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {events.map((ev) => (
                  <TableRow key={ev.id}>
                    <TableCell className="whitespace-nowrap">
                      {ev.eventType === "client_error" ? (
                        <Badge
                          variant="outline"
                          className="gap-1 border-destructive/40 text-xs font-normal text-destructive"
                        >
                          <Bug className="size-3" strokeWidth={1.5} />
                          JS error
                        </Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className="text-xs font-normal text-muted-foreground"
                        >
                          Page view
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="max-w-md">
                      <p className="truncate font-mono text-xs text-foreground">
                        {ev.path}
                      </p>
                      {ev.errorMessage ? (
                        <p className="mt-0.5 truncate font-mono text-xs text-destructive">
                          {ev.errorMessage}
                        </p>
                      ) : null}
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                      {[ev.browser, ev.os, ev.viewport, ev.country]
                        .filter(Boolean)
                        .join(" · ") || "—"}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {formatDateTime(ev.createdAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function UserEmailsAndAppsCard({
  deep,
}: {
  deep: AdminUserDeepTelemetry;
}) {
  const emails = deep.recentEmails ?? [];
  const apps = deep.connectedApps ?? [];

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <Card className="rounded-xl border-border/70">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Mail className="size-4 text-muted-foreground" strokeWidth={1.5} />
            <CardTitle className="text-base font-medium">
              Transactional emails ({emails.length.toLocaleString("en-US")})
            </CardTitle>
          </div>
          <CardDescription className="text-xs">
            Welcome, billing, and notification emails sent to this account
          </CardDescription>
        </CardHeader>
        <CardContent>
          {emails.length === 0 ? (
            <p className="py-4 text-xs text-muted-foreground">
              No emails logged for this user
            </p>
          ) : (
            <div className="max-h-[280px] space-y-2 overflow-auto">
              {emails.map((em) => (
                <div
                  key={em.id}
                  className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-foreground">
                      {em.subject}
                    </span>
                    <Badge
                      variant="outline"
                      className={
                        em.status === "sent"
                          ? "border-emerald-500/30 text-xs font-normal text-emerald-600 dark:text-emerald-400"
                          : em.status === "failed"
                            ? "border-destructive/40 text-xs font-normal text-destructive"
                            : "text-xs font-normal text-muted-foreground"
                      }
                    >
                      {em.status}
                    </Badge>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2 font-mono text-muted-foreground">
                    <span>{em.template}</span>
                    <span className="tabular-nums">
                      {formatDateTime(em.createdAt)}
                    </span>
                  </div>
                  {em.errorMessage ? (
                    <p className="mt-1 font-mono text-destructive">
                      {em.errorMessage}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="rounded-xl border-border/70">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Plug className="size-4 text-muted-foreground" strokeWidth={1.5} />
            <CardTitle className="text-base font-medium">
              Connected app integrations ({apps.length.toLocaleString("en-US")})
            </CardTitle>
          </div>
          <CardDescription className="text-xs">
            Third-party OAuth toolkits linked to this account
          </CardDescription>
        </CardHeader>
        <CardContent>
          {apps.length === 0 ? (
            <p className="py-4 text-xs text-muted-foreground">
              No third-party apps connected
            </p>
          ) : (
            <div className="space-y-2">
              {apps.map((app) => (
                <div
                  key={app.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                >
                  <div>
                    <p className="font-mono font-medium text-foreground">
                      {app.toolkitSlug}
                    </p>
                    <p className="text-muted-foreground">
                      {app.accountType.toLowerCase()} ·{" "}
                      {formatDateTime(app.createdAt)}
                    </p>
                  </div>
                  <Badge
                    variant="outline"
                    className={
                      app.status === "ACTIVE"
                        ? "border-emerald-500/30 text-xs font-normal text-emerald-600 dark:text-emerald-400"
                        : "text-xs font-normal text-muted-foreground"
                    }
                  >
                    {app.status}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
