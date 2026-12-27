"use client";

import type { AskUserQuestionInput } from "@entry-agents/agent";
import { isToolUIPart, type FileUIPart } from "ai";
import {
  AlertCircle,
  Archive,
  ArrowDown,
  Lock,
  Check,
  Copy,
  Link2,
  Loader2,
  RefreshCw,
  Share2,
  X,
} from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import useSWR, { useSWRConfig } from "swr";
import { sendUntilAcknowledged } from "@/lib/chat/message-acknowledgment";
import { buildUserMessageFromComposerPayload } from "@/lib/chat/build-user-message";
import {
  consumeInitialUpgradeAttempt,
  findCurrentAttemptEntitlement,
  type CurrentUpgradeAttempt,
} from "@/lib/chat/current-upgrade-attempt";
import { createWorkspaceRefreshScheduler } from "@/lib/chat/workspace-refresh-scheduler";
import { reconcilePassiveSnapshot } from "@/lib/chat/passive-snapshot-reconciliation";
import type { ChatRefreshResponse } from "@/app/api/sessions/[sessionId]/chats/[chatId]/route";
import type { MergePullRequestResult } from "@/lib/github/actions/pr";
import {
  getDeploymentUrl,
  type PrDeploymentResponse,
} from "@/lib/github/queries/deployment";
import type { CheckRun } from "@/lib/github/pulls";
import type {
  WebAgentSnippetDataPart,
  WebAgentUIMessage,
  WebAgentUIMessagePart,
} from "@/app/types";
import { dedupeMessageList } from "@/lib/chat/dedupe-message-reasoning";
import { mergePreservingLocalWork } from "@/lib/chat/merge-preserving-local-work";
import { consumePendingInitialPrompt } from "@/lib/chat/pending-initial-prompt";
import { SubagentThreadView } from "@/components/team/subagent-thread-view";
import { ChatMessageFeed } from "@/components/chat/chat-message-feed";
import {
  isReviewPublicationPending,
  projectManagedChatMessages,
  type ManagedReviewPublication,
  type ManagedChatPresentation,
} from "@/lib/chat/managed-chat-presentation";
import { ChatNavigator } from "@/components/chat/chat-navigator";
import type { FindMarks } from "@/components/chat/conversation-find";
import { ConversationFindBar } from "@/components/chat/conversation-find-bar";
import {
  PinnedTodoPanel,
  getLatestTodos,
} from "@/components/pinned-todo-panel";
import { QueuedPromptsPanel } from "@/components/queued-prompts-panel";
import { formatQueuedBlockNotice } from "@/lib/chat/queue-failure-notice";
import { ReviewBar } from "@/components/review/review-bar";
import { ReviewFixDraftDialog } from "@/components/github/review-fix-draft-dialog";
import {
  parseReviewFixQuery,
  type ReviewFixSelection,
} from "@/lib/review/fix-draft";
import { toast } from "sonner";
import { UntilStrip } from "@/components/composer/until-strip";
import { RaceView, type RaceSessionConfig } from "@/components/race/race-view";
import { useTriage } from "@/components/triage/triage-context";
import { formatTokens } from "@entry-agents/shared";
import {
  getUnlockedFreeModelIds,
  isModelBlockedForFreePlan,
  PAID_MODEL_UPGRADE_MESSAGE,
} from "@/lib/billing/paid-model-gate";
import { parseCompactCommand } from "@/lib/compact/parse";
import { parseRaceCommand, pickRaceModels } from "@/lib/race/parse";
import { collectAutoApprovableIds } from "@/lib/chat/permission-approval";
import { extractTriagePromptsFromMessages } from "@/lib/triage/deck";
import { useUntilLoop } from "./hooks/use-until-loop";
import {
  getAutomaticUpgradeCode,
  getStructuredLimitCode,
  resolveUpgradeModalFromError,
  useUpgradeLimitModal,
} from "./hooks/use-upgrade-limit-modal";
import { FreePromptNudgeChip } from "@/components/billing/free-prompt-nudge-chip";
import { UpgradeLimitModal } from "@/components/billing/upgrade-limit-modal";
import { OpenFileProvider } from "@/components/tool-call/open-file-context";
import { Button } from "@/components/ui/button";
import { useSidebar } from "@/components/ui/sidebar";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

import { ContextUsageHeaderButton } from "@/components/context-usage-header-button";
import { useModelSelectorContextInfo } from "@/components/model-selector-context-view";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useScrollToBottom } from "@/hooks/use-scroll-to-bottom";
import { useChatInbox } from "@/hooks/use-chat-inbox";
import { useSessionChats } from "@/hooks/use-session-chats";
import { useUserPreferences } from "@/hooks/use-user-preferences";
import {
  getGitFinalizationState,
  hasRenderableAssistantPart,
  isChatInFlight as isChatInFlightStatus,
  shouldClearUserStopped,
  shouldShowThinkingIndicator,
  shouldUseChatListStreamingState,
} from "@/lib/chat-streaming-state";
import { toFriendlyChatErrorText } from "@/lib/chat/friendly-error";
import {
  ChatComposer,
  type BuiltComposerMessage,
  type ChatComposerHandle,
  type ComposerMessagePayload,
} from "./components/chat-composer";
import { LiveBrowserDock } from "./components/live-browser-dock";
import type { RequestCredentialsInputData } from "@/components/tool-call/renderers/request-credentials-renderer";
import { chatMarkdown } from "@/lib/export/chat-markdown";
import { getPrDeploymentRefreshInterval } from "@/lib/pr-deployment-polling";
import {
  type SandboxInfo,
  useSessionChatMetadataContext,
  useSessionChatRuntimeContext,
  useSessionChatWorkspaceContext,
} from "./session-chat-context";
import { useStreamRecovery } from "./hooks/use-stream-recovery";
import { useAutoCommitStatus } from "./hooks/use-auto-commit-status";
import { useCodeEditor } from "./hooks/use-code-editor";
import { useDevServer } from "./hooks/use-dev-server";
import { queuePendingTerminalCommand } from "@/lib/terminal/pending-command";
import { ForkTurnDialog, type ForkTurnCandidate } from "./fork-turn-dialog";
import { useGitPanel } from "./git-panel-context";
import {
  createSandbox,
  getSandboxCreateErrorDetails,
  type SandboxCreateErrorDetails,
} from "./sandbox-create";
import { SandboxCreateErrorBanner } from "./sandbox-create-error-banner";
import { useSandboxAdmission } from "@/components/sandbox/use-sandbox-admission";
import { SandboxAdmissionNotice } from "@/components/sandbox/sandbox-admission-notice";
import { WorkspaceFileViewer } from "./workspace-file-viewer";

const DiffViewer = dynamic(
  () => import("./diff-viewer").then((m) => m.DiffViewer),
  { ssr: false },
);

const MergePrDialog = dynamic(
  () => import("@/components/merge-pr-dialog").then((m) => m.MergePrDialog),
  { ssr: false },
);
const ClosePrDialog = dynamic(
  () => import("@/components/close-pr-dialog").then((m) => m.ClosePrDialog),
  { ssr: false },
);

const ConnectRepoDialog = dynamic(
  () =>
    import("@/components/connect-repo-dialog").then((m) => m.ConnectRepoDialog),
  { ssr: false },
);

const DiffTabView = dynamic(
  () => import("./diff-tab-view").then((m) => m.DiffTabView),
  { ssr: false },
);
const FileTabView = dynamic(
  () => import("./file-tab-view").then((m) => m.FileTabView),
  { ssr: false },
);
const loadWorkspacePanel = () => import("./workspace/workspace-panel");

const WorkspacePanel = dynamic(
  () => loadWorkspacePanel().then((m) => m.WorkspacePanel),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full flex-col bg-background">
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border/60 px-3">
          <div className="h-6 w-20 animate-pulse rounded-md bg-muted" />
          <div className="h-6 w-7 animate-pulse rounded-md bg-muted" />
          <div className="h-6 w-7 animate-pulse rounded-md bg-muted" />
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>Loading workspace…</span>
        </div>
      </div>
    ),
  },
);

const emptySubscribe = () => () => {};

function useHasMounted() {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
}

type SandboxReadinessResult = "connected" | "no_sandbox" | "failed";

