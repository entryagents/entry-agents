"use client";

import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useUserPreferences } from "@/hooks/use-user-preferences";

/** Never allow editing inferred defaults when the account preferences are unknown. */
export function PreferencesLoadGate({
  children,
}: {
  readonly children: ReactNode;
}) {
  const { preferences, loading, error, refreshPreferences } =
    useUserPreferences();
  const [retrying, setRetrying] = useState(false);

  if (loading)
    return (
      <p role="status" className="py-3 text-sm text-muted-foreground">
        Loading preferences…
      </p>
    );

  if (error || !preferences) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3 py-3 text-sm"
      >
        <p className="min-w-0 flex-1">
          Preferences are unavailable. Retry to load your saved settings.
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={retrying}
          onClick={async () => {
            setRetrying(true);
            try {
              await refreshPreferences();
            } catch {
              // SWR exposes the failed refresh through its error state.
            } finally {
              setRetrying(false);
            }
          }}
        >
          {retrying ? "Retrying…" : "Retry"}
        </Button>
      </div>
    );
  }
  return children;
}
