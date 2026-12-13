"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

interface NetworkInfoLike {
  effectiveType?: string;
}

interface NavigatorHardwareLike extends Navigator {
  connection?: NetworkInfoLike;
  deviceMemory?: number;
}

interface LayoutShiftEntry extends PerformanceEntry {
  value: number;
  hadRecentInput: boolean;
}

interface EventTimingEntry extends PerformanceEntry {
  duration: number;
  interactionId?: number;
}

function readClientContext() {
  if (typeof window === "undefined") {
    return {
      viewport: undefined,
      screen: undefined,
      theme: undefined as "dark" | "light" | undefined,
      networkType: undefined,
      cpuCores: undefined as number | undefined,
      memoryGb: undefined as number | undefined,
      pixelRatio: undefined as number | undefined,
      clientTimezone: undefined as string | undefined,
      reducedMotion: undefined as boolean | undefined,
    };
  }
  const viewport = `${window.innerWidth}x${window.innerHeight}`;
  const screen = `${window.screen.width}x${window.screen.height}`;
  const theme: "dark" | "light" = document.documentElement.classList.contains(
    "dark",
  )
    ? "dark"
    : "light";
  const nav = navigator as NavigatorHardwareLike;
  const networkType = nav.connection?.effectiveType;
  const cpuCores =
    typeof nav.hardwareConcurrency === "number" && nav.hardwareConcurrency > 0
      ? Math.round(nav.hardwareConcurrency)
      : undefined;
  const memoryGb =
    typeof nav.deviceMemory === "number" && nav.deviceMemory > 0
      ? nav.deviceMemory
      : undefined;
  const pixelRatio =
    typeof window.devicePixelRatio === "number" && window.devicePixelRatio > 0
      ? Math.round(window.devicePixelRatio * 100) / 100
      : undefined;
  let clientTimezone: string | undefined;
  try {
    clientTimezone =
      Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    clientTimezone = undefined;
  }
  let reducedMotion: boolean | undefined;
  try {
    reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
  } catch {
    reducedMotion = undefined;
  }

  return {
    viewport,
    screen,
    theme,
    networkType,
    cpuCores,
    memoryGb,
    pixelRatio,
    clientTimezone,
    reducedMotion,
  };
}

function readNavigationTimings(): { ttfbMs?: number; fcpMs?: number } {
  if (typeof performance === "undefined") return {};
  let ttfbMs: number | undefined;
  let fcpMs: number | undefined;
  try {
    const navEntries = performance.getEntriesByType(
      "navigation",
    ) as PerformanceNavigationTiming[];
    const nav = navEntries[0];
    if (nav && nav.responseStart > 0 && nav.responseStart < 60_000) {
      ttfbMs = Math.round(nav.responseStart);
    }
    const paintEntries = performance.getEntriesByType("paint");
    const fcp = paintEntries.find((e) => e.name === "first-contentful-paint");
    if (fcp && fcp.startTime > 0 && fcp.startTime < 60_000) {
      fcpMs = Math.round(fcp.startTime);
    }
  } catch {
    // Ignore unsupported performance APIs
  }
  return { ttfbMs, fcpMs };
}

function sendBeaconPayload(payload: Record<string, unknown>) {
  try {
    const body = JSON.stringify(payload);
    if (typeof navigator !== "undefined" && "sendBeacon" in navigator) {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon("/api/telemetry/beacon", blob)) {
        return;
      }
    }
    void fetch("/api/telemetry/beacon", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Ignore client telemetry send failures
  }
}

