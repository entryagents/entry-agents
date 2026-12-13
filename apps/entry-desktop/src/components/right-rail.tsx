import {
  ExternalLink,
  FileCode,
  Folder,
  GitBranch,
  Globe,
  Play,
  RefreshCw,
  Terminal as TerminalIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  getGitInfo,
  listWorkspaceFiles,
  openNativeBrowserWindow,
  readWorkspaceFile,
  runShellCommand,
} from "@/lib/tauri-bridge";
import type { FileEntry, GitInfo, RightTab } from "@/types";

interface RightRailProps {
  workspacePath: string | null;
  activeTab: RightTab;
  onChangeTab: (tab: RightTab) => void;
}

export function RightRail({
  workspacePath,
  activeTab,
  onChangeTab,
}: RightRailProps) {
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState("");
  const [git, setGit] = useState<GitInfo | null>(null);
  const [cmdInput, setCmdInput] = useState("");
  const [termLog, setTermLog] = useState<string[]>([]);
  const [runningCmd, setRunningCmd] = useState(false);
  const [browserUrl, setBrowserUrl] = useState("http://localhost:3000");
  const [frameUrl, setFrameUrl] = useState("http://localhost:3000");

  const refreshWorkspace = useCallback(async () => {
    if (!workspacePath) {
      setFiles([]);
      setGit(null);
      return;
    }
    const [f, g] = await Promise.all([
      listWorkspaceFiles(workspacePath),
      getGitInfo(workspacePath),
    ]);
    setFiles(f);
    setGit(g);
  }, [workspacePath]);

  useEffect(() => {
    void refreshWorkspace();
  }, [refreshWorkspace]);

  const handleOpenFile = async (relPath: string) => {
    if (!workspacePath) return;
    setSelectedFile(relPath);
    const content = await readWorkspaceFile(workspacePath, relPath);
    setFileContent(content);
  };

  const handleRunCmd = async () => {
    const cmd = cmdInput.trim();
    if (!cmd || !workspacePath || runningCmd) return;
    setCmdInput("");
    setRunningCmd(true);
    setTermLog((prev) => [...prev, `$ ${cmd}`]);
    try {
      const res = await runShellCommand(workspacePath, cmd);
      const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      setTermLog((prev) => [...prev, out || `(exit ${res.exit_code})`]);
    } catch (err) {
      setTermLog((prev) => [
        ...prev,
        err instanceof Error ? err.message : String(err),
      ]);
    } finally {
      setRunningCmd(false);
    }
  };

  const navigateBrowser = () => {
    const trimmed = browserUrl.trim();
    if (!trimmed) return;
    const normalized = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    setBrowserUrl(normalized);
    setFrameUrl(normalized);
  };

  return (
    <section className="flex h-full w-[420px] shrink-0 flex-col border-l hairline bg-[var(--surface)]">
      <div className="flex h-12 items-center justify-between border-b hairline px-3">
        <div className="flex items-center gap-1">
          {(
            [
              ["browser", "Browser", Globe],
              ["files", "Files", FileCode],
              ["git", "Git", GitBranch],
              ["terminal", "Terminal", TerminalIcon],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => onChangeTab(id)}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs transition-colors duration-150 ${
                activeTab === id
                  ? "bg-[var(--surface-2)] font-medium text-[var(--fg)]"
                  : "text-[var(--fg-2)] hover:text-[var(--fg)]"
              }`}
            >
              <Icon size={14} strokeWidth={1.5} />
              <span>{label}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void refreshWorkspace()}
          title="Refresh workspace"
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--fg-3)] transition-colors duration-150 hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
        >
          <RefreshCw size={14} strokeWidth={1.5} />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {activeTab === "browser" && (
          <div className="flex h-full flex-col">
            <div className="flex items-center gap-2 border-b hairline p-2">
              <input
                value={browserUrl}
                onChange={(e) => setBrowserUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") navigateBrowser();
                }}
                placeholder="https://..."
                className="min-w-0 flex-1 rounded-md border hairline bg-[var(--bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--fg)] focus:border-[var(--accent)] focus:outline-none"
              />
              <button
                type="button"
                onClick={navigateBrowser}
                className="rounded-md bg-[var(--surface-2)] px-2.5 py-1.5 text-xs text-[var(--fg)] transition-colors duration-150 hover:bg-[var(--accent)] hover:text-white"
              >
                Go
              </button>
              <button
                type="button"
                onClick={() =>
                  void openNativeBrowserWindow(frameUrl, `Entry — ${frameUrl}`)
                }
                title="Open in native browser window (bypasses iframe blocks)"
                className="flex h-7 w-7 items-center justify-center rounded-md border hairline text-[var(--fg-2)] transition-colors duration-150 hover:text-[var(--fg)]"
              >
                <ExternalLink size={14} strokeWidth={1.5} />
              </button>
            </div>
            {/* oxlint-disable react/iframe-missing-sandbox */}
            <iframe
              src={frameUrl}
              title="Workspace preview"
              sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts"
              className="h-full w-full flex-1 bg-white"
            />
            {/* oxlint-enable react/iframe-missing-sandbox */}
          </div>
        )}

        {activeTab === "files" && (
          <div className="flex min-h-0 flex-1 flex-col">
            {!workspacePath ? (
              <div className="p-4 text-xs text-[var(--fg-3)]">
                Open a local folder to browse files.
              </div>
            ) : (
              <>
                <div className="max-h-56 overflow-y-auto border-b hairline p-2">
                  {files.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      disabled={entry.is_dir}
                      onClick={() => void handleOpenFile(entry.path)}
                      className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors duration-150 ${
                        selectedFile === entry.path
                          ? "bg-[var(--surface-2)] text-[var(--fg)]"
                          : "text-[var(--fg-2)] hover:bg-[var(--surface-2)]/60"
                      }`}
                    >
                      {entry.is_dir ? (
                        <Folder
                          size={13}
                          strokeWidth={1.5}
                          className="shrink-0 text-[var(--fg-3)]"
                        />
                      ) : (
                        <FileCode
                          size={13}
                          strokeWidth={1.5}
                          className="shrink-0 text-[var(--fg-3)]"
                        />
                      )}
                      <span className="truncate font-mono text-[11px]">
                        {entry.path}
                      </span>
                    </button>
                  ))}
                </div>
                <pre className="flex-1 overflow-auto bg-[var(--bg)] p-3 font-mono text-[11px] leading-relaxed text-[var(--fg-2)]">
                  {selectedFile
                    ? fileContent
                    : "Select a file above to inspect its contents."}
                </pre>
              </>
            )}
          </div>
        )}

        {activeTab === "git" && (
          <div className="flex-1 overflow-auto p-4 text-xs">
            {!workspacePath ? (
              <p className="text-[var(--fg-3)]">
                Open a local folder to inspect git status.
              </p>
            ) : !git?.is_repo ? (
              <p className="text-[var(--fg-3)]">
                This folder is not a git repository.
              </p>
            ) : (
              <div className="flex flex-col gap-3">
                <div className="flex items-center gap-2 text-[var(--fg)]">
                  <GitBranch size={14} strokeWidth={1.5} />
                  <span className="font-mono">{git.branch}</span>
                </div>
                <pre className="rounded-lg border hairline bg-[var(--bg)] p-3 font-mono text-[11px] text-[var(--fg-2)] whitespace-pre-wrap">
                  {git.status || "Working tree clean"}
                </pre>
                {git.diff && (
                  <pre className="rounded-lg border hairline bg-[var(--bg)] p-3 font-mono text-[11px] text-[var(--fg-2)] whitespace-pre-wrap">
                    {git.diff}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}

        {activeTab === "terminal" && (
          <div className="flex h-full flex-col bg-[var(--bg)]">
            <div className="flex-1 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-[var(--fg-2)]">
              {termLog.length === 0 ? (
                <span className="text-[var(--fg-3)]">
                  {workspacePath
                    ? `Ready in ${workspacePath}`
                    : "Open a local folder to run shell commands."}
                </span>
              ) : (
                termLog.map((line, i) => (
                  <pre key={i} className="mb-2 whitespace-pre-wrap">
                    {line}
                  </pre>
                ))
              )}
            </div>
            <div className="flex items-center gap-2 border-t hairline bg-[var(--surface)] p-2">
              <input
                value={cmdInput}
                onChange={(e) => setCmdInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleRunCmd();
                }}
                disabled={!workspacePath || runningCmd}
                placeholder="Run command..."
                className="min-w-0 flex-1 rounded-md border hairline bg-[var(--bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--fg)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
              />
              <button
                type="button"
                disabled={!workspacePath || runningCmd || !cmdInput.trim()}
                onClick={() => void handleRunCmd()}
                className="flex h-7 w-7 items-center justify-center rounded-md bg-[var(--accent)] text-white transition-opacity duration-150 hover:opacity-90 disabled:opacity-40"
                title="Run"
              >
                <Play size={13} strokeWidth={1.5} />
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
