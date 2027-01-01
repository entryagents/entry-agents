"use client";

import type { UseChatHelpers } from "@ai-sdk/react";
import type { SandboxState } from "@entry-agents/sandbox";
import {
  DEFAULT_SANDBOX_PROVIDER,
  isKnownSandboxType,
  USER_SELECTABLE_SANDBOX_TYPES,
} from "@entry-agents/sandbox/registry.js";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useSWRConfig } from "swr";
import { useSessionShellListMatcher } from "@/app/sessions/sessions-shell-context";
import type { ReconnectResponse } from "@/app/api/sandbox/reconnect/route";
import type { SandboxStatusResponse } from "@/app/api/sandbox/status/route";
import {
  acceptWorkspaceNoticeReceipt,
  readWorkspaceNoticeReceipt,
  type WorkspaceNoticeReceipt,
} from "@/lib/sandbox/workspace-notice-receipt";
import {
  bindBoxdConnectionReceipt,
  retainBoxdOnMetadataNoSandbox,
  type BoxdConnectionReceipt,
} from "@/lib/sandbox/connection-observation";
import type { DiffResponse } from "@/app/api/sessions/[sessionId]/diff/route";
import type { FileSuggestion } from "@/app/api/sessions/[sessionId]/files/route";
import type { SkillSuggestion } from "@/app/api/sessions/[sessionId]/skills/route";
import type {
  WebAgentUIMessage,
  WebAgentWorkspaceStatusData,
} from "@/app/types";
import { checkPullRequest } from "@/lib/github/queries/pr";
import {
  useModelOptions,
  type FreeTierGateStatus,
  type CreditGateStatus,
  type UserPlanInfo,
} from "@/hooks/use-model-options";
import { useUserPreferences } from "@/hooks/use-user-preferences";
import { useSession } from "@/hooks/use-session";
import { shouldDeferAutoModelHealing } from "@/lib/model-routing/snap-pilot-ui";
import { useSessionDiff } from "@/hooks/use-session-diff";
import { useSessionFiles } from "@/hooks/use-session-files";
import {
  type SessionGitStatus,
  useSessionGitStatus,
} from "@/hooks/use-session-git-status";
import { useSessionSkills } from "@/hooks/use-session-skills";
import type { Chat, Session } from "@/lib/db/schema";
import {
  type ModelOption,
  withMissingModelOption,
  getDefaultModelOptionId,
} from "@/lib/model-options";
import {
  clearSandboxResumeState,
  clearSandboxState,
  hasPausedSandboxState,
  hasRuntimeSandboxState as hasRuntimeSandboxStateValue,
} from "@/lib/sandbox/utils";
import {
  getTeamRoleModelsSnapshot,
  setTeamRoleModelPin,
  subscribeTeamRoleModels,
} from "@/lib/team/role-models-store";
import {
  type RetryChatStreamOptions,
  useSessionChatRuntime,
} from "./hooks/use-session-chat-runtime";

// Registry-derived: every user-selectable provider is known here without
// this file growing a vendor list. `local` is deliberately excluded -- it
// is a dev/test provider and never a real session.
const KNOWN_SANDBOX_TYPES = USER_SELECTABLE_SANDBOX_TYPES;
type KnownSandboxType = (typeof KNOWN_SANDBOX_TYPES)[number];

function asKnownSandboxType(value: unknown): KnownSandboxType | null {
  if (typeof value !== "string") return null;
  return KNOWN_SANDBOX_TYPES.includes(value as KnownSandboxType)
    ? (value as KnownSandboxType)
    : null;
}

export type SandboxInfo = {
  createdAt: number;
  timeout: number | null;
  currentBranch?: string;
  lifecycleVersion?: number;
};

export type ReconnectionStatus =
  | "idle"
  | "checking"
  | "connected"
  | "failed"
  | "no_sandbox";

export type LifecycleTimingInfo = {
  serverTimeMs: number;
  clockOffsetMs: number;
  state: Session["lifecycleState"] | null;
  lastActivityAtMs: number | null;
  hibernateAfterMs: number | null;
  sandboxExpiresAtMs: number | null;
};

export type SandboxStatusSyncResult = "active" | "no_sandbox" | "unknown";

function toMs(value: Date | null | undefined): number | null {
  return value ? value.getTime() : null;
}

function toPositiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }

  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : null;
}

function resolveContextLimitForModel(
  modelOptions: ModelOption[] | undefined,
  modelId: string | null | undefined,
): number | null {
  if (!modelId) {
    return null;
  }

  const selectedModel = modelOptions?.find((model) => model.id === modelId);
  return toPositiveInteger(selectedModel?.contextWindow);
}

type ChatPageRecord = Omit<Chat, "queuedPrompts">;

