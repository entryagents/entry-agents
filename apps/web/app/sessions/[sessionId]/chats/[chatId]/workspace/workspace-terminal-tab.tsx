"use client";

import { isImeComposing } from "@/lib/ime-keyboard";

import {
  Check,
  ChevronDown,
  Copy,
  Eraser,
  Loader2,
  Play,
  RotateCw,
  Square,
  Terminal as TerminalIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";
import type { FileSuggestion } from "@/app/api/sessions/[sessionId]/files/route";
import type { WorkspaceFileContentResponse } from "@/app/api/sessions/[sessionId]/files/content/route";
import type { TerminalExecResponse } from "@/app/api/sessions/[sessionId]/terminal/route";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  DevUrlChip,
  extractDevUrls,
} from "@/components/workspace/dev-url-chip";
import { fetcher } from "@/lib/swr";
import { parseAnsiSegments } from "@/lib/terminal/ansi";
import { subscribePendingTerminalCommand } from "@/lib/terminal/pending-command";
import { cn } from "@/lib/utils";
import {
  detectPackageRunner,
  formatScriptCommand,
  parsePackageJsonScripts,
} from "./sable-rail-helpers";

interface TerminalLogEntry {
  id: string;
  command: string;
  scriptName?: string;
  cwd: string;
  timestamp: Date;
  durationMs?: number;
  result?: TerminalExecResponse;
  error?: string;
  running?: boolean;
  stopped?: boolean;
}

