"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";
import { prefetchOnFastConnection } from "@/lib/navigation-prefetch";

interface IdleRoutePrefetchOptions {
  enabled?: boolean;
  delayMs?: number;
}

/**
 * Prefetch route candidates only when the connection proves spare bandwidth.
 * Idle and pointer/keyboard intent share one deduped path. Actual Link
 * navigation never depends on speculative warming.
 */
export function useIdleRoutePrefetch(
  hrefs: readonly string[],
  options: IdleRoutePrefetchOptions = {},
): (href: string) => void {
  const { enabled = true, delayMs = 150 } = options;
  const router = useRouter();
  const prefetchedRef = useRef(new Set<string>());
  const hrefsKey = hrefs.join("\0");
  const prefetch = useCallback(
    (href: string) => {
      if (!enabled || prefetchedRef.current.has(href)) return;
      // Read live network information at dispatch time. A skipped hint is
      // not cached, so the same route can warm on later verified intent.
      if (prefetchOnFastConnection(router, href)) {
        prefetchedRef.current.add(href);
      }
    },
    [enabled, router],
  );

  useEffect(() => {
    if (!enabled || hrefs.length === 0) {
      return;
    }

    const targets = hrefsKey.split("\0").filter(Boolean);
    const run = () => {
      for (const href of targets) prefetch(href);
    };

    const idleWindow = window as Window & {
      requestIdleCallback?: (
        callback: () => void,
        opts?: { timeout: number },
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    if (typeof idleWindow.requestIdleCallback === "function") {
      const idleId = idleWindow.requestIdleCallback(run, {
        timeout: Math.max(delayMs, 300),
      });
      return () => {
        idleWindow.cancelIdleCallback?.(idleId);
      };
    }

    const timer = window.setTimeout(run, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [delayMs, enabled, hrefs.length, hrefsKey, prefetch]);

  return prefetch;
}
