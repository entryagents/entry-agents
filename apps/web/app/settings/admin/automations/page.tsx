"use client";

import { useState } from "react";
import { AdminAutomationsSection } from "../components/admin-automations-section";

const WINDOWS = [
  { id: "24h", label: "24 hours" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "all", label: "All time" },
] as const;

export default function AdminAutomationsPage() {
  const [windowParam, setWindowParam] = useState<"24h" | "7d" | "30d" | "all">(
    "7d",
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold text-foreground">
            Automations &amp; PR review telemetry
          </h1>
          <p className="text-xs text-muted-foreground">
            Monitor scheduled automations, durable scheduler health, automated
            PR reviews, @entry bot mentions, and Fix-in-Entry conversions.
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-lg border border-border bg-muted/20 p-1">
          {WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              onClick={() => setWindowParam(w.id)}
              className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                windowParam === w.id
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      <AdminAutomationsSection windowParam={windowParam} />
    </div>
  );
}
