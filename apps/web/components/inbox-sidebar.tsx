"use client";

import {
  Archive,
  ChevronDown,
  FolderGit2,
  GitPullRequest,
  CalendarClock,
  LogOut,
  Monitor,
  Moon,
  Plus,
  PlusCircle,
  Search,
  Settings,
  SmilePlus,
  Sun,
  X,
} from "lucide-react";
import { useTheme } from "@/app/providers";
import "./sidebar/sable-sidebar.css";
import { EntryMark } from "@/components/entry-mark";
import { GitHubImportDialog } from "@/components/github-import-dialog";
import { SessionRow } from "@/components/sidebar/session-row";
import { SessionChildChats } from "@/components/sidebar/session-child-chats";
import { SidebarProjectsSection } from "@/components/sidebar-projects-section";
import { useBillingMe } from "@/components/sidebar-billing-widget";
import { formatUsdCents } from "@/lib/format-usd";
import { usePathname, useRouter } from "next/navigation";
import { prefetchOnFastConnection } from "@/lib/navigation-prefetch";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BranchPickerDialog } from "@/components/branch-picker-dialog";
import { FeedbackDialog } from "@/components/feedback-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useSidebar } from "@/components/ui/sidebar";
import { useSession } from "@/hooks/use-session";
import type { SessionWithUnread } from "@/hooks/use-sessions";
import {
  resolveSidebarShareChatId,
  type SidebarShareRoute,
} from "@/lib/chat/sidebar-share-target";
import {
  filterInteractiveHistory,
  shouldShowStandaloneHistory,
} from "@/lib/sessions/interactive-history";
import { signOut } from "@/lib/auth/actions";
import type { Project } from "@/lib/db/schema";
import type { Session as AuthSession } from "@/lib/session/types";
import { groupSessionsByProject } from "@/lib/sessions/group-projects";

import {
  isSessionListAuthorityError,
  requireSessionListIdentity,
} from "@/lib/sessions/list-cache";
import { FetchError } from "@/lib/swr";

type InboxSidebarProps = {
  sessions: SessionWithUnread[];
  customProjects?: Project[];
  archivedCount: number;
  sessionsLoading: boolean;
  activeSessionId: string;
  activeRouteChat?: SidebarShareRoute;
  pendingSessionId: string | null;
  onSessionClick: (session: SessionWithUnread) => void;
  onSessionPrefetch: (session: SessionWithUnread) => void;
  onRenameSession?: (sessionId: string, title: string) => Promise<void>;
  onMoveSessionToFolder?: (
    sessionId: string,
    projectId: string | null,
  ) => Promise<void>;
  onArchiveSession: (sessionId: string) => Promise<void>;
  onUnarchiveSession: (sessionId: string) => Promise<void>;
  onOpenNewSession: () => void;
  onCreateFolder?: (name: string, assignSessionIds?: string[]) => Promise<void>;
  onRenameFolder?: (projectId: string, name: string) => Promise<void>;
  onDeleteFolder?: (projectId: string) => Promise<void>;
  onStartChatInFolder?: (projectId: string) => void;
  onCreateSessionForRepo: (repoOwner: string, repoName: string) => void;
  onCreateSessionFromBranch: (
    repoOwner: string,
    repoName: string,
    branch: string,
  ) => void;
  initialUser?: AuthSession["user"];
};

type ArchivedSessionsResponse = {
  userId?: string;
  sessions: SessionWithUnread[];
  archivedCount: number;
  pagination?: {
    hasMore: boolean;
    nextOffset: number;
  };
  error?: string;
};

const ARCHIVED_SESSIONS_PAGE_SIZE = 50;
const DEFAULT_VISIBLE_CHATS = 7;

function getRepoGroupLabel(session: SessionWithUnread): string {
  const repoName = session.repoName?.trim();
  const repoOwner = session.repoOwner?.trim();

  if (!repoName) {
    return "Chats";
  }

  return repoOwner ? `${repoOwner}/${repoName}` : repoName;
}

