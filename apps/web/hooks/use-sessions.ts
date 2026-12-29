"use client";

import type { SandboxType } from "@/components/sandbox-selector-compact";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import useSWR, {
  useSWRConfig,
  type MutatorCallback,
  type MutatorOptions,
} from "swr";
import type { Chat, Session } from "@/lib/db/schema";
import type { VercelProjectSelection } from "@/lib/vercel/types";
import { fetcherNoStore } from "@/lib/swr";
import {
  isSessionListAuthorityError,
  requireSessionListIdentity,
  sessionListCacheKey,
} from "@/lib/sessions/list-cache";
import { filterInteractiveHistory } from "@/lib/sessions/interactive-history";

export type SessionWithUnread = Pick<
  Session,
  | "id"
  | "projectId"
  | "title"
  | "status"
  | "repoOwner"
  | "repoName"
  | "branch"
  | "linesAdded"
  | "linesRemoved"
  | "prNumber"
  | "prStatus"
  | "createdAt"
> & {
  kind?: Session["kind"];
  hasUnread: boolean;
  hasStreaming: boolean;
  latestChatId: string | null;
  lastActivityAt: Session["createdAt"];
};

export interface CreateSessionInput {
  title?: string;
  projectId?: string | null;
  repoOwner?: string;
  repoName?: string;
  branch?: string;
  cloneUrl?: string;
  isNewBranch: boolean;
  sandboxType: SandboxType;
  autoCommitPush: boolean;
  autoCreatePr: boolean;
  permissionModeOverride?: "ask" | "autoAccept" | "fullAccess" | null;
  modelId?: string;
  reasoningEffort?: string | null;
  vercelProject?: VercelProjectSelection | null;
  initialMessage?: import("@/app/types").WebAgentUIMessage;
  reviewFix?: import("@/lib/review/fix-draft").ConfirmedReviewFix;
}

interface SessionsResponse {
  sessions: SessionWithUnread[];
  archivedCount?: number;
}

interface CreateSessionResponse {
  session: Session;
  chat: Chat;
  workflowRunId?: string | null;
  initialWorkflowScheduled?: boolean;
  initialMessageAccepted?: boolean;
}

function cloneSessionsResponse(
  current: SessionsResponse | undefined,
): SessionsResponse | undefined {
  if (!current) {
    return undefined;
  }

  return {
    sessions: current.sessions.map((session) => ({ ...session })),
    archivedCount: current.archivedCount,
  };
}

function mergeSessionWithSummary(
  session: SessionWithUnread,
  updatedSession: Session,
): SessionWithUnread {
  return {
    id: updatedSession.id,
    projectId: updatedSession.projectId,
    kind: updatedSession.kind,
    title: updatedSession.title,
    status: updatedSession.status,
    repoOwner: updatedSession.repoOwner,
    repoName: updatedSession.repoName,
    branch: updatedSession.branch,
    linesAdded: updatedSession.linesAdded,
    linesRemoved: updatedSession.linesRemoved,
    prNumber: updatedSession.prNumber,
    prStatus: updatedSession.prStatus,
    createdAt: updatedSession.createdAt,
    hasUnread: session.hasUnread,
    hasStreaming: session.hasStreaming,
    latestChatId: session.latestChatId,
    lastActivityAt: session.lastActivityAt,
  };
}