function isSandboxValid(sandboxInfo: SandboxInfo | null): boolean {
  if (!sandboxInfo) return false;
  if (sandboxInfo.timeout === null) return true; // No timeout = always valid
  const expiresAt = sandboxInfo.createdAt + sandboxInfo.timeout;
  return Date.now() < expiresAt;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function _SandboxHeaderBadge({
  sandboxInfo,
  isActive,
  isCreating,
  isRestoring,
  isReconnecting,
  isHibernating,
}: {
  sandboxInfo: SandboxInfo | null;
  isActive: boolean;
  isCreating: boolean;
  isRestoring: boolean;
  isReconnecting: boolean;
  isHibernating: boolean;
}) {
  // Creating/restoring/transition state.
  if (isCreating || isRestoring || isReconnecting || isHibernating) {
    const transitionLabel = isHibernating
      ? "Putting Workspace to sleep..."
      : isReconnecting
        ? "Waking Workspace..."
        : "Starting Workspace...";

    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="flex items-center justify-center">
            <Loader2 className="size-3 animate-spin text-yellow-500" />
          </div>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>
          {isRestoring ? "Restoring Workspace..." : transitionLabel}
        </TooltipContent>
      </Tooltip>
    );
  }

  // Inactive - show gray dot
  if (!sandboxInfo || !isActive) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="flex items-center justify-center p-1">
            <span className="size-2.5 rounded-full bg-muted-foreground/40" />
          </div>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>
          Workspace inactive
        </TooltipContent>
      </Tooltip>
    );
  }

  // Active - show green dot
  return (
    <div className="flex items-center gap-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="flex items-center p-1">
            <span className="size-2.5 rounded-full bg-green-500" />
          </div>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>
          Sandbox active
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

function SandboxInputOverlay({
  isArchived,
  snapshotPending,
  onUnarchive,
  freeTierBlocked,
  freeTierBlockedReason,
  onSwitchToFreeModel,
  onViewOptions,
  onRetryGate,
}: {
  isArchived: boolean;
  snapshotPending: boolean;
  onUnarchive?: () => Promise<void>;
  /** True when the free-tier kill switch is off for this (non-admin)
   * user -- takes priority over the archived state since it's the more
   * specific, account-level reason input is blocked. Real enforcement is
   * server-side (resolveChatModelRuntime/startStopMonitor); this is UX
   * only, so it never lets a blocked send silently look like it worked. */
  freeTierBlocked: boolean;
  freeTierBlockedReason: string | null;
  onSwitchToFreeModel?: () => void;
  onViewOptions?: () => void;
  onRetryGate?: () => void;
}) {
  const [unarchiving, setUnarchiving] = useState(false);

  if (freeTierBlocked) {
    return (
      <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-[inherit] bg-background/95 px-3 text-center">
        <p className="flex max-w-full items-center gap-2 text-sm font-medium text-foreground">
          <Lock
            aria-hidden="true"
            className="size-4 shrink-0"
            strokeWidth={1.6}
          />
          <span>
            {freeTierBlockedReason || "Chat is unavailable right now."}
          </span>
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          {onRetryGate && (
            <button
              type="button"
              onClick={onRetryGate}
              className="rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium hover:bg-muted"
            >
              Retry status
            </button>
          )}
          {onViewOptions && (
            <button
              type="button"
              onClick={onViewOptions}
              className="rounded-lg bg-foreground px-3 py-2 text-xs font-medium text-background hover:opacity-85"
            >
              View options
            </button>
          )}
          {onSwitchToFreeModel && (
            <button
              type="button"
              onClick={onSwitchToFreeModel}
              className="rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium hover:bg-muted"
            >
              Use free model
            </button>
          )}
        </div>
      </div>
    );
  }

  if (isArchived) {
    return (
      <div className="absolute inset-0 z-20 flex items-center justify-center rounded-[inherit] bg-background/80 px-4 backdrop-blur-md">
        <div className="flex flex-wrap items-center justify-center gap-3">
          <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            {snapshotPending ? (
              <Loader2
                className="h-4 w-4 animate-spin shrink-0"
                strokeWidth={1.6}
              />
            ) : (
              <Archive className="h-4 w-4 shrink-0" strokeWidth={1.6} />
            )}
            <span>
              {snapshotPending ? "Pausing workspace" : "Archived chat"}
            </span>
          </div>
          {!snapshotPending && onUnarchive ? (
            <button
              type="button"
              disabled={unarchiving}
              onClick={async () => {
                setUnarchiving(true);
                try {
                  await onUnarchive();
                } catch (err) {
                  toast.error(
                    err instanceof Error
                      ? err.message
                      : "Failed to unarchive chat",
                  );
                } finally {
                  setUnarchiving(false);
                }
              }}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
            >
              {unarchiving ? (
                <Loader2
                  className="h-3.5 w-3.5 animate-spin"
                  strokeWidth={1.6}
                />
              ) : null}
              <span>{unarchiving ? "Unarchiving" : "Unarchive"}</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return null;
}

function ShareDialog({
  sessionId,
  chatId,
  initialShareId,
  externalOpen,
  onExternalOpenChange,
}: {
  sessionId: string;
  chatId: string;
  initialShareId: string | null;
  externalOpen?: boolean;
  onExternalOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = externalOpen ?? internalOpen;
  const setOpen = onExternalOpenChange ?? setInternalOpen;
  const [shareId, setShareId] = useState(initialShareId);
  const [isLoading, setIsLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState<string | null>(
    process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL}`
      : null,
  );

  useEffect(() => {
    if (!baseUrl) {
      setBaseUrl(window.location.origin);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount
  }, []);

  const shareUrl = shareId && baseUrl ? `${baseUrl}/shared/${shareId}` : null;

  useEffect(() => {
    let active = true;
    setShareId(initialShareId);
    setCopied(false);
    setError(null);

    const loadShareId = async () => {
      try {
        const res = await fetch(
          `/api/sessions/${sessionId}/chats/${chatId}/share`,
        );
        if (!res.ok) {
          return;
        }
        const data = (await res.json()) as { shareId: string | null };
        if (!active) {
          return;
        }
        setShareId(data.shareId);
      } catch {
        // Ignore silent refresh errors in dialog state; user action still works.
      }
    };

    void loadShareId();

    return () => {
      active = false;
    };
  }, [sessionId, chatId, initialShareId]);

  async function enableSharing() {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/sessions/${sessionId}/chats/${chatId}/share`,
        {
          method: "POST",
        },
      );
      if (!res.ok) {
        setError("Failed to enable sharing");
        return;
      }
      const data = (await res.json()) as { shareId: string };
      setShareId(data.shareId);
    } catch {
      setError("Failed to enable sharing");
    } finally {
      setIsLoading(false);
    }
  }

  async function disableSharing() {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/sessions/${sessionId}/chats/${chatId}/share`,
        {
          method: "DELETE",
        },
      );
      if (!res.ok) {
        setError("Failed to disable sharing");
        return;
      }
      setShareId(null);
      setCopied(false);
    } catch {
      setError("Failed to disable sharing");
    } finally {
      setIsLoading(false);
    }
  }

  function copyLink() {
    if (!shareUrl) return;
    navigator.clipboard.writeText(shareUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  const isExternallyControlled = externalOpen !== undefined;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {!isExternallyControlled && (
        <DialogTrigger asChild>
          <Button variant="ghost" size="sm">
            <Share2 className="h-4 w-4 mr-2" />
            Share
          </Button>
        </DialogTrigger>
      )}
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Share chat</DialogTitle>
          <DialogDescription>
            Anyone with the link can view this chat in read-only mode.
          </DialogDescription>
        </DialogHeader>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        {shareId ? (
          <>
            <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
              <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-md border bg-muted px-3 py-2 text-sm">
                <Link2 className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{shareUrl}</span>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={copyLink}
                className="w-full sm:w-auto sm:shrink-0"
              >
                {copied ? (
                  <>
                    <Check className="mr-2 h-4 w-4" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="mr-2 h-4 w-4" />
                    Copy link
                  </>
                )}
              </Button>
            </div>
            <DialogFooter className="sm:justify-between">
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => void disableSharing()}
                disabled={isLoading}
              >
                {isLoading ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : null}
                Revoke link
              </Button>
              <DialogClose asChild>
                <Button variant="outline" size="sm">
                  Close
                </Button>
              </DialogClose>
            </DialogFooter>
          </>
        ) : (
          <DialogFooter>
            <Button
              onClick={() => void enableSharing()}
              disabled={isLoading}
              className="w-full"
            >
              {isLoading ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Link2 className="mr-2 h-4 w-4" />
              )}
              Create share link
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function SessionChatContent({
  initialIsOnlyChatInSession,
  messageDurationMap,
  messageStartedAtMap,
  lastUserMessageSentAt,
  codeEditorDisabledReason,
  managedChatPresentation,
}: {
  initialIsOnlyChatInSession: boolean;
  /** Pre-computed generation duration (ms) per assistant message ID */
  messageDurationMap: Record<string, number>;
  /** ISO timestamp of the preceding user message's createdAt, for live timers */
  messageStartedAtMap: Record<string, string>;
  /** Fallback: last user message's createdAt, for refresh-during-stream */
  lastUserMessageSentAt: string | null;
  codeEditorDisabledReason: string | null;
  managedChatPresentation?: ManagedChatPresentation;
}) {
  const router = useRouter();
  const [isCreatingSandbox, setIsCreatingSandbox] = useState(false);
  const [findMarks, setFindMarks] = useState<FindMarks | null>(null);
  const [isRestoringSnapshot, setIsRestoringSnapshot] = useState(false);
  const [_isUnarchiving, _setIsUnarchiving] = useState(false);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [closeDialogOpen, setCloseDialogOpen] = useState(false);
  const [repoDialogOpen, setRepoDialogOpen] = useState(false);
  const [showDiffPanel, setShowDiffPanel] = useState(false);
  const [selectedWorkspaceFile, setSelectedWorkspaceFile] = useState<
    string | null
  >(null);
  const [mobileArchiveDialogOpen, setMobileArchiveDialogOpen] = useState(false);
  const [mobileShareOpen, setMobileShareOpen] = useState(false);
  const [copiedAssistantMessageId, setCopiedAssistantMessageId] = useState<
    string | null
  >(null);
  const [copiedUserMessageId, setCopiedUserMessageId] = useState<string | null>(
    null,
  );
  const [forkingAssistantMessageId, setForkingAssistantMessageId] = useState<
    string | null
  >(null);
  const [branchPreviewUrlChangeBaseline, setBranchPreviewUrlChangeBaseline] =
    useState<string | null | undefined>(undefined);
  const hasMounted = useHasMounted();

  const {
    activeView,
    activeSubagentId,
    openSubagentTab,
    closeSubagentTab,
    gitPanelOpen,
    setGitPanelOpen,
    setActiveWorkspaceTab,
    openFileTab,
    shareRequested,
    setShareRequested,
    changeRepoRequested,
    setChangeRepoRequested,
    setHasActionNeeded,
    setChangesCount,
    setHasCommittedChanges,
    panelPortalRef,
    headerActionsRef,
    setHeaderModelId,
    exportMarkdownRef,
    isWorkspaceExpanded,
    setIsWorkspaceExpanded,
    focusedFilePath,
  } = useGitPanel();
  const {
    open: sidebarOpen,
    setOpen: setSidebarOpen,
    isMobile: isMobileViewport,
  } = useSidebar();
  // Sable 1:1 <1060px three-column rule: when the viewport is too narrow for
  // sidebar + chat + Work Panel simultaneously, opening the Work Panel gently
  // parks the left sidebar and restores it when the Work Panel closes (and
  // re-opening the sidebar closes the Work Panel instead).
  const autoCollapsedSidebarRef = useRef(false);
  const prevGitPanelOpenRef = useRef(gitPanelOpen);
  const prevSidebarOpenRef = useRef(sidebarOpen);

  useEffect(() => {
    if (typeof window === "undefined" || isMobileViewport) {
      prevGitPanelOpenRef.current = gitPanelOpen;
      prevSidebarOpenRef.current = sidebarOpen;
      return;
    }

    const isNarrowDesktop = () => window.innerWidth < 1060;
    const panelJustOpened = !prevGitPanelOpenRef.current && gitPanelOpen;
    const panelJustClosed = prevGitPanelOpenRef.current && !gitPanelOpen;
    const sidebarJustOpened = !prevSidebarOpenRef.current && sidebarOpen;

    prevGitPanelOpenRef.current = gitPanelOpen;
    prevSidebarOpenRef.current = sidebarOpen;

    if (panelJustOpened && isNarrowDesktop() && sidebarOpen) {
      autoCollapsedSidebarRef.current = true;
      setSidebarOpen(false);
    } else if (panelJustClosed && autoCollapsedSidebarRef.current) {
      autoCollapsedSidebarRef.current = false;
      setSidebarOpen(true);
    } else if (sidebarJustOpened && isNarrowDesktop() && gitPanelOpen) {
      autoCollapsedSidebarRef.current = false;
      setGitPanelOpen(false);
    }

    const handleResize = () => {
      if (isNarrowDesktop()) {
        if (gitPanelOpen && sidebarOpen) {
          autoCollapsedSidebarRef.current = true;
          setSidebarOpen(false);
        }
      } else if (autoCollapsedSidebarRef.current) {
        autoCollapsedSidebarRef.current = false;
        setSidebarOpen(true);
      }
    };

    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [
    gitPanelOpen,
    isMobileViewport,
    setGitPanelOpen,
    setSidebarOpen,
    sidebarOpen,
  ]);

  const [headerActionsNode, setHeaderActionsNode] =
    useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (
      headerActionsRef.current &&
      headerActionsRef.current !== headerActionsNode
    ) {
      setHeaderActionsNode(headerActionsRef.current);
    }
  }, [headerActionsRef, headerActionsNode]);

  // Header's "change repo" chevron sets changeRepoRequested; open the same
  // connect-repo dialog here (it auto-detects "already connected" via
  // session.repoOwner/repoName and switches into change-repo mode).
  useEffect(() => {
    if (changeRepoRequested) {
      setRepoDialogOpen(true);
      setChangeRepoRequested(false);
    }
  }, [changeRepoRequested, setChangeRepoRequested]);
  const { preferences } = useUserPreferences();
  const composerRef = useRef<ChatComposerHandle>(null);
  const isMountedRef = useRef(true);
  const copyResetTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyResetTimeoutRef.current !== null) {
        window.clearTimeout(copyResetTimeoutRef.current);
      }
    };
  }, []);

  const handleCopyAssistantMessage = useCallback(
    async (messageId: string, text: string) => {
      const trimmedText = text.trim();
      if (trimmedText.length === 0) {
        return;
      }

      if (typeof navigator === "undefined" || !navigator.clipboard) {
        return;
      }

      try {
        await navigator.clipboard.writeText(trimmedText);
        setCopiedAssistantMessageId(messageId);
        if (copyResetTimeoutRef.current !== null) {
          window.clearTimeout(copyResetTimeoutRef.current);
        }
        copyResetTimeoutRef.current = window.setTimeout(() => {
          setCopiedAssistantMessageId((currentMessageId) =>
            currentMessageId === messageId ? null : currentMessageId,
          );
          copyResetTimeoutRef.current = null;
        }, 2000);
      } catch (copyError) {
        console.error("Failed to copy assistant message:", copyError);
      }
    },
    [],
  );

  const handleCopyUserMessage = useCallback(
    async (messageId: string, text: string) => {
      const trimmedText = text.trim();
      if (trimmedText.length === 0) {
        return;
      }

      if (typeof navigator === "undefined" || !navigator.clipboard) {
        return;
      }

      try {
        await navigator.clipboard.writeText(trimmedText);
        setCopiedUserMessageId(messageId);
        if (copyResetTimeoutRef.current !== null) {
          window.clearTimeout(copyResetTimeoutRef.current);
        }
        copyResetTimeoutRef.current = window.setTimeout(() => {
          setCopiedUserMessageId((currentMessageId) =>
            currentMessageId === messageId ? null : currentMessageId,
          );
          copyResetTimeoutRef.current = null;
        }, 2000);
      } catch (copyError) {
        console.error("Failed to copy user message:", copyError);
      }
    },
    [],
  );

  const {
    session,
    chatInfo,
    setSandboxInfo,
    archiveSession,
    unarchiveSession,
    updateChatModel,
    updateChatReasoningEffort,
    teamRoleModels,
    updateTeamRoleModel,
    updateSessionTitle,
    updatePermissionMode,
    updateAutoCommitPush,
    updateAutoCreatePr,
    preferredSandboxType,
    supportsDiff,
    supportsRepoCreation,
    hasRuntimeSandboxState,
    hasSnapshot,
    setSandboxTypeFromUnknown,
    reconnectionStatus,
    lifecycleTiming,
    syncSandboxStatus,
    attemptReconnection,
    updateSessionRepo,
    updateSessionPullRequest,
    checkBranchAndPr,
    modelOptions,
    modelOptionsLoading,
    freeTierGate,
    creditGate,
    userPlan,
    freePlanModelId,
    freeTierAllowedModelIds,
  } = useSessionChatMetadataContext();
  const isOnline = useSyncExternalStore(
    useCallback((callback: () => void) => {
      if (typeof window === "undefined") return () => {};
      window.addEventListener("online", callback);
      window.addEventListener("offline", callback);
      return () => {
        window.removeEventListener("online", callback);
        window.removeEventListener("offline", callback);
      };
    }, []),
    () => (typeof navigator === "undefined" ? true : navigator.onLine),
    () => true,
  );
  const { containerRef, isAtBottom, scrollToBottom, scrollIfAtBottom } =
    useScrollToBottom<HTMLDivElement>({
      chatId: chatInfo.id,
      isVisible: activeView === "chat",
    });
  // Two independent block reasons can both apply: freeTierGate is the
  // admin-controlled capacity kill-switch (all non-admin users, plan
  // irrelevant); creditGate is this specific user's own balance hitting
  // zero. freeTierGate takes priority when both are somehow true since
  // it's the more urgent, platform-wide reason. Both share the exact
  // same hard-lock overlay/composer treatment below -- only the message
  // text differs.
  const isPaidModelBlockedForFreeUser = useMemo(
    () =>
      isModelBlockedForFreePlan({
        modelAccess: userPlan?.modelAccess,
        modelId: chatInfo.modelId,
        freePlanModelId,
        freeTierAllowedModelIds,
      }),
    [
      userPlan?.modelAccess,
      freePlanModelId,
      freeTierAllowedModelIds,
      chatInfo.modelId,
    ],
  );

  const unlockedFreeModelId = useMemo(
    () =>
      getUnlockedFreeModelIds(freePlanModelId, freeTierAllowedModelIds)[0] ??
      null,
    [freePlanModelId, freeTierAllowedModelIds],
  );

  const paidModelGate = isPaidModelBlockedForFreeUser
    ? {
        reason: PAID_MODEL_UPGRADE_MESSAGE,
      }
    : null;

  const composerGate = freeTierGate ?? creditGate ?? paidModelGate;
  const {
    chat,
    contextLimit,
    stopChatStream,
    stopLocalChatStream,
    retryChatStream,
    getLastChunkReceivedAt,
    getLastUiChunkReceivedAt,
    getActiveWorkflowRunId,
    hasActiveSendMessages,
    isStreamOperationActive,
    isReconnecting,
    workspaceStatus,
    hadInitialMessages,
    initialMessages,
  } = useSessionChatRuntimeContext();
  const upgradeLimitModal = useUpgradeLimitModal({
    planId: userPlan?.id,
    creditGateReason: creditGate?.reason ?? null,
  });
  const { openAfterBlockedAttempt } = upgradeLimitModal;
  const {
    sandboxInfo,
    diff,
    diffRefreshing,
    refreshDiff,
    gitStatus,
    gitStatusLoading,
    refreshGitStatus,
    files,
    filesLoading,
    refreshFiles,
    skills,
    skillsLoading,
    refreshSkills,
  } = useSessionChatWorkspaceContext();

  const autoCommitEnabled = Boolean(
    session.cloneUrl &&
    session.repoOwner &&
    session.repoName &&
    (session.autoCommitPushOverride ?? preferences?.autoCommitPush ?? false),
  );
  // Raw toggle state (independent of whether a repo is connected yet) --
  // these drive the switches in the git panel, so a user can flip them
  // before connecting a repo too.
  const autoCommitToggleValue =
    session.autoCommitPushOverride ?? preferences?.autoCommitPush ?? false;
  const autoCreatePrToggleValue =
    session.autoCreatePrOverride ?? preferences?.autoCreatePr ?? false;
  const [isTogglingAutoCommit, setIsTogglingAutoCommit] = useState(false);
  const [isTogglingAutoCreatePr, setIsTogglingAutoCreatePr] = useState(false);
  const handleAutoCommitToggle = useCallback(
    (checked: boolean) => {
      if (isTogglingAutoCommit) {
        return;
      }
      setIsTogglingAutoCommit(true);
      void updateAutoCommitPush(checked)
        .catch((toggleError) => {
          console.error("Failed to update auto-commit setting:", toggleError);
        })
        .finally(() => {
          setIsTogglingAutoCommit(false);
        });
    },
    [isTogglingAutoCommit, updateAutoCommitPush],
  );
  const handleAutoCreatePrToggle = useCallback(
    (checked: boolean) => {
      if (isTogglingAutoCreatePr) {
        return;
      }
      setIsTogglingAutoCreatePr(true);
      void updateAutoCreatePr(checked)
        .catch((toggleError) => {
          console.error("Failed to update auto-PR setting:", toggleError);
        })
        .finally(() => {
          setIsTogglingAutoCreatePr(false);
        });
    },
    [isTogglingAutoCreatePr, updateAutoCreatePr],
  );
  const permissionMode = (session.permissionModeOverride ??
    preferences?.defaultPermissionMode ??
    "ask") as "ask" | "autoAccept" | "fullAccess";
  const [isTogglingPermissionMode, setIsTogglingPermissionMode] =
    useState(false);
  const handlePermissionModeChange = useCallback(
    (mode: "ask" | "autoAccept" | "fullAccess") => {
      if (isTogglingPermissionMode || mode === permissionMode) {
        return;
      }
      setIsTogglingPermissionMode(true);
      void updatePermissionMode(mode)
        .then(() => {
          const approvalIds = collectAutoApprovableIds(chat.messages, mode);
          for (const id of approvalIds) {
            void chat.addToolApprovalResponse({ id, approved: true });
          }
        })
        .catch((toggleError) => {
          console.error("Failed to update permission mode:", toggleError);
        })
        .finally(() => {
          setIsTogglingPermissionMode(false);
        });
    },
    [chat, isTogglingPermissionMode, permissionMode, updatePermissionMode],
  );
  const { isAutoCommitting, markAutoCommitStarted } = useAutoCommitStatus(
    autoCommitEnabled,
    gitStatus,
    () => {
      void refreshGitStatus().catch(() => undefined);
      void refreshDiff().catch(() => undefined);
      void refreshFiles().catch(() => undefined);
      void checkBranchAndPr().catch(() => undefined);
    },
  );
  const {
    messages,
    error,
    clearError,
    sendMessage,
    setMessages,
    status,
    addToolApprovalResponse,
    addToolOutput,
  } = chat;
  const {
    chats,
    markChatRead,
    setChatStreaming,
    setChatTitle,
    clearChatTitle,
    refreshChats,
    forkChat,
  } = useSessionChats(session.id);
  const currentChatListItem = useMemo(
    () => chats.find((candidate) => candidate.id === chatInfo.id) ?? null,
    [chatInfo.id, chats],
  );
  const [forkTurnCandidate, setForkTurnCandidate] =
    useState<ForkTurnCandidate | null>(null);

  const executeForkAssistantMessage = useCallback(
    async (messageId: string) => {
      if (forkingAssistantMessageId !== null) {
        return;
      }

      setForkingAssistantMessageId(messageId);
      try {
        const { persisted } = forkChat(chatInfo.id, messageId);
        const forkedChat = await persisted;
        setForkTurnCandidate(null);
        router.push(`/chats/${forkedChat.id}`, {
          scroll: false,
        });
      } catch (forkError) {
        console.error("Failed to fork chat:", forkError);
      } finally {
        if (isMountedRef.current) {
          setForkingAssistantMessageId((currentMessageId) =>
            currentMessageId === messageId ? null : currentMessageId,
          );
        }
      }
    },
    [chatInfo.id, forkChat, forkingAssistantMessageId, router],
  );

  const handleForkAssistantMessage = useCallback(
    (messageId: string) => {
      if (forkingAssistantMessageId !== null) {
        return;
      }
      const assistantMessages = messages.filter((m) => m.role === "assistant");
      const turnIdx = assistantMessages.findIndex((m) => m.id === messageId);
      const totalTurns = Math.max(1, assistantMessages.length);
      const turnNumber = turnIdx >= 0 ? turnIdx + 1 : totalTurns;
      const latestAssistantMessageId =
        assistantMessages[assistantMessages.length - 1]?.id ?? null;

      setForkTurnCandidate({
        messageId,
        turnNumber,
        totalTurns,
        latestAssistantMessageId,
      });
    },
    [forkingAssistantMessageId, messages],
  );
  const upsertSyntheticAssistantGitMessage = useCallback(
    async (message: WebAgentUIMessage) => {
      setMessages((currentMessages) => {
        const existingIndex = currentMessages.findIndex(
          (currentMessage) => currentMessage.id === message.id,
        );

        if (existingIndex < 0) {
          return [...currentMessages, message];
        }

        const nextMessages = [...currentMessages];
        nextMessages[existingIndex] = message;
        return nextMessages;
      });

      try {
        const response = await fetch(
          `/api/sessions/${session.id}/chats/${chatInfo.id}/messages`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message }),
          },
        );

        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as {
            error?: string;
          } | null;
          throw new Error(
            body?.error ?? "Failed to persist synthetic assistant message",
          );
        }

        await refreshChats().catch(() => undefined);
        await markChatRead(chatInfo.id).catch(() => undefined);
      } catch (error) {
        console.error(
          "Failed to persist synthetic assistant git message:",
          error,
        );
      }
    },
    [chatInfo.id, markChatRead, refreshChats, session.id, setMessages],
  );
  const renderMessages = useMemo(
    () => dedupeMessageList(hasMounted ? messages : initialMessages),
    [hasMounted, messages, initialMessages],
  );
  // Track explicit user-initiated stops so the UI can immediately reflect the
  // idle state even if the AI SDK `status` is stuck (common on iOS/Safari where
  // fetch abort doesn't cleanly settle the hook status).
  const [userStopped, setUserStopped] = useState(false);
  const isChatInFlight = isChatInFlightStatus(status) && !userStopped;
  const currentUpgradeAttemptRef = useRef<CurrentUpgradeAttempt | null>(null);
  useEffect(() => {
    const pending = consumeInitialUpgradeAttempt(chatInfo.id);
    if (pending) currentUpgradeAttemptRef.current = pending;
  }, [chatInfo.id]);
  useEffect(() => {
    const attempt = findCurrentAttemptEntitlement(
      currentUpgradeAttemptRef.current,
      chatInfo.id,
      renderMessages,
    );
    if (!attempt || !userPlan?.id) return;
    currentUpgradeAttemptRef.current = null;
    if (getAutomaticUpgradeCode(attempt.code))
      openAfterBlockedAttempt(attempt.code, attempt.detail);
  }, [chatInfo.id, renderMessages, userPlan?.id, openAfterBlockedAttempt]);
  // Actual finalizer may finish after the model stream. Read only this
  // owned review's publication record; never infer success from terminal JSON.
  const initialPublication = managedChatPresentation?.publication;
  const { data: reviewPublication } = useSWR<ManagedReviewPublication>(
    initialPublication && isReviewPublicationPending(initialPublication)
      ? `/api/github/pr-reviews/${encodeURIComponent(initialPublication.runId)}/publication?chatId=${encodeURIComponent(chatInfo.id)}&sessionId=${encodeURIComponent(session.id)}`
      : null,
    async (url: string) => {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error("Unable to refresh review publication");
      return response.json();
    },
    {
      refreshInterval: (record) =>
        isReviewPublicationPending(record) ? 5000 : 0,
      revalidateOnFocus: true,
    },
  );
  const actualPublication =
    reviewPublication?.runId === initialPublication?.runId
      ? reviewPublication
      : initialPublication;
  const presentationMessages = useMemo(
    () =>
      projectManagedChatMessages(
        renderMessages,
        managedChatPresentation && actualPublication
          ? { ...managedChatPresentation, publication: actualPublication }
          : managedChatPresentation,
        isChatInFlight,
      ),
    [
      renderMessages,
      managedChatPresentation,
      actualPublication,
      isChatInFlight,
    ],
  );

  const {
    until: untilState,
    ended: untilEnded,
    stopUntil,
    checkNow: checkUntilNow,
    tryHandleUntilCommand,
  } = useUntilLoop({
    sessionId: session.id,
    chatId: chatInfo.id,
    isChatInFlight,
    onSendFixPrompt: async (prompt) => {
      await submitBuiltMessage({
        payload: { text: prompt },
        displayText: prompt,
      });
    },
  });
  const [raceConfig, setRaceConfig] = useState<RaceSessionConfig | null>(null);
  const {
    unreadCount: inboxUnreadCount,
    isSending: isSendingInbox,
    sendInboxMessage,
    refreshInbox,
  } = useChatInbox(chatInfo.id, isChatInFlight);
  const lastMessage = useMemo(
    () => renderMessages[renderMessages.length - 1],
    [renderMessages],
  );
  const sentPrompts = useMemo(() => {
    const out: string[] = [];
    for (const msg of renderMessages) {
      if (msg.role !== "user") continue;
      const text = msg.parts
        .filter(
          (p): p is { type: "text"; text: string } =>
            p.type === "text" && typeof p.text === "string",
        )
        .map((p) => p.text)
        .join("")
        .trim();
      if (text) out.push(text);
    }
    return out;
  }, [renderMessages]);

  const handleRunShellCommand = useCallback(
    (command: string) => {
      queuePendingTerminalCommand(session.id, command);
      setActiveWorkspaceTab("terminal");
      setGitPanelOpen(true);
    },
    [session.id, setActiveWorkspaceTab, setGitPanelOpen],
  );
  const gitFinalizationState = useMemo(
    () =>
      getGitFinalizationState({
        status,
        lastMessageRole: lastMessage?.role,
        lastMessageParts: lastMessage?.parts,
      }),
    [lastMessage, status],
  );
  const hasAssistantRenderableContent = useMemo(
    () =>
      lastMessage?.role === "assistant"
        ? lastMessage.parts.some(hasRenderableAssistantPart)
        : false,
    [lastMessage],
  );
  const shouldUseChatListStreaming = useMemo(
    () =>
      shouldUseChatListStreamingState({
        status,
        hasChatListStreaming: currentChatListItem?.isStreaming ?? false,
        userStopped,
        hasAssistantRenderableContent,
        lastMessageRole: lastMessage?.role,
      }),
    [
      currentChatListItem?.isStreaming,
      hasAssistantRenderableContent,
      lastMessage?.role,
      status,
      userStopped,
    ],
  );
  const hasSeenAssistantRenderableContentRef = useRef(false);
  const [hasPendingResponse, setHasPendingResponse] = useState(false);

  const [isCompacting, setIsCompacting] = useState(false);

  const handleCompactConversation = useCallback(
    async (focus?: string): Promise<boolean> => {
      if (isCompacting) return false;
      if (isChatInFlight || hasPendingResponse) {
        toast.info("Available when this turn ends");
        return false;
      }
      setIsCompacting(true);
      try {
        const res = await fetch(
          `/api/sessions/${session.id}/chats/${chatInfo.id}/compact`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(focus ? { focus } : {}),
          },
        );
        const data = (await res.json().catch(() => null)) as
          | {
              compacted: true;
              preTokens: number;
              postTokens: number;
              noticeMessage: WebAgentUIMessage;
            }
          | { compacted: false; reason?: string }
          | { error?: string }
          | null;

        if (!res.ok) {
          toast.error(
            (data && "error" in data && data.error) ||
              "Could not compact conversation",
          );
          return false;
        }
        if (data && "compacted" in data && data.compacted) {
          setMessages((prev) => [...prev, data.noticeMessage]);
          toast.success(
            `Compacted context: ${formatTokens(data.preTokens)} → ${formatTokens(data.postTokens)} tokens`,
          );
          void refreshChats().catch(() => undefined);
          return true;
        }
        toast.info(
          (data && "reason" in data && data.reason) ||
            "Nothing to compact yet.",
        );
        return true;
      } catch {
        toast.error("Could not compact conversation");
        return false;
      } finally {
        setIsCompacting(false);
      }
    },
    [
      chatInfo.id,
      hasPendingResponse,
      isChatInFlight,
      isCompacting,
      refreshChats,
      session.id,
      setMessages,
    ],
  );
  /** Captures Date.now() when the user sends a message, so the streaming
   *  summary bar can show an accurate live timer from the actual send time. */
  const lastSendTimestampRef = useRef<number | null>(null);

  // Ensure a stop action from one chat does not suppress the in-flight state
  // after switching to a different chat.
  useEffect(() => {
    setUserStopped(false);
  }, [chatInfo.id]);

  // Sync hasPendingResponse with the AI SDK status.
  // IMPORTANT: hasPendingResponse is intentionally excluded from the dependency
  // array. The form submit handler sets it to true optimistically (before
  // sendMessage is called), and including it here would cause the effect to
  // immediately clear it because status is still "ready" at that point —
  // resulting in a visible flicker of the thinking indicator and stop button.
  useEffect(() => {
    if (isChatInFlight || shouldUseChatListStreaming) {
      setHasPendingResponse(true);
      return;
    }

    if (status === "error" || status === "ready") {
      setHasPendingResponse(false);
    }

    if (
      shouldClearUserStopped({
        isChatInFlight,
        status,
        hasChatListStreaming: currentChatListItem?.isStreaming ?? false,
      })
    ) {
      setUserStopped(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see comment above
  }, [
    currentChatListItem?.isStreaming,
    isChatInFlight,
    shouldUseChatListStreaming,
    status,
  ]);

  useEffect(() => {
    if (!isChatInFlight && !hasPendingResponse) {
      hasSeenAssistantRenderableContentRef.current = false;
      return;
    }
    // Only mark content as "seen" once we're actually in-flight — not during
    // the optimistic pending phase where messages are still stale from the
    // previous turn (due to experimental_throttle).  Without this guard the
    // ref gets set to true from the *old* assistant message, which causes the
    // thinking indicator to disappear prematurely when the new (empty)
    // assistant message arrives.
    if (isChatInFlight && hasAssistantRenderableContent) {
      hasSeenAssistantRenderableContentRef.current = true;
    }
  }, [isChatInFlight, hasPendingResponse, hasAssistantRenderableContent]);

  const hasSeenAssistantRenderableContent =
    hasAssistantRenderableContent ||
    hasSeenAssistantRenderableContentRef.current;
  const effectiveStatus = userStopped
    ? "ready"
    : hasPendingResponse || shouldUseChatListStreaming
      ? "streaming"
      : status;
  const _isChatReady = effectiveStatus === "ready";
  const _isFinalizingGitActions = gitFinalizationState.isFinalizing;
  const showThinkingIndicator = useMemo(() => {
    // During the optimistic pending phase (user just clicked send but the
    // AI SDK status hasn't caught up yet due to throttling), always show
    // the thinking indicator.  The messages are stale at this point so
    // shouldShowThinkingIndicator would make the wrong decision based on
    // the previous turn's content.
    if (hasPendingResponse && !isChatInFlight) {
      return true;
    }
    return shouldShowThinkingIndicator({
      status: effectiveStatus,
      hasAssistantRenderableContent: hasSeenAssistantRenderableContent,
      lastMessageRole: lastMessage?.role,
    });
  }, [
    effectiveStatus,
    hasSeenAssistantRenderableContent,
    lastMessage?.role,
    hasPendingResponse,
    isChatInFlight,
  ]);
  const latestTodos = useMemo(() => getLatestTodos(messages), [messages]);
  const pendingChatSettingsPromiseRef = useRef<Promise<void>>(
    Promise.resolve(),
  );
  const lastStatusSyncAtRef = useRef(0);
  const statusSyncInFlightRef = useRef(false);
  const pendingOptimisticTitleChatIdRef = useRef<string | null>(null);
  const hasRequestedSessionTitleGenerationRef = useRef(false);
  const markReadRef = useRef<{
    lastAt: number;
    lastChatId: string | null;
    inFlight: boolean;
  }>({
    lastAt: 0,
    lastChatId: null,
    inFlight: false,
  });
  const requestStatusSync = useCallback(
    async (mode: "normal" | "force" = "normal"): Promise<void> => {
      const now = Date.now();
      if (statusSyncInFlightRef.current) return;
      if (mode === "normal" && now - lastStatusSyncAtRef.current < 5_000) {
        return;
      }

      statusSyncInFlightRef.current = true;
      try {
        await syncSandboxStatus();
        lastStatusSyncAtRef.current = Date.now();
      } finally {
        statusSyncInFlightRef.current = false;
      }
    },
    [syncSandboxStatus],
  );

  const requestMarkChatRead = useCallback(
    async (mode: "normal" | "force" = "normal"): Promise<void> => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      ) {
        return;
      }

      // For passive/background-triggered marks, require focus too.
      // Force marks run on route entry/turn completion and should not wait for
      // focus when the tab is already visible.
      if (
        mode === "normal" &&
        typeof document !== "undefined" &&
        !document.hasFocus()
      ) {
        return;
      }

      const now = Date.now();
      const isSameChat = markReadRef.current.lastChatId === chatInfo.id;
      if (markReadRef.current.inFlight) return;
      if (
        mode === "normal" &&
        isSameChat &&
        now - markReadRef.current.lastAt < 3_000
      ) {
        return;
      }

      markReadRef.current.inFlight = true;
      try {
        await markChatRead(chatInfo.id);
        markReadRef.current.lastAt = Date.now();
        markReadRef.current.lastChatId = chatInfo.id;
      } catch (err) {
        console.error("Failed to mark chat read:", err);
      } finally {
        markReadRef.current.inFlight = false;
      }
    },
    [chatInfo.id, markChatRead],
  );
  const requestMarkChatReadRef = useRef(requestMarkChatRead);
  const tabResumeRefreshRef = useRef({
    pending: false,
    inFlight: false,
    lastAt: 0,
  });
  const shouldSkipServerSnapshotOverwriteRef = useRef(false);
  const sandboxActionReadyPromiseRef = useRef<Promise<boolean> | null>(null);

  const refreshCurrentChatSnapshot = useCallback(async (): Promise<void> => {
    if (shouldSkipServerSnapshotOverwriteRef.current) return;
    const observedRun = getActiveWorkflowRunId();
    const response = await fetch(
      `/api/sessions/${session.id}/chats/${chatInfo.id}`,
      { cache: "no-store" },
    );
    if (!response.ok || shouldSkipServerSnapshotOverwriteRef.current) return;
    const data = (await response.json()) as ChatRefreshResponse;
    await reconcilePassiveSnapshot({
      snapshot: data,
      observedRun,
      currentRun: getActiveWorkflowRunId,
      hasActiveSend: () =>
        hasActiveSendMessages() || shouldSkipServerSnapshotOverwriteRef.current,
      hasLocalStream: isStreamOperationActive,
      detachLocalStream: stopLocalChatStream,
      mergeMessages: (incoming) =>
        setMessages((current) => mergePreservingLocalWork(incoming, current)),
      onSettled: (serverStatus) => {
        setHasPendingResponse(false);
        void setChatStreaming(chatInfo.id, false);
        if (serverStatus === "completed" || serverStatus === "cancelled")
          clearError();
      },
    });
  }, [
    chatInfo.id,
    clearError,
    session.id,
    setChatStreaming,
    setMessages,
    stopLocalChatStream,
    getActiveWorkflowRunId,
    hasActiveSendMessages,
    isStreamOperationActive,
  ]);

  const { mutate: mutateWorkspaceCache } = useSWRConfig();
  // Keep one scheduler per chat. Streaming tokens never dispose a pending
  // refresh; each completed mutation marks the files/diff/content dirty.
  const refreshWorkspaceRef = useRef(async () => {});
  refreshWorkspaceRef.current = async () => {
    await Promise.allSettled([
      refreshFiles(),
      refreshDiff(),
      refreshGitStatus(),
      mutateWorkspaceCache(
        (key) =>
          typeof key === "string" &&
          key.startsWith(`/api/sessions/${session.id}/files/content?`),
      ),
    ]);
  };
  const workspaceRefreshRef = useRef<ReturnType<
    typeof createWorkspaceRefreshScheduler
  > | null>(null);
  const seenLiveMutationsRef = useRef(new Set<string>());
  useEffect(() => {
    const scheduler = createWorkspaceRefreshScheduler(() =>
      refreshWorkspaceRef.current(),
    );
    workspaceRefreshRef.current = scheduler;
    seenLiveMutationsRef.current.clear();
    return () => {
      scheduler.dispose();
      workspaceRefreshRef.current = null;
    };
  }, [chatInfo.id, session.id]);

  useEffect(() => {
    if (!isChatInFlight) {
      seenLiveMutationsRef.current.clear();
      return;
    }
    const lastMsg = messages.at(-1);
    if (lastMsg?.role !== "assistant") return;
    for (const part of lastMsg.parts) {
      if (
        ![
          "tool-write",
          "tool-edit",
          "tool-bash",
          "tool-apply_patch",
          "tool-delete",
          "tool-mv",
        ].includes(part.type)
      )
        continue;
      if (
        !("state" in part) ||
        part.state !== "output-available" ||
        ("preliminary" in part && part.preliminary)
      )
        continue;
      if (!("toolCallId" in part) || typeof part.toolCallId !== "string")
        continue;
      const key = `${lastMsg.id}:${part.toolCallId}`;
      if (seenLiveMutationsRef.current.has(key)) continue;
      seenLiveMutationsRef.current.add(key);
      workspaceRefreshRef.current?.schedule();
    }
  }, [isChatInFlight, messages]);

  const refreshAfterTabResume = useCallback(async (): Promise<void> => {
    // Visibility gates the RATE at which we refresh, never WHETHER we do.
    // This previously also required document.hasFocus(), which meant an
    // unfocused-but-visible tab (or a phone screen that woke without
    // stealing focus) never reconciled -- the user came back to a stale
    // transcript with no way to trigger one except clicking around.
    if (
      typeof document !== "undefined" &&
      document.visibilityState !== "visible"
    ) {
      return;
    }

    tabResumeRefreshRef.current.pending = false;

    const now = Date.now();
    if (tabResumeRefreshRef.current.inFlight) {
      return;
    }
    if (now - tabResumeRefreshRef.current.lastAt < 3_000) {
      return;
    }

    tabResumeRefreshRef.current.inFlight = true;
    try {
      await Promise.allSettled([
        requestStatusSync("force"),
        refreshCurrentChatSnapshot(),
        refreshChats(),
        refreshGitStatus(),
        refreshDiff(),
        refreshFiles(),
        refreshSkills(),
        checkBranchAndPr(),
      ]);
    } finally {
      tabResumeRefreshRef.current.lastAt = Date.now();
      tabResumeRefreshRef.current.inFlight = false;
    }
  }, [
    checkBranchAndPr,
    refreshChats,
    refreshCurrentChatSnapshot,
    refreshDiff,
    refreshFiles,
    refreshGitStatus,
    refreshSkills,
    requestStatusSync,
  ]);

  useEffect(() => {
    requestMarkChatReadRef.current = requestMarkChatRead;
  }, [requestMarkChatRead]);

  useEffect(() => {
    hasRequestedSessionTitleGenerationRef.current = false;
  }, [session.id]);

  // Refresh chats list when the first message completes to pick up the auto-generated title
  useEffect(() => {
    if (
      !hadInitialMessages &&
      status === "ready" &&
      messages.some((m) => m.role === "assistant")
    ) {
      refreshChats();
    }
  }, [hadInitialMessages, status, messages, refreshChats]);

  // Auto-retry title generation once when a chat is stuck on a generic title (e.g. "New Session 2")
  const retriedGenericTitleChatIdRef = useRef<string | null>(null);
  useEffect(() => {
    const currentTitle = (chatInfo.title ?? "").trim();
    const isGenericTitle =
      currentTitle.length === 0 ||
      /^(new session(\s+\d+)?|new chat(\s+\d+)?|untitled(\s+\d+)?)$/i.test(
        currentTitle,
      );
    if (
      !isGenericTitle ||
      retriedGenericTitleChatIdRef.current === chatInfo.id ||
      pendingOptimisticTitleChatIdRef.current === chatInfo.id
    ) {
      return;
    }
    const firstUserMsg = messages.find((m) => m.role === "user");
    const firstUserText = firstUserMsg?.parts
      ?.filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join(" ")
      .trim();
    if (!firstUserText) {
      return;
    }
    retriedGenericTitleChatIdRef.current = chatInfo.id;
    let cancelled = false;
    void fetch("/api/generate-title", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: firstUserText }),
    })
      .then(async (res) => {
        if (!res.ok) return null;
        const data = (await res.json().catch(() => null)) as {
          title?: unknown;
        } | null;
        return typeof data?.title === "string" && data.title.trim().length > 0
          ? data.title.trim()
          : null;
      })
      .catch(() => null)
      .then((generatedTitle) => {
        if (cancelled) return;
        const finalTitle =
          generatedTitle ||
          (firstUserText.length > 50
            ? `${firstUserText.slice(0, 50)}...`
            : firstUserText);
        void setChatTitle(chatInfo.id, finalTitle);
        if (chats[0]?.id === chatInfo.id) {
          void updateSessionTitle(finalTitle).catch(() => {});
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    chatInfo.id,
    chatInfo.title,
    chats,
    messages,
    setChatTitle,
    updateSessionTitle,
  ]);

  useEffect(() => {
    void requestMarkChatReadRef.current("force");
  }, [chatInfo.id]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        tabResumeRefreshRef.current.pending = true;
        return;
      }

      void requestMarkChatRead("normal");
      if (!tabResumeRefreshRef.current.pending) {
        return;
      }

      void refreshAfterTabResume();
    };
    const handleWindowBlur = () => {
      tabResumeRefreshRef.current.pending = true;
    };
    const handleWindowFocus = () => {
      void requestMarkChatRead("normal");
      if (!tabResumeRefreshRef.current.pending) {
        return;
      }

      void refreshAfterTabResume();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("focus", handleWindowFocus);
    };
  }, [refreshAfterTabResume, requestMarkChatRead]);

  const lastChatMessage = messages[messages.length - 1];
  const hasPendingTurn =
    lastChatMessage?.role === "user" ||
    (lastChatMessage?.role === "assistant" && !hasAssistantRenderableContent);

  useStreamRecovery({
    sessionId: session.id,
    chatId: chatInfo.id,
    status,
    isChatInFlight,
    hasAssistantRenderableContent,
    hasPendingTurn,
    retryChatStream,
    getLastChunkReceivedAt,
    getLastUiChunkReceivedAt,
    getActiveWorkflowRunId,
    hasActiveSendMessages,
    isStreamOperationActive,
    onReconcileSnapshot: refreshCurrentChatSnapshot,
  });

  // Auto-continue after returning from Composio OAuth (?composio=connected&toolkit=...)
  // or when the user clicks Deny on an inline Composio Connect card.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const composioStatus = params.get("composio");
    const toolkit = params.get("toolkit")?.trim();
    if (composioStatus === "connected" && toolkit) {
      params.delete("composio");
      params.delete("toolkit");
      params.delete("connectedAccountId");
      params.delete("reason");
      const nextSearch = params.toString();
      const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
      window.history.replaceState(null, "", cleanUrl);
      toast.success(`Connected ${toolkit}`);
      if (!isChatInFlight) {
        void sendMessage({
          text: `I have connected ${toolkit}. Please continue.`,
        });
      }
    }

    const onConnectCompleted = (event: Event) => {
      const detail = (event as CustomEvent<{ toolkit?: string }>).detail;
      const connectedToolkit = detail?.toolkit?.trim();
      if (!connectedToolkit || isChatInFlight) return;
      toast.success(`Connected ${connectedToolkit}`);
      void sendMessage({
        text: `I have connected ${connectedToolkit}. Please continue.`,
      });
    };

    const onConnectDenied = (event: Event) => {
      const detail = (event as CustomEvent<{ toolkit?: string }>).detail;
      const deniedToolkit = detail?.toolkit?.trim();
      if (!deniedToolkit || isChatInFlight) return;
      void sendMessage({
        text: `I declined connecting ${deniedToolkit}. Please continue without it or suggest an alternative.`,
      });
    };
    window.addEventListener(
      "entry:composio-connect-completed",
      onConnectCompleted,
    );
    window.addEventListener("entry:composio-connect-denied", onConnectDenied);
    return () => {
      window.removeEventListener(
        "entry:composio-connect-completed",
        onConnectCompleted,
      );
      window.removeEventListener(
        "entry:composio-connect-denied",
        onConnectDenied,
      );
    };
  }, [isChatInFlight, sendMessage]);

  const handleModelChange = useCallback(
    async (modelId: string) => {
      if (!modelId || modelId === chatInfo.modelId) return;
      const task = updateChatModel(modelId).catch((err) => {
        console.error("Failed to update chat model:", err);
      });
      pendingChatSettingsPromiseRef.current =
        pendingChatSettingsPromiseRef.current.then(() => task);
      await task;
    },
    [chatInfo.modelId, updateChatModel],
  );

  const handleReasoningEffortChange = useCallback(
    async (reasoningEffort: string | null) => {
      if (reasoningEffort === chatInfo.reasoningEffort) return;
      const task = updateChatReasoningEffort(reasoningEffort).catch((err) => {
        console.error("Failed to update chat reasoning effort:", err);
      });
      pendingChatSettingsPromiseRef.current =
        pendingChatSettingsPromiseRef.current.then(() => task);
      await task;
    },
    [chatInfo.reasoningEffort, updateChatReasoningEffort],
  );

  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [sandboxCreateError, setSandboxCreateError] =
    useState<SandboxCreateErrorDetails | null>(null);
  const syncSettledAdmission = useCallback(() => {
    void requestStatusSync("force");
  }, [requestStatusSync]);
  const sandboxAdmission = useSandboxAdmission(
    session.id,
    session.status !== "archived",
    syncSettledAdmission,
    isChatInFlight,
  );
  const { recordQueuedStart } = sandboxAdmission;
  const [deleteMessageError, setDeleteMessageError] = useState<string | null>(
    null,
  );
  const [deletingMessageId, setDeletingMessageId] = useState<string | null>(
    null,
  );
  const [resendingMessageId, setResendingMessageId] = useState<string | null>(
    null,
  );
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);

  const hasMessageActionInFlight =
    deletingMessageId !== null ||
    resendingMessageId !== null ||
    editingMessageId !== null ||
    isChatInFlight;

  shouldSkipServerSnapshotOverwriteRef.current =
    hasActiveSendMessages() ||
    status === "submitted" ||
    deletingMessageId !== null ||
    resendingMessageId !== null ||
    editingMessageId !== null;

  const sendMessageWithPendingState = useCallback(
    async (message: Parameters<typeof sendMessage>[0]) => {
      const { clearChatStoppedByUser } = await import("@/lib/chat/stop-latch");
      clearChatStoppedByUser(chatInfo.id);
      setHasPendingResponse(true);
      setUserStopped(false);
      lastSendTimestampRef.current = Date.now();
      hasSeenAssistantRenderableContentRef.current = false;
      void setChatStreaming(chatInfo.id, true);
      scrollToBottom();
      requestAnimationFrame(() => {
        scrollToBottom();
      });

      try {
        await sendMessage(message);
      } catch (error) {
        setHasPendingResponse(false);
        void setChatStreaming(chatInfo.id, false);
        // Anchor user prompt in local messages so an error never drops it from the UI
        if (message) {
          const userText =
            typeof message === "string"
              ? message
              : "text" in message && typeof message.text === "string"
                ? message.text
                : "";
          if (userText) {
            setMessages((current) => {
              const hasRecentMatchingUserMsg = current.some(
                (m) =>
                  m.role === "user" &&
                  m.parts.some((p) => p.type === "text" && p.text === userText),
              );
              if (hasRecentMatchingUserMsg) return current;
              return [
                ...current,
                {
                  id: `user-err-${Date.now()}`,
                  role: "user",
                  parts: [{ type: "text", text: userText }],
                },
              ];
            });
          }
        }
        throw error;
      }
    },
    [chatInfo.id, scrollToBottom, sendMessage, setChatStreaming, setMessages],
  );

  const [reviewFixSelection, setReviewFixSelection] =
    useState<ReviewFixSelection | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const fixRunId = params.get("fixPrReviewRunId")?.trim();
    if (!fixRunId) return;
    params.set("reviewChatId", chatInfo.id);
    const selection = parseReviewFixQuery(params, fixRunId);
    // A link opens a read-only confirmation, never a coding turn.
    setReviewFixSelection(selection);
    if (!selection)
      toast.error(
        "Invalid review fix link. Open a review and select a finding.",
      );
    params.delete("fixPrReviewRunId");
    params.delete("findingIndex");
    params.delete("reviewChatId");
    const search = params.toString();
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`,
    );
  }, [chatInfo.id]);

  const consumedPendingPromptChatIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (consumedPendingPromptChatIdRef.current === chatInfo.id) {
      return;
    }

    const pending = consumePendingInitialPrompt(chatInfo.id);
    if (!pending) return;

    consumedPendingPromptChatIdRef.current = chatInfo.id;
    void submitBuiltMessage({
      payload: pending.payload,
      displayText: pending.displayText,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per chatId on mount to flush deferred initial prompt
  }, [chatInfo.id]);

  // --- Prompt queue -----------------------------------------------------
  // Lets the user keep typing and hitting send/Enter while a turn is still
  // running instead of the message just being dropped. Each queued prompt
  // is built eagerly (payload + a display copy) so the composer can be
  // cleared immediately, and drains one-at-a-time once the current turn
  // settles back to "ready" (see the dequeue effect below).
  interface QueuedComposerMessage {
    id: string;
    displayText: string;
    payload: ComposerMessagePayload;
    modelId?: string | null;
    reasoningEffort?: string | null;
  }
  const [queuedMessages, setQueuedMessages] = useState<QueuedComposerMessage[]>(
    [],
  );

  const [queuedBlockReason, setQueuedBlockReason] = useState<string | null>(
    null,
  );

  // Server-backed queue: hydrate from the row instead of wiping.
  //
  // This effect used to call setQueuedMessages([]) on every chat change,
  // so switching away, reloading, or opening another device discarded
  // anything typed during a long turn. Local state is now only a render
  // cache of GET /api/chat/:id/queue.
  useEffect(() => {
    let cancelled = false;
    setQueuedMessages([]);
    setQueuedBlockReason(null);
    fetch(`/api/chat/${chatInfo.id}/queue`)
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            blockedReason?: string;
            queued?: Array<{
              id: string;
              text: string;
              payload: ComposerMessagePayload;
              modelId?: string | null;
              reasoningEffort?: string | null;
            }>;
          } | null,
        ) => {
          if (cancelled || !data || !Array.isArray(data.queued)) return;
          setQueuedBlockReason(data.blockedReason ?? null);
          setQueuedMessages(
            data.queued.map((item) => ({
              id: item.id,
              displayText: item.text,
              payload: item.payload,
              modelId: item.modelId,
              reasoningEffort: item.reasoningEffort,
            })),
          );
        },
      )
      .catch(() => {
        // A failed hydration must not break the composer -- the user just
        // sees an empty queue, exactly as before this existed.
      });
    return () => {
      cancelled = true;
    };
  }, [chatInfo.id]);

  async function submitBuiltMessage(
    built: BuiltComposerMessage,
  ): Promise<boolean> {
    if (composerGate) {
      if (!freeTierGate && creditGate?.blocked && creditGate.kind) {
        openAfterBlockedAttempt("PLAN_BALANCE_EXHAUSTED", creditGate.reason);
      }
      return false;
    }
    const { payload: messagePayload, displayText: messageText } = built;

    if (tryHandleUntilCommand(messageText)) {
      return true;
    }

    const compactParsed = parseCompactCommand(messageText);
    if (compactParsed) {
      return handleCompactConversation(compactParsed.focus);
    }

    const raceParsed = parseRaceCommand(messageText);
    if (raceParsed) {
      if (raceParsed.kind === "empty") {
        toast.info("Add a task after /race, like /race fix the login bug");
        return true;
      }
      try {
        const [resA, resB] = await Promise.all([
          fetch(`/api/sessions/${session.id}/chats`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          }),
          fetch(`/api/sessions/${session.id}/chats`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          }),
        ]);
        if (!resA.ok || !resB.ok) {
          toast.error("Could not create race chats");
          return false;
        }
        const [dataA, dataB] = (await Promise.all([
          resA.json(),
          resB.json(),
        ])) as [{ chat: { id: string } }, { chat: { id: string } }];
        const [leftModelId, rightModelId] = pickRaceModels(
          chatInfo.modelId ?? "",
          modelOptions,
        );
        setRaceConfig({
          task: raceParsed.task,
          leftChatId: dataA.chat.id,
          rightChatId: dataB.chat.id,
          leftModelId,
          rightModelId,
        });
        return true;
      } catch {
        toast.error("Could not start race");
        return false;
      }
    }

    const isFirstChatInSession = initialIsOnlyChatInSession;
    const isDefaultTitle =
      !chatInfo.title?.trim() ||
      /^new chat(?:\s+\d+)?$/i.test(chatInfo.title.trim());
    const isFirstMessageInChat =
      (!hadInitialMessages && messages.length === 0) || isDefaultTitle;
    const trimmedText = messageText.trim();
    const shouldGenerateTitle =
      isFirstMessageInChat &&
      trimmedText.length > 0 &&
      !hasRequestedSessionTitleGenerationRef.current;
    if (isFirstMessageInChat && trimmedText.length > 0) {
      const nextTitle =
        trimmedText.length > 80
          ? `${trimmedText.slice(0, 80)}...`
          : trimmedText;
      pendingOptimisticTitleChatIdRef.current = chatInfo.id;
      void setChatTitle(chatInfo.id, nextTitle);

      if (shouldGenerateTitle) {
        hasRequestedSessionTitleGenerationRef.current = true;
        const generatedTitlePromise = fetch("/api/generate-title", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: trimmedText }),
        })
          .then(async (res) => {
            if (!res.ok) {
              return null;
            }
            const data = (await res.json().catch(() => null)) as {
              title?: unknown;
            } | null;
            if (typeof data?.title !== "string") {
              return null;
            }
            const title = data.title.trim();
            return title.length > 0 ? title : null;
          })
          .catch(() => null);

        void generatedTitlePromise
          .then((generatedTitle) => {
            const finalTitle =
              generatedTitle ||
              (nextTitle.length > 50
                ? `${nextTitle.slice(0, 50)}...`
                : nextTitle);
            void setChatTitle(chatInfo.id, finalTitle);
            if (isFirstChatInSession) {
              return updateSessionTitle(finalTitle);
            }
            return undefined;
          })
          .catch(() => {
            const fallbackTitle =
              nextTitle.length > 50
                ? `${nextTitle.slice(0, 50)}...`
                : nextTitle;
            void setChatTitle(chatInfo.id, fallbackTitle);
            if (isFirstChatInSession) {
              void updateSessionTitle(fallbackTitle).catch(() => {});
            }
          });
      }
    }

    try {
      // Flush any in-flight optimistic model/reasoning PATCH before POST /api/chat
      // reads chat.modelId / chat.reasoningEffort from the DB.
      await pendingChatSettingsPromiseRef.current;
      const userMessage = buildUserMessageFromComposerPayload(
        messagePayload,
        built.clientMessageId,
      );
      currentUpgradeAttemptRef.current = {
        chatId: chatInfo.id,
        userMessageId: userMessage.id,
        existingAssistantIds: new Set(
          messages
            .filter((message) => message.role === "assistant")
            .map((message) => message.id),
        ),
      };
      const accepted = await sendUntilAcknowledged(
        userMessage.id,
        () => sendMessageWithPendingState(userMessage),
        async () => {
          const res = await fetch(
            `/api/sessions/${session.id}/chats/${chatInfo.id}`,
            { cache: "no-store" },
          );
          if (!res.ok) return false;
          const snapshot = (await res.json()) as ChatRefreshResponse;
          return (
            snapshot.messages?.some(
              (m) => m.id === userMessage.id && m.role === "user",
            ) ?? false
          );
        },
      );
      if (!accepted)
        toast.error(
          "Message was not acknowledged. Your draft is still here; retry when connected.",
        );
      return accepted;
    } catch (err) {
      if (pendingOptimisticTitleChatIdRef.current) {
        void clearChatTitle(pendingOptimisticTitleChatIdRef.current);
        pendingOptimisticTitleChatIdRef.current = null;
      }
      console.error("Failed to send message:", err);
      toast.error("Failed to send message. Your draft is still here.");
      return false;
    }
  }

  function applyServerQueue(
    queued: Array<{
      id: string;
      text: string;
      payload: ComposerMessagePayload;
      modelId?: string | null;
      reasoningEffort?: string | null;
    }>,
  ) {
    setQueuedMessages(
      queued.map((item) => ({
        id: item.id,
        displayText: item.text,
        payload: item.payload,
        modelId: item.modelId,
        reasoningEffort: item.reasoningEffort,
      })),
    );
  }

  const queueMutationInFlightRef = useRef(false);
  async function enqueueComposerMessage(
    built: BuiltComposerMessage,
  ): Promise<boolean> {
    if (queueMutationInFlightRef.current) {
      toast.info("Wait for the current queue update.");
      return false;
    }
    queueMutationInFlightRef.current = true;
    try {
      const res = await fetch(`/api/chat/${chatInfo.id}/queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: built.clientMessageId ?? crypto.randomUUID(),
          text: built.displayText,
          payload: built.payload,
          modelId: chatInfo.modelId ?? null,
          reasoningEffort: chatInfo.reasoningEffort ?? null,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(data?.queued)) {
        toast.error(
          data?.error ?? "Couldn't queue message. Your draft is still here.",
        );
        return false;
      }
      applyServerQueue(data.queued);
      setQueuedBlockReason(data.blockedReason ?? null);
      if (data.started) retryChatStream({ auto: true, strategy: "reconnect" });
      return true;
    } catch {
      toast.error("Couldn't queue message. Your draft is still here.");
      return false;
    } finally {
      queueMutationInFlightRef.current = false;
    }
  }

  async function mutateQueue(
    operation:
      | import("@/lib/chat/queue-mutations").QueueMutation
      | { op: "delete"; id: string },
  ): Promise<boolean> {
    if (queueMutationInFlightRef.current) {
      toast.info("Wait for the current queue update.");
      return false;
    }
    queueMutationInFlightRef.current = true;
    try {
      const res = await fetch(
        `/api/chat/${chatInfo.id}/queue${operation.op === "delete" ? `?id=${encodeURIComponent(operation.id)}` : ""}`,
        operation.op === "delete"
          ? { method: "DELETE" }
          : {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(operation),
            },
      );
      const data = await res.json().catch(() => null);
      if (Array.isArray(data?.queued)) applyServerQueue(data.queued);
      if (!res.ok) {
        toast.error(data?.error ?? "Queue update failed. Try again.");
        return false;
      }
      if (operation.op === "steer") {
        void refreshInbox();
        toast.success("Sent to the agent inbox");
      }
      return true;
    } catch {
      toast.error("Queue update failed. Refresh before trying again.");
      return false;
    } finally {
      queueMutationInFlightRef.current = false;
    }
  }

  function removeQueuedMessage(id: string) {
    void mutateQueue({ op: "delete", id });
  }

  function updateQueuedMessageText(id: string, text: string) {
    const current = queuedMessages.find((item) => item.id === id);
    if (!current) return;
    void mutateQueue({
      op: "edit",
      id,
      expectedText: current.displayText,
      text,
    });
  }

  function reorderQueuedMessages(nextOrder: QueuedComposerMessage[]) {
    void mutateQueue({
      op: "reorder",
      expectedIds: queuedMessages.map((item) => item.id),
      orderedIds: nextOrder.map((item) => item.id),
    });
  }

  const wasChatInFlightForQueueSyncRef = useRef(isChatInFlight);
  const queuedCountRef = useRef(queuedMessages.length);
  queuedCountRef.current = queuedMessages.length;
  const queuedHeadIdRef = useRef<string | null>(queuedMessages[0]?.id ?? null);
  queuedHeadIdRef.current = queuedMessages[0]?.id ?? null;

  // Read-only sync with the server-backed queue when a turn finishes: the
  // workflow engine drains and chains the next queued prompt durably on the
  // server, so this client only refreshes the displayed queue list and attaches
  // to the chained workflow stream when a queued item was consumed or a chained
  // run is already active on the server.
  useEffect(() => {
    const transitionedToIdle =
      wasChatInFlightForQueueSyncRef.current && !isChatInFlight;
    wasChatInFlightForQueueSyncRef.current = isChatInFlight;

    if (isChatInFlight) {
      return;
    }

    const prevQueuedCount = queuedCountRef.current;
    const prevHeadId = queuedHeadIdRef.current;
    if (!transitionedToIdle && prevQueuedCount === 0) {
      return;
    }

    let cancelled = false;
    void fetch(`/api/chat/${chatInfo.id}/queue`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            blockedReason?: string;
            queued?: Array<{
              id: string;
              text: string;
              payload: ComposerMessagePayload;
              modelId?: string | null;
              reasoningEffort?: string | null;
            }>;
            hasActiveStream?: boolean;
          } | null,
        ) => {
          if (cancelled || !data || !Array.isArray(data.queued)) return;
          setQueuedBlockReason(data.blockedReason ?? null);
          setQueuedMessages(
            data.queued.map((item) => ({
              id: item.id,
              displayText: item.text,
              payload: item.payload,
              modelId: item.modelId,
              reasoningEffort: item.reasoningEffort,
            })),
          );
          const headConsumed =
            prevHeadId !== null && data.queued[0]?.id !== prevHeadId;
          if (
            transitionedToIdle &&
            !userStopped &&
            (data.queued.length < prevQueuedCount ||
              headConsumed ||
              data.hasActiveStream === true)
          ) {
            retryChatStream({ auto: true, strategy: "reconnect" });
          }
        },
      )
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [
    chatInfo.id,
    isChatInFlight,
    messages.length,
    retryChatStream,
    userStopped,
  ]);

  const handleFixChecks = useCallback(
    async (failedRuns: CheckRun[]) => {
      const names = failedRuns.map((run) => run.name).join(", ");
      const fallbackPrompt = `# Fix Failing Checks\n\nThe following checks are failing: ${names}. Please investigate and push a fix.`;
      let messagePayload: Parameters<typeof sendMessageWithPendingState>[0] = {
        text: fallbackPrompt,
      };

      try {
        const res = await fetch(`/api/sessions/${session.id}/checks/fix`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ checkRuns: failedRuns }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            prompt?: string;
            snippets?: Array<{ filename: string; content: string }>;
            message?: string;
          };
          const prompt = data.prompt?.trim() || data.message?.trim();
          const snippets = Array.isArray(data.snippets) ? data.snippets : [];

          if (prompt && snippets.length > 0) {
            messagePayload = {
              parts: [
                {
                  type: "text" as const,
                  text: prompt,
                },
                ...snippets.map((snippet, index) => ({
                  type: "data-snippet" as const,
                  id: `fix-check-${index}`,
                  data: snippet,
                })),
              ],
            };
          } else if (prompt) {
            messagePayload = { text: prompt };
          }
        }
      } catch {
        // Fall through to fallback
      }

      await sendMessageWithPendingState(messagePayload);
    },
    [sendMessageWithPendingState, session.id],
  );

  const handleFixConflicts = useCallback(
    async (baseBranchRef: string, closeMergeDialog = false) => {
      if (closeMergeDialog) {
        setMergeDialogOpen(false);
      }

      await sendMessageWithPendingState({
        text: `# Resolve Merge Conflicts\n\nThere is a merge conflict with ${baseBranchRef}. Fetch and then fix the conflicts. Do not rebase.`,
      });
    },
    [sendMessageWithPendingState],
  );

  const handleDeleteUserMessage = useCallback(
    async (messageId: string) => {
      if (hasMessageActionInFlight) {
        return;
      }

      const targetMessageIndex = messages.findIndex(
        (message) => message.id === messageId,
      );
      if (
        targetMessageIndex < 0 ||
        messages[targetMessageIndex]?.role !== "user"
      ) {
        return;
      }

      setDeleteMessageError(null);
      setDeletingMessageId(messageId);

      try {
        const response = await fetch(
          `/api/sessions/${session.id}/chats/${chatInfo.id}/messages/${messageId}`,
          { method: "DELETE" },
        );
        const payload = (await response.json().catch(() => ({}))) as {
          error?: string;
          success?: boolean;
        };

        if (!response.ok || !payload.success) {
          throw new Error(payload.error ?? "Failed to delete message");
        }

        setMessages(messages.slice(0, targetMessageIndex));
        await refreshChats();
      } catch (err) {
        console.error("Failed to delete message:", err);
        setDeleteMessageError(
          err instanceof Error ? err.message : "Failed to delete message",
        );
      } finally {
        setDeletingMessageId(null);
      }
    },
    [
      hasMessageActionInFlight,
      messages,
      session.id,
      chatInfo.id,
      setMessages,
      refreshChats,
    ],
  );

  const handleResendUserMessage = useCallback(
    async (messageId: string) => {
      if (hasMessageActionInFlight) {
        return;
      }

      const targetMessageIndex = messages.findIndex(
        (message) => message.id === messageId,
      );
      const targetMessage = messages[targetMessageIndex];
      if (!targetMessage || targetMessage.role !== "user") {
        return;
      }

      const resendTextParts = targetMessage.parts
        .filter(
          (part): part is Extract<WebAgentUIMessagePart, { type: "text" }> =>
            part.type === "text",
        )
        .map((part) => ({
          type: "text" as const,
          text: part.text,
        }));
      const resendText = resendTextParts.map((part) => part.text).join("");
      const resendFiles = targetMessage.parts
        .filter((part): part is FileUIPart => part.type === "file")
        .map((part) => ({
          type: "file" as const,
          mediaType: part.mediaType,
          url: part.url,
          ...(part.filename ? { filename: part.filename } : {}),
        }));
      const resendSnippets = targetMessage.parts
        .filter(
          (part): part is WebAgentSnippetDataPart =>
            part.type === "data-snippet",
        )
        .map((part) => ({
          type: "data-snippet" as const,
          id: part.id,
          data: {
            content: part.data.content,
            filename: part.data.filename,
          },
        }));

      if (
        !resendText.trim() &&
        resendFiles.length === 0 &&
        resendSnippets.length === 0
      ) {
        return;
      }

      setDeleteMessageError(null);
      setResendingMessageId(messageId);

      try {
        const response = await fetch(
          `/api/sessions/${session.id}/chats/${chatInfo.id}/messages/${messageId}`,
          { method: "DELETE" },
        );
        const payload = (await response.json().catch(() => ({}))) as {
          error?: string;
          success?: boolean;
        };

        if (!response.ok || !payload.success) {
          throw new Error(payload.error ?? "Failed to resend message");
        }

        setMessages(messages.slice(0, targetMessageIndex));
        await sendMessageWithPendingState(
          resendSnippets.length > 0
            ? {
                parts: [...resendTextParts, ...resendFiles, ...resendSnippets],
              }
            : {
                text: resendText,
                files: resendFiles.length > 0 ? resendFiles : undefined,
              },
        );

        await refreshChats();
      } catch (err) {
        console.error("Failed to resend message:", err);
        setDeleteMessageError(
          err instanceof Error ? err.message : "Failed to resend message",
        );
      } finally {
        setResendingMessageId(null);
      }
    },
    [
      hasMessageActionInFlight,
      messages,
      session.id,
      chatInfo.id,
      setMessages,
      sendMessageWithPendingState,
      refreshChats,
    ],
  );

  const handleEditUserMessage = useCallback(
    async (messageId: string) => {
      if (hasMessageActionInFlight) {
        return;
      }
      const targetMessageIndex = messages.findIndex(
        (message) => message.id === messageId,
      );
      const targetMessage = messages[targetMessageIndex];
      if (!targetMessage || targetMessage.role !== "user") {
        return;
      }
      const editText = targetMessage.parts
        .filter(
          (part): part is Extract<WebAgentUIMessagePart, { type: "text" }> =>
            part.type === "text",
        )
        .map((part) => part.text)
        .join("");
      const editFiles = targetMessage.parts
        .filter((part): part is FileUIPart => part.type === "file")
        .map((part) => ({
          type: "file" as const,
          mediaType: part.mediaType,
          url: part.url,
          ...(part.filename ? { filename: part.filename } : {}),
        }));
      const editSnippets = targetMessage.parts
        .filter(
          (part): part is WebAgentSnippetDataPart =>
            part.type === "data-snippet",
        )
        .map((part) => ({
          content: part.data.content,
          filename: part.data.filename,
        }));

      setDeleteMessageError(null);
      setEditingMessageId(messageId);
      try {
        const response = await fetch(
          `/api/sessions/${session.id}/chats/${chatInfo.id}/messages/${messageId}`,
          { method: "DELETE" },
        );
        const payload = (await response.json().catch(() => ({}))) as {
          error?: string;
          success?: boolean;
        };
        if (!response.ok || !payload.success) {
          throw new Error(payload.error ?? "Failed to rewind message for edit");
        }
        setMessages(messages.slice(0, targetMessageIndex));
        composerRef.current?.restoreDraft({
          text: editText,
          ...(editSnippets.length > 0 ? { snippets: editSnippets } : {}),
          ...(editFiles.length > 0 ? { files: editFiles } : {}),
        });
        await refreshChats();
      } catch (err) {
        console.error("Failed to edit user message:", err);
        setDeleteMessageError(
          err instanceof Error
            ? err.message
            : "Failed to rewind message for edit",
        );
      } finally {
        setEditingMessageId(null);
      }
    },
    [
      hasMessageActionInFlight,
      messages,
      session.id,
      chatInfo.id,
      setMessages,
      refreshChats,
    ],
  );

  const waitForSandboxReady = useCallback(
    async (maxAttempts = 8): Promise<boolean> => {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const result = await attemptReconnection();
        if (result === "connected") {
          return true;
        }

        // Keep lifecycle timing fresh during restore retries, but do not treat
        // DB-only "active" as fully ready until reconnect confirms connectivity.
        await syncSandboxStatus();
        if (attempt < maxAttempts) {
          await sleep(attempt * 350);
        }
      }
      return false;
    },
    [attemptReconnection, syncSandboxStatus],
  );

  const checkSandboxReadiness =
    useCallback(async (): Promise<SandboxReadinessResult> => {
      const result = await attemptReconnection();
      if (result === "connected" || result === "no_sandbox") {
        return result;
      }

      await syncSandboxStatus();
      return "failed";
    }, [attemptReconnection, syncSandboxStatus]);

  const refreshWorkspaceAfterRestore = useCallback(async () => {
    await requestStatusSync("force").catch(() => undefined);
    await Promise.all([
      refreshGitStatus().catch(() => undefined),
      refreshDiff().catch(() => undefined),
      refreshFiles().catch(() => undefined),
      checkBranchAndPr().catch(() => undefined),
    ]);
  }, [
    requestStatusSync,
    refreshGitStatus,
    refreshDiff,
    refreshFiles,
    checkBranchAndPr,
  ]);

  const _handleRestoreSnapshot = useCallback(async () => {
    setIsRestoringSnapshot(true);
    setRestoreError(null);

    try {
      // Resume through the compatibility endpoint. This resumes the named
      // persistent sandbox when available, or lazily migrates a legacy snapshot.
      const response = await fetch("/api/sandbox/snapshot", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
        }),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        success?: boolean;
        alreadyRunning?: boolean;
      };

      if (!response.ok) {
        const errorMsg = payload.error ?? "Unknown error";

        // If a sandbox is already running (for example after a lifecycle
        // restore), reconnect instead of surfacing a blocking error.
        if (errorMsg.includes("sandbox is still running")) {
          shouldRefreshRestoredWorkspaceRef.current = true;
          const reconnected = await waitForSandboxReady();
          if (!reconnected) {
            setRestoreError(
              "Sandbox is already running. Refresh in a few seconds if it does not reconnect automatically.",
            );
          }
          return;
        }

        shouldRefreshRestoredWorkspaceRef.current = false;
        setRestoreError(`Sandbox resume failed: ${errorMsg}`);
        return;
      }

      if (payload.alreadyRunning) {
        shouldRefreshRestoredWorkspaceRef.current = true;
        const reconnected = await waitForSandboxReady();
        if (!reconnected) {
          setRestoreError(
            "Sandbox is already running. Refresh in a few seconds if it does not reconnect automatically.",
          );
        }
        return;
      }

      // Keep preferred sandbox mode aligned with the preserved session state.
      setSandboxTypeFromUnknown(session.sandboxState?.type);
      shouldRefreshRestoredWorkspaceRef.current = true;

      // Refresh local timeout/connection data from server state.
      const reconnected = await waitForSandboxReady();
      if (!reconnected) {
        setRestoreError(
          "Sandbox resumed, but reconnect did not complete yet. Try Resume sandbox again.",
        );
      }
    } catch (err) {
      shouldRefreshRestoredWorkspaceRef.current = false;
      const errorMsg = err instanceof Error ? err.message : String(err);
      setRestoreError(`Failed to resume sandbox: ${errorMsg}`);
    } finally {
      setIsRestoringSnapshot(false);
    }
  }, [
    session.id,
    session.sandboxState,
    setSandboxTypeFromUnknown,
    waitForSandboxReady,
  ]);

  const _handleCreateNewSandbox = useCallback(
    async (queueId?: string) => {
      setIsCreatingSandbox(true);
      setSandboxCreateError(null);

      try {
        const branchExistsOnOrigin = session.prNumber != null;
        const shouldCreateNewBranch =
          session.isNewBranch && !branchExistsOnOrigin;
        const newSandbox = await createSandbox(
          session.cloneUrl ?? undefined,
          session.branch ?? undefined,
          shouldCreateNewBranch,
          session.id,
          preferredSandboxType,
          queueId,
        );
        if (newSandbox.kind === "queued") {
          recordQueuedStart(newSandbox.queued);
          return false;
        }
        setSandboxInfo(newSandbox.sandbox);
        setSandboxTypeFromUnknown(newSandbox.sandbox.type);
        setSandboxCreateError(null);
        void requestStatusSync("force");
        return true;
      } catch (err) {
        const details = getSandboxCreateErrorDetails(err);
        setSandboxCreateError(details);
        if (
          details.code === "SANDBOX_CAP_REACHED" ||
          details.code === "PLAN_BALANCE_EXHAUSTED"
        ) {
          openAfterBlockedAttempt(details.code, details.message);
        }
        console.error("Failed to create sandbox:", err);
        return false;
      } finally {
        setIsCreatingSandbox(false);
      }
    },
    [
      session.prNumber,
      session.isNewBranch,
      session.cloneUrl,
      session.branch,
      session.id,
      preferredSandboxType,
      setSandboxInfo,
      setSandboxTypeFromUnknown,
      requestStatusSync,
      openAfterBlockedAttempt,
      recordQueuedStart,
    ],
  );

  useEffect(() => {
    scrollIfAtBottom();
  }, [messages, scrollIfAtBottom]);

  const prevInFlightForFocusRef = useRef(isChatInFlight);
  useEffect(() => {
    const wasInFlight = prevInFlightForFocusRef.current;
    prevInFlightForFocusRef.current = isChatInFlight;
    if (wasInFlight && !isChatInFlight) {
      const isCoarsePointer =
        typeof window !== "undefined" &&
        window.matchMedia?.("(pointer: coarse)").matches;
      if (!isCoarsePointer) {
        composerRef.current?.focus();
      }
    }
  }, [isChatInFlight]);

  // After a chat turn completes, immediately sync state from the server.
  // Auto-commit itself runs server-side so it still happens when this page is
  // not open; the client just reconciles git, diff, and PR state.
  // Initialize to null (not `status`) so the first render always reconciles.
  // When navigating back to a chat whose stream finished in the background,
  // status is already "ready" but the optimistic streaming overlay may still
  // be set. Starting from null makes `becameReady` true on mount, which clears
  // the stale overlay immediately.
  const prevStatusRef = useRef<string | null>(null);
  useEffect(() => {
    const prevStatus = prevStatusRef.current;
    const wasStreaming = prevStatus === "streaming";
    const wasSubmitted = prevStatus === "submitted";
    const becameReady = status === "ready" && prevStatus !== "ready";
    const becameError = status === "error" && prevStatus !== "error";
    const shouldClearStreaming = status === "error" || becameReady;
    prevStatusRef.current = status;

    // Skip clearing the streaming overlay during unmount. Route teardown aborts
    // local transport connections, which can still trigger a transient status
    // transition before React finishes unmounting. Clearing here would remove
    // the optimistic streaming badge even though the server-side stream may
    // still be running. SWR polling + overlay reconciliation clear it once the
    // server confirms the stream has actually ended.
    if (shouldClearStreaming && isMountedRef.current) {
      void setChatStreaming(chatInfo.id, false);
    }
    if (becameError && pendingOptimisticTitleChatIdRef.current) {
      void clearChatTitle(pendingOptimisticTitleChatIdRef.current);
      pendingOptimisticTitleChatIdRef.current = null;
    }
    if (becameReady) {
      pendingOptimisticTitleChatIdRef.current = null;
    }

    let followUpTimeout: ReturnType<typeof setTimeout> | null = null;
    if (
      (wasStreaming || wasSubmitted) &&
      status === "ready" &&
      isMountedRef.current
    ) {
      if (!userStopped) {
        markAutoCommitStarted();
      }

      const refreshCompletedTurnState = async () => {
        await refreshCurrentChatSnapshot().catch(() => undefined);
        await requestStatusSync("force").catch(() => undefined);
        await refreshGitStatus().catch(() => undefined);
        await refreshDiff().catch(() => undefined);
        await refreshFiles().catch(() => undefined);
        await checkBranchAndPr().catch(() => undefined);
      };

      void refreshCompletedTurnState();
      void requestMarkChatRead("force");
      void refreshChats();

      if (session.cloneUrl && session.repoOwner && session.repoName) {
        followUpTimeout = setTimeout(() => {
          void refreshCompletedTurnState();
        }, 3000);
      }
    }

    return () => {
      if (followUpTimeout !== null) {
        clearTimeout(followUpTimeout);
      }
    };
  }, [
    status,
    chatInfo.id,
    setChatStreaming,
    clearChatTitle,
    refreshCurrentChatSnapshot,
    requestStatusSync,
    refreshGitStatus,
    refreshDiff,
    refreshFiles,
    checkBranchAndPr,
    requestMarkChatRead,
    refreshChats,
    session.cloneUrl,
    session.repoOwner,
    session.repoName,
    markAutoCommitStarted,
    userStopped,
  ]);

  const shouldRefreshRestoredWorkspaceRef = useRef(false);

  const isArchived = session.status === "archived";
  const isArchivedReview =
    isArchived && (session.kind === "pr_review" || session.readOnlyGithub);
  const reviewHistoryHref =
    session.repoOwner && session.repoName
      ? `/github/${encodeURIComponent(session.repoOwner)}/${encodeURIComponent(session.repoName)}?tab=reviews`
      : "/chats";

  // After a snapshot restore, wait for the live workspace hooks to be active
  // again before forcing refreshes. Calling the pre-restore callbacks inside
  // the async restore handler can be a no-op because they were created while
  // the sandbox was still offline.
  useEffect(() => {
    if (!shouldRefreshRestoredWorkspaceRef.current) {
      return;
    }
    if (!sandboxInfo || reconnectionStatus !== "connected") {
      return;
    }

    shouldRefreshRestoredWorkspaceRef.current = false;
    void refreshWorkspaceAfterRestore();
  }, [sandboxInfo, reconnectionStatus, refreshWorkspaceAfterRestore]);

  // Attempt a single reconnect probe on entry to pick up authoritative server state
  // (connected sandbox, no sandbox, and snapshot availability).
  // Skip for archived sessions -- they should never spin up a sandbox.
  useEffect(() => {
    if (isArchived) return;
    if (
      !sandboxInfo &&
      !isCreatingSandbox &&
      !isRestoringSnapshot &&
      reconnectionStatus === "idle"
    ) {
      void attemptReconnection();
    }
  }, [
    isArchived,
    sandboxInfo,
    isCreatingSandbox,
    isRestoringSnapshot,
    reconnectionStatus,
    attemptReconnection,
  ]);

  // Server-authoritative lifecycle state: lightweight status poll every 15s.
  useEffect(() => {
    if (isCreatingSandbox || isRestoringSnapshot) return;

    const poll = () => {
      if (reconnectionStatus === "checking") return;
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      ) {
        return;
      }
      void requestStatusSync("normal");
    };

    poll();
    const interval = setInterval(poll, 15_000);
    return () => clearInterval(interval);
  }, [
    isCreatingSandbox,
    isRestoringSnapshot,
    reconnectionStatus,
    requestStatusSync,
  ]);

  // Track tool completions to trigger diff refresh
  const prevToolStatesRef = useRef<Map<string, string>>(new Map());
  const hasInitializedToolStatesRef = useRef(false);

  // Extract current tool states from messages
  const currentToolStates = useMemo(() => {
    const states = new Map<string, string>();
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const part of message.parts) {
        if (isToolUIPart(part)) {
          states.set(part.toolCallId, part.state);
        }
      }
    }
    return states;
  }, [messages]);

  useEffect(() => {
    if (!hasInitializedToolStatesRef.current) {
      prevToolStatesRef.current = currentToolStates;
      hasInitializedToolStatesRef.current = true;
      return;
    }

    let hasFileChange = false;
    const fileModifyingTools = ["tool-write", "tool-edit"];

    for (const message of messages) {
      if (message.role !== "assistant") continue;

      for (const part of message.parts) {
        if (!isToolUIPart(part)) continue;

        const toolId = part.toolCallId;
        const toolState = part.state;
        const prevState = prevToolStatesRef.current.get(toolId);
        const isFileModifyingTool = fileModifyingTools.includes(part.type);
        const justCompleted =
          toolState === "output-available" && prevState !== "output-available";

        if (isFileModifyingTool && justCompleted) {
          hasFileChange = true;
        }
      }
    }

    prevToolStatesRef.current = currentToolStates;

    if (hasFileChange) {
      // Refresh diff and files when files change.
      // Fire-and-forget with error handling - SWR updates error state internally,
      // but we catch here to prevent unhandled rejection warnings.
      refreshDiff().catch(() => {});
      refreshGitStatus().catch(() => {});
      refreshFiles().catch(() => {});
    }
  }, [
    currentToolStates,
    messages,
    refreshDiff,
    refreshGitStatus,
    refreshFiles,
  ]);

  // Note: SWR handles automatic fetching when sandbox becomes available
  // and caching/deduplication of requests

  // Detect pending AskUserQuestion tool calls
  const { hasPendingQuestion, pendingQuestionPart, questionToolCallId } =
    useMemo(() => {
      const lastMessage = renderMessages[renderMessages.length - 1];
      if (lastMessage?.role === "assistant") {
        for (const p of lastMessage.parts) {
          if (
            isToolUIPart(p) &&
            p.type === "tool-ask_user_question" &&
            p.state === "input-available"
          ) {
            return {
              hasPendingQuestion: true,
              pendingQuestionPart: p as {
                type: "tool-ask_user_question";
                toolCallId: string;
                input: AskUserQuestionInput;
              },
              questionToolCallId: p.toolCallId,
            };
          }
        }
      }
      return {
        hasPendingQuestion: false,
        pendingQuestionPart: null,
        questionToolCallId: null,
      };
    }, [renderMessages]);

  // Handle question submission
  const handleQuestionSubmit = useCallback(
    (answers: Record<string, string | string[]>) => {
      if (questionToolCallId) {
        addToolOutput({
          tool: "ask_user_question",
          toolCallId: questionToolCallId,
          output: { answers },
        });
      }
    },
    [questionToolCallId, addToolOutput],
  );

  // Handle question cancellation
  const handleQuestionCancel = useCallback(() => {
    if (questionToolCallId) {
      addToolOutput({
        tool: "ask_user_question",
        toolCallId: questionToolCallId,
        output: { declined: true },
      });
    }
  }, [questionToolCallId, addToolOutput]);

  // Detect pending RequestCredentials tool calls (same lifecycle as ask_user_question)
  const {
    hasPendingCredentials,
    pendingCredentialsPart,
    credentialsToolCallId,
  } = useMemo(() => {
    const lastMessage = renderMessages[renderMessages.length - 1];
    if (lastMessage?.role === "assistant") {
      for (const p of lastMessage.parts) {
        if (
          isToolUIPart(p) &&
          p.type === "tool-request_credentials" &&
          p.state === "input-available"
        ) {
          return {
            hasPendingCredentials: true,
            pendingCredentialsPart: p as {
              type: "tool-request_credentials";
              toolCallId: string;
              input: unknown;
            },
            credentialsToolCallId: p.toolCallId,
          };
        }
      }
    }
    return {
      hasPendingCredentials: false,
      pendingCredentialsPart: null,
      credentialsToolCallId: null,
    };
  }, [renderMessages]);

  const handleCredentialsSubmit = useCallback(
    (keys: string[]) => {
      if (credentialsToolCallId) {
        addToolOutput({
          tool: "request_credentials",
          toolCallId: credentialsToolCallId,
          output: { saved: true, keys },
        });
      }
    },
    [credentialsToolCallId, addToolOutput],
  );

  const handleCredentialsCancel = useCallback(() => {
    if (credentialsToolCallId) {
      addToolOutput({
        tool: "request_credentials",
        toolCallId: credentialsToolCallId,
        output: { declined: true },
      });
    }
  }, [credentialsToolCallId, addToolOutput]);

  // Stable empty array so the hook doesn't reset on every render when there's no question
  const emptyQuestions = useMemo(
    () => [] as AskUserQuestionInput["questions"],
    [],
  );

  const pendingQuestions = useMemo(
    () =>
      hasPendingQuestion && pendingQuestionPart
        ? pendingQuestionPart.input.questions
        : emptyQuestions,
    [emptyQuestions, hasPendingQuestion, pendingQuestionPart],
  );

  const handleOpenFileTab = useCallback(
    (fp: string) => {
      openFileTab(fp);
    },
    [openFileTab],
  );

  const handleApproveTool = useCallback(
    (id: string) => addToolApprovalResponse({ id, approved: true }),
    [addToolApprovalResponse],
  );

  const handleDenyTool = useCallback(
    (id: string, reason?: string) =>
      addToolApprovalResponse({ id, approved: false, reason }),
    [addToolApprovalResponse],
  );

  const { setActiveHandlers } = useTriage();
  const liveTriagePrompts = useMemo(
    () =>
      extractTriagePromptsFromMessages(messages, {
        sessionId: session.id,
        chatId: chatInfo.id,
        sessionTitle: session.title,
      }),
    [messages, session.id, chatInfo.id, session.title],
  );

  useEffect(() => {
    setActiveHandlers({
      chatId: chatInfo.id,
      livePrompts: liveTriagePrompts,
      onApproveTool: handleApproveTool,
      onDenyTool: handleDenyTool,
      onSubmitQuestion: handleQuestionSubmit,
      onCancelQuestion: handleQuestionCancel,
    });
    return () => setActiveHandlers(null);
  }, [
    chatInfo.id,
    liveTriagePrompts,
    handleApproveTool,
    handleDenyTool,
    handleQuestionSubmit,
    handleQuestionCancel,
    setActiveHandlers,
  ]);

  const handleUpgradeRequired = useCallback(
    () => upgradeLimitModal.openModal(),
    [upgradeLimitModal],
  );

  const handleStopStream = useCallback(() => {
    const stopRequest = stopChatStream();
    setHasPendingResponse(false);
    setUserStopped(true);
    void setChatStreaming(chatInfo.id, false);
    void refreshChats().catch(() => undefined);
    void Promise.resolve(stopRequest)
      .catch(() => false)
      .then(() => {
        void refreshChats().catch(() => undefined);
        void refreshCurrentChatSnapshot().catch(() => undefined);
      });
  }, [
    chatInfo.id,
    refreshChats,
    refreshCurrentChatSnapshot,
    setChatStreaming,
    stopChatStream,
  ]);

  const isReconnectingSandbox =
    reconnectionStatus === "checking" &&
    !sandboxInfo &&
    !isCreatingSandbox &&
    !isRestoringSnapshot;
  const isHibernatingTransition =
    isReconnectingSandbox && hasSnapshot && !hasRuntimeSandboxState;
  const isArchiveSnapshotPending = isArchived && hasRuntimeSandboxState;
  const isServerHibernating = lifecycleTiming.state === "hibernating";
  const isServerRestoring = lifecycleTiming.state === "restoring";
  const isServerHibernated = lifecycleTiming.state === "hibernated";
  const isHibernatingUi = isHibernatingTransition || isServerHibernating;
  // Server is proactively moving this session to a fresh sandbox ahead
  // of the Hobby plan's hard session-duration cap (see
  // lib/sandbox/migration.ts). Surfaced in the header so the user sees
  // *something* during the multi-second gap instead of a silent pause.
  const isServerMigrating = lifecycleTiming.state === "migrating";

  // Sandbox is active only when BOTH the local connection info is valid AND
  // the server agrees the lifecycle is active (not hibernating/hibernated/failed).
  const serverSaysActive =
    lifecycleTiming.state === null ||
    lifecycleTiming.state === "active" ||
    lifecycleTiming.state === "provisioning";
  const isSandboxActive = isSandboxValid(sandboxInfo) && serverSaysActive;

  const _sandboxUiStatus = useMemo(() => {
    if (isArchived) {
      return { label: "Archived", className: "bg-muted text-muted-foreground" };
    }
    if (isCreatingSandbox) {
      return { label: "Creating", className: "bg-amber-500/15 text-amber-700" };
    }
    if (isRestoringSnapshot || isServerRestoring) {
      return {
        label: "Restoring",
        className: "bg-amber-500/15 text-amber-700",
      };
    }
    if (isHibernatingUi) {
      return {
        label: "Hibernating",
        className: "bg-amber-500/15 text-amber-700",
      };
    }
    if (isReconnectingSandbox) {
      return {
        label: "Reconnecting",
        className: "bg-amber-500/15 text-amber-700",
      };
    }
    // Server says hibernated — show Paused regardless of local sandboxInfo
    if (isServerHibernated && hasSnapshot) {
      return { label: "Paused", className: "bg-muted text-muted-foreground" };
    }
    if (isSandboxActive) {
      return {
        label: "Active",
        className: "bg-emerald-500/15 text-emerald-700",
      };
    }
    if (hasSnapshot) {
      return { label: "Paused", className: "bg-muted text-muted-foreground" };
    }
    if (reconnectionStatus === "failed") {
      return {
        label: "Connection issue",
        className: "bg-destructive/10 text-destructive",
      };
    }
    return { label: "No sandbox", className: "bg-muted text-muted-foreground" };
  }, [
    isArchived,
    isCreatingSandbox,
    isRestoringSnapshot,
    isServerRestoring,
    isHibernatingUi,
    isReconnectingSandbox,
    isServerHibernated,
    hasSnapshot,
    isSandboxActive,
    reconnectionStatus,
  ]);
  const canRunDevServer = !isArchived;
  const canUseCodeEditor = codeEditorDisabledReason === null;
  const ensureSandboxReadyForAction =
    useCallback(async (): Promise<boolean> => {
      if (isSandboxActive) {
        return true;
      }

      if (isArchived || sandboxAdmission.admission) {
        return false;
      }

      if (sandboxActionReadyPromiseRef.current) {
        return sandboxActionReadyPromiseRef.current;
      }

      const readyPromise = (async () => {
        if (isCreatingSandbox || isRestoringSnapshot) {
          return waitForSandboxReady(12);
        }

        if (isReconnectingSandbox) {
          const readiness = await checkSandboxReadiness();
          if (readiness === "connected") {
            return true;
          }
          if (readiness === "failed") {
            return false;
          }
        }

        if (hasSnapshot || hasRuntimeSandboxState || isHibernatingUi) {
          await _handleRestoreSnapshot();
        } else {
          if (!(await _handleCreateNewSandbox())) return false;
        }

        return waitForSandboxReady(12);
      })();

      sandboxActionReadyPromiseRef.current = readyPromise;
      try {
        return await readyPromise;
      } finally {
        sandboxActionReadyPromiseRef.current = null;
      }
    }, [
      _handleCreateNewSandbox,
      _handleRestoreSnapshot,
      checkSandboxReadiness,
      hasRuntimeSandboxState,
      hasSnapshot,
      isArchived,
      isCreatingSandbox,
      isHibernatingUi,
      isReconnectingSandbox,
      isRestoringSnapshot,
      isSandboxActive,
      waitForSandboxReady,
      sandboxAdmission.admission,
    ]);
  const devServer = useDevServer({
    sessionId: session.id,
    canRun: canRunDevServer,
    ensureSandboxReady: ensureSandboxReadyForAction,
  });
  const codeEditor = useCodeEditor({
    sessionId: session.id,
    canRun: canRunDevServer && canUseCodeEditor,
    ensureSandboxReady: ensureSandboxReadyForAction,
  });

  const hasRepo = Boolean(session.cloneUrl);
  const hasExistingPr = session.prNumber != null;
  const previewLookupBranch =
    gitStatus?.branch && gitStatus.branch !== "HEAD"
      ? gitStatus.branch
      : session.branch;
  const hasBranchPreviewLookup = Boolean(
    session.vercelProjectId && previewLookupBranch,
  );
  const existingPrUrl =
    hasExistingPr && session.repoOwner && session.repoName
      ? `https://github.com/${session.repoOwner}/${session.repoName}/pull/${session.prNumber}`
      : null;
  const prDeploymentQuery = new URLSearchParams(
    Object.entries({
      ...(hasExistingPr ? { prNumber: String(session.prNumber) } : {}),
      ...(previewLookupBranch ? { branch: previewLookupBranch } : {}),
    }),
  ).toString();
  const { data: prDeploymentData, mutate: refreshPrDeployment } =
    useSWR<PrDeploymentResponse>(
      hasExistingPr || hasBranchPreviewLookup
        ? `/api/sessions/${session.id}/pr-deployment${
            prDeploymentQuery ? `?${prDeploymentQuery}` : ""
          }`
        : null,
      async () =>
        getDeploymentUrl({
          sessionId: session.id,
          ...(hasExistingPr && session.prNumber
            ? { prNumber: session.prNumber }
            : {}),
          ...(previewLookupBranch ? { branch: previewLookupBranch } : {}),
        }),
      {
        revalidateOnFocus: true,
        revalidateOnReconnect: true,
        // Poll while we're still waiting for the first deployment, or while a
        // branch preview is rolling forward to a newer deployment after a push.
        refreshInterval: (latestData) =>
          getPrDeploymentRefreshInterval({
            shouldPoll: hasExistingPr || hasBranchPreviewLookup,
            deploymentUrl: latestData?.deploymentUrl,
            documentHasFocus:
              typeof document === "undefined" ? true : document.hasFocus(),
            waitForDeploymentUrlChangeFrom: branchPreviewUrlChangeBaseline,
          }),
        shouldRetryOnError: false,
      },
    );
  const prDeploymentUrl = prDeploymentData?.deploymentUrl ?? null;
  const buildingDeploymentUrl = prDeploymentData?.buildingDeploymentUrl ?? null;
  const failedDeploymentUrl = prDeploymentData?.failedDeploymentUrl ?? null;

  useEffect(() => {
    if (!hasExistingPr && !hasBranchPreviewLookup) {
      if (branchPreviewUrlChangeBaseline !== undefined) {
        setBranchPreviewUrlChangeBaseline(undefined);
      }
      return;
    }

    if (branchPreviewUrlChangeBaseline === undefined) {
      return;
    }

    if (prDeploymentUrl !== branchPreviewUrlChangeBaseline) {
      setBranchPreviewUrlChangeBaseline(undefined);
    }
  }, [
    hasExistingPr,
    hasBranchPreviewLookup,
    branchPreviewUrlChangeBaseline,
    prDeploymentUrl,
  ]);

  const isDeploymentStale = branchPreviewUrlChangeBaseline !== undefined;
  const isDeploymentFailed =
    !prDeploymentUrl &&
    !buildingDeploymentUrl &&
    !hasExistingPr &&
    Boolean(failedDeploymentUrl);

  // When auto-commit lands (transitions from committing to clean), mark the
  // current preview deployment as stale so the UI shows "Deploying…" until
  // the new Vercel build finishes.
  const prevIsAutoCommittingRef = useRef(isAutoCommitting);
  useEffect(() => {
    const wasAutoCommitting = prevIsAutoCommittingRef.current;
    prevIsAutoCommittingRef.current = isAutoCommitting;

    if (
      wasAutoCommitting &&
      !isAutoCommitting &&
      (hasExistingPr || hasBranchPreviewLookup)
    ) {
      setBranchPreviewUrlChangeBaseline(prDeploymentUrl);
      refreshPrDeployment().catch(() => undefined);
    }
  }, [
    isAutoCommitting,
    hasExistingPr,
    hasBranchPreviewLookup,
    prDeploymentUrl,
    refreshPrDeployment,
  ]);

  const hasUncommittedGitChanges = gitStatus?.hasUncommittedChanges ?? false;
  const hasUnpushedCommits = gitStatus?.hasUnpushedCommits ?? false;
  const showCommitAction =
    hasRepo &&
    (hasUncommittedGitChanges || (hasExistingPr && hasUnpushedCommits));

  // Sync the "action needed" indicator for the right sidebar toggle button
  useEffect(() => {
    setHasActionNeeded(showCommitAction);
  }, [showCommitAction, setHasActionNeeded]);

  // Sync active model icon + markdown exporter for the Sable 1:1 chat header
  useEffect(() => {
    setHeaderModelId(chatInfo.modelId ?? null);
    return () => setHeaderModelId(null);
  }, [chatInfo.modelId, setHeaderModelId]);

  useEffect(() => {
    exportMarkdownRef.current = () => ({
      title: session.title,
      markdown: chatMarkdown(
        {
          title: session.title,
          modelId: chatInfo.modelId,
          repoName: session.repoName,
          repoOwner: session.repoOwner,
          branch: session.branch,
          createdAt: session.createdAt,
        },
        renderMessages,
      ),
    });
    return () => {
      exportMarkdownRef.current = null;
    };
  }, [
    chatInfo.modelId,
    exportMarkdownRef,
    renderMessages,
    session.branch,
    session.createdAt,
    session.repoName,
    session.repoOwner,
    session.title,
  ]);

  // Sync the file change count for the badge on the toggle button
  const totalChangesCount = diff?.files?.length ?? 0;
  useEffect(() => {
    setChangesCount(totalChangesCount);
  }, [totalChangesCount, setChangesCount]);

  // Sync the "committed changes" indicator (blue dot) — branch has committed
  // changes, no PR created yet, and no uncommitted changes to deal with
  useEffect(() => {
    setHasCommittedChanges(
      hasRepo &&
        totalChangesCount > 0 &&
        !hasExistingPr &&
        !hasUncommittedGitChanges,
    );
  }, [
    hasRepo,
    totalChangesCount,
    hasExistingPr,
    hasUncommittedGitChanges,
    setHasCommittedChanges,
  ]);
  const hasOpenPr = hasExistingPr && session.prStatus === "open";
  const canCloseAndArchive = hasOpenPr && !isArchived;
  const handleCommitted = useCallback(async () => {
    if (hasExistingPr || hasBranchPreviewLookup) {
      setBranchPreviewUrlChangeBaseline(prDeploymentUrl);
    }

    await Promise.all([
      refreshGitStatus().catch(() => undefined),
      refreshDiff().catch(() => undefined),
      refreshFiles().catch(() => undefined),
      checkBranchAndPr().catch(() => undefined),
    ]);

    if (hasExistingPr || hasBranchPreviewLookup) {
      await refreshPrDeployment().catch(() => undefined);
    }
  }, [
    hasExistingPr,
    hasBranchPreviewLookup,
    prDeploymentUrl,
    refreshGitStatus,
    refreshDiff,
    refreshFiles,
    checkBranchAndPr,
    refreshPrDeployment,
  ]);

  const handleMerged = useCallback(
    async (mergeResult: MergePullRequestResult) => {
      updateSessionPullRequest({
        prNumber: mergeResult.prNumber,
        prStatus: "merged",
      });

      if (mergeResult.branchDeleteError) {
        console.warn(
          "PR merged but source branch was not deleted:",
          mergeResult.branchDeleteError,
        );
      }

      try {
        await archiveSession();
        router.push("/chats");
      } catch (archiveError) {
        const archiveMessage =
          archiveError instanceof Error
            ? archiveError.message
            : "Failed to archive session";
        throw new Error(
          `Pull request merged, but archiving the session failed: ${archiveMessage}`,
          {
            cause: archiveError,
          },
        );
      }
    },
    [archiveSession, router, updateSessionPullRequest],
  );

  const handleClosed = useCallback(
    async (closeResult: { closed: boolean; prNumber: number }) => {
      updateSessionPullRequest({
        prNumber: closeResult.prNumber,
        prStatus: "closed",
      });

      try {
        await archiveSession();
        router.push("/chats");
      } catch (archiveError) {
        const archiveMessage =
          archiveError instanceof Error
            ? archiveError.message
            : "Failed to archive session";
        throw new Error(
          `Pull request closed, but archiving the session failed: ${archiveMessage}`,
          {
            cause: archiveError,
          },
        );
      }
    },
    [archiveSession, router, updateSessionPullRequest],
  );

  const composerContextInfo = useModelSelectorContextInfo({
    messages: renderMessages,
    modelId: chatInfo.modelId ?? "",
    modelOptions,
    contextLimit,
    onCompact: () => void handleCompactConversation(),
    isCompacting,
    isBusy: isChatInFlight,
  });

  // Default matches turn-versions.ts; the real workspace cwd comes from the
  // active sandbox provider (boxd uses /home/boxd/workspace).
  const sandboxCwd =
    (session.sandboxState?.type ?? preferredSandboxType) === "boxd"
      ? "/home/boxd/workspace"
      : "/vercel/sandbox";

  const workspaceElement =
    gitPanelOpen && !isArchivedReview ? (
      <WorkspacePanel
        session={session}
        cwd={sandboxCwd}
        devServer={devServer}
        messages={messages}
        contextMessages={renderMessages}
        hasRepo={hasRepo}
        hasExistingPr={hasExistingPr}
        existingPrUrl={existingPrUrl}
        prDeploymentUrl={prDeploymentUrl}
        buildingDeploymentUrl={buildingDeploymentUrl}
        failedDeploymentUrl={failedDeploymentUrl}
        isDeploymentStale={isDeploymentStale}
        isDeploymentFailed={isDeploymentFailed}
        hasUncommittedGitChanges={hasUncommittedGitChanges}
        supportsRepoCreation={supportsRepoCreation}
        hasDiff={Boolean(diff || session.cachedDiff)}
        canCloseAndArchive={canCloseAndArchive}
        diffFiles={diff?.files ?? null}
        diffSummary={diff?.summary ?? null}
        diffRefreshing={diffRefreshing}
        onCreateRepoClick={() => setRepoDialogOpen(true)}
        autoCommitEnabled={autoCommitToggleValue}
        autoCreatePrEnabled={autoCreatePrToggleValue}
        onAutoCommitToggle={handleAutoCommitToggle}
        onAutoCreatePrToggle={handleAutoCreatePrToggle}
        isTogglingAutoCommit={isTogglingAutoCommit}
        isTogglingAutoCreatePr={isTogglingAutoCreatePr}
        refreshDiff={refreshDiff}
        onMerged={handleMerged}
        onCloseAndArchiveClick={() => setCloseDialogOpen(true)}
        onFixChecks={handleFixChecks}
        onFixConflicts={(baseBranchRef: string) =>
          handleFixConflicts(baseBranchRef)
        }
        hasSandbox={sandboxInfo !== null}
        gitStatus={gitStatus}
        gitStatusLoading={gitStatusLoading}
        refreshGitStatus={refreshGitStatus}
        onCommitted={handleCommitted}
        isAgentWorking={hasPendingResponse || isChatInFlight}
        onPrDetected={(pr: {
          prNumber: number;
          prStatus: "open" | "merged" | "closed";
        }) => {
          updateSessionPullRequest(pr);
          void refreshGitStatus().catch(() => {});
        }}
        onGitMessage={upsertSyntheticAssistantGitMessage}
        files={files}
        filesLoading={filesLoading}
        refreshFiles={refreshFiles}
        isWorkspaceExpanded={isWorkspaceExpanded}
        onToggleWorkspaceExpand={() => setIsWorkspaceExpanded((prev) => !prev)}
        modelId={chatInfo.modelId}
        modelOptions={modelOptions}
        contextLimit={contextLimit}
        isParentStreaming={effectiveStatus === "streaming"}
        teamRoleModels={teamRoleModels}
        onUpdateRoleModel={updateTeamRoleModel}
        isFreeTierLocked={userPlan?.modelAccess === "starter-only"}
        freePlanModelId={freePlanModelId}
        freeTierAllowedModelIds={freeTierAllowedModelIds}
        onSelectSubagent={(subagentId, title, subagentType) =>
          openSubagentTab(subagentId, title, subagentType)
        }
        onStopRun={handleStopStream}
        onCompactConversation={() => void handleCompactConversation()}
        isCompacting={isCompacting}
        onMentionInChat={(mentionText) => {
          composerRef.current?.appendMention(mentionText);
          if (typeof window !== "undefined" && window.innerWidth < 1024) {
            setGitPanelOpen(false);
          }
        }}
      />
    ) : null;

  return (
    <>
      {/* Context Usage meter portaled into SessionHeader actions slot (matches Sable 1:1) */}
      {headerActionsNode &&
        createPortal(
          <ContextUsageHeaderButton
            variant={isArchivedReview ? "popover" : "panel"}
            messages={renderMessages}
            modelId={chatInfo.modelId ?? ""}
            modelOptions={modelOptions}
            contextLimit={contextLimit}
            onOpenContextPanel={() => {
              setActiveWorkspaceTab("context");
              setGitPanelOpen(true);
            }}
          />,
          headerActionsNode,
        )}

      {/* Third-column workspace portaled to layout-level for full page height */}
      {gitPanelOpen &&
        panelPortalRef.current &&
        createPortal(workspaceElement, panelPortalRef.current)}

      {/* Migration indicator if server is moving */}
      {isServerMigrating && (
        <div className="flex items-center gap-2 border-b border-amber-500/20 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-600 dark:text-amber-400">
          <Loader2 className="h-3 w-3 animate-spin shrink-0" />
          <span>
            Refreshing environment &mdash; moving session to a fresh sandbox.
            Work is preserved.
          </span>
        </div>
      )}
      <div className="flex h-full min-w-0 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* Share dialog (triggered from header) */}
          <ShareDialog
            sessionId={session.id}
            chatId={chatInfo.id}
            initialShareId={null}
            externalOpen={mobileShareOpen || shareRequested}
            onExternalOpenChange={(open) => {
              setMobileShareOpen(open);
              if (!open) setShareRequested(false);
            }}
          />

          <ForkTurnDialog
            candidate={forkTurnCandidate}
            isForking={forkingAssistantMessageId !== null}
            onOpenChange={(open) => {
              if (!open && forkingAssistantMessageId === null) {
                setForkTurnCandidate(null);
              }
            }}
            onConfirmFork={(messageId) => {
              void executeForkAssistantMessage(messageId);
            }}
          />

          {/* Archive confirmation dialog */}
          <Dialog
            open={mobileArchiveDialogOpen}
            onOpenChange={setMobileArchiveDialogOpen}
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
                <DialogClose asChild>
                  <Button
                    onClick={() => {
                      void archiveSession().catch((error: unknown) => {
                        console.error("Failed to archive session:", error);
                      });
                      router.push("/chats");
                    }}
                  >
                    Archive
                  </Button>
                </DialogClose>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* Main content: chat messages, file preview, diff, or subagent */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {activeView === "diff" ? (
              <DiffTabView />
            ) : activeView === "file" && focusedFilePath ? (
              <FileTabView />
            ) : activeView === "subagent" && activeSubagentId ? (
              <SubagentThreadView
                subagentId={activeSubagentId}
                messages={messages}
                isParentStreaming={effectiveStatus === "streaming"}
                onOpenFile={openFileTab}
                onClose={closeSubagentTab}
                onStopRun={handleStopStream}
                onApproveTool={handleApproveTool}
                onDenyTool={handleDenyTool}
              />
            ) : null}

            {activeView === "chat" && raceConfig ? (
              <RaceView
                sessionId={session.id}
                config={raceConfig}
                modelOptions={modelOptions}
                onOpenFile={openFileTab}
                onKeepChat={(keptId) => {
                  setRaceConfig(null);
                  router.push(`/chats/${keptId}`);
                }}
                onClose={() => setRaceConfig(null)}
              />
            ) : null}

            <div
              className={
                activeView === "chat" && !raceConfig
                  ? "flex min-w-0 flex-1 flex-col overflow-hidden"
                  : "hidden"
              }
            >
              {session.kind === "automation" || session.kind === "pr_review" ? (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-4 py-1.5 text-xs">
                  <Link
                    href={
                      session.kind === "pr_review" &&
                      session.repoOwner &&
                      session.repoName
                        ? `/github/${encodeURIComponent(session.repoOwner)}/${encodeURIComponent(session.repoName)}?tab=reviews`
                        : "/automations"
                    }
                    className="inline-flex items-center gap-1.5 font-medium text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <span>←</span>
                    <span>
                      {session.kind === "pr_review" &&
                      session.repoOwner &&
                      session.repoName
                        ? `Back to ${session.repoOwner}/${session.repoName} PR Reviews`
                        : "Back to Automations"}
                    </span>
                  </Link>
                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground/80">
                      {session.kind === "pr_review"
                        ? "Isolated PR review chat"
                        : "Isolated automation chat"}
                    </span>
                    {session.readOnlyGithub ? (
                      <span className="rounded border border-border/70 px-1.5 py-0.5 text-[10.5px]">
                        Read-only GitHub review
                      </span>
                    ) : null}
                  </div>
                </div>
              ) : null}
              {/* Messages */}
              <div className="relative flex-1 overflow-hidden">
                <div ref={containerRef} className="h-full overflow-y-auto">
                  <div className="mx-auto max-w-4xl overflow-hidden px-4 py-8">
                    <OpenFileProvider onOpenFile={handleOpenFileTab}>
                      <div className="space-y-6">
                        <ChatMessageFeed
                          cwd={sandboxCwd}
                          messages={presentationMessages}
                          managedTaskMessageId={
                            managedChatPresentation?.taskMessageId
                          }
                          isStreaming={effectiveStatus === "streaming"}
                          onOpenFile={openFileTab}
                          onApproveTool={handleApproveTool}
                          onDenyTool={handleDenyTool}
                          onOpenSubagentTab={openSubagentTab}
                          onCopyAssistantMessage={handleCopyAssistantMessage}
                          copiedAssistantMessageId={copiedAssistantMessageId}
                          onForkAssistantMessage={handleForkAssistantMessage}
                          forkingAssistantMessageId={forkingAssistantMessageId}
                          onCopyUserMessage={handleCopyUserMessage}
                          copiedUserMessageId={copiedUserMessageId}
                          onEditUserMessage={handleEditUserMessage}
                          editingMessageId={editingMessageId}
                          onResendUserMessage={handleResendUserMessage}
                          resendingMessageId={resendingMessageId}
                          onDeleteMessage={handleDeleteUserMessage}
                          deletingMessageId={deletingMessageId}
                          hasMessageActionInFlight={hasMessageActionInFlight}
                          modelOptions={modelOptions}
                          messageDurationMap={messageDurationMap}
                          messageStartedAtMap={messageStartedAtMap}
                          lastSendTimestamp={lastSendTimestampRef.current}
                          lastUserMessageSentAt={lastUserMessageSentAt}
                          readOnly={isArchivedReview}
                          agentName="Entry"
                          emptyStateMessage="Send a message to get started"
                          showThinkingIndicator={showThinkingIndicator}
                          workspaceStatusMessage={
                            workspaceStatus?.message ?? "Working"
                          }
                          isAwaitingInput={
                            hasPendingQuestion ||
                            hasPendingCredentials ||
                            (() => {
                              const latest =
                                renderMessages[renderMessages.length - 1];
                              return Boolean(
                                latest &&
                                latest.role === "assistant" &&
                                latest.parts.some(
                                  (part) =>
                                    isToolUIPart(part) &&
                                    part.state === "approval-requested",
                                ),
                              );
                            })()
                          }
                          onSwitchModel={handleModelChange}
                        />
                        {error &&
                          isOnline &&
                          !isReconnecting &&
                          !isChatInFlight && (
                            <div className="flex w-fit max-w-[80%] flex-col gap-2.5 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-sm text-foreground">
                              <div className="flex items-start gap-2.5">
                                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                                <p className="break-words text-foreground">
                                  {toFriendlyChatErrorText(error)}
                                </p>
                              </div>
                              <Button
                                variant="outline"
                                size="sm"
                                className="w-fit shrink-0 gap-1.5"
                                onClick={() => retryChatStream()}
                              >
                                <RefreshCw className="h-3 w-3" />
                                Retry
                              </Button>
                            </div>
                          )}
                      </div>
                    </OpenFileProvider>
                  </div>
                </div>
                <ConversationFindBar
                  chatId={chatInfo.id}
                  messages={presentationMessages}
                  scrollerRef={containerRef}
                  onFindMarksChange={setFindMarks}
                />
                <ChatNavigator
                  messages={presentationMessages}
                  scrollerRef={containerRef}
                  isAtBottom={isAtBottom}
                  findMarks={findMarks}
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 top-0 z-10 h-4 bg-gradient-to-b from-background to-transparent"
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-5 bg-gradient-to-t from-background to-transparent"
                />
                {!isAtBottom && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Scroll to bottom"
                    className="absolute right-3 bottom-3 z-20 size-8 rounded-full border border-border/70 bg-background/90 text-foreground shadow-sm backdrop-blur-sm hover:bg-muted sm:right-5"
                    onClick={scrollToBottom}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                )}
              </div>

              {/* Input */}
              <div className="p-4 pb-2 sm:pb-8">
                <div className="mx-auto max-w-4xl space-y-2">
                  {isOnline && isReconnecting && (
                    <div
                      role="status"
                      aria-live="polite"
                      className="flex items-center gap-2 rounded-md border border-border/70 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
                    >
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                      <span>Reconnecting to live stream</span>
                    </div>
                  )}
                  {sandboxAdmission.admission && (
                    <SandboxAdmissionNotice
                      admission={sandboxAdmission.admission}
                      workerStartFailed={sandboxAdmission.workerStartFailed}
                      statusError={sandboxAdmission.statusError}
                      cancelling={sandboxAdmission.cancelling}
                      cancelError={sandboxAdmission.cancelError}
                      onCancel={() => void sandboxAdmission.cancel()}
                      retrying={isCreatingSandbox}
                      onRetry={(queueId) => {
                        if (
                          !isCreatingSandbox &&
                          sandboxAdmission.admission?.status === "waiting" &&
                          sandboxAdmission.admission.queueId === queueId
                        ) {
                          void _handleCreateNewSandbox(queueId);
                        }
                      }}
                    />
                  )}
                  {sandboxCreateError && (
                    <SandboxCreateErrorBanner
                      error={sandboxCreateError}
                      onDismiss={() => setSandboxCreateError(null)}
                      onViewOptions={
                        getStructuredLimitCode(sandboxCreateError.code)
                          ? () => {
                              const code = getStructuredLimitCode(
                                sandboxCreateError.code,
                              );
                              const mapped = resolveUpgradeModalFromError({
                                planId: userPlan?.id,
                                errorCode: code,
                              });
                              if (mapped && code)
                                upgradeLimitModal.openModal(
                                  sandboxCreateError.message,
                                  mapped,
                                  code,
                                );
                            }
                          : undefined
                      }
                    />
                  )}
                  {restoreError && (
                    <div className="flex items-center justify-between rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
                      <span>{restoreError}</span>
                      <button
                        type="button"
                        onClick={() => setRestoreError(null)}
                        className="ml-2 rounded p-0.5 hover:bg-destructive/20"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                  )}
                  {deleteMessageError && (
                    <div className="flex items-center justify-between rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
                      <span>{deleteMessageError}</span>
                      <button
                        type="button"
                        onClick={() => setDeleteMessageError(null)}
                        className="ml-2 rounded p-0.5 hover:bg-destructive/20"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                  )}
                  <FreePromptNudgeChip
                    isFreePlan={
                      userPlan?.id === "free" && !composerGate && !isArchived
                    }
                    turnCountSignal={sentPrompts.length}
                    onOpenUpgrade={() =>
                      upgradeLimitModal.openModal(null, "free_daily_limit")
                    }
                  />
                  {isArchivedReview ? (
                    <div className="rounded-xl border border-border bg-muted/20 px-4 py-3 text-sm">
                      <p className="font-medium">
                        Completed review · read-only history
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Review the original findings and start a separate fix
                        chat from PR Reviews. No workspace is started here.
                      </p>
                      <Link
                        className="mt-3 inline-flex text-sm font-medium underline underline-offset-4"
                        href={reviewHistoryHref}
                      >
                        Open PR Reviews to start a fix
                      </Link>
                    </div>
                  ) : (
                    <ChatComposer
                      ref={composerRef}
                      chatId={chatInfo.id}
                      sentPrompts={sentPrompts}
                      onRunShellCommand={handleRunShellCommand}
                      contextInfo={composerContextInfo}
                      contextUsageSlot={
                        <span className="inline-flex md:hidden">
                          <ContextUsageHeaderButton
                            variant="popover"
                            messages={renderMessages}
                            modelId={chatInfo.modelId ?? ""}
                            modelOptions={modelOptions}
                            contextLimit={contextLimit}
                            onCompactConversation={() =>
                              void handleCompactConversation()
                            }
                            isCompacting={isCompacting}
                            isBusy={isChatInFlight}
                          />
                        </span>
                      }
                      isArchived={isArchived}
                      isChatInFlight={isChatInFlight}
                      hasPendingResponse={hasPendingResponse}
                      composerGate={composerGate}
                      modelId={chatInfo.modelId}
                      reasoningEffort={chatInfo.reasoningEffort}
                      modelOptions={modelOptions}
                      modelOptionsLoading={modelOptionsLoading}
                      isFreeTierLocked={
                        userPlan?.modelAccess === "starter-only"
                      }
                      freePlanModelId={freePlanModelId}
                      freeTierAllowedModelIds={freeTierAllowedModelIds}
                      onModelChange={handleModelChange}
                      onReasoningEffortChange={handleReasoningEffortChange}
                      onUpgradeRequired={handleUpgradeRequired}
                      permissionMode={permissionMode}
                      isTogglingPermissionMode={isTogglingPermissionMode}
                      onPermissionModeChange={handlePermissionModeChange}
                      files={files}
                      filesLoading={filesLoading}
                      skills={skills}
                      skillsLoading={skillsLoading}
                      pendingQuestions={pendingQuestions}
                      hasPendingQuestion={hasPendingQuestion}
                      onSubmitQuestionAnswers={handleQuestionSubmit}
                      onCancelQuestion={handleQuestionCancel}
                      hasPendingCredentials={hasPendingCredentials}
                      pendingCredentialsInput={
                        pendingCredentialsPart
                          ? (pendingCredentialsPart.input as RequestCredentialsInputData)
                          : null
                      }
                      onSubmitCredentials={handleCredentialsSubmit}
                      onCancelCredentials={handleCredentialsCancel}
                      queuedCount={queuedMessages.length}
                      inboxUnreadCount={inboxUnreadCount}
                      isSendingInbox={isSendingInbox}
                      onSubmitMessage={submitBuiltMessage}
                      onEnqueueMessage={enqueueComposerMessage}
                      onSendInboxMessage={sendInboxMessage}
                      onStopStream={handleStopStream}
                      overlaySlot={
                        <SandboxInputOverlay
                          isArchived={isArchived}
                          snapshotPending={isArchiveSnapshotPending}
                          onUnarchive={unarchiveSession}
                          onViewOptions={
                            !freeTierGate &&
                            ((creditGate?.blocked && creditGate.kind) ||
                              paidModelGate)
                              ? () =>
                                  upgradeLimitModal.openModal(
                                    composerGate?.reason,
                                    undefined,
                                    creditGate?.blocked && creditGate.kind
                                      ? "PLAN_BALANCE_EXHAUSTED"
                                      : "MODEL_PLAN_REQUIRED",
                                  )
                              : undefined
                          }
                          onRetryGate={
                            freeTierGate ||
                            (creditGate?.blocked && !creditGate.kind)
                              ? () => {
                                  void mutateWorkspaceCache("/api/models");
                                }
                              : undefined
                          }
                          freeTierBlocked={Boolean(composerGate)}
                          freeTierBlockedReason={composerGate?.reason ?? null}
                          onSwitchToFreeModel={
                            !freeTierGate &&
                            !creditGate &&
                            isPaidModelBlockedForFreeUser &&
                            unlockedFreeModelId
                              ? () => {
                                  void handleModelChange(unlockedFreeModelId);
                                }
                              : undefined
                          }
                        />
                      }
                      topPanelsSlot={
                        <>
                          <UntilStrip
                            until={untilState}
                            ended={untilEnded}
                            onCheckNow={checkUntilNow}
                            onStop={stopUntil}
                          />
                          <ReviewBar
                            onSendReview={async (formatted) => {
                              return submitBuiltMessage({
                                payload: { text: formatted },
                                displayText: formatted,
                              });
                            }}
                            disabled={Boolean(composerGate) || isArchived}
                          />
                          {queuedBlockReason &&
                          !isChatInFlight &&
                          !hasPendingResponse ? (
                            <p
                              role="status"
                              className="px-2 py-1 text-xs text-muted-foreground"
                            >
                              {formatQueuedBlockNotice(
                                queuedBlockReason,
                                queuedMessages.length,
                              )}
                            </p>
                          ) : null}
                          <QueuedPromptsPanel
                            prompts={queuedMessages}
                            isBusy={isChatInFlight || hasPendingResponse}
                            onRemove={removeQueuedMessage}
                            onEdit={updateQueuedMessageText}
                            onReorder={reorderQueuedMessages}
                            onSteerNow={(prompt) => {
                              const text = prompt.displayText.trim();
                              if (!text) return;
                              void mutateQueue({
                                op: "steer",
                                id: prompt.id,
                                expectedText: prompt.displayText,
                              });
                            }}
                          />
                          <LiveBrowserDock
                            sessionId={session.id}
                            messages={messages}
                            isStreaming={isChatInFlight || hasPendingResponse}
                          />
                          <PinnedTodoPanel
                            todos={latestTodos}
                            isRunning={isChatInFlight || hasPendingResponse}
                          />
                        </>
                      }
                    />
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {reviewFixSelection ? (
        <ReviewFixDraftDialog
          selection={reviewFixSelection}
          onClose={() => setReviewFixSelection(null)}
        />
      ) : null}
      {/* Merge PR Dialog */}
      {session && (
        <MergePrDialog
          open={mergeDialogOpen}
          onOpenChange={setMergeDialogOpen}
          session={session}
          onMerged={handleMerged}
          onViewDiff={() => setShowDiffPanel(true)}
          canViewDiff={supportsDiff && Boolean(diff || session.cachedDiff)}
          isAgentWorking={hasPendingResponse || isChatInFlight}
          onFixChecks={async (failedRuns) => {
            setMergeDialogOpen(false);
            await handleFixChecks(failedRuns);
          }}
          onFixConflicts={(baseBranchRef) =>
            handleFixConflicts(baseBranchRef, true)
          }
        />
      )}

      {/* Close PR Dialog */}
      {session && (
        <ClosePrDialog
          open={closeDialogOpen}
          onOpenChange={setCloseDialogOpen}
          session={session}
          onClosed={handleClosed}
        />
      )}

      {/* Connect Repo Dialog -- links an existing GitHub repo to a
          session that doesn't have one yet, then pushes the session's
          current work as the first commit on a new branch. Repo
          *creation* from the app is still disabled server-side (see
          /api/github/create-repo); this only links repos the user
          already created on GitHub. */}
      {session && (
        <ConnectRepoDialog
          open={repoDialogOpen}
          onOpenChange={setRepoDialogOpen}
          session={session}
          hasSandbox={sandboxInfo !== null}
          onRepoConnected={(result) => {
            updateSessionRepo({
              cloneUrl: result.cloneUrl,
              repoOwner: result.owner,
              repoName: result.repoName,
              branch: result.branch,
            });
          }}
        />
      )}

      {/* Diff Viewer Modal */}
      <DiffViewer open={showDiffPanel} onOpenChange={setShowDiffPanel} />
      <WorkspaceFileViewer
        sessionId={session.id}
        filePath={selectedWorkspaceFile}
        open={selectedWorkspaceFile !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedWorkspaceFile(null);
          }
        }}
        editorBusy={
          codeEditor.state.status === "starting" ||
          codeEditor.state.status === "stopping"
        }
        editorDisabledReason={codeEditorDisabledReason}
        onOpenInEditor={(filePath) => {
          void codeEditor.handleOpenFile(filePath);
        }}
        onAddToPrompt={(filePath, selectedText, comment) => {
          // Build a single snippet with file ref, selected text, and the user's comment
          const parts = [`File: ${filePath}`, "```", selectedText, "```"];
          if (comment) {
            parts.push("", `> ${comment}`);
          }
          const basename = filePath.split("/").pop() ?? filePath;
          composerRef.current?.addTextAttachment(
            parts.join("\n"),
            `comment-on-${basename}`,
          );
          // Focus the input after a brief delay (keep file viewer open)
          setTimeout(() => {
            composerRef.current?.focus();
          }, 100);
        }}
      />
      <UpgradeLimitModal
        open={upgradeLimitModal.open}
        reason={upgradeLimitModal.reason}
        detailMessage={upgradeLimitModal.detailMessage}
        errorCode={upgradeLimitModal.errorCode}
        onClose={() => upgradeLimitModal.closeModal()}
        onSelectPlan={(planId) => {
          upgradeLimitModal.closeModal();
          router.push(`/pricing?subscribe=${encodeURIComponent(planId)}`);
        }}
        onBuyExtraCredits={(amountCents) => {
          upgradeLimitModal.closeModal();
          router.push(`/settings/billing?topup=${amountCents}`);
        }}
        onSwitchToFreeModel={
          unlockedFreeModelId
            ? () => {
                upgradeLimitModal.closeModal();
                void handleModelChange(unlockedFreeModelId);
              }
            : undefined
        }
      />
    </>
  );
}
