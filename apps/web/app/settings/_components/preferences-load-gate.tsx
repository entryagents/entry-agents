"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useUserPreferences } from "@/hooks/use-user-preferences";

/** Never allow editing inferred defaults when the account preferences are unknown. */
export function PreferencesLoadGate({
  children,
  preserveDraft,
}: {
  readonly children: ReactNode;
  readonly preserveDraft?: ReactNode;
}) {
  const { preferences, loading, error, refreshPreferences } =
    useUserPreferences();
  const [retrying, setRetrying] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const available = !loading && !error && Boolean(preferences);

  useEffect(() => {
    if (available) setHasLoaded(true);
  }, [available]);

  return (
    <>
      {loading && !available && (
        <p role="status" className="py-3 text-sm text-muted-foreground">
          Loading preferences…
        </p>
      )}
      {!loading && !available && (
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
      )}
      {/* Unmount ordinary controls, including their portaled menus, on failure. */}
      {available && children}
      {/* Only the local threshold draft must survive a failed refresh. Its
          subtree has no portals and cannot be edited while hidden/inert. */}
      {preserveDraft && (available || hasLoaded) && (
        <div hidden={!available} inert={!available} data-preferences-content>
          {preserveDraft}
        </div>
      )}
    </>
  );
}
