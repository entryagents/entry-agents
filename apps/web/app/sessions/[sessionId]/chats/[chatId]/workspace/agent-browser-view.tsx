"use client";

import { Globe, Loader2, Plus, X } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import type { AgentBrowserFrameResponse } from "@/app/api/sessions/[sessionId]/agent-browser/route";
import type {
  AgentBrowserOp,
  AgentBrowserTabInfo,
} from "@/lib/preview/agent-browser-commands";
import { AgentBrowserDevtools } from "./agent-browser-devtools";

const FRAME_INTERVAL_MS = 1200;

export interface AgentBrowserHandle {
  openUrl: (url: string) => void;
  nav: (dir: "back" | "forward" | "reload") => void;
  setDevice: (preset: "desktop" | "tablet" | "phone") => void;
  setColorScheme: (scheme: "dark" | "light") => void;
  captureAnnotated: () => void;
  savePdf: () => void;
}

type Props = {
  sessionId: string;
  initialUrl?: string | null;
  devServerUrl?: string | null;
  showDevtools: boolean;
  onUrlChange?: (url: string | null, title?: string | null) => void;
  onBusyChange?: (busy: boolean) => void;
  onSendToChat?: (text: string) => void;
};

/**
 * Rebuilt live workspace browser powered by `agent-browser` (real headless
 * Chrome in the sandbox). Supports multi-tab browsing, direct click/dblclick/
 * scroll/keyboard control, annotated element screenshots, PDF export, and
 * integrated DevTools (@refs, console/eval, network, cookies/storage).
 */