export function ClientTelemetryBeacon() {
  const pathname = usePathname();
  const lastPathRef = useRef<string | null>(null);
  const enteredAtRef = useRef<number>(Date.now());
  const errorCountRef = useRef(0);
  const vitalsSentRef = useRef(false);
  const lcpRef = useRef<number | undefined>(undefined);
  const clsRef = useRef<number>(0);
  const inpRef = useRef<number | undefined>(undefined);

  // Page view beacon on route transitions
  useEffect(() => {
    if (!pathname || pathname === lastPathRef.current) return;
    lastPathRef.current = pathname;
    enteredAtRef.current = Date.now();

    const params = new URLSearchParams(window.location.search);
    const ctx = readClientContext();
    sendBeaconPayload({
      eventType: "page_view",
      path: pathname,
      referrer: document.referrer || undefined,
      utmSource: params.get("utm_source") || undefined,
      utmMedium: params.get("utm_medium") || undefined,
      utmCampaign: params.get("utm_campaign") || undefined,
      ...ctx,
    });
  }, [pathname]);

  // Core Web Vitals (LCP, CLS, INP, TTFB, FCP) + dwell time
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof PerformanceObserver === "undefined"
    ) {
      return;
    }

    const observers: PerformanceObserver[] = [];

    try {
      const lcpObs = new PerformanceObserver((list) => {
        const entries = list.getEntries();
        const last = entries[entries.length - 1];
        if (last && last.startTime > 0 && last.startTime < 60_000) {
          lcpRef.current = Math.round(last.startTime);
        }
      });
      lcpObs.observe({ type: "largest-contentful-paint", buffered: true });
      observers.push(lcpObs);
    } catch {
      // Unsupported browser
    }

    try {
      const clsObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as LayoutShiftEntry[]) {
          if (!entry.hadRecentInput && typeof entry.value === "number") {
            clsRef.current += entry.value;
          }
        }
      });
      clsObs.observe({ type: "layout-shift", buffered: true });
      observers.push(clsObs);
    } catch {
      // Unsupported browser
    }

    try {
      const inpObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as EventTimingEntry[]) {
          if (entry.interactionId && entry.duration > 0) {
            const dur = Math.round(entry.duration);
            if (!inpRef.current || dur > inpRef.current) {
              inpRef.current = dur;
            }
          }
        }
      });
      inpObs.observe({
        type: "event",
        buffered: true,
        durationThreshold: 40,
      } as PerformanceObserverInit);
      observers.push(inpObs);
    } catch {
      // Unsupported browser
    }

    const flushVitals = () => {
      if (vitalsSentRef.current) return;
      vitalsSentRef.current = true;
      const { ttfbMs, fcpMs } = readNavigationTimings();
      const timeOnPageMs = Math.min(
        3_600_000,
        Math.max(0, Date.now() - enteredAtRef.current),
      );
      if (
        ttfbMs === undefined &&
        fcpMs === undefined &&
        lcpRef.current === undefined &&
        inpRef.current === undefined
      ) {
        return;
      }
      const ctx = readClientContext();
      sendBeaconPayload({
        eventType: "web_vitals",
        path: window.location.pathname || "/",
        ttfbMs,
        fcpMs,
        lcpMs: lcpRef.current,
        cls: Math.round(clsRef.current * 10_000) / 10_000,
        inpMs: inpRef.current,
        timeOnPageMs,
        ...ctx,
      });
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        flushVitals();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flushVitals);

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flushVitals);
      for (const obs of observers) {
        try {
          obs.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      }
    };
  }, []);

  // Rate-capped browser JS error capture (max 3 per tab session)
  useEffect(() => {
    const isIgnoredClientError = (msg: string): boolean =>
      !msg ||
      msg === "Script error." ||
      msg.includes("ResizeObserver loop") ||
      msg.includes("NEXT_REDIRECT") ||
      msg.includes("NEXT_NOT_FOUND") ||
      msg.includes("window.ethereum") ||
      msg.includes("chrome-extension://") ||
      msg.includes("moz-extension://");

    const reportError = (message: string) => {
      if (errorCountRef.current >= 3) return;
      const cleaned = message.trim();
      if (isIgnoredClientError(cleaned)) return;
      errorCountRef.current += 1;
      const ctx = readClientContext();
      sendBeaconPayload({
        eventType: "client_error",
        path: window.location.pathname || "/",
        errorMessage: cleaned.slice(0, 480),
        ...ctx,
      });
    };

    const onError = (event: ErrorEvent) => {
      const msg = event.message || event.error?.message || "";
      if (msg) reportError(String(msg));
    };

    const onRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const msg =
        reason instanceof Error
          ? reason.message
          : typeof reason === "string"
            ? reason
            : "";
      if (msg) reportError(`Unhandled rejection: ${msg}`);
    };

    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  // Visibility-aware presence heartbeat (every 60s while tab is visible) so
  // background email notifications skip when the user is actively on the site.
  useEffect(() => {
    const pingPresence = () => {
      if (document.visibilityState !== "visible") return;
      sendBeaconPayload({
        eventType: "presence",
        path: window.location.pathname || "/",
      });
    };

    pingPresence();
    const intervalId = window.setInterval(pingPresence, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        pingPresence();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return null;
}
