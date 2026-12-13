import {
  ArrowUp,
  Check,
  FileText,
  Loader2,
  ShieldAlert,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  ChatMessage,
  PendingPermission,
  PermissionMode,
  ToolCallRecord,
} from "@/types";

const MODE_META: Record<
  PermissionMode,
  { label: string; description: string }
> = {
  plan: { label: "Plan", description: "Read-only planning" },
  ask: { label: "Ask", description: "Confirm edits and commands" },
  auto: { label: "Auto", description: "Auto-approve workspace edits" },
  full: { label: "Full", description: "Unrestricted local execution" },
};

interface ChatPaneProps {
  messages: ChatMessage[];
  mode: PermissionMode;
  isRunning: boolean;
  error: string | null;
  pendingPermission: PendingPermission | null;
  onChangeMode: (mode: PermissionMode) => void;
  onSend: (text: string, overrideMode?: PermissionMode) => void;
  onStop: () => void;
}

function ToolCallRow({ call }: { call: ToolCallRecord }) {
  const [expanded, setExpanded] = useState(false);
  const summary =
    call.name === "read_file" || call.name === "write_file"
      ? String(call.args.path ?? "")
      : call.name === "run_command"
        ? String(call.args.command ?? "")
        : "";

  return (
    <div className="rounded-lg border hairline bg-[var(--surface)] text-xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[var(--fg-2)] transition-colors duration-150 hover:text-[var(--fg)]"
      >
        {call.name === "run_command" ? (
          <Terminal size={14} strokeWidth={1.5} className="shrink-0" />
        ) : (
          <FileText size={14} strokeWidth={1.5} className="shrink-0" />
        )}
        <span className="font-medium text-[var(--fg)]">{call.name}</span>
        {summary && (
          <span className="truncate font-mono text-[11px] text-[var(--fg-3)]">
            {summary}
          </span>
        )}
        <span className="ml-auto shrink-0 text-[11px] text-[var(--fg-3)]">
          {call.status === "running" && (
            <Loader2 size={13} className="animate-spin" />
          )}
          {call.status === "done" && (
            <Check size={13} className="text-[var(--ok)]" />
          )}
          {(call.status === "error" || call.status === "denied") && (
            <X size={13} className="text-[var(--danger)]" />
          )}
        </span>
      </button>
      {expanded && call.output && (
        <pre className="max-h-48 overflow-auto border-t hairline px-3 py-2 font-mono text-[11px] text-[var(--fg-2)] whitespace-pre-wrap">
          {call.output}
        </pre>
      )}
    </div>
  );
}

