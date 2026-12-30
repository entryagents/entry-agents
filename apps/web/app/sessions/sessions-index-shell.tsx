"use client";

import { ChatComposerGateNotice } from "@/components/chat/chat-runtime-notices";
import { resolveComposerGate } from "@/lib/chat/composer-gate";
import { fetchReviewFixDraft } from "@/components/github/review-fix-draft-dialog";
import {
  parseReviewFixQuery,
  confirmedReviewFixSchema,
  type ReviewFixDraft,
} from "@/lib/review/fix-draft";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { useSWRConfig } from "swr";
import { DEFAULT_SANDBOX_TYPE } from "@/components/sandbox-selector-compact";
import { SidebarTrigger } from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useModelOptions } from "@/hooks/use-model-options";
import { useProjects } from "@/hooks/use-projects";
import type { SessionWithUnread } from "@/hooks/use-sessions";
import { useUserPreferences } from "@/hooks/use-user-preferences";
import {
  getUnlockedFreeModelIds,
  isModelBlockedForFreePlan,
  PAID_MODEL_UPGRADE_MESSAGE,
  resolveNewChatModelId,
} from "@/lib/billing/paid-model-gate";
import { buildUserMessageFromComposerPayload } from "@/lib/chat/build-user-message";
import { rememberInitialUpgradeAttempt } from "@/lib/chat/current-upgrade-attempt";
import {
  generateAndApplyInitialTitle,
  startInitialChatOnServer,
} from "@/lib/chat/start-initial-chat";
import { sanitizePromptToTitle } from "@/lib/random-city";
import { groupSessionsByProject } from "@/lib/sessions/group-projects";
import {
  ChatComposer,
  type BuiltComposerMessage,
  type ChatComposerHandle,
} from "./[sessionId]/chats/[chatId]/components/chat-composer";
import {
  NewChatBranchPicker,
  NewChatProjectPicker,
  type SelectedNewChatTarget,
} from "./components/new-chat-project-picker";
import {
  useSessionsShell,
  useSessionShellSessions,
  useSessionShellListMatcher,
} from "./sessions-shell-context";

