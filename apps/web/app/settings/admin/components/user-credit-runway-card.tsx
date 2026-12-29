"use client";

import { CalendarClock, Flame, Gauge, Layers } from "lucide-react";
import type { AdminUserDeepTelemetry } from "@/lib/db/admin-user-deep-telemetry";

function formatUsd(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function UserCreditRunwayCard({
  creditBalanceCents,
  deep,
}: {
  creditBalanceCents: number;
  deep: AdminUserDeepTelemetry;
}) {
  const spend30dCents = deep.billingAndUsage.spend30dCents;
  const dailyBurnCents = spend30dCents / 30;
  const runwayDays =
    creditBalanceCents <= 0
      ? 0
      : dailyBurnCents > 0
        ? Math.floor(creditBalanceCents / dailyBurnCents)
        : null;

  const activeLots = deep.creditLots.filter(
    (lot) => lot.remainingCents > 0 && !lot.expired,
  );
  const nowMs = Date.now();
  const nextExpiringLot = activeLots
    .filter((lot) => lot.expiresAt !== null)
    .sort((a, b) => {
      const aMs = a.expiresAt ? new Date(a.expiresAt).getTime() : Infinity;
      const bMs = b.expiresAt ? new Date(b.expiresAt).getTime() : Infinity;
      return aMs - bMs;
    })[0];

  const daysUntilExpiry =
    nextExpiringLot?.expiresAt != null
      ? Math.max(
          0,
          Math.ceil(
            (new Date(nextExpiringLot.expiresAt).getTime() - nowMs) /
              (24 * 60 * 60 * 1000),
          ),
        )
      : null;

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <div className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-muted-foreground">
            Daily burn (30d avg)
          </span>
          <Flame className="size-4 text-muted-foreground" strokeWidth={1.5} />
        </div>
        <p className="mt-2 font-mono text-xl font-medium tabular-nums text-foreground">
          {formatUsd(dailyBurnCents)}
          <span className="text-xs font-normal text-muted-foreground">
            /day
          </span>
        </p>
        <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
          {formatUsd(spend30dCents)} over last 30 days
        </p>
      </div>

      <div className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-muted-foreground">
            Estimated runway
          </span>
          <Gauge className="size-4 text-muted-foreground" strokeWidth={1.5} />
        </div>
        <p className="mt-2 font-mono text-xl font-medium tabular-nums text-foreground">
          {runwayDays === null
            ? "No recent burn"
            : runwayDays === 0
              ? "0 days"
              : `${runwayDays.toLocaleString("en-US")} days`}
        </p>
        <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
          Balance {formatUsd(creditBalanceCents)} at 30d pace
        </p>
      </div>

      <div className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-muted-foreground">
            Next lot expiry
          </span>
          <CalendarClock
            className="size-4 text-muted-foreground"
            strokeWidth={1.5}
          />
        </div>
        <p className="mt-2 font-mono text-xl font-medium tabular-nums text-foreground">
          {nextExpiringLot && daysUntilExpiry !== null
            ? `${daysUntilExpiry.toLocaleString("en-US")} days`
            : "None"}
        </p>
        <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
          {nextExpiringLot
            ? `${formatUsd(nextExpiringLot.remainingCents)} remaining`
            : "No expiring active lots"}
        </p>
      </div>

      <div className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-muted-foreground">
            Active credit lots
          </span>
          <Layers className="size-4 text-muted-foreground" strokeWidth={1.5} />
        </div>
        <p className="mt-2 font-mono text-xl font-medium tabular-nums text-foreground">
          {activeLots.length.toLocaleString("en-US")}
        </p>
        <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">
          of {deep.creditLots.length.toLocaleString("en-US")} total lots
        </p>
      </div>
    </div>
  );
}