export function InboxSidebar({
  sessions,
  customProjects = [],
  archivedCount,
  sessionsLoading,
  activeSessionId,
  activeRouteChat = null,
  pendingSessionId,
  onSessionClick,
  onSessionPrefetch,
  onRenameSession,
  onMoveSessionToFolder,
  onArchiveSession,
  onUnarchiveSession,
  onOpenNewSession,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onStartChatInFolder,
  onCreateSessionForRepo,
  onCreateSessionFromBranch,
  initialUser,
}: InboxSidebarProps) {
  const router = useRouter();
  const pathname = usePathname();
  const { session } = useSession();
  const { isMobile, setOpenMobile } = useSidebar();
  const [showArchived, setShowArchived] = useState(false);
  const [importGithubOpen, setImportGithubOpen] = useState(false);
  const [archivedSessions, setArchivedSessions] = useState<SessionWithUnread[]>(
    [],
  );
  const [archivedSessionsLoading, setArchivedSessionsLoading] = useState(false);
  const [archivedSessionsError, setArchivedSessionsError] = useState<
    string | null
  >(null);
  const [hasMoreArchivedSessions, setHasMoreArchivedSessions] = useState(false);
  const archivedRequestInFlightRef = useRef(false);
  const lastLoadedArchivedCountRef = useRef(0);
  const [branchPickerRepo, setBranchPickerRepo] = useState<{
    owner: string;
    repo: string;
  } | null>(null);
  const [isCreatingFromBranch, setIsCreatingFromBranch] = useState(false);
  const [archiveConfirmSession, setArchiveConfirmSession] =
    useState<SessionWithUnread | null>(null);

  const fetchArchivedSessionsPage = useCallback(
    async ({ offset, replace }: { offset: number; replace: boolean }) => {
      if (!initialUser?.id || archivedRequestInFlightRef.current) {
        return;
      }

      archivedRequestInFlightRef.current = true;
      setArchivedSessionsLoading(true);
      setArchivedSessionsError(null);

      try {
        const query = new URLSearchParams({
          status: "archived",
          limit: String(ARCHIVED_SESSIONS_PAGE_SIZE),
          offset: String(offset),
        });
        const res = await fetch(`/api/sessions?${query.toString()}`, {
          cache: "no-store",
        });
        const data = (await res.json()) as ArchivedSessionsResponse;

        if (!res.ok) {
          throw new FetchError(
            data.error ?? "Failed to load archived sessions",
            res.status,
          );
        }

        requireSessionListIdentity(data, initialUser.id);
        setArchivedSessions((current) => {
          if (replace) {
            return data.sessions;
          }

          const existingIds = new Set(current.map((session) => session.id));
          const nextSessions = data.sessions.filter(
            (session) => !existingIds.has(session.id),
          );

          return [...current, ...nextSessions];
        });
        lastLoadedArchivedCountRef.current = data.archivedCount;
        setHasMoreArchivedSessions(Boolean(data.pagination?.hasMore));
      } catch (error) {
        if (isSessionListAuthorityError(error)) {
          setArchivedSessions([]);
          setHasMoreArchivedSessions(false);
          lastLoadedArchivedCountRef.current = 0;
        }
        const message =
          error instanceof Error
            ? error.message
            : "Failed to load archived sessions";
        setArchivedSessionsError(message);
      } finally {
        archivedRequestInFlightRef.current = false;
        setArchivedSessionsLoading(false);
      }
    },
    [initialUser?.id],
  );

  useEffect(() => {
    if (!showArchived) {
      return;
    }

    if (archivedCount === 0) {
      setArchivedSessions([]);
      setHasMoreArchivedSessions(false);
      setArchivedSessionsError(null);
      lastLoadedArchivedCountRef.current = 0;
      return;
    }

    if (lastLoadedArchivedCountRef.current === archivedCount) {
      return;
    }

    void fetchArchivedSessionsPage({ offset: 0, replace: true });
  }, [archivedCount, fetchArchivedSessionsPage, showArchived]);

  const [desktopSearchQuery, setDesktopSearchQuery] = useState("");
  const [showAllChats, setShowAllChats] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const profileTriggerRef = useRef<HTMLButtonElement>(null);
  const openingFeedbackRef = useRef(false);
  const { theme, setTheme } = useTheme();
  const {
    data: billingData,
    error: billingError,
    isLoading: billingLoading,
  } = useBillingMe();
  // A missing receipt or failed revalidation is not a zero balance.
  // Ignore even an older same-account amount while its status is unverified.
  const creditDisplay =
    !billingError &&
    billingData &&
    Number.isSafeInteger(billingData.creditBalanceCents)
      ? formatUsdCents(billingData.creditBalanceCents)
      : null;
  const unavailableCreditLabel =
    !billingError && billingLoading ? "Checking balance" : "Balance unverified";
  const activeSessions = useMemo(
    () => filterInteractiveHistory(sessions, "active"),
    [sessions],
  );
  const displayedSessions = useMemo(
    () =>
      showArchived
        ? filterInteractiveHistory(archivedSessions, "archived")
        : activeSessions,
    [showArchived, archivedSessions, activeSessions],
  );
  const showLoadingSkeleton =
    (!showArchived && sessionsLoading && sessions.length === 0) ||
    (showArchived && archivedSessionsLoading && archivedSessions.length === 0);
  const sidebarUser =
    initialUser && session?.user?.id === initialUser.id
      ? session.user
      : initialUser;
  const filteredDisplayedSessions = useMemo(() => {
    if (!desktopSearchQuery.trim()) {
      return displayedSessions;
    }
    const q = desktopSearchQuery.trim().toLowerCase();
    return displayedSessions.filter((s) => {
      const repoLabel = getRepoGroupLabel(s).toLowerCase();
      const branchLabel = (s.branch ?? "").toLowerCase();
      const prLabel = s.prNumber ? `#${s.prNumber}` : "";
      return (
        s.title.toLowerCase().includes(q) ||
        repoLabel.includes(q) ||
        branchLabel.includes(q) ||
        prLabel.includes(q)
      );
    });
  }, [desktopSearchQuery, displayedSessions]);

  const { projects: projectGroups, standaloneSessions } = useMemo(
    () => groupSessionsByProject(filteredDisplayedSessions, customProjects),
    [customProjects, filteredDisplayedSessions],
  );

  const handleImportRepo = useCallback(
    async (owner: string, repo: string) => {
      await onCreateSessionForRepo(owner, repo);
      if (isMobile) {
        setOpenMobile(false);
      }
    },
    [isMobile, onCreateSessionForRepo, setOpenMobile],
  );

  const handleSessionClick = useCallback(
    (session: SessionWithUnread) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      onSessionClick(session);
    },
    [isMobile, onSessionClick, setOpenMobile],
  );

  const handleSessionPrefetch = useCallback(
    (session: SessionWithUnread) => {
      onSessionPrefetch(session);
    },
    [onSessionPrefetch],
  );

  const handleArchiveSession = useCallback((session: SessionWithUnread) => {
    setArchiveConfirmSession(session);
  }, []);

  const handleConfirmArchive = useCallback(async () => {
    if (!archiveConfirmSession) return;
    const session = archiveConfirmSession;
    setArchiveConfirmSession(null);
    try {
      await onArchiveSession(session.id);
      setArchivedSessions((current) => {
        const nextSessions = [
          { ...session, status: "archived" as const },
          ...current.filter(
            (existingSession) => existingSession.id !== session.id,
          ),
        ];
        const maxCachedSessions = Math.max(
          current.length,
          ARCHIVED_SESSIONS_PAGE_SIZE,
        );

        return nextSessions.slice(0, maxCachedSessions);
      });
      setHasMoreArchivedSessions(
        (currentHasMore) =>
          currentHasMore || archivedCount + 1 > ARCHIVED_SESSIONS_PAGE_SIZE,
      );
    } catch (err) {
      console.error("Failed to archive session:", err);
    }
  }, [archiveConfirmSession, archivedCount, onArchiveSession]);

  const handleUnarchiveSession = useCallback(
    async (session: SessionWithUnread) => {
      try {
        await onUnarchiveSession(session.id);
        setArchivedSessions((current) =>
          current.filter(
            (existingSession) => existingSession.id !== session.id,
          ),
        );
      } catch (err) {
        console.error("Failed to unarchive session:", err);
      }
    },
    [onUnarchiveSession],
  );

  const handleLoadMoreArchivedSessions = useCallback(() => {
    if (archivedSessionsLoading) {
      return;
    }

    void fetchArchivedSessionsPage({
      offset: archivedSessions.length,
      replace: false,
    });
  }, [
    archivedSessions.length,
    archivedSessionsLoading,
    fetchArchivedSessionsPage,
  ]);

  const handleRetryArchivedSessions = useCallback(() => {
    void fetchArchivedSessionsPage({ offset: 0, replace: true });
  }, [fetchArchivedSessionsPage]);

  const handleOpenBranchPicker = useCallback((owner: string, repo: string) => {
    setBranchPickerRepo({ owner, repo });
  }, []);

  const handleBranchSelected = useCallback(
    async (branch: string) => {
      if (!branchPickerRepo) return;
      setIsCreatingFromBranch(true);
      try {
        await onCreateSessionFromBranch(
          branchPickerRepo.owner,
          branchPickerRepo.repo,
          branch,
        );
        setBranchPickerRepo(null);
        if (isMobile) setOpenMobile(false);
      } catch (error) {
        console.error("Failed to create session from branch:", error);
      } finally {
        setIsCreatingFromBranch(false);
      }
    },
    [branchPickerRepo, onCreateSessionFromBranch, isMobile, setOpenMobile],
  );

  return (
    <>
      <div className="flex h-full min-h-0 flex-col bg-sidebar pr-1 pl-0.5 select-none">
        {/* Brand */}
        <div className="flex h-11 shrink-0 items-center px-1.5 pt-px">
          <button
            type="button"
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              onOpenNewSession();
            }}
            className="flex h-8 items-center gap-2 rounded-lg px-2 text-left transition-colors duration-120 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-foreground/[0.04] active:bg-foreground/[0.06] cursor-pointer"
            title="Entry — New chat"
          >
            <EntryMark className="size-[18px] shrink-0 text-foreground" />
            <span className="text-[13.5px] font-medium tracking-tight text-foreground">
              Entry
            </span>
          </button>
        </div>

        {/* New chat row + options */}
        <div className="mt-1 flex shrink-0 items-center gap-1 px-1.5">
          <button
            type="button"
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              onOpenNewSession();
            }}
            className="group flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left text-[13px] font-medium text-foreground/85 transition-colors duration-120 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-foreground/[0.06] hover:text-foreground active:bg-foreground/[0.09] cursor-pointer"
          >
            <span className="grid size-4 shrink-0 place-items-center text-muted-foreground transition-colors duration-120 group-hover:text-foreground">
              <Plus className="size-4" strokeWidth={1.6} />
            </span>
            <span className="truncate">New chat</span>
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors duration-120 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-foreground/[0.06] hover:text-foreground cursor-pointer"
                aria-label="New chat options"
              >
                <ChevronDown className="size-3.5" strokeWidth={1.6} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                  onOpenNewSession();
                }}
                className="gap-2 text-xs"
              >
                <PlusCircle
                  className="h-4 w-4 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <span>Blank chat</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => setImportGithubOpen(true)}
                className="gap-2 text-xs"
              >
                <FolderGit2
                  className="h-4 w-4 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <span>Import from GitHub</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* Dedicated GitHub Hub navigation */}
        <div className="mt-0.5 px-1.5">
          <button
            type="button"
            onMouseEnter={() => prefetchOnFastConnection(router, "/github")}
            onFocus={() => prefetchOnFastConnection(router, "/github")}
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              router.push("/github");
            }}
            className={`group flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] font-medium transition-colors duration-120 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
              pathname?.startsWith("/github")
                ? "bg-foreground/[0.07] text-foreground"
                : "text-foreground/80 hover:bg-foreground/[0.06] hover:text-foreground active:bg-foreground/[0.09]"
            }`}
          >
            <span
              className={`grid size-4 shrink-0 place-items-center transition-colors duration-120 ${
                pathname?.startsWith("/github")
                  ? "text-foreground"
                  : "text-muted-foreground group-hover:text-foreground"
              }`}
            >
              <GitPullRequest className="size-4" strokeWidth={1.6} />
            </span>
            <span className="truncate">GitHub</span>
          </button>
        </div>

        {/* Dedicated Automations Hub navigation */}
        <div className="mt-0.5 px-1.5">
          <button
            type="button"
            onMouseEnter={() =>
              prefetchOnFastConnection(router, "/automations")
            }
            onFocus={() => prefetchOnFastConnection(router, "/automations")}
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              router.push("/automations");
            }}
            className={`group flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] font-medium transition-colors duration-120 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
              pathname?.startsWith("/automations")
                ? "bg-foreground/[0.07] text-foreground"
                : "text-foreground/80 hover:bg-foreground/[0.06] hover:text-foreground active:bg-foreground/[0.09]"
            }`}
          >
            <span
              className={`grid size-4 shrink-0 place-items-center transition-colors duration-120 ${
                pathname?.startsWith("/automations")
                  ? "text-foreground"
                  : "text-muted-foreground group-hover:text-foreground"
              }`}
            >
              <CalendarClock className="size-4" strokeWidth={1.6} />
            </span>
            <span className="truncate">Automations</span>
          </button>
        </div>

        {/* Search */}
        <div className="mt-1 px-1.5">
          <div className="flex h-8 shrink-0 items-center rounded-lg border border-transparent bg-foreground/[0.035] pr-1.5 pl-2 transition-[background-color,border-color] duration-120 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-foreground/[0.05] focus-within:border-border focus-within:bg-background/80">
            <span className="mr-2 grid size-4 shrink-0 place-items-center text-muted-foreground/80">
              <Search className="size-3.5" strokeWidth={1.6} />
            </span>
            <input
              type="text"
              value={desktopSearchQuery}
              onChange={(e) => setDesktopSearchQuery(e.target.value)}
              placeholder="Search chats"
              className="w-full bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
            />
            {desktopSearchQuery ? (
              <button
                type="button"
                onClick={() => setDesktopSearchQuery("")}
                className="ml-1 grid size-5 place-items-center rounded-md text-muted-foreground transition-colors duration-120 hover:bg-foreground/[0.06] hover:text-foreground"
                aria-label="Clear filter"
              >
                <X className="size-3" strokeWidth={1.6} />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  window.dispatchEvent(
                    new CustomEvent("entry:open-command-palette"),
                  );
                }}
                className="ml-1 shrink-0 rounded border border-border/60 bg-background/60 px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-muted-foreground transition-colors duration-120 hover:border-border hover:text-foreground cursor-pointer"
                title="Open command palette (⌘K)"
                aria-label="Open command palette"
              >
                ⌘K
              </button>
            )}
          </div>
        </div>

        {/* Unified Smooth Repository & Session Branch Tree */}
        <div className="mt-1 min-h-0 flex-1 overflow-y-auto px-1.5 sable-side-list">
          {showArchived ? (
            <div className="mb-1.5 flex h-7 items-center justify-between px-1.5">
              <button
                type="button"
                onClick={() => setShowArchived(false)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground cursor-pointer"
              >
                <span>← Chats</span>
              </button>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground/80">
                Archived{archivedCount > 0 ? ` (${archivedCount})` : ""}
              </span>
            </div>
          ) : null}
          {showLoadingSkeleton ? (
            <div className="space-y-1 p-1">
              {Array.from({ length: 5 }).map((_, index) => (
                <div key={index} className="space-y-1.5 rounded-lg px-2 py-2">
                  <div className="h-3.5 w-3/4 rounded bg-muted/60" />
                  <div className="h-3 w-1/2 rounded bg-muted/45" />
                </div>
              ))}
            </div>
          ) : !showArchived && !desktopSearchQuery.trim() ? (
            <>
              <SidebarProjectsSection
                projects={projectGroups}
                standaloneSessions={standaloneSessions}
                activeSessionId={activeSessionId}
                onOpenImportGithub={() => setImportGithubOpen(true)}
                onCreateFolder={onCreateFolder ?? (async () => {})}
                onRenameFolder={onRenameFolder ?? (async () => {})}
                onDeleteFolder={onDeleteFolder ?? (async () => {})}
                onStartChatInFolder={(projectId) => {
                  if (isMobile) {
                    setOpenMobile(false);
                  }
                  onStartChatInFolder?.(projectId);
                }}
                onCreateSessionForRepo={handleImportRepo}
                renderSessionRow={(sessionItem) => (
                  <div key={sessionItem.id}>
                    <SessionRow
                      session={sessionItem}
                      shareChatId={resolveSidebarShareChatId(
                        sessionItem,
                        activeRouteChat,
                      )}
                      isActive={sessionItem.id === activeSessionId}
                      isPending={sessionItem.id === pendingSessionId}
                      folders={customProjects}
                      onSessionClick={handleSessionClick}
                      onSessionPrefetch={handleSessionPrefetch}
                      onRenameSession={onRenameSession}
                      onMoveSessionToFolder={onMoveSessionToFolder}
                      onArchiveSession={handleArchiveSession}
                      onUnarchiveSession={handleUnarchiveSession}
                      onOpenBranchPicker={handleOpenBranchPicker}
                    />
                    {sessionItem.id === activeSessionId && (
                      <SessionChildChats sessionId={sessionItem.id} />
                    )}
                  </div>
                )}
              />

              {shouldShowStandaloneHistory(
                standaloneSessions.length,
                archivedCount,
              ) ? (
                <div className="space-y-0.5">
                  <div className="flex h-7 items-center justify-between px-2">
                    <span className="text-[11.5px] font-medium text-muted-foreground">
                      Chats
                    </span>
                    {archivedCount > 0 ? (
                      <button
                        type="button"
                        onClick={() => setShowArchived(true)}
                        title={`View archived chats (${archivedCount})`}
                        aria-label={`View archived chats (${archivedCount})`}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground/80 transition-colors hover:bg-foreground/[0.04] hover:text-foreground cursor-pointer tabular-nums"
                      >
                        <Archive
                          className="size-3 shrink-0"
                          strokeWidth={1.5}
                        />
                        <span>{archivedCount}</span>
                      </button>
                    ) : null}
                  </div>
                  <div className="space-y-0.5">
                    {(showAllChats
                      ? standaloneSessions
                      : standaloneSessions.slice(0, DEFAULT_VISIBLE_CHATS)
                    ).map((sessionItem) => (
                      <div key={sessionItem.id}>
                        <SessionRow
                          session={sessionItem}
                          shareChatId={resolveSidebarShareChatId(
                            sessionItem,
                            activeRouteChat,
                          )}
                          isActive={sessionItem.id === activeSessionId}
                          isPending={sessionItem.id === pendingSessionId}
                          folders={customProjects}
                          onSessionClick={handleSessionClick}
                          onSessionPrefetch={handleSessionPrefetch}
                          onRenameSession={onRenameSession}
                          onMoveSessionToFolder={onMoveSessionToFolder}
                          onArchiveSession={handleArchiveSession}
                          onUnarchiveSession={handleUnarchiveSession}
                          onOpenBranchPicker={handleOpenBranchPicker}
                        />
                        {sessionItem.id === activeSessionId && (
                          <SessionChildChats sessionId={sessionItem.id} />
                        )}
                      </div>
                    ))}
                    {standaloneSessions.length > DEFAULT_VISIBLE_CHATS ? (
                      <button
                        type="button"
                        onClick={() => setShowAllChats((prev) => !prev)}
                        className="flex h-7 w-full items-center rounded-lg px-2.5 text-left text-[12px] text-muted-foreground/80 transition-colors duration-120 hover:bg-foreground/[0.04] hover:text-foreground cursor-pointer"
                      >
                        {showAllChats
                          ? "Show less"
                          : `See more (${standaloneSessions.length - DEFAULT_VISIBLE_CHATS})`}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : projectGroups.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                  No chats yet
                </div>
              ) : null}
            </>
          ) : filteredDisplayedSessions.length === 0 ? (
            <div className="px-3 py-12 text-center text-xs text-muted-foreground">
              {desktopSearchQuery
                ? "No matching sessions"
                : (archivedSessionsError ?? "No archived sessions")}
              {showArchived && archivedSessionsError ? (
                <div className="mt-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleRetryArchivedSessions}
                  >
                    Retry
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <div className="space-y-0.5">
                {filteredDisplayedSessions.map((sessionItem) => (
                  <div key={sessionItem.id}>
                    <SessionRow
                      session={sessionItem}
                      shareChatId={resolveSidebarShareChatId(
                        sessionItem,
                        activeRouteChat,
                      )}
                      isActive={sessionItem.id === activeSessionId}
                      isPending={sessionItem.id === pendingSessionId}
                      onSessionClick={handleSessionClick}
                      onSessionPrefetch={handleSessionPrefetch}
                      onRenameSession={onRenameSession}
                      onArchiveSession={handleArchiveSession}
                      onUnarchiveSession={handleUnarchiveSession}
                      onOpenBranchPicker={handleOpenBranchPicker}
                    />
                    {sessionItem.id === activeSessionId && (
                      <SessionChildChats sessionId={sessionItem.id} />
                    )}
                  </div>
                ))}
              </div>

              {showArchived &&
              (hasMoreArchivedSessions || archivedSessionsError) ? (
                <div className="px-2 pb-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full"
                    onClick={
                      archivedSessionsError
                        ? handleRetryArchivedSessions
                        : handleLoadMoreArchivedSessions
                    }
                    disabled={archivedSessionsLoading}
                  >
                    {archivedSessionsLoading
                      ? "Loading..."
                      : archivedSessionsError
                        ? "Retry loading archived sessions"
                        : "Load more archived sessions"}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>

        {/* Clickable User Profile Popover */}
        {sidebarUser ? (
          <div className="mt-1.5 border-t border-border/60 px-2 pt-2 pb-2">
            <div className="flex items-center gap-1.5">
              <Popover open={profileMenuOpen} onOpenChange={setProfileMenuOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    onMouseEnter={() => {
                      prefetchOnFastConnection(router, "/settings/usage");
                      prefetchOnFastConnection(router, "/settings/profile");
                    }}
                    onFocus={() => {
                      prefetchOnFastConnection(router, "/settings/usage");
                      prefetchOnFastConnection(router, "/settings/profile");
                    }}
                    className={`flex h-9 min-w-0 flex-1 items-center gap-2 rounded-xl px-2 text-left transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
                      profileMenuOpen
                        ? "bg-muted text-foreground"
                        : "hover:bg-muted/60 text-foreground"
                    }`}
                    ref={profileTriggerRef}
                    aria-label="Open profile menu"
                  >
                    <Avatar className="h-6 w-6 shrink-0 border border-border/60">
                      {sidebarUser.avatar ? (
                        <AvatarImage
                          src={sidebarUser.avatar}
                          alt={sidebarUser.username}
                        />
                      ) : null}
                      <AvatarFallback className="bg-background text-[10px]">
                        <EntryMark className="h-3 w-3 text-foreground" />
                      </AvatarFallback>
                    </Avatar>
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-none text-foreground">
                      {sidebarUser.username}
                    </span>
                  </button>
                </PopoverTrigger>

                <PopoverContent
                  side="top"
                  align="start"
                  sideOffset={8}
                  onCloseAutoFocus={(event) => {
                    if (openingFeedbackRef.current) event.preventDefault();
                  }}
                  className="w-[244px] overflow-hidden rounded-2xl border border-border bg-popover p-0 text-popover-foreground shadow-xl"
                >
                  {/* User Identity Header */}
                  <div className="flex items-center justify-between gap-2.5 px-3.5 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-semibold leading-tight text-foreground">
                        {sidebarUser.username}
                      </p>
                      {sidebarUser.email ? (
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">
                          {sidebarUser.email}
                        </p>
                      ) : null}
                    </div>
                    <Avatar className="h-7 w-7 shrink-0 border border-border/60">
                      {sidebarUser.avatar ? (
                        <AvatarImage
                          src={sidebarUser.avatar}
                          alt={sidebarUser.username}
                        />
                      ) : null}
                      <AvatarFallback className="bg-background text-xs">
                        <EntryMark className="h-3.5 w-3.5 text-foreground" />
                      </AvatarFallback>
                    </Avatar>
                  </div>

                  <div className="border-t border-border py-1">
                    <button
                      type="button"
                      onMouseEnter={() =>
                        prefetchOnFastConnection(router, "/settings/usage")
                      }
                      onFocus={() =>
                        prefetchOnFastConnection(router, "/settings/usage")
                      }
                      onClick={() => {
                        setProfileMenuOpen(false);
                        if (isMobile) setOpenMobile(false);
                        router.push("/settings/usage");
                      }}
                      className="flex w-full items-center justify-between px-3.5 py-2 text-[13px] text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/60 cursor-pointer"
                    >
                      <span>Usage &amp; balance</span>
                      <span
                        aria-live="polite"
                        title={
                          creditDisplay === null
                            ? unavailableCreditLabel
                            : undefined
                        }
                        className="font-mono text-xs tabular-nums text-muted-foreground"
                      >
                        {creditDisplay === null ? (
                          <>
                            <span aria-hidden="true">—</span>
                            <span className="sr-only">
                              {unavailableCreditLabel}
                            </span>
                          </>
                        ) : (
                          creditDisplay
                        )}
                      </span>
                    </button>

                    <button
                      type="button"
                      onMouseEnter={() =>
                        prefetchOnFastConnection(router, "/settings/profile")
                      }
                      onFocus={() =>
                        prefetchOnFastConnection(router, "/settings/profile")
                      }
                      onClick={() => {
                        setProfileMenuOpen(false);
                        if (isMobile) setOpenMobile(false);
                        router.push("/settings/profile");
                      }}
                      className="flex w-full items-center justify-between px-3.5 py-2 text-[13px] text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/60 cursor-pointer"
                    >
                      <span>Settings</span>
                      <Settings
                        className="h-4 w-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </button>
                  </div>

                  <div className="border-t border-border py-1">
                    <button
                      type="button"
                      onClick={() => {
                        // Keep the mobile sheet mounted while its nested dialog is open.
                        openingFeedbackRef.current = true;
                        setProfileMenuOpen(false);
                        setFeedbackOpen(true);
                      }}
                      className="flex w-full items-center justify-between px-3.5 py-2 text-[13px] text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/60 cursor-pointer"
                    >
                      <span>Feedback</span>
                      <SmilePlus
                        className="h-4 w-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </button>

                    <div className="flex items-center justify-between px-3.5 py-1.5 text-[13px] text-foreground">
                      <span>Theme</span>
                      <div className="flex items-center gap-0.5 rounded-full border border-border bg-background/60 p-0.5">
                        <button
                          type="button"
                          onClick={() => setTheme("system")}
                          aria-label="System theme"
                          title="System theme"
                          className={`flex h-6 w-6 items-center justify-center rounded-full transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
                            theme === "system"
                              ? "border border-border bg-muted text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <Monitor className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setTheme("light")}
                          aria-label="Light theme"
                          title="Light theme"
                          className={`flex h-6 w-6 items-center justify-center rounded-full transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
                            theme === "light"
                              ? "border border-border bg-muted text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <Sun className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setTheme("dark")}
                          aria-label="Dark theme"
                          title="Dark theme"
                          className={`flex h-6 w-6 items-center justify-center rounded-full transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] cursor-pointer ${
                            theme === "dark"
                              ? "border border-border bg-muted text-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <Moon className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="border-t border-border py-1">
                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        if (isMobile) setOpenMobile(false);
                        void signOut();
                      }}
                      className="flex w-full items-center justify-between px-3.5 py-2 text-[13px] text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted/60 cursor-pointer"
                    >
                      <span>Sign out</span>
                      <LogOut
                        className="h-4 w-4 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                    </button>
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          </div>
        ) : null}
      </div>

      <FeedbackDialog
        open={feedbackOpen}
        onOpenChange={setFeedbackOpen}
        onCloseAutoFocus={(event) => {
          openingFeedbackRef.current = false;
          const trigger = profileTriggerRef.current;
          if (trigger?.isConnected) {
            event.preventDefault();
            trigger.focus();
          }
        }}
      />

      <GitHubImportDialog
        open={importGithubOpen}
        onOpenChange={setImportGithubOpen}
        onImportRepo={handleImportRepo}
      />

      {branchPickerRepo ? (
        <BranchPickerDialog
          open={Boolean(branchPickerRepo)}
          onOpenChange={(open) => {
            if (!open) setBranchPickerRepo(null);
          }}
          owner={branchPickerRepo.owner}
          repo={branchPickerRepo.repo}
          isCreating={isCreatingFromBranch}
          onSelectBranch={handleBranchSelected}
        />
      ) : null}

      {/* Archive confirmation dialog */}
      <Dialog
        open={archiveConfirmSession !== null}
        onOpenChange={(open) => {
          if (!open) setArchiveConfirmSession(null);
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Archive chat?</DialogTitle>
            <DialogDescription>
              This will stop the sandbox and archive the chat. You can still
              view it in the archive tab.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button
              onClick={() => {
                void handleConfirmArchive();
              }}
            >
              Archive
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
