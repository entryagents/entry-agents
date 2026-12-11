"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  PREVIEW_CHANNEL,
  parsePreviewMessage,
  type PickedElement,
  type PreviewMessage,
} from "@/lib/preview/bridge-messages";

const MAX_EVENTS = 500;

export type InspectorEvent = Exclude<
  PreviewMessage,
  { type: "ready" } | { type: "navigate" } | { type: "picked" }
> & { id: number };

type Options = {
  frameRef: React.RefObject<HTMLIFrameElement | null>;
  enabled: boolean;
  onNavigate: (url: string) => void;
  onPicked: (el: PickedElement) => void;
};

/** Collects bridge events from the preview iframe and drives the element picker. */
export function usePreviewInspector({
  frameRef,
  enabled,
  onNavigate,
  onPicked,
}: Options) {
  const [events, setEvents] = useState<InspectorEvent[]>([]);
  const [ready, setReady] = useState(false);
  const [picking, setPicking] = useState(false);
  const idRef = useRef(0);
  const cbRef = useRef({ onNavigate, onPicked });
  cbRef.current = { onNavigate, onPicked };

  useEffect(() => {
    if (!enabled) return;
    const handler = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow) return;
      const msg = parsePreviewMessage(e.data);
      if (!msg) return;
      switch (msg.type) {
        case "ready":
          setReady(true);
          break;
        case "navigate":
          cbRef.current.onNavigate(msg.url);
          break;
        case "picked":
          setPicking(false);
          cbRef.current.onPicked(msg);
          break;
        default: {
          const id = ++idRef.current;
          setEvents((prev) => [...prev, { ...msg, id }].slice(-MAX_EVENTS));
        }
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [enabled, frameRef]);

  const handleTogglePicker = useCallback(() => {
    const next = !picking;
    setPicking(next);
    frameRef.current?.contentWindow?.postMessage(
      { channel: `${PREVIEW_CHANNEL}-cmd`, type: "pick", on: next },
      "*",
    );
  }, [picking, frameRef]);

  const handleClear = useCallback(() => setEvents([]), []);
  const reset = useCallback(() => {
    setReady(false);
    setPicking(false);
    setEvents([]);
  }, []);

  return { events, ready, picking, handleTogglePicker, handleClear, reset };
}
