"use client";

import { useEffect, useRef, useState } from "react";
import { shortDuration } from "@/components/chat/timeline-util";

const STORAGE_PREFIX = "entry:tool-start:";

function readStoredStartTime(toolCallId: string | undefined): number | null {
  if (!toolCallId || typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(`${STORAGE_PREFIX}${toolCallId}`);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredStartTime(
  toolCallId: string | undefined,
  ts: number,
): void {
  if (!toolCallId || typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(`${STORAGE_PREFIX}${toolCallId}`, String(ts));
  } catch {
    // Ignore quota/private-mode storage errors
  }
}

export function resolveToolElapsedStartMs(params: {
  toolCallId?: string;
  startedAt?: number;
  nowMs?: number;
}): number {
  const now = params.nowMs ?? Date.now();
  const serverStart =
    typeof params.startedAt === "number" &&
    Number.isFinite(params.startedAt) &&
    params.startedAt > 0 &&
    params.startedAt <= now + 5_000
      ? params.startedAt
      : null;
  const cachedStart = readStoredStartTime(params.toolCallId);

  if (serverStart !== null) {
    const earliest =
      cachedStart !== null ? Math.min(serverStart, cachedStart) : serverStart;
    writeStoredStartTime(params.toolCallId, earliest);
    return earliest;
  }
  if (cachedStart !== null) {
    return cachedStart;
  }
  writeStoredStartTime(params.toolCallId, now);
  return now;
}

/**
 * Live seconds for a running tool call.
 * Uses server-persisted `startedAt` (and `sessionStorage` keyed by `toolCallId`)
 * so reloading the page resumes the true elapsed duration instead of resetting to 1s.
 * Hidden for the first two seconds: most calls are done by then.
 */
export function Elapsed({
  active,
  toolCallId,
  startedAt,
}: {
  active: boolean;
  toolCallId?: string;
  startedAt?: number;
}) {
  const startRef = useRef<number | null>(null);
  const [ms, setMs] = useState(0);

  useEffect(() => {
    if (!active) {
      startRef.current = null;
      setMs(0);
      return;
    }

    const resolvedStart = resolveToolElapsedStartMs({ toolCallId, startedAt });
    startRef.current =
      startRef.current !== null
        ? Math.min(startRef.current, resolvedStart)
        : resolvedStart;
    setMs(Math.max(0, Date.now() - startRef.current));

    const id = window.setInterval(() => {
      if (startRef.current !== null) {
        setMs(Math.max(0, Date.now() - startRef.current));
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [active, toolCallId, startedAt]);

  if (!active || ms < 2000) return null;
  return (
    <span className="shrink-0 text-[11.5px] leading-none tabular-nums text-muted-foreground/80">
      {shortDuration(ms)}
    </span>
  );
}