export const AgentBrowserView = forwardRef<AgentBrowserHandle, Props>(
  function AgentBrowserView(
    {
      sessionId,
      initialUrl,
      devServerUrl,
      showDevtools,
      onUrlChange,
      onBusyChange,
      onSendToChat,
    },
    ref,
  ) {
    const [image, setImage] = useState<string | null>(null);
    const [annotatedImage, setAnnotatedImage] = useState<string | null>(null);
    const [url, setUrl] = useState<string | null>(null);
    const [tabs, setTabs] = useState<AgentBrowserTabInfo[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const imgRef = useRef<HTMLImageElement | null>(null);
    const inFlightRef = useRef(false);
    const openedInitialRef = useRef(false);

    useEffect(() => {
      onBusyChange?.(busy);
    }, [busy, onBusyChange]);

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

    const refreshTabs = useCallback(async () => {
      const res = await sendCommand({ op: "tabs_list" });
      if (res?.ok && Array.isArray(res.tabs)) {
        setTabs(res.tabs);
      }
    }, [sendCommand]);

    const pullFrame = useCallback(async () => {
      if (inFlightRef.current || document.hidden) return;
      inFlightRef.current = true;
      const data = await sendCommand({ op: "frame" });
      inFlightRef.current = false;
      if (!data) return;
      if (data.ok && data.image) {
        setImage(data.image);
        setUrl(data.url ?? null);
        setError(null);
        onUrlChange?.(data.url ?? null, data.title ?? null);
      } else if (data.error) {
        setError(data.error);
      }
    }, [sendCommand, onUrlChange]);

    useEffect(() => {
      void pullFrame();
      void refreshTabs();
      const id = window.setInterval(() => void pullFrame(), FRAME_INTERVAL_MS);
      return () => window.clearInterval(id);
    }, [pullFrame, refreshTabs]);

    const runAction = useCallback(
      async (op: AgentBrowserOp, shouldRefreshTabs = false) => {
        setBusy(true);
        const data = await sendCommand(op);
        if (data && !data.ok && data.error) {
          setError(data.error);
        }
        setBusy(false);
        await pullFrame();
        if (shouldRefreshTabs) {
          await refreshTabs();
        }
        return data;
      },
      [sendCommand, pullFrame, refreshTabs],
    );

    const handleCaptureAnnotated = useCallback(async () => {
      setBusy(true);
      const res = await sendCommand({ op: "screenshot_annotated" });
      setBusy(false);
      if (res?.ok && res.image) {
        setAnnotatedImage(res.image);
      } else {
        toast.error(res?.error ?? "Could not capture annotated screenshot");
      }
    }, [sendCommand]);

    const handleSavePdf = useCallback(async () => {
      setBusy(true);
      const res = await sendCommand({ op: "pdf" });
      setBusy(false);
      if (res?.ok) {
        toast.success(
          `Saved PDF to ${res.output?.trim() || ".entry-screenshots/page.pdf"}`,
        );
      } else {
        toast.error(res?.error ?? "Could not export PDF");
      }
    }, [sendCommand]);

    useImperativeHandle(
      ref,
      () => ({
        openUrl: (nextUrl: string) => {
          void runAction({ op: "open", url: nextUrl }, true);
        },
        nav: (dir: "back" | "forward" | "reload") => {
          void runAction({ op: "nav", dir });
        },
        setDevice: (preset: "desktop" | "tablet" | "phone") => {
          void runAction({ op: "set_device", preset });
        },
        setColorScheme: (scheme: "dark" | "light") => {
          void runAction({ op: "set_color_scheme", scheme });
        },
        captureAnnotated: () => {
          void handleCaptureAnnotated();
        },
        savePdf: () => {
          void handleSavePdf();
        },
      }),
      [runAction, handleCaptureAnnotated, handleSavePdf],
    );

    useEffect(() => {
      if (openedInitialRef.current || !initialUrl) return;
      openedInitialRef.current = true;
      void runAction({ op: "open", url: initialUrl }, true);
    }, [initialUrl, runAction]);

    const toViewportPoint = (clientX: number, clientY: number) => {
      const img = imgRef.current;
      if (!img || !img.naturalWidth) return null;
      const rect = img.getBoundingClientRect();
      return {
        x: ((clientX - rect.left) / rect.width) * img.naturalWidth,
        y: ((clientY - rect.top) / rect.height) * img.naturalHeight,
      };
    };

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      const point = toViewportPoint(e.clientX, e.clientY);
      if (point) void runAction({ op: "click", ...point });
      e.currentTarget.focus();
    };

    const handleDoubleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      const point = toViewportPoint(e.clientX, e.clientY);
      if (point) void runAction({ op: "dblclick", ...point });
    };

    const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
      const point = toViewportPoint(e.clientX, e.clientY);
      if (point) {
        void runAction({
          op: "scroll",
          ...point,
          dy: Math.sign(e.deltaY) * 320,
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

    return (
      <div className="flex min-h-0 flex-1 flex-col bg-background">
        {/* Multi-tab strip synced with agent-browser */}
        {tabs.length > 0 ? (
          <div className="flex items-center gap-1 overflow-x-auto border-b border-border bg-muted/20 px-2 py-1">
            {tabs.map((t) => (
              <div
                key={t.index}
                className={`group inline-flex h-7 max-w-[180px] shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${
                  t.active
                    ? "border-border bg-background font-medium text-foreground"
                    : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                }`}
              >
                <button
                  type="button"
                  onClick={() =>
                    void runAction({ op: "tabs_focus", index: t.index }, true)
                  }
                  className="min-w-0 flex-1 truncate text-left"
                  title={t.url || t.title}
                >
                  {t.title || `Tab ${t.index + 1}`}
                </button>
                {tabs.length > 1 ? (
                  <button
                    type="button"
                    onClick={() =>
                      void runAction({ op: "tabs_close", index: t.index }, true)
                    }
                    className="rounded p-0.5 text-muted-foreground opacity-60 hover:bg-muted hover:text-foreground hover:opacity-100"
                    aria-label={`Close ${t.title}`}
                  >
                    <X className="size-3" strokeWidth={1.6} />
                  </button>
                ) : null}
              </div>
            ))}
            <button
              type="button"
              onClick={() => void runAction({ op: "tabs_open" }, true)}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              aria-label="New browser tab"
              title="New tab"
            >
              <Plus className="size-3.5" strokeWidth={1.6} />
            </button>
          </div>
        ) : null}

        {/* Annotated screenshot preview bar */}
        {annotatedImage ? (
          <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5 text-xs">
            <span className="font-medium text-foreground">
              Annotated element map (@refs)
            </span>
            <button
              type="button"
              onClick={() => setAnnotatedImage(null)}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-foreground hover:bg-muted"
            >
              <X className="size-3" strokeWidth={1.6} />
              Back to live view
            </button>
          </div>
        ) : null}

        {/* Main interactive viewport */}
        <div
          className="relative min-h-0 flex-1 overflow-auto bg-muted/15"
          onWheel={handleWheel}
        >
          {annotatedImage ? (
            /* oxlint-disable @next/next/no-img-element */
            <img
              src={`data:image/png;base64,${annotatedImage}`}
              alt="Annotated workspace browser screenshot"
              className="mx-auto block h-auto max-w-full"
            />
          ) : image ? (
            <button
              type="button"
              className="block w-full border-0 bg-transparent p-0 text-left focus:outline-none"
              aria-label="Workspace browser viewport — click to interact"
              onClick={handleClick}
              onDoubleClick={handleDoubleClick}
              onKeyDown={handleKeyDown}
            >
              {/* oxlint-disable @next/next/no-img-element */}
              <img
                ref={imgRef}
                src={`data:image/jpeg;base64,${image}`}
                alt={url ? `Live view of ${url}` : "Live workspace browser"}
                className="mx-auto block h-auto max-w-full select-none"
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
                  {busy ? "Loading page…" : "Agent browser ready"}
                </p>
                <p className="max-w-xs text-xs text-muted-foreground">
                  {error ??
                    "Enter any local or external address above to browse alongside the agent."}
                </p>
              </div>
              {devServerUrl ? (
                <button
                  type="button"
                  onClick={() =>
                    void runAction({ op: "open", url: devServerUrl }, true)
                  }
                  className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                >
                  Open local app
                </button>
              ) : null}
            </div>
          )}
        </div>

        {/* Collapsible Agent Browser DevTools */}
        {showDevtools ? (
          <AgentBrowserDevtools
            onCommand={sendCommand}
            onSendToChat={onSendToChat}
            onAnnotate={() => void handleCaptureAnnotated()}
            onSavePdf={() => void handleSavePdf()}
            currentUrl={url}
          />
        ) : null}
      </div>
    );
  },
);
