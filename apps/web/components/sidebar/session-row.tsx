"use client";

import {
  Archive,
  Folder,
  GitBranch,
  Loader2,
  MoreHorizontal,
  Pencil,
  Share2,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { ShareDialog } from "@/components/chat/share-dialog";
import { getValidRenameTitle } from "@/components/inbox-sidebar-rename";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSidebar } from "@/components/ui/sidebar";
import { useIsMobile } from "@/hooks/use-mobile";
import type { SessionWithUnread } from "@/hooks/use-sessions";
import type { Project } from "@/lib/db/schema";
import { isImeComposing } from "@/lib/ime-keyboard";
import { formatCompactAge } from "@/lib/sessions/format-compact-age";
import "./sable-sidebar.css";

const sessionRowPerformanceStyle: CSSProperties = {
  contentVisibility: "auto",
  containIntrinsicSize: "2.25rem",
};

type SessionRowProps = {
  session: SessionWithUnread;
  shareChatId?: string | null;
  isActive: boolean;
  isPending: boolean;
  folders?: Project[];
  onSessionClick: (session: SessionWithUnread) => void;
  onSessionPrefetch: (session: SessionWithUnread) => void;
  onRenameSession?: (sessionId: string, title: string) => Promise<void>;
  onMoveSessionToFolder?: (
    sessionId: string,
    projectId: string | null,
  ) => Promise<void>;
  onArchiveSession: (session: SessionWithUnread) => void;
  onUnarchiveSession: (session: SessionWithUnread) => void;
  onOpenBranchPicker?: (owner: string, repo: string) => void;
};

