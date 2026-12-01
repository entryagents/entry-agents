"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

interface NetworkInfoLike {
  effectiveType?: string;
}

function readClientContext() {
  if (typeof window === "undefined") {
    return {
      viewport: undefined,
      screen: undefined,
      theme: undefined as "dark" | "light" | undefined,
      networkType: undefined,
    };
  }
  const viewport = `${window.innerWidth}x${window.innerHeight}`;
  const screen = `${window.screen.width}x${window.screen.height}`;
  const theme: "dark" | "light" = document.documentElement.classList.contains(
    "dark",
  )
    ? "dark"
    : "light";
  const nav = navigator as Navigator & { connection?: NetworkInfoLike };
  const networkType = nav.connection?.effectiveType;
  return { viewport, screen, theme, networkType };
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
  const errorCountRef = useRef(0);

  // Page view beacon on route transitions
  useEffect(() => {
    if (!pathname || pathname === lastPathRef.current) return;
    lastPathRef.current = pathname;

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

  // Rate-capped browser JS error capture (max 3 per tab session)
  useEffect(() => {
    const reportError = (message: string) => {
      if (errorCountRef.current >= 3) return;
      const cleaned = message.trim();
      if (!cleaned || cleaned === "ResizeObserver loop limit exceeded") return;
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

  return null;
}
