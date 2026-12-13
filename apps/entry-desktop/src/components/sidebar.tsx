import {
  FolderOpen,
  LogIn,
  LogOut,
  MessageSquare,
  Plus,
  Settings,
  Trash2,
} from "lucide-react";
import type { EntryUser, Session } from "@/types";

interface SidebarProps {
  sessions: Session[];
  activeSessionId: string | null;
  entryUser: EntryUser | null;
  signingIn: boolean;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onDeleteSession: (id: string) => void;
  onOpenFolder: () => void;
  onOpenSettings: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
  activeWorkspace: string | null;
}

export function Sidebar({
  sessions,
  activeSessionId,
  entryUser,
  signingIn,
  onSelectSession,
  onNewSession,
  onDeleteSession,
  onOpenFolder,
  onOpenSettings,
  onSignIn,
  onSignOut,
  activeWorkspace,
}: SidebarProps) {
  const folderName = activeWorkspace
    ? (activeWorkspace
        .replace(/[/\\]+$/, "")
        .split(/[/\\]/)
        .pop() ?? activeWorkspace)
    : null;

  return (
    <aside className="flex h-full w-60 shrink-0 flex-col border-r hairline bg-[var(--surface)]">
      <div className="flex h-12 items-center justify-between border-b hairline px-4">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[var(--surface-2)] text-xs font-medium text-[var(--fg)]">
            E
          </div>
          <span className="text-sm font-medium tracking-tight text-[var(--fg)]">
            Entry
          </span>
          <span className="rounded px-1.5 py-0.5 text-[11px] text-[var(--fg-3)]">
            v0.2
          </span>
        </div>
        <button
          type="button"
          onClick={onNewSession}
          title="New session"
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--fg-2)] transition-colors duration-150 hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
        >
          <Plus size={16} strokeWidth={1.5} />
        </button>
      </div>

      <div className="border-b hairline p-3">
        <button
          type="button"
          onClick={onOpenFolder}
          className="flex w-full items-center gap-2 rounded-lg border hairline bg-[var(--surface-2)] px-3 py-2 text-left text-xs text-[var(--fg-2)] transition-colors duration-150 hover:border-[var(--line-strong)] hover:text-[var(--fg)]"
        >
          <FolderOpen size={15} strokeWidth={1.5} className="shrink-0" />
          <span className="truncate">{folderName ?? "Open local folder"}</span>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        <div className="mb-1 px-2 py-1 text-xs text-[var(--fg-3)]">
          Sessions
        </div>
        <div className="flex flex-col gap-0.5">
          {sessions.map((session) => {
            const active = session.id === activeSessionId;
            return (
              <div
                key={session.id}
                className={`group flex h-8 items-center gap-2 rounded-lg px-2 text-xs transition-colors duration-150 ${
                  active
                    ? "bg-[var(--surface-2)] text-[var(--fg)]"
                    : "text-[var(--fg-2)] hover:bg-[var(--surface-2)]/60 hover:text-[var(--fg)]"
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectSession(session.id)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <MessageSquare
                    size={14}
                    strokeWidth={1.5}
                    className="shrink-0 text-[var(--fg-3)]"
                  />
                  <span className="truncate">{session.title}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onDeleteSession(session.id)}
                  title="Delete session"
                  className="hidden h-5 w-5 items-center justify-center rounded text-[var(--fg-3)] transition-colors duration-150 hover:text-[var(--danger)] group-hover:flex"
                >
                  <Trash2 size={12} strokeWidth={1.5} />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex flex-col gap-2 border-t hairline p-3">
        {entryUser ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border hairline bg-[var(--surface-2)] px-2.5 py-2">
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-[var(--fg)]">
                {entryUser.name}
              </div>
              <div className="num truncate text-[11px] text-[var(--fg-3)]">
                {entryUser.planName ?? "Entry"}
                {typeof entryUser.balanceCents === "number"
                  ? ` · $${(entryUser.balanceCents / 100).toFixed(2)}`
                  : ""}
              </div>
            </div>
            <button
              type="button"
              onClick={onSignOut}
              title="Sign out"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--fg-3)] transition-colors duration-150 hover:text-[var(--fg)]"
            >
              <LogOut size={13} strokeWidth={1.5} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={onSignIn}
            disabled={signingIn}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--accent)] px-3 py-2 text-xs font-medium text-white transition-opacity duration-150 hover:opacity-90 disabled:opacity-50"
          >
            <LogIn size={14} strokeWidth={1.5} />
            <span>
              {signingIn ? "Waiting for browser..." : "Sign in with Entry"}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenSettings}
          className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs text-[var(--fg-2)] transition-colors duration-150 hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
        >
          <span className="flex items-center gap-2">
            <Settings size={14} strokeWidth={1.5} />
            <span>Settings</span>
          </span>
          <span className="font-mono text-[11px] text-[var(--fg-3)]">
            Ctrl+,
          </span>
        </button>
      </div>
    </aside>
  );
}
