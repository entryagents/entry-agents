"use client";

import {
  Camera,
  Code2,
  Cookie,
  FileDown,
  Globe,
  Loader2,
  MousePointerClick,
  RefreshCw,
  Send,
  Terminal,
  Trees,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { AgentBrowserFrameResponse } from "@/app/api/sessions/[sessionId]/agent-browser/route";
import type { AgentBrowserOp } from "@/lib/preview/agent-browser-commands";

type DevtoolsTab = "snapshot" | "console" | "network" | "storage";

type Props = {
  onCommand: (op: AgentBrowserOp) => Promise<AgentBrowserFrameResponse | null>;
  onSendToChat?: (text: string) => void;
  onAnnotate: () => void;
  onSavePdf: () => void;
  currentUrl: string | null;
};

interface RefLine {
  id: string;
  ref: string | null;
  text: string;
}

function parseSnapshotRefs(raw: string): RefLine[] {
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .slice(0, 150)
    .map((line, idx) => {
      const match = line.match(/@e\d+|\[ref=(e\d+)\]/i);
      const ref = match
        ? match[0].startsWith("@")
          ? match[0]
          : `@${match[1] ?? ""}`
        : null;
      return { id: `${idx}-${ref ?? "line"}`, ref, text: line };
    });
}

/**
 * Live `agent-browser` DevTools drawer: interactive @ref accessibility tree,
 * console + JS eval, network requests, and cookies/storage inspection.
 */
export function AgentBrowserDevtools({
  onCommand,
  onSendToChat,
  onAnnotate,
  onSavePdf,
  currentUrl,
}: Props) {
  const [tab, setTab] = useState<DevtoolsTab>("snapshot");
  const [snapshotMode, setSnapshotMode] = useState<"interactive" | "delta">(
    "interactive",
  );
  const [storageKind, setStorageKind] = useState<
    "cookies" | "local" | "session"
  >("cookies");
  const [loading, setLoading] = useState(false);
  const [output, setOutput] = useState<string>("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [evalDraft, setEvalDraft] = useState("");
  const [evalResult, setEvalResult] = useState<string | null>(null);

  const loadTab = useCallback(
    async (
      targetTab: DevtoolsTab,
      snapMode = snapshotMode,
      storeKind = storageKind,
    ) => {
      setLoading(true);
      setErrorText(null);
      let res: AgentBrowserFrameResponse | null = null;
      if (targetTab === "snapshot") {
        res = await onCommand({ op: "snapshot", mode: snapMode });
      } else if (targetTab === "console") {
        const [consoleRes, errRes] = await Promise.all([
          onCommand({ op: "console" }),
          onCommand({ op: "errors" }),
        ]);
        const combined = [
          errRes?.output?.trim() ? `Errors:\n${errRes.output.trim()}` : "",
          consoleRes?.output?.trim()
            ? `Console:\n${consoleRes.output.trim()}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        res = {
          ok: Boolean(consoleRes?.ok || errRes?.ok),
          output: combined,
          error: !consoleRes?.ok && !errRes?.ok ? consoleRes?.error : undefined,
        };
      } else if (targetTab === "network") {
        res = await onCommand({ op: "network" });
      } else if (storeKind === "cookies") {
        res = await onCommand({ op: "cookies" });
      } else {
        res = await onCommand({ op: "storage", area: storeKind });
      }
      setLoading(false);
      if (!res) {
        setErrorText("Could not reach the browser session");
        return;
      }
      if (!res.ok && res.error) {
        setErrorText(res.error);
      }
      setOutput(res.output ?? "");
    },
    [onCommand, snapshotMode, storageKind],
  );

  useEffect(() => {
    void loadTab(tab, snapshotMode, storageKind);
  }, [tab, snapshotMode, storageKind, loadTab]);

  const refLines = useMemo(
    () => (tab === "snapshot" ? parseSnapshotRefs(output) : []),
    [tab, output],
  );

  const handleClickRef = async (ref: string) => {
    setLoading(true);
    await onCommand({ op: "click_ref", ref });
    await loadTab("snapshot", snapshotMode, storageKind);
  };

  const handleRunEval = async (e: React.FormEvent) => {
    e.preventDefault();
    const expr = evalDraft.trim();
    if (!expr) return;
    setLoading(true);
    const res = await onCommand({ op: "eval", expression: expr });
    setLoading(false);
    setEvalResult(
      res?.ok
        ? res.output?.trim() || "(undefined)"
        : (res?.error ?? "Evaluation failed"),
    );
    setEvalDraft("");
  };

  const handleSendOutputToChat = () => {
    if (!onSendToChat) return;
    const excerpt = (output || evalResult || "").trim().slice(0, 2000);
    onSendToChat(
      `Inspect this ${tab} output from ${currentUrl ?? "the browser"}:\n\`\`\`\n${excerpt || "No output captured"}\n\`\`\``,
    );
  };

  return (
    <div className="flex h-56 shrink-0 flex-col border-t border-border bg-background">
      {/* Drawer tab bar */}
      <div className="flex items-center gap-1 overflow-x-auto border-b border-border px-2 py-1">
        {(
          [
            { id: "snapshot", label: "Elements", icon: Trees },
            { id: "console", label: "Console", icon: Terminal },
            { id: "network", label: "Network", icon: Globe },
            { id: "storage", label: "Storage", icon: Cookie },
          ] as const
        ).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors duration-150 ${
              tab === id
                ? "bg-muted text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            }`}
          >
            <Icon className="size-3.5" strokeWidth={1.5} />
            {label}
          </button>
        ))}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {tab === "snapshot" ? (
            <button
              type="button"
              onClick={() =>
                setSnapshotMode((prev) =>
                  prev === "interactive" ? "delta" : "interactive",
                )
              }
              className="inline-flex h-7 items-center rounded-md border border-border px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              title="Toggle full interactive snapshot vs delta changes"
            >
              {snapshotMode === "delta" ? "Delta" : "Interactive"}
            </button>
          ) : null}

          {tab === "storage" ? (
            <div className="flex items-center rounded-md border border-border p-0.5">
              {(["cookies", "local", "session"] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => setStorageKind(kind)}
                  className={`h-6 rounded px-1.5 text-[11px] font-medium transition-colors ${
                    storageKind === kind
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {kind === "cookies"
                    ? "Cookies"
                    : kind === "local"
                      ? "Local"
                      : "Session"}
                </button>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            onClick={onAnnotate}
            className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            title="Capture annotated screenshot with element refs"
          >
            <Camera className="size-3.5" strokeWidth={1.5} />
            <span className="hidden sm:inline">Annotate</span>
          </button>

          <button
            type="button"
            onClick={onSavePdf}
            className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            title="Export page to PDF in workspace"
          >
            <FileDown className="size-3.5" strokeWidth={1.5} />
            <span className="hidden sm:inline">PDF</span>
          </button>

          {onSendToChat && output.trim() ? (
            <button
              type="button"
              onClick={handleSendOutputToChat}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted/60"
              title="Send output to agent chat"
            >
              <Send className="size-3" strokeWidth={1.5} />
              <span className="hidden sm:inline">Send to chat</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => void loadTab(tab, snapshotMode, storageKind)}
            disabled={loading}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground disabled:opacity-50"
            aria-label="Refresh inspector"
          >
            {loading ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="size-3.5" strokeWidth={1.5} />
            )}
          </button>
        </div>
      </div>

      {/* Drawer body */}
      <div className="min-h-0 flex-1 overflow-auto font-mono text-xs">
        {errorText ? (
          <div className="px-3 py-2 text-destructive">{errorText}</div>
        ) : null}

        {tab === "snapshot" ? (
          refLines.length > 0 ? (
            <div className="divide-y divide-border/50">
              {refLines.map((line) => (
                <div
                  key={line.id}
                  className="flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-muted/30"
                >
                  <span className="min-w-0 flex-1 truncate text-foreground/90">
                    {line.text}
                  </span>
                  {line.ref ? (
                    <button
                      type="button"
                      onClick={() => void handleClickRef(line.ref!)}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                    >
                      <MousePointerClick className="size-3" strokeWidth={1.5} />
                      Click {line.ref}
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <p className="px-3 py-4 font-sans text-xs text-muted-foreground">
              {loading
                ? "Reading accessibility tree…"
                : "No interactive elements captured yet"}
            </p>
          )
        ) : (
          <div className="space-y-2 p-3">
            {evalResult !== null && tab === "console" ? (
              <div className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-foreground">
                <span className="mr-2 text-muted-foreground">&lt;</span>
                {evalResult}
              </div>
            ) : null}
            {output.trim() ? (
              <pre className="whitespace-pre-wrap break-words text-foreground/90">
                {output}
              </pre>
            ) : (
              <p className="font-sans text-xs text-muted-foreground">
                {loading ? "Loading…" : "Nothing captured yet"}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Inline JS eval bar for Console tab */}
      {tab === "console" ? (
        <form
          onSubmit={(e) => void handleRunEval(e)}
          className="flex items-center gap-2 border-t border-border px-3 py-1.5"
        >
          <Code2
            className="size-3.5 shrink-0 text-muted-foreground"
            strokeWidth={1.5}
          />
          <input
            value={evalDraft}
            onChange={(e) => setEvalDraft(e.target.value)}
            placeholder="Evaluate JavaScript in page…"
            className="min-w-0 flex-1 bg-transparent font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <button
            type="submit"
            disabled={!evalDraft.trim() || loading}
            className="rounded-md border border-border px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-40"
          >
            Run
          </button>
        </form>
      ) : null}
    </div>
  );
}
