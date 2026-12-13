import { useCallback, useEffect, useRef, useState } from "react";
import { ChatPane } from "@/components/chat-pane";
import { RightRail } from "@/components/right-rail";
import { SettingsModal } from "@/components/settings-modal";
import { Sidebar } from "@/components/sidebar";
import { runLocalAgentTurn } from "@/lib/agent-runner";
import { fetchEntryAccount, fetchEntryModels } from "@/lib/entry-cloud";
import {
  loadPersistedStore,
  pickWorkspaceFolder,
  savePersistedStore,
  startEntryAuth,
} from "@/lib/tauri-bridge";
import {
  type AppSettings,
  type ChatMessage,
  DEFAULT_SETTINGS,
  type EntryModel,
  type EntryUser,
  type PendingPermission,
  type PermissionMode,
  type RightTab,
  type Session,
} from "@/types";

const MODE_ORDER: PermissionMode[] = ["plan", "ask", "auto", "full"];

function createSession(workspacePath: string | null): Session {
  return {
    id: crypto.randomUUID(),
    title: "New session",
    workspacePath,
    mode: "ask",
    messages: [],
    updatedAt: Date.now(),
  };
}

export function App() {
  const [sessions, setSessions] = useState<Session[]>(() => [
    createSession(null),
  ]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [entryUser, setEntryUser] = useState<EntryUser | null>(null);
  const [models, setModels] = useState<EntryModel[]>([]);
  const [signingIn, setSigningIn] = useState(false);
  const [rightTab, setRightTab] = useState<RightTab>("browser");
  const [showSettings, setShowSettings] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingPermission, setPendingPermission] =
    useState<PendingPermission | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    void loadPersistedStore().then((stored) => {
      if (stored && stored.sessions.length > 0) {
        setSessions(stored.sessions);
        setActiveSessionId(stored.activeSessionId ?? stored.sessions[0].id);
        setSettings({ ...DEFAULT_SETTINGS, ...stored.settings });
      } else {
        setActiveSessionId((prev) => prev ?? sessions[0]?.id ?? null);
      }
      setHydrated(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    void savePersistedStore({ sessions, activeSessionId, settings });
  }, [sessions, activeSessionId, settings, hydrated]);

  useEffect(() => {
    if (!hydrated || !settings.entryToken) {
      setEntryUser(null);
      setModels([]);
      return;
    }
    let cancelled = false;
    void Promise.all([
      fetchEntryAccount(settings.entryServerUrl, settings.entryToken),
      fetchEntryModels(settings.entryServerUrl, settings.entryToken),
    ]).then(([account, list]) => {
      if (cancelled) return;
      setEntryUser(account);
      setModels(list);
      if (list.length > 0 && !list.some((m) => m.id === settings.model)) {
        setSettings((prev) => ({ ...prev, model: list[0].id }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [hydrated, settings.entryServerUrl, settings.entryToken, settings.model]);

  const activeSession =
    sessions.find((s) => s.id === activeSessionId) ?? sessions[0] ?? null;

  const updateActiveSession = useCallback(
    (updater: (session: Session) => Session) => {
      if (!activeSession) return;
      const targetId = activeSession.id;
      setSessions((prev) =>
        prev.map((s) =>
          s.id === targetId ? { ...updater(s), updatedAt: Date.now() } : s,
        ),
      );
    },
    [activeSession],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setShowSettings((v) => !v);
      } else if (e.key === "Escape" && showSettings) {
        setShowSettings(false);
      } else if (e.shiftKey && e.key === "Tab" && activeSession) {
        e.preventDefault();
        const nextIdx =
          (MODE_ORDER.indexOf(activeSession.mode) + 1) % MODE_ORDER.length;
        updateActiveSession((s) => ({ ...s, mode: MODE_ORDER[nextIdx] }));
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setRightTab("browser");
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setRightTab("terminal");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeSession, showSettings, updateActiveSession]);

  const handleSignIn = async () => {
    if (signingIn) return;
    setSigningIn(true);
    setError(null);
    try {
      const token = await startEntryAuth(settings.entryServerUrl);
      setSettings((prev) => ({ ...prev, entryToken: token }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = () => {
    setSettings((prev) => ({ ...prev, entryToken: "" }));
    setEntryUser(null);
    setModels([]);
  };

  const handleNewSession = () => {
    const next = createSession(activeSession?.workspacePath ?? null);
    setSessions((prev) => [next, ...prev]);
    setActiveSessionId(next.id);
    setError(null);
  };

  const handleDeleteSession = (id: string) => {
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== id);
      if (remaining.length === 0) {
        const fresh = createSession(null);
        setActiveSessionId(fresh.id);
        return [fresh];
      }
      if (activeSessionId === id) {
        setActiveSessionId(remaining[0].id);
      }
      return remaining;
    });
  };

  const handleOpenFolder = async () => {
    const selected = await pickWorkspaceFolder();
    if (!selected) return;
    updateActiveSession((s) => ({ ...s, workspacePath: selected }));
  };

  const handleSend = async (text: string, overrideMode?: PermissionMode) => {
    if (!activeSession || isRunning) return;
    setError(null);

    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content: text,
      createdAt: Date.now(),
    };
    const assistantMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      content: "",
      toolCalls: [],
      createdAt: Date.now(),
    };

    const nextHistory = [...activeSession.messages, userMsg];
    const effectiveMode = overrideMode ?? activeSession.mode;

    updateActiveSession((s) => ({
      ...s,
      mode: effectiveMode,
      title: s.messages.length === 0 ? text.slice(0, 42) : s.title,
      messages: [...nextHistory, assistantMsg],
    }));

    const controller = new AbortController();
    abortRef.current = controller;
    setIsRunning(true);

    try {
      await runLocalAgentTurn({
        settings,
        workspacePath: activeSession.workspacePath,
        mode: effectiveMode,
        history: nextHistory,
        signal: controller.signal,
        onUpdate: (content, toolCalls) => {
          updateActiveSession((s) => ({
            ...s,
            messages: s.messages.map((m) =>
              m.id === assistantMsg.id ? { ...m, content, toolCalls } : m,
            ),
          }));
        },
        requestPermission: (toolName, summary) =>
          new Promise((resolve) => {
            setPendingPermission({
              id: crypto.randomUUID(),
              toolName,
              summary,
              resolve: (decision) => {
                setPendingPermission(null);
                if (decision === "allow_always") {
                  setSettings((prev) => ({
                    ...prev,
                    alwaysAllowTools: Array.from(
                      new Set([...prev.alwaysAllowTools, toolName]),
                    ),
                  }));
                }
                resolve(decision);
              },
            });
          }),
      });
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      abortRef.current = null;
      setPendingPermission(null);
      setIsRunning(false);
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
      <Sidebar
        sessions={sessions}
        activeSessionId={activeSession?.id ?? null}
        activeWorkspace={activeSession?.workspacePath ?? null}
        entryUser={entryUser}
        signingIn={signingIn}
        onSelectSession={(id) => {
          setActiveSessionId(id);
          setError(null);
        }}
        onNewSession={handleNewSession}
        onDeleteSession={handleDeleteSession}
        onOpenFolder={() => void handleOpenFolder()}
        onOpenSettings={() => setShowSettings(true)}
        onSignIn={() => void handleSignIn()}
        onSignOut={handleSignOut}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        {models.length > 0 && (
          <div className="flex h-12 items-center justify-between border-b hairline bg-[var(--bg)] px-6">
            <span className="truncate text-xs text-[var(--fg-2)]">
              {activeSession?.title ?? "Entry"}
            </span>
            <select
              value={settings.model}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, model: e.target.value }))
              }
              className="rounded-md border hairline bg-[var(--surface)] px-2.5 py-1 text-xs text-[var(--fg)] focus:border-[var(--accent)] focus:outline-none"
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <ChatPane
          messages={activeSession?.messages ?? []}
          mode={activeSession?.mode ?? "ask"}
          isRunning={isRunning}
          error={error}
          pendingPermission={pendingPermission}
          onChangeMode={(mode) => updateActiveSession((s) => ({ ...s, mode }))}
          onSend={(text, override) => void handleSend(text, override)}
          onStop={handleStop}
        />
      </div>

      <RightRail
        workspacePath={activeSession?.workspacePath ?? null}
        activeTab={rightTab}
        onChangeTab={setRightTab}
      />

      {showSettings && (
        <SettingsModal
          settings={settings}
          onSave={setSettings}
          onClose={() => setShowSettings(false)}
        />
      )}
    </div>
  );
}
