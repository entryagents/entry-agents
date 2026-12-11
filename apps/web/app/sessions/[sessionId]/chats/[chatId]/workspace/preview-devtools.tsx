"use client";

import { Trash2 } from "lucide-react";
import { useState } from "react";
import type { InspectorEvent } from "./use-preview-inspector";

type Tab = "console" | "network";

type Props = {
  events: InspectorEvent[];
  onClear: () => void;
  onFix: (text: string) => void;
};

/** Collapsible console and network drawer for the preview inspector. */
export function PreviewDevtools({ events, onClear, onFix }: Props) {
  const [tab, setTab] = useState<Tab>("console");
  const [errorsOnly, setErrorsOnly] = useState(false);

  const consoleRows = events.filter(
    (e) =>
      (e.type === "console" || e.type === "error") &&
      (!errorsOnly ||
        e.type === "error" ||
        (e.type === "console" && (e.level === "error" || e.level === "warn"))),
  );
  const networkRows = events.filter((e) => e.type === "network");
  const failedCount = networkRows.filter(
    (e) => e.type === "network" && (e.failed || e.status >= 400),
  ).length;

  return (
    <div className="bw-dev">
      <div className="bw-dev-head">
        <button
          type="button"
          className="bw-dev-tab"
          data-active={tab === "console" || undefined}
          onClick={() => setTab("console")}
        >
          Console <span className="num">{consoleRows.length}</span>
        </button>
        <button
          type="button"
          className="bw-dev-tab"
          data-active={tab === "network" || undefined}
          onClick={() => setTab("network")}
        >
          Network <span className="num">{networkRows.length}</span>
          {failedCount ? (
            <span className="num bw-dev-bad">{failedCount} failed</span>
          ) : null}
        </button>
        <span className="bw-dev-spacer" />
        {tab === "console" ? (
          <label className="bw-dev-check">
            <input
              type="checkbox"
              checked={errorsOnly}
              onChange={(e) => setErrorsOnly(e.target.checked)}
            />
            Errors only
          </label>
        ) : null}
        <button
          type="button"
          className="rail-btn"
          aria-label="Clear"
          title="Clear"
          onClick={onClear}
        >
          <Trash2 size={13} strokeWidth={1.6} aria-hidden="true" />
        </button>
      </div>
      <div className="bw-dev-body">
        {tab === "console"
          ? consoleRows.map((e) => {
              const isError =
                e.type === "error" ||
                (e.type === "console" && e.level === "error");
              const text =
                e.type === "console" || e.type === "error" ? e.text : "";
              return (
                <div
                  key={e.id}
                  className="bw-dev-row"
                  data-level={
                    isError
                      ? "error"
                      : e.type === "console"
                        ? e.level
                        : undefined
                  }
                >
                  <span className="bw-dev-text">{text}</span>
                  {isError ? (
                    <button
                      type="button"
                      className="sable-btn-sm"
                      onClick={() => onFix(text)}
                    >
                      Fix with agent
                    </button>
                  ) : null}
                </div>
              );
            })
          : networkRows.map((e) =>
              e.type === "network" ? (
                <div
                  key={e.id}
                  className="bw-dev-row"
                  data-level={e.failed || e.status >= 400 ? "error" : undefined}
                >
                  <span className="num bw-dev-method">{e.method}</span>
                  <span className="num bw-dev-status">
                    {e.failed ? "failed" : e.status}
                  </span>
                  <span className="bw-dev-text">{e.url}</span>
                  <span className="num bw-dev-ms">{e.ms} ms</span>
                </div>
              ) : null,
            )}
        {(tab === "console" ? consoleRows : networkRows).length === 0 ? (
          <p className="bw-dev-empty">Nothing captured yet</p>
        ) : null}
      </div>
    </div>
  );
}
