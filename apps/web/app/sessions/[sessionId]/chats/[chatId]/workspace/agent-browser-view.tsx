"use client";

import { ArrowLeft, ArrowRight, Loader2, RotateCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentBrowserFrameResponse } from "@/app/api/sessions/[sessionId]/agent-browser/route";
import type { AgentBrowserOp } from "@/lib/preview/agent-browser-commands";

const FRAME_INTERVAL_MS = 1200;

type Props = {
  sessionId: string;
  initialUrl?: string | null;
};

/**
 * Live view of the workspace browser the agent drives. Polls frames and lets
 * the user click, scroll, type and navigate in the same session. Because it
 * is a real Chrome in the sandbox, it loads sites that refuse to be embedded.
 */
export function AgentBrowserView({ sessionId, initialUrl }: Props) {
  const [image, setImage] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const inFlightRef = useRef(false);
  const openedInitialRef = useRef(false);

  const send = useCallback(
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

  const pullFrame = useCallback(async () => {
    if (inFlightRef.current || document.hidden) return;
    inFlightRef.current = true;
    const data = await send({ op: "frame" });
    inFlightRef.current = false;
    if (!data) return;
    if (data.ok && data.image) {
      setImage(data.image);
      setUrl(data.url ?? null);
      setError(null);
    } else {
      setError(data.error ?? null);
    }
  }, [send]);

  useEffect(() => {
    void pullFrame();
    const id = window.setInterval(() => void pullFrame(), FRAME_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [pullFrame]);

  const act = useCallback(
    async (op: AgentBrowserOp) => {
      setBusy(true);
      // Wait for any in-flight frame so the action lands before the next capture.
      const data = await send(op);
      if (data && !data.ok && data.error) setError(data.error);
      setBusy(false);
      void pullFrame();
    },
    [send, pullFrame],
  );

  useEffect(() => {
    if (openedInitialRef.current || !initialUrl) return;
    openedInitialRef.current = true;
    void act({ op: "open", url: initialUrl });
  }, [initialUrl, act]);

  const toViewport = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth) return null;
    const rect = img.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / rect.width) * img.naturalWidth,
      y: ((clientY - rect.top) / rect.height) * img.naturalHeight,
    };
  };

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    const point = toViewport(e.clientX, e.clientY);
    if (point) void act({ op: "click", ...point });
    e.currentTarget.parentElement?.focus();
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const point = toViewport(e.clientX, e.clientY);
    if (point)
      void act({ op: "scroll", ...point, dy: Math.sign(e.deltaY) * 300 });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key.length === 1) {
      e.preventDefault();
      void act({ op: "type", text: e.key });
    } else if (
      /^(Enter|Tab|Backspace|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/.test(
        e.key,
      )
    ) {
      e.preventDefault();
      void act({ op: "press", key: e.key });
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    setEditing(false);
    void act({ op: "open", url: draft });
  };

  return (
    <div className="bw-live">
      <div className="bw-live-bar">
        <button
          type="button"
          className="rail-btn"
          aria-label="Back"
          onClick={() => void act({ op: "nav", dir: "back" })}
        >
          <ArrowLeft size={14} strokeWidth={1.6} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="rail-btn"
          aria-label="Forward"
          onClick={() => void act({ op: "nav", dir: "forward" })}
        >
          <ArrowRight size={14} strokeWidth={1.6} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="rail-btn"
          aria-label="Reload"
          onClick={() => void act({ op: "nav", dir: "reload" })}
        >
          <RotateCw size={13.5} strokeWidth={1.6} aria-hidden="true" />
        </button>
        <form className="bw-live-addr" onSubmit={handleSubmit}>
          <input
            value={editing ? draft : (url ?? "")}
            placeholder="Enter an address"
            aria-label="Live browser address"
            spellCheck={false}
            autoComplete="off"
            onFocus={() => {
              setEditing(true);
              setDraft(url ?? "");
            }}
            onBlur={() => setEditing(false)}
            onChange={(e) => setDraft(e.target.value)}
          />
        </form>
        {busy ? (
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
        ) : null}
      </div>
      {/* biome-ignore lint: keyboard capture surface for the remote browser */}
      <div
        className="bw-live-stage"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        role="application"
        aria-label="Live workspace browser"
        onWheel={handleWheel}
        onKeyDown={handleKeyDown}
      >
        {image ? (
          <button
            type="button"
            className="bw-live-hit"
            aria-label="Click in browser"
            onClick={handleClick}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              ref={imgRef}
              className="bw-live-img"
              src={`data:image/jpeg;base64,${image}`}
              alt="Workspace browser"
              draggable={false}
            />
          </button>
        ) : (
          <p className="bw-live-empty">
            {error ?? "Connecting to the workspace browser"}
          </p>
        )}
      </div>
    </div>
  );
}