export function useSessions(options?: {
  enabled?: boolean;
  includeArchived?: boolean;
  viewerId?: string | null;
  initialData?: SessionsResponse & { userId: string };
}) {
  const viewerId = options?.viewerId ?? null;
  const enabled = (options?.enabled ?? true) && Boolean(viewerId);
  const liveViewerRef = useRef(enabled ? viewerId : null);
  useEffect(() => {
    liveViewerRef.current = enabled ? viewerId : null;
    return () => {
      liveViewerRef.current = null;
    };
  }, [enabled, viewerId]);

  const includeArchived = options?.includeArchived ?? true;
  const key = useMemo(
    () => (enabled ? sessionListCacheKey(viewerId, includeArchived) : null),
    [enabled, viewerId, includeArchived],
  );
  const bootstrap = options?.initialData;
  const initialData = useMemo(
    () =>
      bootstrap && viewerId && bootstrap.userId === viewerId
        ? {
            sessions: bootstrap.sessions,
            archivedCount: bootstrap.archivedCount,
          }
        : undefined,
    [bootstrap, viewerId],
  );
  const {
    data: cachedData,
    error,
    isLoading,
  } = useSWR<SessionsResponse>(
    key,
    async ([endpoint, expectedViewer]: readonly [string, string]) => {
      const response = requireSessionListIdentity(
        await fetcherNoStore<SessionsResponse & { userId: string }>(endpoint),
        expectedViewer,
      );
      return {
        sessions: response.sessions,
        archivedCount: response.archivedCount,
      };
    },
    {
      fallbackData: initialData,
      revalidateOnMount: initialData ? false : undefined,
      refreshInterval: (latestData) => {
        const hasStreamingSession = latestData?.sessions.some(
          (s) => s.hasStreaming,
        );
        // Poll quickly while any session is streaming so we detect
        // completion promptly for background-chat notifications.
        // Otherwise poll every 30s to pick up external changes like
        // PR merges delivered via GitHub webhooks.
        return hasStreamingSession ? 3_000 : 30_000;
      },
    },
  );
  const data =
    enabled && !isSessionListAuthorityError(error) ? cachedData : undefined;
  const { mutate: globalMutate } = useSWRConfig();
  // SWR's bound mutate follows its current hook key. Capture the exact
  // account key for asynchronous work begun during this render instead.
  const mutate = useCallback(
    (
      ...args: [
        data?: SessionsResponse | MutatorCallback<SessionsResponse>,
        options?: boolean | MutatorOptions<SessionsResponse>,
      ]
    ) =>
      key
        ? globalMutate<SessionsResponse>(key, ...args)
        : Promise.resolve(undefined),
    [globalMutate, key],
  );

  useEffect(() => {
    if (!enabled || !initialData) {
      return;
    }

    void mutate((current) => current ?? initialData, { revalidate: false });
  }, [enabled, initialData, mutate]);

  const sessions = useMemo(
    () =>
      filterInteractiveHistory(
        data?.sessions ?? [],
        includeArchived ? "all" : "active",
      ),
    [data?.sessions, includeArchived],
  );
  const archivedCount = data?.archivedCount ?? 0;

  const createSession = useCallback(
    async (input: CreateSessionInput) => {
      if (!viewerId || !enabled)
        throw new Error("Session account is unavailable.");
      const previousData = cloneSessionsResponse(data);

      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });

      const responseData = (await res.json()) as {
        session?: Session;
        chat?: Chat;
        workflowRunId?: string | null;
        initialWorkflowScheduled?: boolean;
        initialMessageAccepted?: boolean;
        error?: string;
      };

      if (!res.ok || !responseData.session || !responseData.chat) {
        const message = responseData.error ?? "Failed to create session";
        toast.error(message);
        throw new Error(message);
      }

      const createdSession = responseData.session;
      requireSessionListIdentity(createdSession, viewerId);
      if (liveViewerRef.current !== viewerId) {
        throw new Error("Account changed before session creation completed.");
      }

      const createdChat = responseData.chat;
      const workflowRunId =
        typeof responseData.workflowRunId === "string"
          ? responseData.workflowRunId
          : null;
      const initialWorkflowScheduled = Boolean(
        responseData.initialWorkflowScheduled,
      );
      const initialMessageAccepted = Boolean(
        responseData.initialMessageAccepted,
      );
      const startedStreaming = Boolean(
        workflowRunId ||
        initialWorkflowScheduled ||
        ["queued", "running", "sleeping", "resuming"].includes(
          createdChat.status,
        ),
      );

      void globalMutate(
        `/api/sessions/${createdSession.id}/chats`,
        {
          chats: [
            {
              ...createdChat,
              hasUnread: false,
              isStreaming: startedStreaming,
            },
          ],
          defaultModelId: createdChat.modelId,
        },
        { revalidate: false },
      );

      void mutate(
        (current) => {
          const source = current ?? previousData;

          return {
            sessions: [
              {
                ...createdSession,
                hasUnread: false,
                hasStreaming: startedStreaming,
                latestChatId: createdChat.id,
                lastActivityAt: createdChat.updatedAt,
              },
              ...(source?.sessions ?? []),
            ],
            archivedCount: source?.archivedCount,
          };
        },
        { revalidate: false },
      );

      return {
        session: createdSession,
        chat: createdChat,
        ...(workflowRunId ? { workflowRunId } : {}),
        ...(initialWorkflowScheduled ? { initialWorkflowScheduled: true } : {}),
        ...(initialMessageAccepted ? { initialMessageAccepted: true } : {}),
      } satisfies CreateSessionResponse;
    },
    [data, globalMutate, mutate, viewerId, enabled],
  );

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      const previousData = cloneSessionsResponse(data);

      await mutate(
        (current) => {
          const source = current ?? previousData;
          if (!source) {
            return source;
          }

          return {
            ...source,
            sessions: source.sessions.map((session) =>
              session.id === sessionId ? { ...session, title } : session,
            ),
          };
        },
        { revalidate: false },
      );

      try {
        const res = await fetch(`/api/sessions/${sessionId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title }),
        });

        const responseData = (await res.json()) as {
          session?: Session;
          error?: string;
        };

        if (!res.ok || !responseData.session) {
          throw new Error(responseData.error ?? "Failed to rename session");
        }

        const updatedSession = responseData.session;

        await mutate(
          (current) => {
            if (!current) {
              return current;
            }

            return {
              ...current,
              sessions: current.sessions.map((session) =>
                session.id === sessionId
                  ? mergeSessionWithSummary(session, updatedSession)
                  : session,
              ),
            };
          },
          { revalidate: false },
        );

        return updatedSession;
      } catch (error) {
        if (previousData) {
          await mutate(previousData, { revalidate: false });
        } else {
          void mutate();
        }

        throw error;
      }
    },
    [data, mutate],
  );

  const moveSessionToProject = useCallback(
    async (sessionId: string, projectId: string | null) => {
      const previousData = cloneSessionsResponse(data);

      await mutate(
        (current) => {
          const source = current ?? previousData;
          if (!source) {
            return source;
          }

          return {
            ...source,
            sessions: source.sessions.map((session) =>
              session.id === sessionId ? { ...session, projectId } : session,
            ),
          };
        },
        { revalidate: false },
      );

      try {
        const res = await fetch(`/api/sessions/${sessionId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId }),
        });

        const responseData = (await res.json()) as {
          session?: Session;
          error?: string;
        };

        if (!res.ok || !responseData.session) {
          throw new Error(responseData.error ?? "Failed to move session");
        }

        const updatedSession = responseData.session;

        await mutate(
          (current) => {
            if (!current) {
              return current;
            }

            return {
              ...current,
              sessions: current.sessions.map((session) =>
                session.id === sessionId
                  ? mergeSessionWithSummary(session, updatedSession)
                  : session,
              ),
            };
          },
          { revalidate: false },
        );

        return updatedSession;
      } catch (error) {
        if (previousData) {
          await mutate(previousData, { revalidate: false });
        } else {
          void mutate();
        }

        const message =
          error instanceof Error ? error.message : "Failed to move session";
        toast.error(message);
        throw error;
      }
    },
    [data, mutate],
  );

  const archiveSession = useCallback(
    async (sessionId: string) => {
      const previousData = cloneSessionsResponse(data);
      const sessionToArchive = previousData?.sessions.find(
        (session) => session.id === sessionId,
      );
      const hadSession = Boolean(sessionToArchive);
      const wasArchived = sessionToArchive?.status === "archived";

      await mutate(
        (current) => {
          const source = current ?? previousData;
          if (!source) {
            return source;
          }

          const nextArchivedCount =
            hadSession && !wasArchived
              ? (source.archivedCount ?? 0) + 1
              : source.archivedCount;

          if (!includeArchived) {
            return {
              ...source,
              sessions: source.sessions.filter(
                (session) => session.id !== sessionId,
              ),
              archivedCount: nextArchivedCount,
            };
          }

          return {
            ...source,
            archivedCount: nextArchivedCount,
            sessions: source.sessions.map((session) =>
              session.id === sessionId
                ? { ...session, status: "archived" }
                : session,
            ),
          };
        },
        { revalidate: false },
      );

      try {
        const res = await fetch(`/api/sessions/${sessionId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "archived" }),
        });

        const responseData = (await res.json()) as {
          session?: Session;
          error?: string;
        };

        if (!res.ok) {
          throw new Error(responseData.error ?? "Failed to archive session");
        }

        if (responseData.session) {
          const updatedSession = responseData.session;

          await mutate(
            (current) => {
              if (!current) {
                return current;
              }

              if (!includeArchived) {
                return current;
              }

              return {
                ...current,
                sessions: current.sessions.map((session) =>
                  session.id === sessionId
                    ? mergeSessionWithSummary(session, updatedSession)
                    : session,
                ),
              };
            },
            { revalidate: false },
          );
        }

        return responseData.session;
      } catch (error) {
        if (previousData) {
          await mutate(previousData, { revalidate: false });
        } else {
          void mutate();
        }

        throw error;
      }
    },
    [data, includeArchived, mutate],
  );

  const unarchiveSession = useCallback(
    async (sessionId: string) => {
      const previousData = cloneSessionsResponse(data);
      const nextArchivedCount = Math.max(
        (previousData?.archivedCount ?? 0) - 1,
        0,
      );

      await mutate(
        (current) => {
          const source = current ?? previousData;
          if (!source) {
            return source;
          }

          return {
            ...source,
            archivedCount: nextArchivedCount,
            sessions: includeArchived
              ? source.sessions.map((session) =>
                  session.id === sessionId
                    ? { ...session, status: "running" }
                    : session,
                )
              : source.sessions,
          };
        },
        { revalidate: false },
      );

      // Archiving stops the sandbox in the background (see
      // finalizeArchivedSessionSandbox in lib/sandbox/archive-session.ts),
      // so immediately-after-archiving unarchive attempts can legitimately
      // hit a transient 409 while that background stop is still running.
      // Previously this bubbled straight up to a swallowed console.error
      // in the caller with no retry and no visible feedback -- from the
      // user's perspective the session just silently "re-archived itself"
      // even though the unarchive request had actually just failed.
      // Retry a few times with a short backoff before giving up for real.
      const MAX_ATTEMPTS = 6;
      const RETRY_DELAY_MS = 1500;

      try {
        let lastErrorMessage = "Failed to unarchive session";

        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
          const res = await fetch(`/api/sessions/${sessionId}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "running" }),
          });

          const responseData = (await res.json()) as {
            session?: Session;
            error?: string;
          };

          if (res.ok && responseData.session) {
            const updatedSession = responseData.session;

            if (includeArchived) {
              await mutate(
                (current) => {
                  if (!current) {
                    return current;
                  }

                  return {
                    ...current,
                    sessions: current.sessions.map((session) =>
                      session.id === sessionId
                        ? mergeSessionWithSummary(session, updatedSession)
                        : session,
                    ),
                  };
                },
                { revalidate: false },
              );
            } else {
              await mutate();
            }

            return responseData.session;
          }

          lastErrorMessage = responseData.error ?? lastErrorMessage;

          const isSandboxStillPausing = res.status === 409;
          const hasAttemptsLeft = attempt < MAX_ATTEMPTS;

          if (!isSandboxStillPausing || !hasAttemptsLeft) {
            throw new Error(lastErrorMessage);
          }

          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        }

        throw new Error(lastErrorMessage);
      } catch (error) {
        if (previousData) {
          await mutate(previousData, { revalidate: false });
        } else {
          void mutate();
        }

        const message =
          error instanceof Error
            ? error.message
            : "Failed to unarchive session";
        toast.error(message);

        throw error;
      }
    },
    [data, includeArchived, mutate],
  );

  return {
    sessions,
    archivedCount,
    loading: isLoading,
    error,
    createSession,
    renameSession,
    moveSessionToProject,
    archiveSession,
    unarchiveSession,
    refreshSessions: mutate,
  };
}
