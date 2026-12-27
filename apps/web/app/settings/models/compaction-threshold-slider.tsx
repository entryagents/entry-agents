"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useUserPreferences } from "@/hooks/use-user-preferences";

const MIN_PCT = 5;
const MAX_PCT = 98;
const DEFAULT_PCT = 95;
const validThreshold = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= MIN_PCT &&
  value <= MAX_PCT;

export function CompactionThresholdSlider() {
  const { preferences, loading, error, updatePreferences } =
    useUserPreferences();
  const [draft, setDraft] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [notice, setNotice] = useState<
    { kind: "saved"; threshold: number } | { kind: "failed" } | null
  >(null);
  const confirmed = preferences?.compactionThreshold;
  const available = !loading && !error && validThreshold(confirmed);
  const percent = draft ?? (validThreshold(confirmed) ? confirmed : null);
  const dirty = available && percent !== confirmed;
  const showSaved =
    notice?.kind === "saved" &&
    available &&
    !dirty &&
    notice.threshold === confirmed;
  const showFailed = notice?.kind === "failed";

  useEffect(() => {
    if (available && notice?.kind === "saved" && notice.threshold !== confirmed)
      setNotice(null);
  }, [available, confirmed, notice]);

  const change = (next: number) => {
    if (!available || saving || !validThreshold(next)) return;
    setDraft(next);
    setNotice(null);
  };

  const persist = async () => {
    if (!dirty || savingRef.current || !validThreshold(percent)) return;
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    try {
      const result = await updatePreferences({ compactionThreshold: percent });
      if (result.compactionThreshold !== percent)
        throw new Error("Threshold was not confirmed");
      setDraft(null);
      setNotice({ kind: "saved", threshold: percent });
    } catch {
      setNotice({ kind: "failed" });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-5">
      <div className="flex items-baseline justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-sm font-medium text-foreground">
            Context compaction threshold
          </h2>
          <p className="text-xs text-muted-foreground">
            Automatically compact conversation history when context usage
            reaches this percentage of the model&apos;s window. Default is 95%.
          </p>
        </div>
        <span className="shrink-0 font-mono text-sm font-medium tabular-nums text-foreground">
          {percent === null ? "—" : `${percent}%`}
        </span>
      </div>
      {available && percent !== null ? (
        <>
          <div className="space-y-1.5 pt-1">
            <input
              type="range"
              min={MIN_PCT}
              max={MAX_PCT}
              step={1}
              value={percent}
              disabled={saving}
              aria-label="Context compaction threshold percentage"
              onChange={(event) => change(Number(event.target.value))}
              className="h-7 w-full cursor-pointer accent-foreground"
            />
            <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
              <span>{MIN_PCT}%</span>
              <button
                type="button"
                disabled={saving}
                onClick={() => change(DEFAULT_PCT)}
                className="min-h-7 cursor-pointer text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed"
              >
                Reset to {DEFAULT_PCT}%
              </button>
              <span>{MAX_PCT}%</span>
            </div>
          </div>
          {(dirty || showSaved || showFailed) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p
                role={showFailed ? "alert" : "status"}
                className="text-xs text-muted-foreground"
              >
                {showFailed
                  ? "Could not save. Your change is not confirmed."
                  : showSaved
                    ? "Saved"
                    : "Unsaved change"}
              </p>
              {dirty && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={persist}
                  disabled={saving}
                >
                  {saving ? "Saving…" : showFailed ? "Retry save" : "Save"}
                </Button>
              )}
            </div>
          )}
        </>
      ) : (
        <p role="status" className="text-xs text-muted-foreground">
          Saved threshold is unavailable.
        </p>
      )}
    </section>
  );
}