const AnsiOutput = memo(function AnsiOutput({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const segments = useMemo(() => parseAnsiSegments(text), [text]);
  return (
    <pre className={cn("tm-out", className)}>
      {segments.map((seg, index) => {
        const styleClass = cn(
          seg.style.fgClass,
          seg.style.bold && "font-semibold",
          seg.style.dim && "opacity-65",
          seg.style.italic && "italic",
          seg.style.underline && "underline",
        );
        return styleClass ? (
          <span key={index} className={styleClass}>
            {seg.text}
          </span>
        ) : (
          seg.text
        );
      })}
    </pre>
  );
});

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatPromptPath(
  cwd: string | undefined,
  repoName?: string | null,
): string {
  if (!cwd || cwd === "~") {
    return repoName ? `~/${repoName}` : "~/workspace";
  }
  const normalized = cwd.replace(/\/+$/, "");
  if (
    normalized === "/home/boxd/workspace" ||
    normalized === "/var/tmp/entry/workspace" ||
    normalized === "/workspace"
  ) {
    return repoName ? `~/${repoName}` : "~/workspace";
  }
  const rel = normalized
    .replace(/^\/home\/boxd\/workspace\/?/, "")
    .replace(/^\/var\/tmp\/entry\/workspace\/?/, "")
    .replace(/^\/workspace\/?/, "");
  if (rel && rel !== normalized) {
    return repoName ? `~/${repoName}/${rel}` : `~/workspace/${rel}`;
  }
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized || "/";
  return `…/${parts.slice(-2).join("/")}`;
}

export function WorkspaceTerminalTab({
  sessionId,
  canRun = true,
  repoName,
  files,
  onOpenPreview,
}: {
  sessionId: string;
  canRun?: boolean;
  repoName?: string | null;
  files?: FileSuggestion[] | null;
  onOpenPreview?: (url: string) => void;
}) {
  const [logs, setLogs] = useState<TerminalLogEntry[]>(() => {
    if (typeof window === "undefined" || !sessionId) return [];
    try {
      const stored = localStorage.getItem(`entry:terminal-logs:${sessionId}`);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          return parsed.map((item) => ({
            ...item,
            running: false,
            timestamp: new Date(item.timestamp),
          }));
        }
      }
    } catch {
      // ignore
    }
    return [];
  });
  const [currentCwd, setCurrentCwd] = useState<string | undefined>(undefined);
  const [inputCommand, setInputCommand] = useState("");
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [commandHistory, setCommandHistory] = useState<string[]>(() => {
    if (typeof window === "undefined" || !sessionId) return [];
    try {
      const stored = localStorage.getItem(
        `entry:terminal-history:${sessionId}`,
      );
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return [];
  });
  const [isRunning, setIsRunning] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const terminalCommandIdRef = useRef<string | null>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const hasPackageJson = useMemo(() => {
    if (!files || files.length === 0) return canRun;
    return files.some((f) => !f.isDirectory && f.value === "package.json");
  }, [canRun, files]);

  const packageRunner = useMemo(
    () =>
      detectPackageRunner(
        files?.filter((f) => !f.isDirectory).map((f) => f.value),
      ),
    [files],
  );

  const { data: pkgData } = useSWR<WorkspaceFileContentResponse>(
    canRun && hasPackageJson
      ? `/api/sessions/${sessionId}/files/content?path=package.json`
      : null,
    fetcher,
    { revalidateOnFocus: false, shouldRetryOnError: false },
  );

  const scripts = useMemo(
    () => (pkgData?.content ? parsePackageJsonScripts(pkgData.content) : []),
    [pkgData?.content],
  );

  useEffect(() => {
    if (typeof window === "undefined" || !sessionId) return;
    try {
      localStorage.setItem(
        `entry:terminal-logs:${sessionId}`,
        JSON.stringify(logs.slice(-50)),
      );
    } catch {
      // ignore
    }
  }, [sessionId, logs]);

  useEffect(() => {
    if (typeof window === "undefined" || !sessionId) return;
    try {
      localStorage.setItem(
        `entry:terminal-history:${sessionId}`,
        JSON.stringify(commandHistory.slice(0, 50)),
      );
    } catch {
      // ignore
    }
  }, [sessionId, commandHistory]);

  const scrollToBottom = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [logs, scrollToBottom]);

  const handleClear = useCallback(() => {
    setLogs([]);
    if (typeof window !== "undefined" && sessionId) {
      try {
        localStorage.removeItem(`entry:terminal-logs:${sessionId}`);
      } catch {
        // ignore
      }
    }
  }, [sessionId]);

  const handleStopRunning = useCallback(async () => {
    const controller = abortControllerRef.current;
    const commandId = terminalCommandIdRef.current;
    if (!controller || !commandId) return;
    try {
      // A very fast Ctrl+C can arrive before the POST has persisted its lease.
      for (let attempt = 0; attempt < 4; attempt++) {
        const res = await fetch(
          `/api/sessions/${sessionId}/terminal?commandId=${encodeURIComponent(commandId)}`,
          { method: "DELETE" },
        );
        if (res.ok) {
          if (abortControllerRef.current === controller) controller.abort();
          return;
        }
        if (res.status !== 409)
          throw new Error("Remote cancellation request was not confirmed");
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      if (abortControllerRef.current === controller)
        toast.error("Command is not ready to stop remotely; retry.");
    } catch {
      toast.error("Could not stop the remote command. Retry.");
    }
  }, [sessionId]);

  const executeCommand = useCallback(
    async (cmdToRun: string, scriptName?: string) => {
      const trimmed = cmdToRun.trim();
      if (!trimmed || isRunning || !canRun) return;

      if (trimmed === "clear" || trimmed === "cls") {
        setInputCommand("");
        handleClear();
        return;
      }

      const logId = `${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
      const startedAt = Date.now();
      const matchedScript =
        scriptName ??
        scripts.find(
          (s) => formatScriptCommand(packageRunner, s.name) === trimmed,
        )?.name;

      const newEntry: TerminalLogEntry = {
        id: logId,
        command: trimmed,
        ...(matchedScript ? { scriptName: matchedScript } : {}),
        cwd: currentCwd ?? "~",
        timestamp: new Date(),
        running: true,
      };

      setLogs((prev) => [...prev, newEntry]);
      setCommandHistory((prev) => [
        trimmed,
        ...prev.filter((c) => c !== trimmed),
      ]);
      setHistoryIndex(-1);
      setInputCommand("");
      setIsRunning(true);

      const controller = new AbortController();
      abortControllerRef.current = controller;
      const commandId = crypto.randomUUID();
      terminalCommandIdRef.current = commandId;

      const isCdOnly =
        /^cd(?:\s+|$)/.test(trimmed) &&
        !trimmed.includes("&&") &&
        !trimmed.includes(";");
      const effectiveCommand = isCdOnly ? `${trimmed} && pwd` : trimmed;

      try {
        const response = await fetch(`/api/sessions/${sessionId}/terminal`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            command: effectiveCommand,
            commandId,
            ...(currentCwd ? { cwd: currentCwd } : {}),
          }),
        });

        const data: unknown = await response.json().catch(() => null);
        const durationMs = Date.now() - startedAt;

        if (!response.ok) {
          const err =
            (data as { error?: string })?.error ??
            `Command failed with HTTP ${response.status}`;
          setLogs((prev) =>
            prev.map((l) =>
              l.id === logId
                ? { ...l, running: false, durationMs, error: err }
                : l,
            ),
          );
        } else {
          const res = data as TerminalExecResponse;
          if (isCdOnly && res.success) {
            const nextDir = res.stdout.trim().split("\n").pop()?.trim();
            if (nextDir) {
              setCurrentCwd(nextDir);
            }
          }
          setLogs((prev) =>
            prev.map((l) =>
              l.id === logId
                ? {
                    ...l,
                    running: false,
                    durationMs,
                    cwd: res.cwd,
                    result:
                      isCdOnly && res.success ? { ...res, stdout: "" } : res,
                  }
                : l,
            ),
          );
        }
      } catch (err) {
        const durationMs = Date.now() - startedAt;
        const aborted = err instanceof Error && err.name === "AbortError";
        setLogs((prev) =>
          prev.map((l) =>
            l.id === logId
              ? {
                  ...l,
                  running: false,
                  stopped: aborted,
                  durationMs,
                  ...(aborted
                    ? {}
                    : {
                        error:
                          err instanceof Error ? err.message : "Network error",
                      }),
                }
              : l,
          ),
        );
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          terminalCommandIdRef.current = null;
        }
        setIsRunning(false);
        setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50);
      }
    },
    [
      canRun,
      currentCwd,
      handleClear,
      isRunning,
      packageRunner,
      scripts,
      sessionId,
    ],
  );

  const executeCommandRef = useRef(executeCommand);
  executeCommandRef.current = executeCommand;

  useEffect(() => {
    if (!canRun) return;
    return subscribePendingTerminalCommand(sessionId, (entry) => {
      void executeCommandRef.current(entry.command);
    });
  }, [canRun, sessionId]);

  const flashRunCard = useCallback((runId: string) => {
    const el = scrollerRef.current?.querySelector<HTMLElement>(
      `[data-run="${CSS.escape(runId)}"]`,
    );
    if (!el) return;
    el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    delete el.dataset.flash;
    void el.offsetWidth;
    el.dataset.flash = "";
    window.setTimeout(() => delete el.dataset.flash, 900);
  }, []);

  const handleRunScript = useCallback(
    (scriptName: string) => {
      const runningMatch = logs.find(
        (l) => l.running && l.scriptName === scriptName,
      );
      if (runningMatch) {
        flashRunCard(runningMatch.id);
        return;
      }
      const cmd = formatScriptCommand(packageRunner, scriptName);
      void executeCommand(cmd, scriptName);
    },
    [executeCommand, flashRunCard, logs, packageRunner],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e.nativeEvent)) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
      e.preventDefault();
      handleClear();
      return;
    }

    if (e.ctrlKey && e.key.toLowerCase() === "u") {
      e.preventDefault();
      setInputCommand("");
      setHistoryIndex(-1);
      return;
    }

    if (
      e.ctrlKey &&
      e.key.toLowerCase() === "c" &&
      e.currentTarget.selectionStart === e.currentTarget.selectionEnd
    ) {
      e.preventDefault();
      if (isRunning) {
        handleStopRunning();
      } else if (inputCommand) {
        setLogs((prev) => [
          ...prev,
          {
            id: `${Date.now()}-sigint`,
            command: `${inputCommand}^C`,
            cwd: currentCwd ?? "~",
            timestamp: new Date(),
            stopped: true,
          },
        ]);
        setInputCommand("");
        setHistoryIndex(-1);
      }
      return;
    }

    if (e.key === "Tab" && files && files.length > 0) {
      const parts = inputCommand.split(/\s+/);
      const lastToken = parts[parts.length - 1] ?? "";
      if (lastToken.length > 0) {
        const match = files.find((f) =>
          f.value.toLowerCase().startsWith(lastToken.toLowerCase()),
        );
        if (match) {
          e.preventDefault();
          parts[parts.length - 1] = match.value;
          setInputCommand(parts.join(" "));
          return;
        }
      }
    }

    if (e.key === "Enter") {
      e.preventDefault();
      void executeCommand(inputCommand);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (commandHistory.length > 0) {
        const nextIndex = Math.min(historyIndex + 1, commandHistory.length - 1);
        setHistoryIndex(nextIndex);
        setInputCommand(commandHistory[nextIndex] ?? "");
      }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (historyIndex > 0) {
        const nextIndex = historyIndex - 1;
        setHistoryIndex(nextIndex);
        setInputCommand(commandHistory[nextIndex] ?? "");
      } else if (historyIndex === 0) {
        setHistoryIndex(-1);
        setInputCommand("");
      }
    }
  };

  const handleCopyAll = () => {
    const text = logs
      .map((l) => {
        const out = l.result?.stdout ?? "";
        const err = l.result?.stderr ?? l.error ?? "";
        return `$ ${l.command}\n${out}${err ? `\n${err}` : ""}`;
      })
      .join("\n\n");
    void navigator.clipboard.writeText(text);
    setCopiedAll(true);
    toast.success("Terminal output copied");
    setTimeout(() => setCopiedAll(false), 1800);
  };

  const handleCopySingle = (log: TerminalLogEntry) => {
    const out = log.result?.stdout ?? "";
    const err = log.result?.stderr ?? log.error ?? "";
    const text = `$ ${log.command}\n${out}${err ? `\n${err}` : ""}`;
    void navigator.clipboard.writeText(text);
    setCopiedRunId(log.id);
    setTimeout(() => setCopiedRunId(null), 1600);
  };

  const handleOutputMouseUp = useCallback(() => {
    const selection = window.getSelection();
    if (!selection || selection.toString().length === 0) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const promptPath = formatPromptPath(currentCwd, repoName);

  return (
    <div className="rail-col tm tm-native">
      <div className="rail-bar tm-chrome-bar">
        <span
          className="rail-bar-title truncate font-mono text-[12px]"
          title={currentCwd ?? promptPath}
        >
          <TerminalIcon
            size={13}
            strokeWidth={1.6}
            aria-hidden="true"
            className="text-emerald-400"
          />
          <span className="truncate">bash — {promptPath}</span>
        </span>

        <span className="rail-bar-actions">
          {canRun && scripts.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="sable-btn-sm tm-run-btn"
                  aria-label="Run a script"
                >
                  <Play size={10.5} strokeWidth={2} className="fill-current" />
                  <span>Run</span>
                  <ChevronDown size={11} strokeWidth={1.8} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56 text-xs">
                <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">
                  package.json ({packageRunner})
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {scripts.map((script) => {
                  const runningThis = logs.some(
                    (l) => l.running && l.scriptName === script.name,
                  );
                  return (
                    <DropdownMenuItem
                      key={script.name}
                      onSelect={() => handleRunScript(script.name)}
                      className="flex items-center justify-between gap-2 cursor-pointer"
                      title={script.command}
                    >
                      <span className="truncate font-medium">
                        {script.name}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        {runningThis ? "Running" : script.command}
                      </span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}

          {isRunning ? (
            <button
              type="button"
              className="rail-btn text-rose-400"
              onClick={handleStopRunning}
              aria-label="Stop running command"
              title="Stop command (Ctrl+C)"
            >
              <Square size={11.5} strokeWidth={2} className="fill-current" />
            </button>
          ) : null}

          {logs.length > 0 ? (
            <>
              <button
                type="button"
                className="rail-btn"
                onClick={handleCopyAll}
                aria-label="Copy all output"
                title="Copy all output"
              >
                {copiedAll ? (
                  <Check
                    size={13}
                    strokeWidth={1.8}
                    className="text-emerald-400"
                  />
                ) : (
                  <Copy size={13} strokeWidth={1.6} />
                )}
              </button>
              <button
                type="button"
                className="rail-btn"
                onClick={handleClear}
                aria-label="Clear terminal"
                title="Clear (Ctrl+L)"
              >
                <Eraser size={13} strokeWidth={1.6} />
              </button>
            </>
          ) : null}
        </span>
      </div>

      {/* Native continuous terminal surface */}
      <div
        ref={scrollerRef}
        className="rail-scroll tm-screen"
        role="log"
        aria-label="Terminal output"
        onMouseUp={handleOutputMouseUp}
      >
        {logs.length === 0 || !canRun ? (
          <div className="tm-banner">
            {canRun ? (
              <>
                <span className="tm-banner-muted">
                  Ubuntu Linux · Boxd sandbox shell (type any command, Tab to
                  complete, Ctrl+L to clear)
                </span>
              </>
            ) : (
              <span className="tm-banner-muted">
                Sandbox offline — start or resume this workspace to run shell
                commands
              </span>
            )}
          </div>
        ) : null}

        <div className="tm-stream">
          {logs.map((log) => {
            const exitCode = log.result?.exitCode;
            const isFail =
              !log.running &&
              !log.stopped &&
              Boolean(
                log.error ||
                (exitCode !== undefined && exitCode !== null && exitCode !== 0),
              );
            const devUrls = extractDevUrls(
              `${log.result?.stdout ?? ""}\n${log.result?.stderr ?? ""}`,
            ).slice(0, 2);
            const entryPath = formatPromptPath(log.cwd, repoName);

            return (
              <div
                key={log.id}
                className="tm-entry"
                data-tone={log.running ? "live" : isFail ? "fail" : "ok"}
                data-run={log.id}
              >
                <div className="tm-prompt-line group">
                  <span className="tm-ps1" aria-hidden="true">
                    <span className="tm-ps1-host">entry@boxd</span>
                    <span className="tm-ps1-sep">:</span>
                    <span className="tm-ps1-path" title={entryPath}>
                      {entryPath}
                    </span>
                    <span className="tm-ps1-sigil">$</span>
                  </span>
                  <code className="tm-cmd-raw">{log.command}</code>

                  <span className="tm-line-meta">
                    {devUrls.map((devUrl) => (
                      <DevUrlChip
                        key={devUrl.url}
                        url={devUrl.url}
                        label={devUrl.label}
                        onOpenPreview={onOpenPreview}
                        className="tm-url"
                      />
                    ))}
                    {log.running ? (
                      <Loader2
                        size={11}
                        className="animate-spin text-emerald-400"
                      />
                    ) : isFail ? (
                      <span className="tm-exit-bad tabular-nums">
                        exit {exitCode ?? 1}
                      </span>
                    ) : log.durationMs !== undefined &&
                      log.durationMs >= 1000 ? (
                      <span className="tm-dur tabular-nums">
                        {formatDuration(log.durationMs)}
                      </span>
                    ) : null}

                    <span className="tm-line-actions">
                      <button
                        type="button"
                        className="tm-mini-btn"
                        aria-label="Copy output"
                        title="Copy output"
                        onClick={() => handleCopySingle(log)}
                      >
                        {copiedRunId === log.id ? (
                          <Check size={11} className="text-emerald-400" />
                        ) : (
                          <Copy size={11} strokeWidth={1.6} />
                        )}
                      </button>
                      {log.running ? (
                        <button
                          type="button"
                          className="tm-mini-btn tm-stop"
                          aria-label="Stop command"
                          title="Stop (Ctrl+C)"
                          onClick={handleStopRunning}
                        >
                          <Square size={9.5} className="fill-current" />
                        </button>
                      ) : canRun ? (
                        <button
                          type="button"
                          className="tm-mini-btn"
                          aria-label="Run again"
                          title="Run again"
                          disabled={isRunning}
                          onClick={() =>
                            void executeCommand(log.command, log.scriptName)
                          }
                        >
                          <RotateCw size={11} strokeWidth={1.6} />
                        </button>
                      ) : null}
                    </span>
                  </span>
                </div>

                {log.result?.stdout ? (
                  <AnsiOutput text={log.result.stdout} />
                ) : null}

                {log.result?.stderr ? (
                  <AnsiOutput text={log.result.stderr} className="tm-err" />
                ) : null}

                {log.error ? <div className="tm-error">{log.error}</div> : null}
              </div>
            );
          })}

          {/* Live inline interactive shell prompt directly inside the terminal stream */}
          <label className="tm-live-prompt">
            <span className="tm-ps1" aria-hidden="true">
              <span className="tm-ps1-host">entry@boxd</span>
              <span className="tm-ps1-sep">:</span>
              <span className="tm-ps1-path" title={promptPath}>
                {promptPath}
              </span>
              <span className="tm-ps1-sigil">$</span>
            </span>
            <input
              ref={inputRef}
              type="text"
              value={inputCommand}
              onChange={(e) => setInputCommand(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={isRunning || !canRun}
              placeholder={isRunning ? "" : canRun ? "" : "sandbox offline"}
              aria-label="Terminal command input"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              className="tm-live-input"
            />
          </label>
        </div>
      </div>
    </div>
  );
}