type SessionChatContextValue = {
  session: Session;
  chatInfo: ChatPageRecord;
  chat: UseChatHelpers<WebAgentUIMessage>;
  sendExplicitMessage: UseChatHelpers<WebAgentUIMessage>["sendMessage"];
  contextLimit: number | null;
  stopChatStream: () => Promise<boolean>;
  stopLocalChatStream: () => Promise<void>;
  sandboxInfo: SandboxInfo | null;
  workspaceStatus: WebAgentWorkspaceStatusData | null;
  clearWorkspaceStatus: () => void;
  setSandboxInfo: (info: SandboxInfo) => void;
  clearSandboxInfo: () => void;
  archiveSession: () => Promise<void>;
  unarchiveSession: () => Promise<void>;
  updateSessionTitle: (title: string) => Promise<void>;
  updatePermissionMode: (
    permissionModeOverride: "ask" | "autoAccept" | "fullAccess" | null,
  ) => Promise<void>;
  updateAutoCommitPush: (
    autoCommitPushOverride: boolean | null,
  ) => Promise<void>;
  updateAutoCreatePr: (autoCreatePrOverride: boolean | null) => Promise<void>;
  updateChatModel: (modelId: string) => Promise<void>;
  updateChatReasoningEffort: (reasoningEffort: string | null) => Promise<void>;
  teamRoleModels: Record<string, string>;
  updateTeamRoleModel: (role: string, modelId: string | null) => void;
  /** Whether the chat had persisted messages when it was loaded */
  hadInitialMessages: boolean;
  /** The initial message snapshot used for SSR hydration */
  initialMessages: WebAgentUIMessage[];
  /** Diff data (from live sandbox or cache) */
  diff: DiffResponse | null;
  /** Whether diff is loading */
  diffLoading: boolean;
  /** Whether a diff refresh/revalidation is in progress */
  diffRefreshing: boolean;
  /** Diff error message */
  diffError: string | null;
  /** Whether diff data is stale (from cache) */
  diffIsStale: boolean;
  /** When the cached diff was saved */
  diffCachedAt: Date | null;
  /** Trigger a diff refresh */
  refreshDiff: () => Promise<void>;
  /** Git status for the current session workspace */
  gitStatus: SessionGitStatus | null;
  /** Whether git status is loading */
  gitStatusLoading: boolean;
  /** Git status error message */
  gitStatusError: string | null;
  /** Trigger a git status refresh */
  refreshGitStatus: () => Promise<SessionGitStatus | undefined>;
  /** File suggestions from sandbox */
  files: FileSuggestion[] | null;
  /** Whether files are loading */
  filesLoading: boolean;
  /** Files error message */
  filesError: string | null;
  /** Trigger a files refresh */
  refreshFiles: () => Promise<void>;
  /** Skill suggestions from sandbox */
  skills: SkillSuggestion[] | null;
  /** Whether skills are loading */
  skillsLoading: boolean;
  /** Skills error message */
  skillsError: string | null;
  /** Trigger a skills refresh */
  refreshSkills: () => Promise<void>;
  /** Update session snapshot info after saving */
  updateSessionSnapshot: (snapshotUrl: string, snapshotCreatedAt: Date) => void;
  /** Preferred sandbox mode to request when creating a new sandbox */
  preferredSandboxType: string;
  /** Whether the current sandbox mode supports git diff */
  supportsDiff: boolean;
  /** Whether creating a repo is supported for the current sandbox mode */
  supportsRepoCreation: boolean;
  /** Whether session state currently has runtime sandbox data */
  hasRuntimeSandboxState: boolean;
  /** Whether the session currently has a saved snapshot available */
  hasSnapshot: boolean;
  /** Update sandbox type in session state if valid */
  setSandboxTypeFromUnknown: (type: unknown) => void;
  /** Current status of sandbox reconnection attempt */
  reconnectionStatus: ReconnectionStatus;
  /** Latest lifecycle timing snapshot from the server */
  lifecycleTiming: LifecycleTimingInfo;
  workspaceNoticeReceipt: WorkspaceNoticeReceipt | null;
  /** Refresh lifecycle status from DB without probing sandbox connectivity */
  syncSandboxStatus: () => Promise<SandboxStatusSyncResult>;
  /** Attempt to reconnect to an existing sandbox */
  attemptReconnection: () => Promise<ReconnectionStatus>;
  /** Clear a transient chat error and attempt to resume an active stream */
  retryChatStream: (opts?: RetryChatStreamOptions) => boolean;
  /** Timestamp (ms) of the last SSE byte received on the active stream (including keepalives) */
  getLastChunkReceivedAt: () => number;
  /** Timestamp (ms) of the last parsed UIMessageChunk received on the active stream */
  getLastUiChunkReceivedAt: () => number;
  /** Workflow run ID observed on the current SSE response header */
  getActiveWorkflowRunId: () => string | null;
  /** Whether a local POST /api/chat sendMessages request is currently open */
  hasActiveSendMessages: () => boolean;
  isStreamOperationActive: () => boolean;
  /** Whether the client is currently reconnecting to an active stream */
  isReconnecting: boolean;
  /** Update session repo info after creating a repo */
  updateSessionRepo: (info: {
    cloneUrl: string;
    repoOwner: string;
    repoName: string;
    branch: string;
  }) => void;
  /** Update local PR metadata after creating/discovering a PR */
  updateSessionPullRequest: (info: {
    prNumber: number;
    prStatus: "open" | "merged" | "closed";
  }) => void;
  /** Check sandbox branch and look for existing PRs, persisting to DB */
  checkBranchAndPr: () => Promise<void>;
  /** Available model options (base models + variants) */
  modelOptions: ModelOption[];
  /** Whether model options are still loading */
  modelOptionsLoading: boolean;
  /** Free-tier kill switch status for this (non-admin) user, or null if
   * the gate is on / the user is an admin. UX-only signal -- real
   * enforcement is server-side. */
  freeTierGate: FreeTierGateStatus | null;
  /** This user's own credit balance hit zero (free trial spent, or a
   * paid plan ran out mid-cycle), or null if they still have balance /
   * are an admin. UX-only signal, distinct from freeTierGate above --
   * real enforcement is resolveChatModelRuntime + runAgentStep. */
  creditGate: CreditGateStatus | null;
  /** This user's plan (for gating the model picker on Free), or null
   * while loading / for admins. */
  userPlan: UserPlanInfo | null;
  /** The primary model ID unlocked by the admin for Free-plan users (or null if none). */
  freePlanModelId: string | null;
  /** Model IDs unlocked by the admin for Free-plan users. */
  freeTierAllowedModelIds: string[];
};

type SessionChatRuntimeContextValue = Pick<
  SessionChatContextValue,
  | "chat"
  | "sendExplicitMessage"
  | "contextLimit"
  | "stopChatStream"
  | "stopLocalChatStream"
  | "workspaceStatus"
  | "clearWorkspaceStatus"
  | "retryChatStream"
  | "getLastChunkReceivedAt"
  | "getLastUiChunkReceivedAt"
  | "getActiveWorkflowRunId"
  | "hasActiveSendMessages"
  | "isStreamOperationActive"
  | "isReconnecting"
  | "hadInitialMessages"
  | "initialMessages"
>;

type SessionChatWorkspaceContextValue = Pick<
  SessionChatContextValue,
  | "sandboxInfo"
  | "diff"
  | "diffLoading"
  | "diffRefreshing"
  | "diffError"
  | "diffIsStale"
  | "diffCachedAt"
  | "refreshDiff"
  | "gitStatus"
  | "gitStatusLoading"
  | "gitStatusError"
  | "refreshGitStatus"
  | "files"
  | "filesLoading"
  | "filesError"
  | "refreshFiles"
  | "skills"
  | "skillsLoading"
  | "skillsError"
  | "refreshSkills"
>;

type SessionChatMetadataContextValue = Pick<
  SessionChatContextValue,
  | "session"
  | "chatInfo"
  | "setSandboxInfo"
  | "clearSandboxInfo"
  | "archiveSession"
  | "unarchiveSession"
  | "updateSessionTitle"
  | "updatePermissionMode"
  | "updateAutoCommitPush"
  | "updateAutoCreatePr"
  | "updateChatModel"
  | "updateChatReasoningEffort"
  | "teamRoleModels"
  | "updateTeamRoleModel"
  | "updateSessionSnapshot"
  | "preferredSandboxType"
  | "supportsDiff"
  | "supportsRepoCreation"
  | "hasRuntimeSandboxState"
  | "hasSnapshot"
  | "setSandboxTypeFromUnknown"
  | "reconnectionStatus"
  | "lifecycleTiming"
  | "workspaceNoticeReceipt"
  | "syncSandboxStatus"
  | "attemptReconnection"
  | "updateSessionRepo"
  | "updateSessionPullRequest"
  | "checkBranchAndPr"
  | "modelOptions"
  | "modelOptionsLoading"
  | "freeTierGate"
  | "creditGate"
  | "userPlan"
  | "freePlanModelId"
  | "freeTierAllowedModelIds"