export function ChatPane({
  messages,
  mode,
  isRunning,
  error,
  pendingPermission,
  onChangeMode,
  onSend,
  onStop,
}: ChatPaneProps) {
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isRunning]);

  const lastMessage = messages.at(-1);
  const showPlanReview =
    !isRunning &&
    mode === "plan" &&
    lastMessage?.role === "assistant" &&
    lastMessage.content.trim().length > 0;

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed || isRunning) return;
    setDraft("");
    onSend(trimmed);
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-[var(--bg)]">
      <div className="flex-1 overflow-y-auto px-6 py-6">
        {messages.length === 0 ? (
          <div className="mx-auto flex h-full max-w-xl flex-col items-start justify-center gap-3">
            <h1 className="text-lg font-medium text-[var(--fg)]">
              Local workspace ready
            </h1>
            <p className="text-sm text-[var(--fg-2)]">
              Open a folder from the sidebar, add your API key in Settings, and
              ask Entry to inspect, plan, or build directly on your machine.
            </p>
            <div className="mt-2 flex flex-wrap gap-2 text-xs text-[var(--fg-3)]">
              <span className="rounded-md border hairline bg-[var(--surface)] px-2 py-1 font-mono">
                Shift+Tab
              </span>
              <span className="py-1">Cycle Plan / Ask / Auto / Full</span>
              <span className="rounded-md border hairline bg-[var(--surface)] px-2 py-1 font-mono">
                Ctrl+,
              </span>
              <span className="py-1">Settings</span>
            </div>
          </div>
        ) : (
          <div className="mx-auto flex max-w-2xl flex-col gap-5">
            {messages.map((msg) => (
              <div key={msg.id} className="flex flex-col gap-2">
                <div className="text-xs font-medium text-[var(--fg-3)]">
                  {msg.role === "user" ? "You" : "Entry"}
                </div>
                {msg.toolCalls && msg.toolCalls.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    {msg.toolCalls.map((tc) => (
                      <ToolCallRow key={tc.id} call={tc} />
                    ))}
                  </div>
                )}
                {msg.content && (
                  <div
                    className={`whitespace-pre-wrap text-sm leading-relaxed ${
                      msg.role === "user"
                        ? "rounded-xl border hairline bg-[var(--surface)] px-4 py-3 text-[var(--fg)]"
                        : "text-[var(--fg)]"
                    }`}
                  >
                    {msg.content}
                  </div>
                )}
              </div>
            ))}
            {error && (
              <div className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger)]/10 px-4 py-3 text-xs text-[var(--danger)]">
                {error}
              </div>
            )}
            <div ref={endRef} />
          </div>
        )}
      </div>

      {pendingPermission && (
        <div className="mx-auto mb-3 w-full max-w-2xl px-6">
          <div className="flex items-center justify-between gap-3 rounded-xl border hairline bg-[var(--surface)] px-4 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <ShieldAlert
                size={16}
                strokeWidth={1.5}
                className="shrink-0 text-[var(--accent)]"
              />
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--fg)]">
                  Allow {pendingPermission.toolName}?
                </div>
                <div className="truncate font-mono text-[11px] text-[var(--fg-2)]">
                  {pendingPermission.summary}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => pendingPermission.resolve("deny")}
                className="rounded-lg border hairline px-2.5 py-1.5 text-xs text-[var(--fg-2)] transition-colors duration-150 hover:text-[var(--fg)]"
              >
                Deny
              </button>
              <button
                type="button"
                onClick={() => pendingPermission.resolve("allow_always")}
                className="rounded-lg border hairline bg-[var(--surface-2)] px-2.5 py-1.5 text-xs text-[var(--fg)] transition-colors duration-150 hover:border-[var(--line-strong)]"
              >
                Allow always
              </button>
              <button
                type="button"
                onClick={() => pendingPermission.resolve("allow_once")}
                className="rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-xs font-medium text-white transition-opacity duration-150 hover:opacity-90"
              >
                Allow once
              </button>
            </div>
          </div>
        </div>
      )}

      {showPlanReview && (
        <div className="mx-auto mb-3 w-full max-w-2xl px-6">
          <div className="flex items-center justify-between gap-3 rounded-xl border hairline bg-[var(--surface)] px-4 py-2.5">
            <span className="text-xs text-[var(--fg-2)]">
              Plan ready to review
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  onSend(
                    "Ask me any clarifying questions before we revise the plan.",
                    "plan",
                  )
                }
                className="rounded-lg border hairline px-2.5 py-1 text-xs text-[var(--fg-2)] transition-colors duration-150 hover:text-[var(--fg)]"
              >
                Clarify
              </button>
              <button
                type="button"
                onClick={() => setDraft("Revise the plan to ")}
                className="rounded-lg border hairline px-2.5 py-1 text-xs text-[var(--fg-2)] transition-colors duration-150 hover:text-[var(--fg)]"
              >
                Revise
              </button>
              <button
                type="button"
                onClick={() => {
                  onChangeMode("auto");
                  onSend(
                    "Plan approved. Proceed with implementing the plan step by step.",
                    "auto",
                  );
                }}
                className="rounded-lg bg-[var(--accent)] px-3 py-1 text-xs font-medium text-white transition-opacity duration-150 hover:opacity-90"
              >
                Approve & Build
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="border-t hairline px-6 py-4">
        <div className="mx-auto max-w-2xl rounded-xl border hairline bg-[var(--surface)] p-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={
              mode === "plan"
                ? "Describe what to plan (read-only)..."
                : "Ask Entry to inspect, edit, or run commands..."
            }
            rows={2}
            className="w-full resize-none bg-transparent px-2 py-1.5 text-sm text-[var(--fg)] placeholder:text-[var(--fg-3)] focus:outline-none"
          />
          <div className="flex items-center justify-between px-1 pt-1">
            <div className="flex items-center gap-1">
              {(["plan", "ask", "auto", "full"] as PermissionMode[]).map(
                (m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => onChangeMode(m)}
                    title={MODE_META[m].description}
                    className={`rounded-md px-2 py-1 text-xs transition-colors duration-150 ${
                      mode === m
                        ? "bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                        : "text-[var(--fg-3)] hover:text-[var(--fg-2)]"
                    }`}
                  >
                    {MODE_META[m].label}
                  </button>
                ),
              )}
            </div>
            {isRunning ? (
              <button
                type="button"
                onClick={onStop}
                className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--fg)] transition-colors duration-150 hover:bg-[var(--danger)] hover:text-white"
                title="Stop"
              >
                <Square size={12} strokeWidth={1.5} />
              </button>
            ) : (
              <button
                type="button"
                onClick={submit}
                disabled={!draft.trim()}
                className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent)] text-white transition-opacity duration-150 hover:opacity-90 disabled:opacity-40"
                title="Send"
              >
                <ArrowUp size={15} strokeWidth={1.75} />
              </button>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}