export function SessionsIndexShell() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const routeKey = `${pathname}?${searchParams.toString()}`;
  const currentRoute = useRef(routeKey);
  const routeRevision = useRef(0);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    if (currentRoute.current !== routeKey) {
      currentRoute.current = routeKey;
      routeRevision.current++;
    }
  }, [routeKey]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const paramSessionId = searchParams.get("sessionId");
  const paramProjectId = searchParams.get("projectId");
  const paramRepoOwner = searchParams.get("repoOwner");
  const paramRepoName = searchParams.get("repoName");
  const paramBranch = searchParams.get("branch");
  const paramPrompt = searchParams.get("prompt");
  const { createSession, viewerId } = useSessionsShell();
  const liveViewer = useRef(viewerId);
  const viewerRevision = useRef(0);
  const reviewRunId = searchParams.get("reviewFixRunId");
  const reviewChatId =
    searchParams.get("reviewChatId") ?? searchParams.get("chatId");
  const reviewFindingIndex = searchParams.get("findingIndex");
  const reviewHeadSha = searchParams.get("expectedHeadSha");
  const expectedSelection = useMemo(() => {
    if (!reviewRunId) return null;
    const query = new URLSearchParams();
    if (reviewChatId !== null) query.set("reviewChatId", reviewChatId);
    if (reviewFindingIndex !== null)
      query.set("findingIndex", reviewFindingIndex);
    if (reviewHeadSha !== null) query.set("expectedHeadSha", reviewHeadSha);
    return parseReviewFixQuery(query, reviewRunId);
  }, [reviewRunId, reviewChatId, reviewFindingIndex, reviewHeadSha]);
  const reviewSelectionKey = expectedSelection
    ? JSON.stringify(expectedSelection)
    : null;
  const liveReviewSelection = useRef(reviewSelectionKey);
  const reviewSelectionRevision = useRef(0);
  useLayoutEffect(() => {
    if (liveReviewSelection.current !== reviewSelectionKey) {
      liveReviewSelection.current = reviewSelectionKey;
      reviewSelectionRevision.current++;
    }
  }, [reviewSelectionKey]);
  type ReviewDraftAuthority = {
    viewerId: string;
    viewerRevision: number;
    selectionKey: string;
    selectionRevision: number;
  };
  const [reviewOutcome, setReviewOutcome] = useState<
    | (ReviewDraftAuthority &
        (
          | { draft: ReviewFixDraft; error?: never }
          | { error: string; draft?: never }
        ))
    | null
  >(null);
  const currentOutcome =
    viewerId &&
    reviewOutcome?.viewerId === viewerId &&
    reviewOutcome.viewerRevision === viewerRevision.current &&
    reviewOutcome.selectionKey === reviewSelectionKey &&
    reviewOutcome.selectionRevision === reviewSelectionRevision.current
      ? reviewOutcome
      : null;
  const loadedReviewFixDraft = currentOutcome?.draft;
  const reviewFixDraft =
    loadedReviewFixDraft &&
    expectedSelection &&
    loadedReviewFixDraft.selection.runId === expectedSelection.runId &&
    loadedReviewFixDraft.selection.chatId === expectedSelection.chatId &&
    loadedReviewFixDraft.selection.findingIndex ===
      expectedSelection.findingIndex &&
    loadedReviewFixDraft.selection.expectedHeadSha ===
      expectedSelection.expectedHeadSha
      ? loadedReviewFixDraft
      : null;
  const reviewFixError =
    viewerId && reviewRunId && !expectedSelection?.expectedHeadSha
      ? "This review fix link is missing its verified revision."
      : (currentOutcome?.error ?? null);
  useEffect(() => {
    setReviewOutcome(null);
    if (!viewerId || !reviewSelectionKey) return;
    // The key is serialized from a successfully parsed selection. Use that
    // normalized identity rather than raw URL object identity for the fetch.
    const confirmed = confirmedReviewFixSchema.safeParse(
      JSON.parse(reviewSelectionKey),
    );
    if (!confirmed.success) return;
    const authority = {
      viewerId,
      viewerRevision: viewerRevision.current,
      selectionKey: reviewSelectionKey,
      selectionRevision: reviewSelectionRevision.current,
    };
    const controller = new AbortController();
    const ownsReview = () =>
      !controller.signal.aborted &&
      liveViewer.current === authority.viewerId &&
      viewerRevision.current === authority.viewerRevision &&
      liveReviewSelection.current === authority.selectionKey &&
      reviewSelectionRevision.current === authority.selectionRevision;
    void fetchReviewFixDraft(
      confirmed.data,
      controller.signal,
      false,
      authority.viewerId,
    )
      .then((draft) => {
        if (ownsReview()) setReviewOutcome({ ...authority, draft });
      })
      .catch((err: unknown) => {
        if (ownsReview())
          setReviewOutcome({
            ...authority,
            error:
              err instanceof Error
                ? err.message
                : "Unable to load the review fix draft.",
          });
      });
    return () => controller.abort();
  }, [viewerId, reviewSelectionKey]);

  const { mutate: globalMutate } = useSWRConfig();
  const sessions = useSessionShellSessions();
  const sessionListMatcher = useSessionShellListMatcher();
  const {
    projects,
    loading: projectMetadataLoading,
    createProject,
    createRepoProject,
  } = useProjects({
    enabled: Boolean(viewerId),
    viewerId,
  });
  const { preferences } = useUserPreferences();
  const {
    modelOptions,
    loading: modelOptionsLoading,
    userPlan,
    freePlanModelId,
    freeTierAllowedModelIds,
    freeTierGate,
    creditGate,
  } = useModelOptions();

  const { projects: projectGroups, standaloneSessions } = useMemo(
    () =>
      groupSessionsByProject(
        sessions.filter((s) => !s.kind || s.kind === "interactive"),
        projects,
      ),
    [projects, sessions],
  );

  // Derive selected target cleanly from URL params (supports existing sessionId
  // for child chats sharing one VM, folder projectId, GitHub repo, or standalone).
  const selectedTarget = useMemo<SelectedNewChatTarget>(() => {
    if (paramSessionId) {
      const parentSession = sessions.find((s) => s.id === paramSessionId);
      if (parentSession) {
        return {
          kind: "session",
          sessionId: parentSession.id,
          title: parentSession.title,
          repoOwner: parentSession.repoOwner,
          repoName: parentSession.repoName,
        };
      }
      return {
        kind: "session",
        sessionId: paramSessionId,
        title: "Shared workspace",
      };
    }

    if (paramRepoOwner && paramRepoName) {
      const matched = projects.find(
        (p) =>
          p.repoOwner?.toLowerCase() === paramRepoOwner.toLowerCase() &&
          p.repoName?.toLowerCase() === paramRepoName.toLowerCase(),
      );
      return {
        kind: "github",
        projectId: matched?.id,
        repoOwner: matched?.repoOwner ?? paramRepoOwner,
        repoName: matched?.repoName ?? paramRepoName,
        defaultBranch: matched?.defaultBranch ?? null,
      };
    }

    if (paramProjectId) {
      const matched = projects.find((p) => p.id === paramProjectId);
      if (matched) {
        if (matched.repoOwner && matched.repoName) {
          return {
            kind: "github",
            projectId: matched.id,
            repoOwner: matched.repoOwner,
            repoName: matched.repoName,
            defaultBranch: matched.defaultBranch ?? null,
          };
        }
        return {
          kind: "folder",
          projectId: matched.id,
          name: matched.name,
        };
      }
    }

    return { kind: "standalone" };
  }, [
    paramProjectId,
    paramRepoName,
    paramRepoOwner,
    paramSessionId,
    projects,
    sessions,
  ]);

  const [selectedBranch, setSelectedBranch] = useState<string | null>(
    paramBranch,
  );
  const [isNewBranch, setIsNewBranch] = useState(false);

  useEffect(() => {
    setSelectedBranch(paramBranch);
    setIsNewBranch(false);
  }, [paramBranch, paramRepoOwner, paramRepoName]);

  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [reasoningEffort, setReasoningEffort] = useState<string | null>(null);
  const [permissionMode, setPermissionMode] = useState<
    "ask" | "autoAccept" | "fullAccess"
  >("autoAccept");
  const [creationPhase, setCreationPhase] = useState<
    "idle" | "saving" | "opening"
  >("idle");
  const isCreating = creationPhase !== "idle";
  const [showCreationStatus, setShowCreationStatus] = useState(false);
  useEffect(() => {
    setShowCreationStatus(false);
    if (!isCreating) return;
    const timeout = window.setTimeout(() => setShowCreationStatus(true), 2000);
    return () => window.clearTimeout(timeout);
  }, [isCreating]);
  const submissionSequence = useRef(0);
  const activeSubmission = useRef<number | null>(null);
  const openingFromRoute = useRef<string | null>(null);
  useEffect(() => {
    if (creationPhase === "opening" && openingFromRoute.current !== routeKey) {
      activeSubmission.current = null;
      setCreationPhase("idle");
    }
  }, [creationPhase, routeKey]);
  const composerRegion = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ChatComposerHandle>(null);
  const restoreComposerFocus = useRef(false);
  useLayoutEffect(() => {
    if (liveViewer.current === viewerId) return;
    liveViewer.current = viewerId;
    viewerRevision.current++;
    activeSubmission.current = null;
    restoreComposerFocus.current = false;
    setCreationPhase("idle");
  }, [viewerId]);
  useEffect(() => {
    if (isCreating || !restoreComposerFocus.current) return;
    restoreComposerFocus.current = false;
    if (
      document.activeElement === document.body ||
      document.activeElement === document.documentElement
    ) {
      composerRef.current?.focus();
    }
  }, [isCreating]);

  const handleSelectTarget = useCallback(
    (next: SelectedNewChatTarget) => {
      if (next.kind === "standalone") {
        router.replace("/chats", { scroll: false });
        return;
      }
      if (next.kind === "session") {
        router.replace(
          `/chats?sessionId=${encodeURIComponent(next.sessionId)}`,
          {
            scroll: false,
          },
        );
        return;
      }
      if (next.kind === "folder") {
        router.replace(
          `/chats?projectId=${encodeURIComponent(next.projectId)}`,
          {
            scroll: false,
          },
        );
        return;
      }
      const query = new URLSearchParams({
        repoOwner: next.repoOwner,
        repoName: next.repoName,
      });
      if (next.projectId) {
        query.set("projectId", next.projectId);
      }
      router.replace(`/chats?${query.toString()}`, { scroll: false });
    },
    [router],
  );

  const availableModelIds = useMemo(
    () => modelOptions.map((option) => option.id),
    [modelOptions],
  );

  const effectiveModelId = useMemo(
    () =>
      resolveNewChatModelId({
        modelAccess: userPlan?.modelAccess,
        selectedModelId,
        defaultModelId: preferences?.defaultModelId,
        availableModelIds,
        freePlanModelId,
        freeTierAllowedModelIds,
      }),
    [
      availableModelIds,
      freePlanModelId,
      freeTierAllowedModelIds,
      preferences?.defaultModelId,
      selectedModelId,
      userPlan?.modelAccess,
    ],
  );

  const isFreeTierLocked = userPlan?.modelAccess === "starter-only";

  const isPaidModelBlockedForFreeUser = useMemo(
    () =>
      isModelBlockedForFreePlan({
        modelAccess: userPlan?.modelAccess,
        modelId: effectiveModelId,
        freePlanModelId,
        freeTierAllowedModelIds,
      }),
    [
      effectiveModelId,
      freePlanModelId,
      freeTierAllowedModelIds,
      userPlan?.modelAccess,
    ],
  );

  const unlockedFreeModelId = useMemo(
    () =>
      getUnlockedFreeModelIds(freePlanModelId, freeTierAllowedModelIds)[0] ??
      null,
    [freePlanModelId, freeTierAllowedModelIds],
  );

  const composerGate = useMemo(
    () =>
      resolveComposerGate(
        freeTierGate,
        creditGate,
        isPaidModelBlockedForFreeUser
          ? { reason: PAID_MODEL_UPGRADE_MESSAGE }
          : null,
      ),
    [creditGate, freeTierGate, isPaidModelBlockedForFreeUser],
  );

  const handleSubmitMessage = useCallback(
    async (built: BuiltComposerMessage) => {
      if (
        !viewerId ||
        liveViewer.current !== viewerId ||
        activeSubmission.current !== null ||
        isCreating ||
        composerGate ||
        isPaidModelBlockedForFreeUser
      )
        return false;
      if (
        reviewRunId &&
        (!reviewFixDraft ||
          selectedTarget.kind !== "github" ||
          selectedTarget.repoOwner.toLowerCase() !==
            reviewFixDraft.repoOwner.toLowerCase() ||
          selectedTarget.repoName.toLowerCase() !==
            reviewFixDraft.repoName.toLowerCase() ||
          selectedBranch !== reviewFixDraft.branch ||
          isNewBranch)
      ) {
        toast.error(
          "The review fix target changed. Reopen the verified review draft.",
        );
        return false;
      }
      const submission = ++submissionSequence.current;
      activeSubmission.current = submission;
      const submittedViewer = viewerId;
      const submittedViewerRevision = viewerRevision.current;
      const ownsSubmission = () =>
        mounted.current &&
        activeSubmission.current === submission &&
        liveViewer.current === submittedViewer &&
        viewerRevision.current === submittedViewerRevision;
      const submittedRoute = currentRoute.current;
      const submittedRevision = routeRevision.current;
      const submittedLocation = window.location.href;
      const matchesSubmissionRoute = () =>
        ownsSubmission() &&
        currentRoute.current === submittedRoute &&
        routeRevision.current === submittedRevision &&
        window.location.href === submittedLocation;
      restoreComposerFocus.current = Boolean(
        composerRegion.current?.contains(document.activeElement),
      );
      setCreationPhase("saving");
      const openAcknowledgedChat = (chatId: string) => {
        if (!ownsSubmission()) return;
        restoreComposerFocus.current = false;
        if (matchesSubmissionRoute()) {
          openingFromRoute.current = submittedRoute;
          setCreationPhase("opening");
          router.push(`/chats/${chatId}`, { scroll: false });
        } else {
          activeSubmission.current = null;
          setCreationPhase("idle");
        }
      };
      try {
        const trimmedDisplayText = built.displayText.trim();
        const initialTitle =
          trimmedDisplayText.length > 0
            ? sanitizePromptToTitle(trimmedDisplayText)
            : undefined;

        // Child chat under an existing session: create the chat only NOW on
        // prompt submission (never eagerly on sidebar click) so both chats
        // share the same sandbox seamlessly.
        if (selectedTarget.kind === "session") {
          const initialMessage = buildUserMessageFromComposerPayload(
            built.payload,
            built.clientMessageId,
          );
          const res = await fetch(
            `/api/sessions/${selectedTarget.sessionId}/chats`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                id: `chat_${initialMessage.id}`,
                initialMessage,
                ...(initialTitle ? { title: initialTitle } : {}),
                ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
                ...(reasoningEffort !== null ? { reasoningEffort } : {}),
              }),
            },
          );
          const data = (await res.json()) as {
            chat?: { id: string; title: string; modelId?: string | null };
            initialMessagePersisted?: boolean;
            error?: string;
          };
          if (!ownsSubmission()) return false;
          if (!res.ok || !data.chat || !data.initialMessagePersisted) {
            throw new Error(data.error ?? "Failed to save child chat prompt");
          }
          void globalMutate(`/api/sessions/${selectedTarget.sessionId}/chats`);
          // The server has acknowledged the exact first user row; navigating
          // or closing the page cannot erase the prompt.
          rememberInitialUpgradeAttempt(data.chat.id, initialMessage.id);
          openAcknowledgedChat(data.chat.id);
          return true;
        }

        const initialMessage = buildUserMessageFromComposerPayload(
          built.payload,
          built.clientMessageId,
        );

        const repoPayload =
          selectedTarget.kind === "github"
            ? {
                ...(selectedTarget.projectId
                  ? { projectId: selectedTarget.projectId }
                  : {}),
                repoOwner: selectedTarget.repoOwner,
                repoName: selectedTarget.repoName,
                cloneUrl: `https://github.com/${selectedTarget.repoOwner}/${selectedTarget.repoName}`,
                ...(selectedBranch && !isNewBranch
                  ? { branch: selectedBranch }
                  : {}),
                isNewBranch,
              }
            : selectedTarget.kind === "folder"
              ? {
                  projectId: selectedTarget.projectId,
                  isNewBranch: false,
                }
              : { isNewBranch: false };

        const {
          session: createdSession,
          chat,
          workflowRunId,
          initialWorkflowScheduled,
          initialMessageAccepted,
        } = await createSession({
          ...(initialTitle ? { title: initialTitle } : {}),
          ...repoPayload,
          sandboxType: preferences?.defaultSandboxType ?? DEFAULT_SANDBOX_TYPE,
          autoCommitPush: preferences?.autoCommitPush ?? false,
          autoCreatePr: preferences?.autoCreatePr ?? false,
          permissionModeOverride: permissionMode,
          ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
          ...(reasoningEffort !== null ? { reasoningEffort } : {}),
          initialMessage,
          ...(reviewRunId && reviewFixDraft
            ? {
                reviewFix: reviewFixDraft.selection,
                autoCommitPush: false,
                autoCreatePr: false,
                permissionModeOverride: "ask" as const,
              }
            : {}),
        });

        if (!ownsSubmission()) return false;
        const serverStartedWorkflow = Boolean(
          workflowRunId || initialWorkflowScheduled,
        );

        const startFallbackWorkflow =
          !serverStartedWorkflow && !initialMessageAccepted;
        if (startFallbackWorkflow) {
          await startInitialChatOnServer({
            sessionId: createdSession.id,
            chatId: chat.id,
            built: { ...built, clientMessageId: initialMessage.id },
          });
        }

        if (!ownsSubmission()) return false;
        rememberInitialUpgradeAttempt(chat.id, initialMessage.id);
        openAcknowledgedChat(chat.id);

        if (!initialMessageAccepted || serverStartedWorkflow) {
          void globalMutate<{
            sessions: SessionWithUnread[];
            archivedCount?: number;
          }>(
            sessionListMatcher,
            (current) => {
              if (!current) return current;
              return {
                ...current,
                sessions: current.sessions.map((s) =>
                  s.id === createdSession.id
                    ? { ...s, hasStreaming: true, latestChatId: chat.id }
                    : s,
                ),
              };
            },
            { revalidate: false },
          );

          void globalMutate<{
            chats?: Array<Record<string, unknown>>;
            defaultModelId?: string | null;
          }>(
            `/api/sessions/${createdSession.id}/chats`,
            (current) => {
              if (!current?.chats) return current;
              return {
                ...current,
                chats: current.chats.map((c) =>
                  c.id === chat.id ? { ...c, isStreaming: true } : c,
                ),
              };
            },
            { revalidate: false },
          );
        }
        if (startFallbackWorkflow) {
          void generateAndApplyInitialTitle({
            sessionId: createdSession.id,
            chatId: chat.id,
            displayText: built.displayText,
            onTitleResolved: (finalTitle) => {
              void globalMutate<{
                sessions: SessionWithUnread[];
                archivedCount?: number;
              }>(
                sessionListMatcher,
                (current) => {
                  if (!current) return current;
                  return {
                    ...current,
                    sessions: current.sessions.map((s) =>
                      s.id === createdSession.id
                        ? { ...s, title: finalTitle }
                        : s,
                    ),
                  };
                },
                { revalidate: false },
              );
            },
          });
        }
        return true;
      } catch (error) {
        if (!ownsSubmission()) return false;
        if (!matchesSubmissionRoute()) restoreComposerFocus.current = false;
        activeSubmission.current = null;
        setCreationPhase("idle");
        toast.error(
          error instanceof Error ? error.message : "Failed to start chat",
        );
        return false;
      }
    },
    [
      composerGate,
      viewerId,
      reviewRunId,
      reviewFixDraft,
      createSession,
      effectiveModelId,
      globalMutate,
      sessionListMatcher,
      isCreating,
      isNewBranch,
      isPaidModelBlockedForFreeUser,
      permissionMode,
      preferences?.autoCommitPush,
      preferences?.autoCreatePr,
      preferences?.defaultSandboxType,
      reasoningEffort,
      router,
      selectedBranch,
      selectedTarget,
    ],
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="bg-background px-3 py-2 select-none">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <SidebarTrigger className="h-7 w-7 shrink-0 cursor-pointer text-muted-foreground hover:text-foreground" />
              </TooltipTrigger>
              <TooltipContent side="bottom">
                Toggle left sidebar · ⌘B
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      </header>

      <div className="flex flex-1 flex-col items-center justify-center px-3 py-6 sm:px-6">
        <div className="relative w-full max-w-3xl space-y-3">
          <div className="mb-3 text-center">
            <h1 className="text-2xl font-medium tracking-tight text-foreground sm:text-3xl">
              {reviewRunId ? "Review fix draft" : "What do you want to build?"}
            </h1>
          </div>

          <div
            ref={composerRegion}
            inert={isCreating || !viewerId}
            aria-busy={isCreating}
            className="space-y-3"
          >
            {/* Clean project / repo picker on left, branch picker on right above composer */}
            {reviewRunId ? (
              <div className="space-y-2 rounded-lg border p-3 text-sm">
                {reviewFixError ? (
                  <p role="alert" className="text-destructive">
                    {reviewFixError}
                  </p>
                ) : reviewFixDraft ? (
                  <>
                    <p className="break-all font-medium">
                      {reviewFixDraft.repoOwner}/{reviewFixDraft.repoName} · PR
                      #{reviewFixDraft.prNumber}
                    </p>
                    <p className="break-all text-xs text-muted-foreground">
                      Branch {reviewFixDraft.branch} · reviewed commit{" "}
                      {reviewFixDraft.selection.expectedHeadSha.slice(0, 12)} ·{" "}
                      {reviewFixDraft.findings.length} finding(s)
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Send uses your model credits and workspace allowance. Ask
                      approvals; no automatic push or PR creation.
                    </p>
                  </>
                ) : viewerId ? (
                  <p role="status" className="text-muted-foreground">
                    Validating review draft…
                  </p>
                ) : null}
                <button
                  className="text-xs underline"
                  type="button"
                  onClick={() => router.replace("/chats")}
                >
                  Leave review draft
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                <NewChatProjectPicker
                  target={selectedTarget}
                  projectGroups={projectGroups}
                  standaloneSessions={standaloneSessions}
                  onSelectTarget={handleSelectTarget}
                  onCreateFolder={createProject}
                  onCreateRepoProject={createRepoProject}
                />
                {selectedTarget.kind === "github" && (
                  <NewChatBranchPicker
                    owner={selectedTarget.repoOwner}
                    repo={selectedTarget.repoName}
                    knownDefaultBranch={selectedTarget.defaultBranch}
                    metadataPending={projectMetadataLoading}
                    selectedBranch={selectedBranch}
                    isNewBranch={isNewBranch}
                    onChange={({ branch, isNewBranch: nextNew }) => {
                      setSelectedBranch(branch);
                      setIsNewBranch(nextNew);
                    }}
                  />
                )}
              </div>
            )}

            {viewerId && (!reviewRunId || reviewFixDraft) ? (
              <ChatComposer
                ref={composerRef}
                isArchived={false}
                isChatInFlight={false}
                isCreatingChat={isCreating}
                hasPendingResponse={false}
                composerGate={composerGate}
                modelId={effectiveModelId}
                allowSnapPilotPreview={!reviewFixDraft}
                reasoningEffort={reasoningEffort}
                modelOptions={modelOptions}
                modelOptionsLoading={modelOptionsLoading}
                isFreeTierLocked={isFreeTierLocked}
                freePlanModelId={freePlanModelId}
                freeTierAllowedModelIds={freeTierAllowedModelIds}
                onModelChange={setSelectedModelId}
                onReasoningEffortChange={setReasoningEffort}
                onUpgradeRequired={() => {
                  router.push("/pricing");
                }}
                permissionMode={reviewFixDraft ? "ask" : permissionMode}
                isTogglingPermissionMode={Boolean(reviewFixDraft)}
                onPermissionModeChange={
                  reviewFixDraft ? () => {} : setPermissionMode
                }
                files={null}
                filesLoading={false}
                skills={null}
                skillsLoading={false}
                pendingQuestions={[]}
                hasPendingQuestion={false}
                onSubmitQuestionAnswers={() => {}}
                onCancelQuestion={() => {}}
                queuedCount={0}
                inboxUnreadCount={0}
                isSendingInbox={false}
                onSubmitMessage={handleSubmitMessage}
                onEnqueueMessage={() => false}
                onSendInboxMessage={async () => false}
                onStopStream={() => {}}
                key={`${viewerId}:${
                  reviewFixDraft
                    ? `${reviewFixDraft.selection.runId}:${reviewFixDraft.selection.findingIndex ?? "all"}`
                    : "new-chat"
                }`}
                initialDraftText={reviewFixDraft?.prompt ?? paramPrompt}
                overlaySlot={
                  composerGate ? (
                    <ChatComposerGateNotice
                      reason={composerGate.reason}
                      transient={composerGate.transient}
                      onRetry={
                        freeTierGate || composerGate.transient
                          ? () => globalMutate("/api/models")
                          : undefined
                      }
                      onViewOptions={
                        !freeTierGate && !composerGate.transient
                          ? () => router.push("/pricing")
                          : undefined
                      }
                      onSwitchToFreeModel={
                        !freeTierGate &&
                        !creditGate?.blocked &&
                        isPaidModelBlockedForFreeUser &&
                        unlockedFreeModelId
                          ? () => setSelectedModelId(unlockedFreeModelId)
                          : undefined
                      }
                    />
                  ) : null
                }
              />
            ) : null}
          </div>
          <p
            role="status"
            aria-live="polite"
            className={
              !viewerId
                ? "px-1 text-xs text-muted-foreground"
                : isCreating && showCreationStatus
                  ? "absolute top-full px-1 text-xs text-muted-foreground"
                  : "sr-only"
            }
          >
            {!viewerId
              ? "Account not verified"
              : creationPhase === "saving"
                ? "Saving chat…"
                : creationPhase === "opening"
                  ? "Opening chat…"
                  : ""}
          </p>
        </div>
      </div>
    </div>
  );
}
