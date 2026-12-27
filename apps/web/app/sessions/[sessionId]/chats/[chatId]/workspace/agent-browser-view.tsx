"use client";

import { isImeComposing } from "@/lib/ime-keyboard";

import { Globe, Loader2, RefreshCw } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useId,
  useRef,
  useState,
} from "react";
import type { AgentBrowserFrameResponse } from "@/app/api/sessions/[sessionId]/agent-browser/route";
import type { AgentBrowserOp } from "@/lib/preview/agent-browser-commands";
import {
  canPollPreview,
  chunkBrowserText,
  createPreviewCommandLane,
  createBrowserTouchTracker,
  mapContainedViewportPoint,
} from "@/lib/preview/browser-view-state";

const IDLE_POLL_INTERVAL_MS = 2500;
const MAX_PENDING_ACTIONS = 20;
const FRAME_RETRY_INTERVAL_MS = 10_000;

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
  isActive: boolean;
  canRun: boolean;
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
      isActive,
      canRun,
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
    const [frameStatus, setFrameStatus] = useState<
      "checking" | "live" | "stale" | "offline" | "empty"
    >("checking");
    const [pageVisible, setPageVisible] = useState(true);
    const [draftText, setDraftText] = useState("");
    const [inputNotice, setInputNotice] = useState<string | null>(null);
    const [inputPending, setInputPending] = useState(false);
    const [composing, setComposing] = useState(false);

    const [consoleOutput, setConsoleOutput] = useState<string>("");
    const [consoleLoading, setConsoleLoading] = useState(false);

    const imgRef = useRef<HTMLImageElement | null>(null);
    const inFlightRef = useRef(false);
    const pendingActionsRef = useRef(0);
    const commandLaneRef = useRef(createPreviewCommandLane());
    const currentRef = useRef({ isActive, canRun, onUrlChange, onBusyChange });
    useEffect(() => {
      currentRef.current = { isActive, canRun, onUrlChange, onBusyChange };
    }, [isActive, canRun, onUrlChange, onBusyChange]);
    const mountedRef = useRef(false);
    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);
    const hasImageRef = useRef(false);
    const pollGenerationRef = useRef(0);
    const lastFrameAtRef = useRef(0);
    const nextPollAtRef = useRef(0);
    const openedInitialRef = useRef(false);
    const syncedMobileRef = useRef(false);
    const wheelAccumRef = useRef<{ x: number; y: number; dy: number } | null>(
      null,
    );
    const wheelTimerRef = useRef<number | null>(null);
    const touchTracker = useRef(createBrowserTouchTracker());
    const browserHintId = useId();

    const setBusyState = useCallback((next: boolean) => {
      if (!mountedRef.current) return;
      setBusy(next);
      currentRef.current.onBusyChange?.(next);
    }, []);

    const sendCommand = useCallback(
      async (op: AgentBrowserOp): Promise<AgentBrowserFrameResponse | null> => {
        try {
          const res = await fetch(`/api/sessions/${sessionId}/agent-browser`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(op),
            signal: AbortSignal.timeout(op.op === "open" ? 60_000 : 35_000),
          });
          const data = (await res.json()) as AgentBrowserFrameResponse;
          if (!res.ok)
            return {
              ok: false,
              error: data.error ?? "Workspace browser request failed",
            };
          return data;
        } catch {
          return null;
        }
      },
      [sessionId],
    );

    const applyFrameResponse = useCallback(
      (data: AgentBrowserFrameResponse | null) => {
        if (!mountedRef.current) return false;
        if (data?.ok && data.image) {
          hasImageRef.current = true;
          lastFrameAtRef.current = Date.now();
          nextPollAtRef.current = 0;
          setImage(data.image);
          setMimeType(data.mimeType ?? "image/jpeg");
          setUrl(data.url ?? null);
          setError(null);
          setFrameStatus(
            currentRef.current.isActive && !document.hidden ? "live" : "stale",
          );
          currentRef.current.onUrlChange?.(data.url ?? null);
          return true;
        }
        nextPollAtRef.current = Date.now() + FRAME_RETRY_INTERVAL_MS;
        setError(data?.error ?? "Could not reach the workspace browser");
        setFrameStatus(
          hasImageRef.current
            ? "stale"
            : data?.error?.startsWith("No page open")
              ? "empty"
              : "offline",
        );
        return false;
      },
      [],
    );

    const pullFrame = useCallback(async () => {
      const { isActive, canRun } = currentRef.current;
      if (
        hasImageRef.current &&
        Date.now() - lastFrameAtRef.current > IDLE_POLL_INTERVAL_MS * 3
      )
        setFrameStatus("stale");
      if (Date.now() < nextPollAtRef.current) return;
      if (
        !canPollPreview({
          active: isActive && canRun,
          visible: !document.hidden,
          pendingActions: pendingActionsRef.current,
          frameInFlight: inFlightRef.current,
        })
      )
        return;
      inFlightRef.current = true;
      const generation = pollGenerationRef.current;
      try {
        const data = await commandLaneRef.current.run(() =>
          sendCommand({ op: "frame" }),
        );
        if (
          generation === pollGenerationRef.current &&
          !pendingActionsRef.current &&
          !document.hidden
        ) {
          applyFrameResponse(data);
        }
      } finally {
        inFlightRef.current = false;
      }
    }, [sendCommand, applyFrameResponse]);

    useEffect(() => {
      setPageVisible(!document.hidden);
      if (!isActive || !canRun) {
        pollGenerationRef.current += 1;
        setFrameStatus(hasImageRef.current ? "stale" : "offline");
        return;
      }
      let timer: number | undefined;
      let first: number | undefined;
      const stop = () => {
        if (first !== undefined) window.clearTimeout(first);
        first = undefined;
        if (timer !== undefined) window.clearInterval(timer);
        timer = undefined;
        pollGenerationRef.current += 1;
      };
      const syncVisibility = () => {
        stop();
        setPageVisible(!document.hidden);
        if (document.hidden) {
          setFrameStatus(hasImageRef.current ? "stale" : "offline");
          return;
        }
        setFrameStatus(hasImageRef.current ? "stale" : "checking");
        nextPollAtRef.current = 0;
        first = window.setTimeout(() => void pullFrame(), 0);
        timer = window.setInterval(
          () => void pullFrame(),
          IDLE_POLL_INTERVAL_MS,
        );
      };
      syncVisibility();
      document.addEventListener("visibilitychange", syncVisibility);
      return () => {
        stop();
        document.removeEventListener("visibilitychange", syncVisibility);
      };
    }, [isActive, canRun, pullFrame]);

    // Commands never overlap each other or a screenshot request. Multiple
    // keystrokes remain ordered; a hidden/unmounted panel drops unsent actions.
    const runAction = useCallback(
      async (op: AgentBrowserOp): Promise<boolean> => {
        if (
          !currentRef.current.isActive ||
          !currentRef.current.canRun ||
          document.hidden
        )
          return false;
        if (pendingActionsRef.current >= MAX_PENDING_ACTIONS) {
          setError("Browser busy. Wait for the current actions to finish.");
          return false;
        }
        pendingActionsRef.current += 1;
        setBusyState(true);
        setError(null);
        try {
          return await commandLaneRef.current.run(async () => {
            if (
              !mountedRef.current ||
              !currentRef.current.isActive ||
              !currentRef.current.canRun ||
              document.hidden
            )
              return false;
            const data = await sendCommand(op);
            return applyFrameResponse(data);
          });
        } finally {
          pendingActionsRef.current -= 1;
          setBusyState(pendingActionsRef.current > 0);
        }
      },
      [sendCommand, applyFrameResponse, setBusyState],
    );

    const loadConsole = useCallback(async () => {
      if (
        !currentRef.current.isActive ||
        !currentRef.current.canRun ||
        document.hidden
      )
        return;
      setConsoleLoading(true);
      const res = await commandLaneRef.current.run(() =>
        sendCommand({ op: "console" }),
      );
      if (!mountedRef.current) return;
      setConsoleLoading(false);
      setConsoleOutput(
        res?.ok ? (res.output ?? "") : (res?.error ?? "Could not read console"),
      );
    }, [sendCommand]);

    useEffect(() => {
      if (showConsole && isActive && canRun) void loadConsole();
    }, [showConsole, isActive, canRun, loadConsole]);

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
      if (
        !isActive ||
        !canRun ||
        !pageVisible ||
        document.hidden ||
        syncedMobileRef.current
      )
        return;
      if (typeof window !== "undefined" && window.innerWidth < 768) {
        syncedMobileRef.current = true;
        void runAction({ op: "set_device", preset: "mobile" });
      }
    }, [isActive, canRun, pageVisible, runAction]);

    useEffect(() => {
      if (
        !isActive ||
        !canRun ||
        !pageVisible ||
        document.hidden ||
        openedInitialRef.current ||
        !initialUrl
      )
        return;
      openedInitialRef.current = true;
      void runAction({ op: "open", url: initialUrl });
    }, [isActive, canRun, pageVisible, initialUrl, runAction]);

    useEffect(() => {
      return () => {
        if (wheelTimerRef.current !== null) {
          window.clearTimeout(wheelTimerRef.current);
          wheelTimerRef.current = null;
          wheelAccumRef.current = null;
        }
      };
    }, [isActive]);

    const toViewportPoint = (clientX: number, clientY: number) => {
      const img = imgRef.current;
      if (!img || frameStatus !== "live") return null;
      return mapContainedViewportPoint(
        img.getBoundingClientRect(),
        { width: img.naturalWidth, height: img.naturalHeight },
        clientX,
        clientY,
      );
    };

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      if (touchTracker.current.shouldSuppressClick(Date.now())) return;
      const point = toViewportPoint(e.clientX, e.clientY);
      if (point) void runAction({ op: "click", ...point });
      e.currentTarget.focus();
    };

    const handleDoubleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      if (touchTracker.current.shouldSuppressClick(Date.now())) return;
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

    const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
      touchTracker.current.start(e.touches, Date.now());
    };

    const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
      touchTracker.current.move(e.touches, Date.now());
    };

    const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
      const gesture = touchTracker.current.end(
        e.touches.length,
        e.changedTouches,
        Date.now(),
      );
      if (!gesture) return;
      const point = toViewportPoint(gesture.clientX, gesture.clientY);
      if (point) void runAction({ op: "scroll", ...point, dy: gesture.dy });
    };

    const handleTouchCancel = () => {
      touchTracker.current.cancel(Date.now());
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (isImeComposing(e.nativeEvent)) return;
      // Let real Tab focus navigation escape the remote viewport.
      // The explicit mobile/text entry below handles composed Unicode/paste.
      if (e.key === "Escape") {
        e.currentTarget.blur();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.length === 1) {
        e.preventDefault();
        void runAction({ op: "type", text: e.key });
      } else if (
        /^(Enter|Backspace|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/.test(e.key)
      ) {
        e.preventDefault();
        void runAction({ op: "press", key: e.key });
      }
    };

    const sendDraftText = async (event: React.FormEvent) => {
      event.preventDefault();
      if (!draftText || composing || inputPending || frameStatus !== "live")
        return;
      setInputPending(true);
      setInputNotice(null);
      let sent = 0;
      try {
        for (const text of chunkBrowserText(draftText)) {
          if (!(await runAction({ op: "type", text }))) {
            setInputNotice(
              "Text delivery not confirmed. Check the remote field before retrying the retained text.",
            );
            break;
          }
          sent += text.length;
        }
        setDraftText((current) => current.slice(sent));
      } finally {
        setInputPending(false);
      }
    };

    const isFramedDevice = devicePreset !== "desktop";
    const visibleError =
      error && !/image\/(?:jpeg|png)|\/9j\/|iVBORw0KGgo|✓\s*Done/i.test(error)
        ? error
        : null;

    return (
      <div className="flex min-h-0 flex-1 flex-col bg-background">
        <div
          role="status"
          className="flex items-center gap-2 border-b border-border/60 px-3 py-1 text-xs text-muted-foreground"
        >
          <span
            className={
              frameStatus === "live"
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-amber-600 dark:text-amber-400"
            }
          >
            {busy
              ? "Updating…"
              : frameStatus === "live"
                ? "Live"
                : frameStatus === "checking"
                  ? "Connecting…"
                  : frameStatus === "stale"
                    ? "Last known frame · not live"
                    : frameStatus === "empty"
                      ? "No page open"
                      : "Offline"}
          </span>
          {visibleError && image ? (
            <span className="truncate" title={visibleError}>
              {visibleError}
            </span>
          ) : null}
        </div>

        {/* Interactive browser viewport — edge-to-edge on mobile, framed on desktop when emulating */}
        <div
          className={`relative flex min-h-0 flex-1 touch-none items-start justify-center overflow-hidden bg-background md:items-center md:bg-muted/20 ${
            isFramedDevice ? "p-0 md:p-4" : "p-0 md:p-2"
          }`}
          onWheel={handleWheel}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchCancel}
        >
          {image ? (
            <button
              type="button"
              className={`relative flex h-full w-full items-start justify-center border-0 bg-transparent p-0 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:items-center ${
                isFramedDevice
                  ? "md:h-auto md:max-h-full md:w-auto md:max-w-full md:overflow-hidden md:rounded-xl md:border md:border-border/80 md:bg-background md:shadow-sm"
                  : ""
              }`}
              aria-label="Browser viewport"
              aria-describedby={browserHintId}
              disabled={!canRun}
              onClick={handleClick}
              onDoubleClick={handleDoubleClick}
              onKeyDown={handleKeyDown}
            >
              {/* oxlint-disable @next/next/no-img-element */}
              <img
                ref={imgRef}
                src={`data:${mimeType};base64,${image}`}
                alt={url ? `Page at ${url}` : "Workspace browser"}
                className="block h-full w-full select-none object-contain object-center md:h-auto md:max-h-full md:w-auto md:max-w-full md:object-contain"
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
                  {!canRun
                    ? "Workspace browser unavailable"
                    : busy
                      ? "Loading page…"
                      : "Browser ready"}
                </p>
                <p className="max-w-xs text-xs text-muted-foreground">
                  {!canRun
                    ? "A running workspace is required to browse."
                    : (error ??
                      "Enter any URL in the address bar above to open it.")}
                </p>
              </div>
              {devServerUrl && canRun ? (
                <button
                  type="button"
                  onClick={() =>
                    void runAction({ op: "open", url: devServerUrl })
                  }
                  className="browser-text-control min-h-9 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                >
                  Open local app
                </button>
              ) : null}
            </div>
          )}
        </div>

        {image ? (
          <div className="shrink-0 border-t border-border">
            <p
              id={browserHintId}
              className="px-3 pt-2 text-[11px] leading-relaxed text-muted-foreground"
            >
              Click or tap a field, swipe or scroll to move, then type below.
              Press Esc to leave keyboard control.
            </p>
            <form
              onSubmit={sendDraftText}
              className="flex flex-wrap items-center gap-2 px-2 py-1.5"
            >
              <input
                aria-label="Type text in remote browser"
                placeholder="Type or paste text"
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                onKeyDown={(e) => {
                  if (isImeComposing(e.nativeEvent)) return;
                  if (e.key === "Escape") e.currentTarget.blur();
                }}
                disabled={inputPending || !canRun}
                maxLength={2000}
                className="browser-text-control min-h-9 min-w-[8rem] flex-1 rounded-md border border-border bg-background px-2 py-1 text-base sm:text-xs"
              />
              <button
                type="submit"
                disabled={
                  !draftText ||
                  composing ||
                  inputPending ||
                  !canRun ||
                  frameStatus !== "live"
                }
                className="browser-text-control min-h-9 rounded-md border border-border px-3 text-xs disabled:opacity-50"
              >
                Send text
              </button>
              <button
                type="button"
                disabled={!canRun || inputPending || frameStatus !== "live"}
                onClick={() => void runAction({ op: "press", key: "Enter" })}
                className="browser-text-control min-h-9 rounded-md border border-border px-3 text-xs disabled:opacity-50"
              >
                Enter
              </button>
            </form>
          </div>
        ) : null}

        {inputNotice ? (
          <p
            role="alert"
            className="px-3 py-1.5 text-xs text-amber-600 dark:text-amber-400"
          >
            {inputNotice}
          </p>
        ) : null}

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
