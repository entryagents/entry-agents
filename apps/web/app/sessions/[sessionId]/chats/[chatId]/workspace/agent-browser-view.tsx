"use client";

import { Globe, Loader2, RefreshCw } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import type { AgentBrowserFrameResponse } from "@/app/api/sessions/[sessionId]/agent-browser/route";
import type { AgentBrowserOp } from "@/lib/preview/agent-browser-commands";

const IDLE_POLL_INTERVAL_MS = 2500;

export interface AgentBrowserHandle {
  openUrl: (url: string) => void;
  nav: (dir: "back" | "forward" | "reload") => void;
  setDevice: (preset: "desktop" | "tablet" | "mobile") => void;
}

type Props = {
  sessionId: string;
  initialUrl?: string | null;
  devServerUrl?: string | null;
  devicePreset?: "desktop" | "tablet" | "mobile";
  showConsole: boolean;
  onUrlChange?: (url: string | null) => void;
  onBusyChange?: (busy: boolean) => void;
};

/**
 * Pure `agent-browser` live viewport. Every user action returns the updated
 * frame in a single round-trip, and passive background polling pauses while
 * actions are in flight so navigation stays fast and responsive.
 */
export const AgentBrowserView = forwardRef<AgentBrowserHandle, Props>(
  function AgentBrowserView(
    {
      sessionId,
      initialUrl,
      devServerUrl,
      devicePreset = "desktop",
      showConsole,
      onUrlChange,
      onBusyChange,
    },
    ref,
  ) {
    const [image, setImage] = useState<string | null>(null);
    const [mimeType, setMimeType] = useState<"image/jpeg" | "image/png">(
      "image/jpeg",
    );
    const [url, setUrl] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const [consoleOutput, setConsoleOutput] = useState<string>("");
    const [consoleLoading, setConsoleLoading] = useState(false);

    const imgRef = useRef<HTMLImageElement | null>(null);
    const inFlightRef = useRef(false);
    const busyRef = useRef(false);
    const openedInitialRef = useRef(false);
    const syncedMobileRef = useRef(false);
    const wheelAccumRef = useRef<{ x: number; y: number; dy: number } | null>(
      null,
    );
    const wheelTimerRef = useRef<number | null>(null);
    const touchStartRef = useRef<{ x: number; y: number } | null>(null);

    const setBusyState = useCallback(
      (next: boolean) => {
        busyRef.current = next;
        setBusy(next);
        onBusyChange?.(next);
      },
      [onBusyChange],
    );

    const sendCommand = useCallback(
      async (op: AgentBrowserOp): Promise<AgentBrowserFrameResponse | null> => {
        try {
          const res = await fetch(`/api/sessions/${sessionId}/agent-browser`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(op),
          });
          return (await res.json()) as AgentBrowserFrameResponse;
        } catch {
          return null;
        }
      },
      [sessionId],
    );

    const applyFrameResponse = useCallback(
      (data: AgentBrowserFrameResponse | null) => {
        if (!data) {
          setError("Could not reach the workspace browser");
          return;
        }
        if (data.ok && data.image) {
          setImage(data.image);
          setMimeType(data.mimeType ?? "image/jpeg");
          setUrl(data.url ?? null);
          setError(null);
          onUrlChange?.(data.url ?? null);
        } else if (data.error) {
          setError(data.error);
        }
      },
      [onUrlChange],
    );

    const pullFrame = useCallback(async () => {
      if (inFlightRef.current || busyRef.current || document.hidden) return;
      inFlightRef.current = true;
      const data = await sendCommand({ op: "frame" });
      inFlightRef.current = false;
      if (data?.ok && data.image) {
        applyFrameResponse(data);
      } else if (!image && data?.error) {
        setError(data.error);
      }
    }, [sendCommand, applyFrameResponse, image]);

    useEffect(() => {
      void pullFrame();
      const id = window.setInterval(
        () => void pullFrame(),
        IDLE_POLL_INTERVAL_MS,
      );
      return () => window.clearInterval(id);
    }, [pullFrame]);

    const runAction = useCallback(
      async (op: AgentBrowserOp) => {
        setBusyState(true);
        setError(null);
        const data = await sendCommand(op);
        applyFrameResponse(data);
        setBusyState(false);
      },
      [sendCommand, applyFrameResponse, setBusyState],
    );

    const loadConsole = useCallback(async () => {
      setConsoleLoading(true);
      const res = await sendCommand({ op: "console" });
      setConsoleLoading(false);
      if (res?.ok) {
        setConsoleOutput(res.output ?? "");
      } else {
        setConsoleOutput(res?.error ?? "Could not read console");
      }
    }, [sendCommand]);

    useEffect(() => {
      if (showConsole) {
        void loadConsole();
      }
    }, [showConsole, loadConsole]);

    useImperativeHandle(
      ref,
      () => ({
        openUrl: (nextUrl: string) => {
          void runAction({ op: "open", url: nextUrl });
        },
        nav: (dir: "back" | "forward" | "reload") => {
          void runAction({ op: "nav", dir });
        },
        setDevice: (preset: "desktop" | "tablet" | "mobile") => {
          void runAction({ op: "set_device", preset });
        },
      }),
      [runAction],
    );

    // On mobile screens (< 768px), automatically size the remote browser to a
    // mobile viewport so pages fit cleanly without needing a switcher.
    useEffect(() => {
      if (syncedMobileRef.current) return;
      if (typeof window !== "undefined" && window.innerWidth < 768) {
        syncedMobileRef.current = true;
        void runAction({ op: "set_device", preset: "mobile" });
      }
    }, [runAction]);

    useEffect(() => {
      if (openedInitialRef.current || !initialUrl) return;
      openedInitialRef.current = true;
      void runAction({ op: "open", url: initialUrl });
    }, [initialUrl, runAction]);

    useEffect(() => {
      return () => {
        if (wheelTimerRef.current !== null) {
          window.clearTimeout(wheelTimerRef.current);
        }
      };
    }, []);

    const toViewportPoint = (clientX: number, clientY: number) => {
      const img = imgRef.current;
      if (!img || !img.naturalWidth) return null;
      const rect = img.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      return {
        x: Math.max(
          0,
          Math.min(
            img.naturalWidth,
            ((clientX - rect.left) / rect.width) * img.naturalWidth,
          ),
        ),
        y: Math.max(
          0,
          Math.min(
            img.naturalHeight,
            ((clientY - rect.top) / rect.height) * img.naturalHeight,
          ),
        ),
      };
    };

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      if (touchMovedRef.current) {
        touchMovedRef.current = false;
        return;
      }
      const point = toViewportPoint(e.clientX, e.clientY);
      if (point) void runAction({ op: "click", ...point });
      e.currentTarget.focus();
    };

    const handleDoubleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      const point = toViewportPoint(e.clientX, e.clientY);
      if (point) void runAction({ op: "dblclick", ...point });
    };

    // Coalesce wheel ticks over 150ms so trackpad/wheel scrolling actually
    // scrolls the remote page smoothly instead of flooding one command per tick.
    const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
      const point = toViewportPoint(e.clientX, e.clientY);
      if (!point) return;
      e.preventDefault();
      const prev = wheelAccumRef.current;
      const delta =
        Math.abs(e.deltaY) < 40 ? Math.sign(e.deltaY) * 180 : e.deltaY * 1.5;
      wheelAccumRef.current = {
        x: point.x,
        y: point.y,
        dy: Math.max(-1800, Math.min(1800, (prev?.dy ?? 0) + delta)),
      };
      if (wheelTimerRef.current !== null) {
        window.clearTimeout(wheelTimerRef.current);
      }
      wheelTimerRef.current = window.setTimeout(() => {
        const pending = wheelAccumRef.current;
        wheelAccumRef.current = null;
        wheelTimerRef.current = null;
        if (pending && Math.abs(pending.dy) > 4) {
          void runAction({
            op: "scroll",
            x: pending.x,
            y: pending.y,
            dy: pending.dy,
          });
        }
      }, 150);
    };

    const touchMovedRef = useRef(false);

    const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
      const touch = e.touches[0];
      if (!touch) return;
      touchMovedRef.current = false;
      touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    };

    const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
      const start = touchStartRef.current;
      const touch = e.touches[0];
      if (!start || !touch) return;
      if (Math.abs(start.y - touch.clientY) > 10) {
        touchMovedRef.current = true;
      }
    };

    const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      const touch = e.changedTouches[0];
      if (!start || !touch) return;
      const dy = start.y - touch.clientY;
      if (Math.abs(dy) < 16) return;
      touchMovedRef.current = true;
      const point = toViewportPoint(touch.clientX, touch.clientY);
      if (point) {
        void runAction({
          op: "scroll",
          x: point.x,
          y: point.y,
          dy: Math.max(-1600, Math.min(1600, dy * 2.4)),
        });
      }
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.length === 1) {
        e.preventDefault();
        void runAction({ op: "type", text: e.key });
      } else if (
        /^(Enter|Tab|Backspace|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/.test(
          e.key,
        )
      ) {
        e.preventDefault();
        void runAction({ op: "press", key: e.key });
      }
    };

    const isFramedDevice = devicePreset !== "desktop";
    const visibleError =
      error && !/image\/(?:jpeg|png)|\/9j\/|iVBORw0KGgo|✓\s*Done/i.test(error)
        ? error
        : null;

    return (
      <div className="flex min-h-0 flex-1 flex-col bg-background">
        {/* Error bar when a page is already visible but a new action fails */}
        {visibleError && image ? (
          <div className="border-b border-border bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
            {visibleError}
          </div>
        ) : null}

        {/* Interactive browser viewport — edge-to-edge on mobile, framed on desktop when emulating */}
        <div
          className={`relative flex min-h-0 flex-1 touch-none items-start justify-center overflow-hidden bg-background md:items-center md:bg-muted/20 ${
            isFramedDevice ? "p-0 md:p-4" : "p-0 md:p-2"
          }`}
          onWheel={handleWheel}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
        >
          {image ? (
            <button
              type="button"
              className={`relative flex h-full w-full items-start justify-center border-0 bg-transparent p-0 text-left focus:outline-none md:items-center ${
                isFramedDevice
                  ? "md:h-auto md:max-h-full md:w-auto md:max-w-full md:overflow-hidden md:rounded-xl md:border md:border-border/80 md:bg-background md:shadow-sm"
                  : ""
              }`}
              aria-label="Browser viewport"
              onClick={handleClick}
              onDoubleClick={handleDoubleClick}
              onKeyDown={handleKeyDown}
            >
              {/* oxlint-disable @next/next/no-img-element */}
              <img
                ref={imgRef}
                src={`data:${mimeType};base64,${image}`}
                alt={url ? `Page at ${url}` : "Workspace browser"}
                className="block h-full w-full select-none object-cover object-top md:h-auto md:max-h-full md:w-auto md:max-w-full md:object-contain"
                draggable={false}
              />
            </button>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-background text-muted-foreground">
                {busy ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Globe className="size-4" strokeWidth={1.5} />
                )}
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {busy ? "Loading page…" : "Browser ready"}
                </p>
                <p className="max-w-xs text-xs text-muted-foreground">
                  {error ??
                    "Enter any URL in the address bar above to open it."}
                </p>
              </div>
              {devServerUrl ? (
                <button
                  type="button"
                  onClick={() =>
                    void runAction({ op: "open", url: devServerUrl })
                  }
                  className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                >
                  Open local app
                </button>
              ) : null}
            </div>
          )}
        </div>

        {/* Simple Console drawer (only when toggled) */}
        {showConsole ? (
          <div className="flex h-44 shrink-0 flex-col border-t border-border bg-background">
            <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
              <span className="text-xs font-medium text-foreground">
                Console
              </span>
              <button
                type="button"
                onClick={() => void loadConsole()}
                disabled={consoleLoading}
                aria-label="Refresh console"
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground disabled:opacity-50"
              >
                {consoleLoading ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <RefreshCw className="size-3" strokeWidth={1.6} />
                )}
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs text-foreground/90">
              {consoleOutput.trim() ? (
                <pre className="whitespace-pre-wrap break-words">
                  {consoleOutput}
                </pre>
              ) : (
                <p className="font-sans text-xs text-muted-foreground">
                  No console output yet
                </p>
              )}
            </div>
          </div>
        ) : null}
      </div>
    );
  },
);