export const SessionRow = memo(function SessionRow({
  session,
  shareChatId = session.latestChatId,
  isActive,
  isPending,
  folders,
  onSessionClick,
  onSessionPrefetch,
  onRenameSession,
  onMoveSessionToFolder,
  onArchiveSession,
  onUnarchiveSession,
  onOpenBranchPicker,
}: SessionRowProps) {
  const isMobile = useIsMobile();
  const isArchivedReview =
    session.kind === "pr_review" && session.status === "archived";
  const { setOpenMobile } = useSidebar();
  const [moveMenuOpen, setMoveMenuOpen] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(session.title);
  const [renamePending, setRenamePending] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const [sharingChatId, setSharingChatId] = useState<string | null>(null);
  const actionTriggerRef = useRef<HTMLButtonElement>(null);
  const openingShareRef = useRef(false);

  useEffect(() => {
    if (!isRenaming) {
      setRenameValue(session.title);
    }
  }, [isRenaming, session.title]);

  useEffect(() => {
    if (!isRenaming || !renameInputRef.current) {
      return;
    }

    renameInputRef.current.focus();
    renameInputRef.current.select();
  }, [isRenaming]);

  const ageLabel = formatCompactAge(
    session.lastActivityAt ?? session.createdAt,
  );

  const handleMouseEnter = useCallback(() => {
    onSessionPrefetch(session);
  }, [onSessionPrefetch, session]);

  const handleCancelRename = useCallback(() => {
    setRenameValue(session.title);
    setRenamePending(false);
    setIsRenaming(false);
  }, [session.title]);

  const handleFinishRename = useCallback(async () => {
    if (!onRenameSession) {
      handleCancelRename();
      return;
    }

    const nextTitle = getValidRenameTitle({
      draftTitle: renameValue,
      originalTitle: session.title,
    });
    if (!nextTitle) {
      handleCancelRename();
      return;
    }

    setRenamePending(true);
    try {
      await onRenameSession(session.id, nextTitle);
    } catch (error) {
      console.error("Failed to rename session:", error);
    } finally {
      setRenamePending(false);
      setIsRenaming(false);
    }
  }, [
    handleCancelRename,
    onRenameSession,
    renameValue,
    session.id,
    session.title,
  ]);

  const repoOwner = session.repoOwner?.trim() ?? "";
  const repoName = session.repoName?.trim() ?? "";
  const hasRepo = Boolean(repoOwner && repoName);

  const actionMenu = (
    <span className="flex shrink-0 items-center">
      <DropdownMenu open={moveMenuOpen} onOpenChange={setMoveMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            ref={actionTriggerRef}
            type="button"
            className="side-row-action inline-flex size-7 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
            aria-label={`Actions for ${session.title}`}
            onClick={(event) => event.stopPropagation()}
          >
            <MoreHorizontal className="h-4 w-4" strokeWidth={1.6} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          className="entry-workspace-menu w-52"
          onCloseAutoFocus={(event) => {
            if (openingShareRef.current) event.preventDefault();
          }}
        >
          {hasRepo && onOpenBranchPicker ? (
            <DropdownMenuItem
              onSelect={() => onOpenBranchPicker(repoOwner, repoName)}
            >
              <GitBranch className="size-3.5" strokeWidth={1.5} />
              <span>Create from branch</span>
            </DropdownMenuItem>
          ) : null}
          {onRenameSession ? (
            <DropdownMenuItem
              onSelect={() => {
                setRenameValue(session.title);
                setIsRenaming(true);
              }}
            >
              <Pencil className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>Rename chat</span>
            </DropdownMenuItem>
          ) : null}
          {shareChatId && (
            <DropdownMenuItem
              onSelect={() => {
                openingShareRef.current = true;
                setSharingChatId(shareChatId);
              }}
            >
              <Share2 className="size-3.5" strokeWidth={1.5} />
              <span>Share chat</span>
            </DropdownMenuItem>
          )}
          {folders && folders.length > 0 && onMoveSessionToFolder
            ? folders.map((folder) => {
                const isCurrent = session.projectId === folder.id;
                return (
                  <DropdownMenuItem
                    key={folder.id}
                    disabled={isCurrent}
                    onSelect={() => {
                      void onMoveSessionToFolder(session.id, folder.id);
                    }}
                  >
                    <Folder className="h-3.5 w-3.5" strokeWidth={1.5} />
                    <span className="truncate">Move to {folder.name}</span>
                  </DropdownMenuItem>
                );
              })
            : null}
          {session.projectId && onMoveSessionToFolder ? (
            <DropdownMenuItem
              onSelect={() => {
                void onMoveSessionToFolder(session.id, null);
              }}
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>Remove from folder</span>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            disabled={isArchivedReview}
            onSelect={() => {
              if (session.status === "archived") {
                onUnarchiveSession(session);
                return;
              }
              onArchiveSession(session);
            }}
          >
            <Archive className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span>
              {isArchivedReview
                ? "Review history is read-only"
                : session.status === "archived"
                  ? "Unarchive chat"
                  : "Archive chat"}
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );

  const sessionButton = (
    <button
      type="button"
      title={[
        session.title,
        hasRepo ? `${repoOwner}/${repoName}` : "",
        session.branch ?? "",
      ]
        .filter(Boolean)
        .join(" · ")}
      className="side-row-open flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        onSessionClick(session);
      }}
      onFocus={() => onSessionPrefetch(session)}
      aria-current={isActive ? "page" : undefined}
      aria-busy={isPending || session.hasStreaming}
    >
      {session.hasStreaming ? (
        <Loader2
          className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground"
          strokeWidth={1.5}
        />
      ) : null}
      <span className="min-w-0 flex-1 text-left">
        <p
          className={`truncate text-[13px] leading-[18px] transition-colors duration-120 ${
            isActive
              ? "font-medium text-foreground"
              : session.hasUnread
                ? "font-medium text-foreground"
                : "font-normal text-foreground/80 group-hover:text-foreground"
          }`}
        >
          {session.title}
        </p>
      </span>
      {session.hasUnread && !isActive ? (
        <span
          className="mr-0.5 size-2 shrink-0 rounded-full bg-foreground/70 ring-4 ring-foreground/10"
          aria-label="Unread activity"
        />
      ) : ageLabel ? (
        <span
          suppressHydrationWarning
          className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/70"
        >
          {ageLabel}
        </span>
      ) : null}
    </button>
  );

  const rowButton = isRenaming ? (
    <div
      className={`side-chat-row group relative flex w-full items-center gap-2 rounded-xl border border-border bg-background px-2.5 text-left outline-none transition-[background-color,opacity] ${
        renamePending ? "opacity-80" : "opacity-100"
      }`}
      style={sessionRowPerformanceStyle}
      onMouseEnter={handleMouseEnter}
    >
      <span className="min-w-0 flex-1 text-left">
        <input
          ref={renameInputRef}
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          onBlur={() => {
            void handleFinishRename();
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              void handleFinishRename();
            } else if (event.key === "Escape") {
              event.preventDefault();
              handleCancelRename();
            }
          }}
          disabled={renamePending}
          maxLength={120}
          aria-label="Chat title"
          className="h-5 w-full rounded border-0 bg-transparent p-0 text-[13px] leading-5 text-foreground outline-none"
        />
      </span>
    </div>
  ) : (
    <div
      className={`side-chat-row group flex min-w-0 items-center gap-1 rounded-lg border px-1 transition-colors ${isActive ? "border-border/80 bg-foreground/[0.06] text-foreground" : "border-transparent hover:bg-foreground/[0.045]"} ${isPending ? "opacity-75" : "opacity-100"}`}
      style={sessionRowPerformanceStyle}
      onMouseEnter={handleMouseEnter}
    >
      {sessionButton}
      {actionMenu}
    </div>
  );

  return (
    <>
      {rowButton}
      {sharingChatId && (
        <ShareDialog
          key={sharingChatId}
          sessionId={session.id}
          chatId={sharingChatId}
          open
          onOpenChange={(open) => {
            if (!open) setSharingChatId(null);
          }}
          onCloseAutoFocus={(event) => {
            openingShareRef.current = false;
            if (actionTriggerRef.current?.isConnected) {
              event.preventDefault();
              actionTriggerRef.current.focus();
            }
          }}
        />
      )}
    </>
  );
}, areSessionRowsEqual);

function areSessionRowsEqual(
  prev: SessionRowProps,
  next: SessionRowProps,
): boolean {
  if (prev.isActive !== next.isActive || prev.isPending !== next.isPending) {
    return false;
  }

  return (
    prev.session.id === next.session.id &&
    prev.shareChatId === next.shareChatId &&
    prev.session.latestChatId === next.session.latestChatId &&
    prev.session.title === next.session.title &&
    prev.session.kind === next.session.kind &&
    prev.session.status === next.session.status &&
    prev.session.hasStreaming === next.session.hasStreaming &&
    prev.session.hasUnread === next.session.hasUnread &&
    prev.session.repoOwner === next.session.repoOwner &&
    prev.session.repoName === next.session.repoName &&
    prev.session.projectId === next.session.projectId &&
    prev.folders === next.folders &&
    prev.session.branch === next.session.branch &&
    prev.session.prNumber === next.session.prNumber &&
    prev.session.prStatus === next.session.prStatus &&
    prev.session.linesAdded === next.session.linesAdded &&
    prev.session.linesRemoved === next.session.linesRemoved &&
    String(prev.session.lastActivityAt) === String(next.session.lastActivityAt)
  );
}