>;

const SessionChatRuntimeContext = createContext<
  SessionChatRuntimeContextValue | undefined
>(undefined);

const SessionChatWorkspaceContext = createContext<
  SessionChatWorkspaceContextValue | undefined
>(undefined);

const SessionChatMetadataContext = createContext<
  SessionChatMetadataContextValue | undefined
>(undefined);

// Keep sandbox connection state across chat route transitions in the same session.
// This avoids flicker/loading indicators when switching chats that share one sandbox.
const sandboxInfoCache = new Map<string, SandboxInfo>();

type SessionChatProviderProps = {
  session: Session;
  chat: ChatPageRecord;
  initialMessages: WebAgentUIMessage[];
  initialModelOptions: ModelOption[];
  children: ReactNode;
};

interface SessionsResponse {
  sessions: (Session & { hasUnread?: boolean })[];
}

export function SessionChatProvider({
  session: initialSession,
  chat: initialChat,
  initialMessages,
  initialModelOptions,
  children,
}: SessionChatProviderProps) {
  const { mutate } = useSWRConfig();
  const sessionListMatcher = useSessionShellListMatcher();
  const sessionId = initialSession.id;
  const [sessionRecord, setSessionRecord] = useState<Session>(initialSession);
  const [chatInfo, setChatInfo] = useState<ChatPageRecord>(initialChat);
  const [hasSnapshotState, setHasSnapshotState] = useState<boolean>(
    !hasRuntimeSandboxStateValue(initialSession.sandboxState) &&
      (hasPausedSandboxState(initialSession.sandboxState) ||
        !!initialSession.snapshotUrl),
  );
  const {
    modelOptions: allModelOptions,
    loading: modelOptionsLoadingFromApi,
    freeTierGate,
    creditGate,
    userPlan,
    freePlanModelId,
    freeTierAllowedModelIds,
    snapPilotPreviewAccountId,
    modelCatalogResolving,
    modelCatalogFailed,
  } = useModelOptions({
    initialModelOptions,
  });
  const {
    session: viewerAuth,
    loading: viewerAuthLoading,
    error: viewerAuthError,
    isAdmin: viewerAdmin,
  } = useSession();
  const viewerAccountId = viewerAuth?.user?.id;
  const { preferences: userPrefs } = useUserPreferences();
  const enabledModelIds = userPrefs?.enabledModelIds;
  const baseModelOptions = useMemo(() => {
    if (!enabledModelIds || enabledModelIds.length === 0) {
      return allModelOptions;
    }
    const enabledSet = new Set(enabledModelIds);
    return allModelOptions.filter(
      (option) => enabledSet.has(option.id) || option.id === chatInfo.modelId,
    );
  }, [allModelOptions, enabledModelIds, chatInfo.modelId]);
  const modelOptions = useMemo(
    () => withMissingModelOption(baseModelOptions, chatInfo.modelId),
    [baseModelOptions, chatInfo.modelId],
  );

  const modelOptionsLoading =
    modelOptions.length === 0 && modelOptionsLoadingFromApi;
  const contextLimit = useMemo(
    () => resolveContextLimitForModel(modelOptions, chatInfo.modelId ?? null),
    [modelOptions, chatInfo.modelId],
  );
  const hadInitialMessages = initialMessages.length > 0;
  const {
    chat,
    sendExplicitMessage,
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
    clearWorkspaceStatus,
  } = useSessionChatRuntime({
    sessionId: sessionRecord.id,
    chatId: chatInfo.id,
    initialMessages,
    initialChatActiveStreamId: initialChat.activeStreamId,
    initialChatStatus: initialChat.status,
    contextLimit,
  });

  const isBoxdSession =
    sessionRecord.sandboxState?.type === "boxd" ||
    (!sessionRecord.sandboxState && DEFAULT_SANDBOX_PROVIDER === "boxd");
  // Cached timers are not evidence of provider reachability on page entry.
  const connectionRef = useRef({
    sessionId,
    epoch: 0,
    version: initialSession.lifecycleVersion,
    proof: null as BoxdConnectionReceipt | null,
    lastProbeVersion: null as number | null,
    lastProbeAt: 0,
  });
  if (connectionRef.current.sessionId !== sessionId) {
    connectionRef.current = {
      sessionId,
      epoch: 0,
      version: initialSession.lifecycleVersion,
      proof: null,
      lastProbeVersion: null,
      lastProbeAt: 0,
    };
  }
  const [sandboxInfo, setSandboxInfoState] = useState<SandboxInfo | null>(() =>
    isBoxdSession ? null : (sandboxInfoCache.get(sessionId) ?? null),
  );

  const setSandboxInfo = useCallback(
    (info: SandboxInfo) => {
      const observation = connectionRef.current;
      observation.epoch++;
      const version = info.lifecycleVersion;
      observation.proof =
        typeof version === "number" &&
        Number.isSafeInteger(version) &&
        version >= observation.version
          ? { sessionId, lifecycleVersion: version }
          : null;
      if (observation.proof) {
        observation.version = observation.proof.lifecycleVersion;
        observation.lastProbeVersion = observation.version;
        observation.lastProbeAt = Date.now();
      } else {
        observation.lastProbeVersion = null;
      }
      if (isBoxdSession && !observation.proof) {
        setSandboxInfoState(null);
        sandboxInfoCache.delete(sessionId);
        setReconnectionStatus("idle");
        return;
      }
      setReconnectionStatus("connected");
      setSandboxInfoState(info);
      sandboxInfoCache.set(sessionId, info);
    },
    [sessionId, isBoxdSession],
  );

  const clearSandboxInfo = useCallback(() => {
    connectionRef.current.epoch++;
    connectionRef.current.proof = null;
    setSandboxInfoState(null);
    sandboxInfoCache.delete(sessionId);
    setSessionRecord((prev) => ({
      ...prev,
      sandboxState: clearSandboxState(prev.sandboxState),
    }));
  }, [sessionId]);

  const [reconnectionStatus, setReconnectionStatus] =
    useState<ReconnectionStatus>(() =>
      !isBoxdSession && sandboxInfoCache.has(sessionId) ? "connected" : "idle",
    );
  const statusSyncRef = useRef<{
    lastAt: number;
    inFlight: Promise<SandboxStatusSyncResult> | null;
    lastResult: SandboxStatusSyncResult;
  }>({
    lastAt: 0,
    inFlight: null,
    lastResult: "unknown",
  });
  const [workspaceNoticeReceipt, setWorkspaceNoticeReceipt] =
    useState<WorkspaceNoticeReceipt | null>(null);
  const [lifecycleTiming, setLifecycleTiming] = useState<LifecycleTimingInfo>(
    () => {
      const serverTimeMs = Date.now();
      return {
        serverTimeMs,
        clockOffsetMs: 0,
        state: initialSession.lifecycleState ?? null,
        lastActivityAtMs: toMs(initialSession.lastActivityAt),
        hibernateAfterMs: toMs(initialSession.hibernateAfter),
        sandboxExpiresAtMs: toMs(initialSession.sandboxExpiresAt),
      };
    },
  );

  const applyLifecycleTiming = useCallback(
    (
      lifecycle: ReconnectResponse["lifecycle"] | null | undefined,
      fallbackState?: Session["lifecycleState"] | null,
    ) => {
      const localNow = Date.now();
      if (!lifecycle) {
        setLifecycleTiming((prev) => ({
          ...prev,
          serverTimeMs: localNow,
          clockOffsetMs: 0,
          state: fallbackState ?? prev.state,
        }));
        return;
      }

      const serverTimeMs = lifecycle.serverTime;
      const clockOffsetMs = serverTimeMs - localNow;
      const state =
        (lifecycle.state as Session["lifecycleState"] | null) ?? null;

      setLifecycleTiming({
        serverTimeMs,
        clockOffsetMs,
        state,
        lastActivityAtMs: lifecycle.lastActivityAt,
        hibernateAfterMs: lifecycle.hibernateAfter,
        sandboxExpiresAtMs: lifecycle.sandboxExpiresAt,
      });

      setSessionRecord((prev) => ({
        ...prev,
        lifecycleState: state,
        lastActivityAt: lifecycle.lastActivityAt
          ? new Date(lifecycle.lastActivityAt)
          : null,
        hibernateAfter: lifecycle.hibernateAfter
          ? new Date(lifecycle.hibernateAfter)
          : null,
        sandboxExpiresAt: lifecycle.sandboxExpiresAt
          ? new Date(lifecycle.sandboxExpiresAt)
          : null,
      }));
    },
    [],
  );

  const attemptReconnection =
    useCallback(async (): Promise<ReconnectionStatus> => {
      const observation = connectionRef.current;
      const epoch = ++observation.epoch;
      const owns = () =>
        connectionRef.current === observation && observation.epoch === epoch;
      const unverified = (): ReconnectionStatus => {
        if (!owns()) return "failed";
        observation.epoch++;
        observation.proof = null;
        setSandboxInfoState(null);
        sandboxInfoCache.delete(sessionId);
        setReconnectionStatus("failed");
        return "failed";
      };
      if (isBoxdSession) {
        observation.proof = null;
        observation.lastProbeVersion = observation.version;
        observation.lastProbeAt = Date.now();
      }
      setReconnectionStatus("checking");

      try {
        const response = await fetch(
          `/api/sandbox/reconnect?sessionId=${sessionRecord.id}`,
        );

        if (!owns()) return "failed";
        if (!response.ok) {
          if (isBoxdSession) return unverified();
          console.error("Reconnection request failed:", response.status);
          setReconnectionStatus("failed");
          return "failed";
        }

        const data = (await response.json()) as ReconnectResponse;
        if (!owns()) return "failed";
        if (isBoxdSession || data.status === "unverified") {
          const version = data.lifecycleVersion;
          if (
            typeof version !== "number" ||
            !Number.isSafeInteger(version) ||
            version < observation.version
          )
            return unverified();
          observation.version = version;
          observation.lastProbeVersion = version;
          setSessionRecord((prev) => ({
            ...prev,
            lifecycleVersion: Math.max(prev.lifecycleVersion, version),
          }));
          if (
            data.status === "unverified" ||
            data.status === "expired" ||
            data.status === "not_found"
          ) {
            if (data.hasSnapshot) setHasSnapshotState(true);
            applyLifecycleTiming(data.lifecycle);
            return unverified();
          }
          if (data.status === "connected")
            observation.proof = { sessionId, lifecycleVersion: version };
          else observation.proof = null;
          observation.epoch++;
        }
        setHasSnapshotState(data.hasSnapshot);
        if (!data.hasSnapshot) {
          setSessionRecord((prev) => ({
            ...prev,
            snapshotUrl: null,
            snapshotCreatedAt: null,
          }));
        }
        applyLifecycleTiming(data.lifecycle);

        if (data.status === "connected") {
          // Calculate timeout from expiresAt if available, otherwise sandbox has no timeout
          const now = Date.now();
          const timeout = data.expiresAt ? data.expiresAt - now : null;
          const nextSandboxInfo = {
            createdAt: now,
            timeout,
          };
          setSandboxInfoState(nextSandboxInfo);
          sandboxInfoCache.set(sessionId, nextSandboxInfo);
          setReconnectionStatus("connected");
          return "connected";
        }

        if (data.status === "no_sandbox" || data.status === "expired") {
          setSandboxInfoState(null);
          sandboxInfoCache.delete(sessionId);
          setSessionRecord((prev) => ({
            ...prev,
            sandboxState:
              isBoxdSession || !data.hasSnapshot
                ? clearSandboxResumeState(prev.sandboxState)
                : clearSandboxState(prev.sandboxState),
          }));
          setReconnectionStatus("no_sandbox");
          return "no_sandbox";
        }

        setSandboxInfoState(null);
        sandboxInfoCache.delete(sessionId);
        setSessionRecord((prev) => ({
          ...prev,
          sandboxState: clearSandboxState(prev.sandboxState),
        }));
        setReconnectionStatus("failed");
        return "failed";
      } catch (error) {
        if (!owns()) return "failed";
        if (isBoxdSession) return unverified();
        console.error("Failed to reconnect to sandbox:", error);
        setSandboxInfoState(null);
        applyLifecycleTiming(null, "failed");
        setReconnectionStatus("failed");
        return "failed";
      }
    }, [sessionRecord.id, sessionId, applyLifecycleTiming, isBoxdSession]);

  const syncSandboxStatus =
    useCallback(async (): Promise<SandboxStatusSyncResult> => {
      const THROTTLE_MS = 5_000;
      const now = Date.now();

      if (statusSyncRef.current.inFlight) {
        return statusSyncRef.current.inFlight;
      }
      if (now - statusSyncRef.current.lastAt < THROTTLE_MS) {
        return statusSyncRef.current.lastResult;
      }

      const observation = connectionRef.current;
      const epoch = observation.epoch;
      const run = (async (): Promise<SandboxStatusSyncResult> => {
        try {
          const response = await fetch(
            `/api/sandbox/status?sessionId=${sessionRecord.id}`,
          );
          if (!response.ok) {
            return "unknown";
          }

          const data = (await response.json()) as SandboxStatusResponse;
          if (
            connectionRef.current !== observation ||
            observation.epoch !== epoch
          )
            return "unknown";
          const boxd =
            isBoxdSession || data.boxdReferenceRetained !== undefined;
          if (boxd) {
            if (
              !Number.isSafeInteger(data.lifecycleVersion) ||
              data.lifecycleVersion < observation.version
            )
              return "unknown";
            observation.version = data.lifecycleVersion;
            setSessionRecord((prev) => ({
              ...prev,
              lifecycleVersion: Math.max(
                prev.lifecycleVersion,
                data.lifecycleVersion,
              ),
            }));
          }
          const receipt = readWorkspaceNoticeReceipt(
            data,
            sessionRecord.id,
            now,
          );
          if (receipt)
            setWorkspaceNoticeReceipt((previous) =>
              acceptWorkspaceNoticeReceipt(previous, receipt),
            );
          const retained =
            boxd &&
            (data.boxdProbeBlocked === true ||
              retainBoxdOnMetadataNoSandbox(
                data,
                sessionRecord.sandboxState?.type === "boxd" &&
                  Boolean(
                    sessionRecord.sandboxState.machineId ||
                    sessionRecord.sandboxState.machineName,
                  ),
              ));
          const recordedBackup =
            data.hasSnapshot ||
            data.workspaceBackup?.verification === "verified" ||
            data.workspaceBackup?.verification === "legacy";
          if (
            !boxd ||
            recordedBackup ||
            (data.status === "no_sandbox" &&
              !retained &&
              data.workspaceBackup?.verification === "none")
          ) {
            setHasSnapshotState(recordedBackup);
          }
          if (
            !recordedBackup &&
            (!boxd ||
              (data.status === "no_sandbox" &&
                !retained &&
                data.workspaceBackup?.verification === "none"))
          ) {
            setSessionRecord((prev) => ({
              ...prev,
              snapshotUrl: null,
              snapshotCreatedAt: null,
            }));
          }
          applyLifecycleTiming(data.lifecycle);

          if (data.status === "no_sandbox") {
            observation.proof = null;
            setSandboxInfoState(null);
            sandboxInfoCache.delete(sessionId);
            if (retained) {
              setReconnectionStatus((prev) =>
                prev === "checking" ? prev : "failed",
              );
              return "unknown";
            }
            setSessionRecord((prev) => ({
              ...prev,
              sandboxState:
                !boxd && data.hasSnapshot
                  ? clearSandboxState(prev.sandboxState)
                  : clearSandboxResumeState(prev.sandboxState),
            }));
            setReconnectionStatus((prev) =>
              prev === "checking" ? prev : "no_sandbox",
            );
            return "no_sandbox";
          }

          if (boxd) {
            const bound = bindBoxdConnectionReceipt(
              observation.proof,
              sessionId,
              data.lifecycleVersion,
            );
            if (!bound) {
              const hadProof = Boolean(observation.proof);
              observation.proof = null;
              if (hadProof) {
                setSandboxInfoState(null);
                sandboxInfoCache.delete(sessionId);
              }
              // New admission or a transient failure can become reachable
              // without changing the generation. Retry passively at most
              // once per minute for an unchanged version while metadata is active.
              if (
                !data.boxdProbeBlocked &&
                (observation.lastProbeVersion !== data.lifecycleVersion ||
                  Date.now() - observation.lastProbeAt >= 60_000)
              ) {
                setReconnectionStatus((prev) =>
                  prev === "checking" ? prev : "idle",
                );
              }
              return "unknown";
            }
            observation.proof = bound;
          }
          setSandboxInfoState((prev) => {
            const expiresAtMs = data.lifecycle.sandboxExpiresAt;
            if (expiresAtMs !== null) {
              const currentExpiresAt =
                prev && prev.timeout !== null
                  ? prev.createdAt + prev.timeout
                  : null;
              if (
                currentExpiresAt !== null &&
                Math.abs(currentExpiresAt - expiresAtMs) <= 1_000
              ) {
                return prev;
              }

              const nextTimeout = Math.max(0, expiresAtMs - Date.now());
              const nextSandboxInfo = {
                createdAt: Date.now(),
                timeout: nextTimeout,
              };
              sandboxInfoCache.set(sessionId, nextSandboxInfo);
              return nextSandboxInfo;
            }

            if (prev && prev.timeout === null) {
              return prev;
            }

            const nextSandboxInfo = {
              createdAt: Date.now(),
              timeout: null,
            };
            sandboxInfoCache.set(sessionId, nextSandboxInfo);
            return nextSandboxInfo;
          });
          setReconnectionStatus((prev) =>
            prev === "checking" ? prev : "connected",
          );
          return "active";
        } catch {
          // Best-effort poll; keep last known state on transient errors.
          return "unknown";
        }
      })();

      statusSyncRef.current.inFlight = run;

      try {
        const result = await run;
        statusSyncRef.current.lastAt = Date.now();
        statusSyncRef.current.lastResult = result;
        return result;
      } finally {
        statusSyncRef.current.inFlight = null;
      }
    }, [
      sessionRecord.id,
      sessionRecord.sandboxState,
      sessionId,
      applyLifecycleTiming,
      isBoxdSession,
    ]);

  const updateSessionRepo = useCallback(
    (info: {
      cloneUrl: string;
      repoOwner: string;
      repoName: string;
      branch: string;
    }) => {
      setSessionRecord((prev) => ({
        ...prev,
        cloneUrl: info.cloneUrl,
        repoOwner: info.repoOwner,
        repoName: info.repoName,
        branch: info.branch,
      }));
    },
    [],
  );

  const updateSessionPullRequest = useCallback(
    (info: { prNumber: number; prStatus: "open" | "merged" | "closed" }) => {
      setSessionRecord((prev) => ({
        ...prev,
        prNumber: info.prNumber,
        prStatus: info.prStatus,
      }));

      void mutate<SessionsResponse>(
        sessionListMatcher,
        (current) =>
          current
            ? {
                ...current,
                sessions: current.sessions.map((s) =>
                  s.id === sessionId
                    ? {
                        ...s,
                        prNumber: info.prNumber,
                        prStatus: info.prStatus,
                      }
                    : s,
                ),
              }
            : current,
        { revalidate: false },
      );
    },
    [mutate, sessionId, sessionListMatcher],
  );

  const checkBranchAndPr = useCallback(async () => {
    // Only check if the session has repo info. While provisioning, the server
    // action returns the current DB metadata without touching the sandbox.
    if (!sessionRecord.repoOwner || !sessionRecord.repoName) return;

    try {
      const data = await checkPullRequest({ sessionId: sessionRecord.id });
      const nextPrFields =
        data.prNumber && data.prStatus
          ? { prNumber: data.prNumber, prStatus: data.prStatus }
          : { prNumber: null, prStatus: null };

      // Update local session state with branch and PR info
      setSessionRecord((prev) => ({
        ...prev,
        ...(data.branch ? { branch: data.branch } : {}),
        ...nextPrFields,
      }));

      // Optimistically update the sessions list cache so sidebar reflects changes
      void mutate<SessionsResponse>(
        sessionListMatcher,
        (current) =>
          current
            ? {
                ...current,
                sessions: current.sessions.map((s) =>
                  s.id === sessionId
                    ? {
                        ...s,
                        ...(data.branch ? { branch: data.branch } : {}),
                        ...nextPrFields,
                      }
                    : s,
                ),
              }
            : current,
        { revalidate: false },
      );
    } catch (error) {
      console.error("Failed to check branch/PR:", error);
    }
  }, [
    sessionRecord.id,
    sessionRecord.repoOwner,
    sessionRecord.repoName,
    mutate,
    sessionListMatcher,
    sessionId,
  ]);

  // When entering a session on a branch that already has a PR, hydrate PR
  // metadata as soon as we know the sandbox is connected so the header action
  // reflects existing PR state immediately.
  useEffect(() => {
    if (sessionRecord.prNumber != null) return;
    if (!sessionRecord.repoOwner || !sessionRecord.repoName) return;
    if (reconnectionStatus !== "connected") return;

    void checkBranchAndPr();
  }, [
    sessionRecord.prNumber,
    sessionRecord.repoOwner,
    sessionRecord.repoName,
    reconnectionStatus,
    checkBranchAndPr,
  ]);

  const updateSessionSnapshot = useCallback(
    (snapshotUrl: string, snapshotCreatedAt: Date) => {
      setHasSnapshotState(true);
      setSessionRecord((prev) => ({ ...prev, snapshotUrl, snapshotCreatedAt }));
    },
    [],
  );

  const setSandboxTypeFromUnknown = useCallback((type: unknown) => {
    const sandboxType = asKnownSandboxType(type);
    if (!sandboxType) return;

    setSessionRecord((prev) => {
      if (!prev.sandboxState) {
        return {
          ...prev,
          sandboxState: { type: sandboxType } as SandboxState,
        };
      }
      return {
        ...prev,
        sandboxState: {
          ...prev.sandboxState,
          type: sandboxType,
        } as SandboxState,
      };
    });
  }, []);

  const preferredSandboxType =
    asKnownSandboxType(sessionRecord.sandboxState?.type) ??
    DEFAULT_SANDBOX_PROVIDER;
  // Git-backed UI features (diff view, repo creation) are a property of
  // "a registered provider runs this session", not of a specific vendor.
  const supportsDiff =
    sessionRecord.sandboxState?.type === undefined ||
    isKnownSandboxType(sessionRecord.sandboxState.type);
  const supportsRepoCreation =
    sessionRecord.sandboxState?.type === undefined ||
    isKnownSandboxType(sessionRecord.sandboxState.type);
  const hasRuntimeSandboxState = hasRuntimeSandboxStateValue(
    sessionRecord.sandboxState,
  );
  const hasSnapshot =
    !hasRuntimeSandboxState &&
    (hasSnapshotState ||
      hasPausedSandboxState(sessionRecord.sandboxState) ||
      !!sessionRecord.snapshotUrl);

  // Use SWR hooks for diff and files
  const sandboxConnected = sandboxInfo !== null;

  // Note: cachedDiff is stored as jsonb and cast to DiffResponse without runtime validation.
  // This is safe as long as the schema is only written by our own diff route.
  const {
    diff,
    isLoading: diffLoading,
    isValidating: diffRefreshing,
    error: diffError,
    isStale: diffIsStale,
    cachedAt: diffCachedAt,
    refresh: refreshDiffSWR,
  } = useSessionDiff(sessionRecord.id, sandboxConnected, {
    initialData: initialSession.cachedDiff as DiffResponse | null,
    initialCachedAt: initialSession.cachedDiffUpdatedAt ?? null,
  });

  const {
    gitStatus,
    isLoading: gitStatusLoading,
    error: gitStatusError,
    refresh: refreshGitStatusSWR,
  } = useSessionGitStatus(sessionRecord.id, sandboxConnected);

  const {
    files,
    isLoading: filesLoading,
    error: filesError,
    refresh: refreshFilesSWR,
  } = useSessionFiles(sessionRecord.id, sandboxConnected);

  const {
    skills,
    isLoading: skillsLoading,
    error: skillsError,
    refresh: refreshSkillsSWR,
  } = useSessionSkills(sessionRecord.id, sandboxConnected);

  // Update local session state when fresh diff data is received from the live sandbox.
  // This ensures cachedDiff is available when the sandbox disconnects.
  useEffect(() => {
    if (diff && !diffIsStale && !diffError && !diffLoading && !diffRefreshing) {
      setSessionRecord((prev) => ({
        ...prev,
        cachedDiff: diff,
        cachedDiffUpdatedAt: new Date(),
      }));
    }
  }, [diff, diffIsStale, diffError, diffLoading, diffRefreshing]);

  const refreshDiff = useCallback(async () => {
    await refreshDiffSWR();
  }, [refreshDiffSWR]);

  const refreshGitStatus = useCallback(async () => {
    return refreshGitStatusSWR();
  }, [refreshGitStatusSWR]);

  const refreshFiles = useCallback(async () => {
    await refreshFilesSWR();
  }, [refreshFilesSWR]);

  const refreshSkills = useCallback(async () => {
    await refreshSkillsSWR();
  }, [refreshSkillsSWR]);

  const archiveSession = useCallback(async () => {
    const previousSession = sessionRecord;
    const optimisticSession: Session = {
      ...sessionRecord,
      status: "archived",
    };

    setSessionRecord(optimisticSession);
    await mutate<SessionsResponse>(
      sessionListMatcher,
      (current) =>
        current
          ? {
              ...current,
              sessions: current.sessions.map((s) =>
                s.id === sessionRecord.id
                  ? { ...optimisticSession, hasUnread: s.hasUnread }
                  : s,
              ),
            }
          : current,
      { revalidate: false },
    );

    const res = await fetch(`/api/sessions/${sessionRecord.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "archived" }),
    });

    const data = (await res.json()) as { session?: Session; error?: string };

    if (!res.ok) {
      setSessionRecord(previousSession);
      await mutate<SessionsResponse>(
        sessionListMatcher,
        (current) =>
          current
            ? {
                ...current,
                sessions: current.sessions.map((s) =>
                  s.id === sessionRecord.id
                    ? { ...previousSession, hasUnread: s.hasUnread }
                    : s,
                ),
              }
            : current,
        { revalidate: false },
      );
      throw new Error(data.error ?? "Failed to archive session");
    }

    const nextSession = data.session ?? optimisticSession;
    setSessionRecord(nextSession);
    await mutate<SessionsResponse>(
      sessionListMatcher,
      (current) =>
        current
          ? {
              ...current,
              sessions: current.sessions.map((s) =>
                s.id === sessionRecord.id
                  ? { ...nextSession, hasUnread: s.hasUnread }
                  : s,
              ),
            }
          : current,
      { revalidate: true },
    );
  }, [sessionRecord, mutate, sessionListMatcher]);

  const unarchiveSession = useCallback(async () => {
    // Wait for server confirmation before updating local state so that
    // sandbox-related effects (reconnect probe, auto-restore, auto-create)
    // don't fire until the server has actually reset the session.
    const res = await fetch(`/api/sessions/${sessionRecord.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "running" }),
    });

    const data = (await res.json()) as { session?: Session; error?: string };

    if (!res.ok) {
      throw new Error(data.error ?? "Failed to unarchive session");
    }

    const nextSession: Session = data.session ?? {
      ...sessionRecord,
      status: "running",
      lifecycleState: null,
    };
    setSessionRecord(nextSession);
    await mutate<SessionsResponse>(
      sessionListMatcher,
      (current) =>
        current
          ? {
              ...current,
              sessions: current.sessions.map((s) =>
                s.id === sessionRecord.id
                  ? { ...nextSession, hasUnread: s.hasUnread }
                  : s,
              ),
            }
          : current,
      { revalidate: true },
    );
  }, [sessionRecord, mutate, sessionListMatcher]);

  const updateSessionTitle = useCallback(
    async (title: string) => {
      const res = await fetch(`/api/sessions/${sessionRecord.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });

      const data = (await res.json()) as { session?: Session; error?: string };

      if (!res.ok) {
        throw new Error(data.error ?? "Failed to update session title");
      }

      const nextSession = data.session ?? { ...sessionRecord, title };
      setSessionRecord(nextSession);
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("entry:session-title-updated", {
            detail: { sessionId: sessionRecord.id, title: nextSession.title },
          }),
        );
      }
      await mutate<SessionsResponse>(
        sessionListMatcher,
        (current) =>
          current
            ? {
                ...current,
                sessions: current.sessions.map((s) =>
                  s.id === sessionRecord.id ? { ...s, ...nextSession } : s,
                ),
              }
            : current,
        { revalidate: false },
      );
    },
    [sessionRecord, mutate, sessionListMatcher],
  );

  const updatePermissionMode = useCallback(
    async (
      permissionModeOverride: "ask" | "autoAccept" | "fullAccess" | null,
    ) => {
      const res = await fetch(`/api/sessions/${sessionRecord.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          permissionModeOverride,
        }),
      });

      const data = (await res.json()) as { session?: Session; error?: string };

      if (!res.ok) {
        throw new Error(data.error ?? "Failed to update permission mode");
      }

      const nextSession = data.session ?? {
        ...sessionRecord,
        permissionModeOverride,
      };
      setSessionRecord(nextSession);
    },
    [sessionRecord],
  );

  // Per-session override for auto-commit-and-push / auto-create-PR. Read
  // live every turn in app/workflows/chat.ts (buildChatRunOptions), so
  // toggling this takes effect starting with the very next message --
  // no need to restart the session. Pass null to clear the override and
  // fall back to the user's default preference.
  const updateAutoCommitPush = useCallback(
    async (autoCommitPushOverride: boolean | null) => {
      const res = await fetch(`/api/sessions/${sessionRecord.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoCommitPushOverride }),
      });

      const data = (await res.json()) as { session?: Session; error?: string };

      if (!res.ok) {
        throw new Error(data.error ?? "Failed to update auto-commit setting");
      }

      setSessionRecord(
        data.session ?? { ...sessionRecord, autoCommitPushOverride },
      );
    },
    [sessionRecord],
  );

  const updateAutoCreatePr = useCallback(
    async (autoCreatePrOverride: boolean | null) => {
      const res = await fetch(`/api/sessions/${sessionRecord.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoCreatePrOverride }),
      });

      const data = (await res.json()) as { session?: Session; error?: string };

      if (!res.ok) {
        throw new Error(data.error ?? "Failed to update auto-PR setting");
      }

      setSessionRecord(
        data.session ?? { ...sessionRecord, autoCreatePrOverride },
      );
    },
    [sessionRecord],
  );

  const latestChatSettingsVersionRef = useRef(0);

  const updateChatModel = useCallback(
    async (modelId: string) => {
      const version = ++latestChatSettingsVersionRef.current;
      let previousModelId: string | null = null;
      setChatInfo((prev) => {
        previousModelId = prev.modelId;
        return { ...prev, modelId };
      });

      const res = await fetch(
        `/api/sessions/${sessionRecord.id}/chats/${chatInfo.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ modelId }),
        },
      );

      const data = (await res.json()) as { chat?: Chat; error?: string };
      if (!res.ok || !data.chat) {
        if (latestChatSettingsVersionRef.current === version) {
          setChatInfo((prev) => ({ ...prev, modelId: previousModelId }));
        }
        throw new Error(data.error ?? "Failed to update chat model");
      }

      if (latestChatSettingsVersionRef.current === version) {
        setChatInfo(data.chat);
      }
    },
    [sessionRecord.id, chatInfo.id],
  );

  // Self-heal stale / dead model: if the chat was saved on a model that has since
  // been removed from the gateway or disabled by admin, automatically transition
  // this chat to a healthy active model so the user is never stuck sending to a dead route.
  useEffect(() => {
    if (
      !modelOptionsLoadingFromApi &&
      allModelOptions.length > 0 &&
      chatInfo.modelId &&
      !shouldDeferAutoModelHealing({
        modelId: chatInfo.modelId,
        catalogResolving: modelCatalogResolving,
        catalogFailed: modelCatalogFailed,
        authLoading: viewerAuthLoading,
        authFailed: Boolean(viewerAuthError),
        interactive: sessionRecord.kind === "interactive",
        admin: viewerAdmin,
        accountId: viewerAccountId,
        sessionOwnerId: sessionRecord.userId,
        previewAccountId: snapPilotPreviewAccountId,
      }) &&
      !allModelOptions.some((o) => o.id === chatInfo.modelId)
    ) {
      const fallbackId = getDefaultModelOptionId(allModelOptions);
      if (fallbackId) {
        void updateChatModel(fallbackId);
      }
    }
  }, [
    allModelOptions,
    chatInfo.modelId,
    modelOptionsLoadingFromApi,
    sessionRecord.kind,
    sessionRecord.userId,
    snapPilotPreviewAccountId,
    modelCatalogResolving,
    modelCatalogFailed,
    viewerAuthLoading,
    viewerAuthError,
    viewerAdmin,
    viewerAccountId,
    updateChatModel,
  ]);

  const updateChatReasoningEffort = useCallback(
    async (reasoningEffort: string | null) => {
      const version = ++latestChatSettingsVersionRef.current;
      let previousEffort: string | null = null;
      setChatInfo((prev) => {
        previousEffort = prev.reasoningEffort;
        return { ...prev, reasoningEffort };
      });

      const res = await fetch(
        `/api/sessions/${sessionRecord.id}/chats/${chatInfo.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reasoningEffort }),
        },
      );

      const data = (await res.json()) as { chat?: Chat; error?: string };
      if (!res.ok || !data.chat) {
        if (latestChatSettingsVersionRef.current === version) {
          setChatInfo((prev) => ({
            ...prev,
            reasoningEffort: previousEffort,
          }));
        }
        throw new Error(data.error ?? "Failed to update chat reasoning effort");
      }

      if (latestChatSettingsVersionRef.current === version) {
        setChatInfo({
          ...data.chat,
          reasoningEffort: data.chat.reasoningEffort ?? reasoningEffort,
        });
      }
    },
    [sessionRecord.id, chatInfo.id],
  );

  const subscribeRoleModels = useCallback(
    (listener: () => void) => subscribeTeamRoleModels(chatInfo.id, listener),
    [chatInfo.id],
  );
  const getRoleModelsSnapshot = useCallback(
    () => getTeamRoleModelsSnapshot(chatInfo.id),
    [chatInfo.id],
  );
  const teamRoleModels = useSyncExternalStore(
    subscribeRoleModels,
    getRoleModelsSnapshot,
    getRoleModelsSnapshot,
  );
  const updateTeamRoleModel = useCallback(
    (role: string, modelId: string | null) => {
      setTeamRoleModelPin(chatInfo.id, role, modelId);
    },
    [chatInfo.id],
  );

  const runtimeContextValue = useMemo<SessionChatRuntimeContextValue>(
    () => ({
      chat,
      sendExplicitMessage,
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
      clearWorkspaceStatus,
      hadInitialMessages,
      initialMessages,
    }),
    [
      chat,
      sendExplicitMessage,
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
      clearWorkspaceStatus,
      hadInitialMessages,
      initialMessages,
    ],
  );

  const workspaceContextValue = useMemo<SessionChatWorkspaceContextValue>(
    () => ({
      sandboxInfo,
      diff,
      diffLoading,
      diffRefreshing,
      diffError,
      diffIsStale,
      diffCachedAt,
      refreshDiff,
      gitStatus,
      gitStatusLoading,
      gitStatusError,
      refreshGitStatus,
      files,
      filesLoading,
      filesError,
      refreshFiles,
      skills,
      skillsLoading,
      skillsError,
      refreshSkills,
    }),
    [
      sandboxInfo,
      diff,
      diffLoading,
      diffRefreshing,
      diffError,
      diffIsStale,
      diffCachedAt,
      refreshDiff,
      gitStatus,
      gitStatusLoading,
      gitStatusError,
      refreshGitStatus,
      files,
      filesLoading,
      filesError,
      refreshFiles,
      skills,
      skillsLoading,
      skillsError,
      refreshSkills,
    ],
  );

  const metadataContextValue = useMemo<SessionChatMetadataContextValue>(
    () => ({
      session: sessionRecord,
      chatInfo,
      setSandboxInfo,
      clearSandboxInfo,
      archiveSession,
      unarchiveSession,
      updateSessionTitle,
      updatePermissionMode,
      updateAutoCommitPush,
      updateAutoCreatePr,
      updateChatModel,
      updateChatReasoningEffort,
      teamRoleModels,
      updateTeamRoleModel,
      updateSessionSnapshot,
      preferredSandboxType,
      supportsDiff,
      supportsRepoCreation,
      hasRuntimeSandboxState,
      hasSnapshot,
      setSandboxTypeFromUnknown,
      reconnectionStatus,
      lifecycleTiming,
      workspaceNoticeReceipt,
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
    }),
    [
      sessionRecord,
      chatInfo,
      setSandboxInfo,
      clearSandboxInfo,
      archiveSession,
      unarchiveSession,
      updateSessionTitle,
      updatePermissionMode,
      updateAutoCommitPush,
      updateAutoCreatePr,
      updateChatModel,
      updateChatReasoningEffort,
      teamRoleModels,
      updateTeamRoleModel,
      updateSessionSnapshot,
      preferredSandboxType,
      supportsDiff,
      supportsRepoCreation,
      hasRuntimeSandboxState,
      hasSnapshot,
      setSandboxTypeFromUnknown,
      reconnectionStatus,
      lifecycleTiming,
      workspaceNoticeReceipt,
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
    ],
  );

  return (
    <SessionChatRuntimeContext.Provider value={runtimeContextValue}>
      <SessionChatWorkspaceContext.Provider value={workspaceContextValue}>
        <SessionChatMetadataContext.Provider value={metadataContextValue}>
          {children}
        </SessionChatMetadataContext.Provider>
      </SessionChatWorkspaceContext.Provider>
    </SessionChatRuntimeContext.Provider>
  );
}

export function useSessionChatRuntimeContext() {
  const context = useContext(SessionChatRuntimeContext);
  if (!context) {
    throw new Error(
      "useSessionChatRuntimeContext must be used within a SessionChatProvider",
    );
  }
  return context;
}

export function useSessionChatWorkspaceContext() {
  const context = useContext(SessionChatWorkspaceContext);
  if (!context) {
    throw new Error(
      "useSessionChatWorkspaceContext must be used within a SessionChatProvider",
    );
  }
  return context;
}

export function useSessionChatMetadataContext() {
  const context = useContext(SessionChatMetadataContext);
  if (!context) {
    throw new Error(
      "useSessionChatMetadataContext must be used within a SessionChatProvider",
    );
  }
  return context;
}
