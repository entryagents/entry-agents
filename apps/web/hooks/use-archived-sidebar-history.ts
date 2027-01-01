"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { SessionWithUnread } from "@/hooks/use-sessions";
import {
  isSessionListAuthorityError,
  requireSessionListIdentity,
} from "@/lib/sessions/list-cache";
import { FetchError } from "@/lib/swr";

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

export const ARCHIVED_SESSIONS_PAGE_SIZE = 50;

/** An archived count is not a membership/version receipt. Each opening reads
 * the authoritative first page, even if the count has not changed. */
export function useArchivedSidebarHistory({
  userId,
  activeSessionId,
  showArchived,
  archivedCount,
}: {
  userId?: string;
  activeSessionId: string;
  showArchived: boolean;
  archivedCount: number;
}) {
  const [archivedSessions, setArchivedSessions] = useState<SessionWithUnread[]>(
    [],
  );
  const [archivedSessionsLoading, setArchivedSessionsLoading] = useState(false);
  const [archivedSessionsError, setArchivedSessionsError] = useState<
    string | null
  >(null);
  const [hasMoreArchivedSessions, setHasMoreArchivedSessions] = useState(false);
  const scopeRef = useRef({ userId, activeSessionId, showArchived });
  const requestRef = useRef<AbortController | null>(null);

  const cancelRequest = useCallback(() => {
    const request = requestRef.current;
    requestRef.current = null;
    request?.abort();
  }, []);

  const fetchArchivedSessionsPage = useCallback(
    async ({ offset, replace }: { offset: number; replace: boolean }) => {
      if (
        !showArchived ||
        !userId ||
        scopeRef.current.userId !== userId ||
        scopeRef.current.activeSessionId !== activeSessionId ||
        !scopeRef.current.showArchived
      )
        return;
      if (requestRef.current) {
        if (!replace) return;
        cancelRequest();
      }
      const request = new AbortController();
      requestRef.current = request;
      const isCurrent = () =>
        requestRef.current === request && !request.signal.aborted;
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
          signal: request.signal,
        });
        if (!isCurrent()) return;
        const data = (await res.json()) as ArchivedSessionsResponse;
        if (!isCurrent()) return;

        if (!res.ok) {
          throw new FetchError(
            data.error ?? "Failed to load archived sessions",
            res.status,
          );
        }
        requireSessionListIdentity(data, userId);
        setArchivedSessions((current) => {
          if (replace) return data.sessions;
          const existingIds = new Set(current.map((session) => session.id));
          return [
            ...current,
            ...data.sessions.filter((session) => !existingIds.has(session.id)),
          ];
        });
        setHasMoreArchivedSessions(Boolean(data.pagination?.hasMore));
      } catch (error) {
        if (!isCurrent()) return;
        if (isSessionListAuthorityError(error)) {
          setArchivedSessions([]);
          setHasMoreArchivedSessions(false);
        }
        setArchivedSessionsError(
          error instanceof Error
            ? error.message
            : "Failed to load archived sessions",
        );
      } finally {
        if (isCurrent()) {
          requestRef.current = null;
          setArchivedSessionsLoading(false);
        }
      }
    },
    [userId, activeSessionId, showArchived, cancelRequest],
  );

  // Scope is changed at commit, before the stale request can publish into a
  // newly visible account/session. No periodic detail polling is added.
  useLayoutEffect(() => {
    const previous = scopeRef.current;
    scopeRef.current = { userId, activeSessionId, showArchived };
    if (previous.userId !== userId) {
      setArchivedSessions([]);
      setHasMoreArchivedSessions(false);
      setArchivedSessionsError(null);
    }
    if (!showArchived || !userId) {
      setArchivedSessionsLoading(false);
      return cancelRequest;
    }
    if (archivedCount === 0) {
      setArchivedSessions([]);
      setHasMoreArchivedSessions(false);
      setArchivedSessionsError(null);
      setArchivedSessionsLoading(false);
      return cancelRequest;
    }
    void fetchArchivedSessionsPage({ offset: 0, replace: true });
    return cancelRequest;
  }, [
    userId,
    activeSessionId,
    showArchived,
    archivedCount,
    fetchArchivedSessionsPage,
    cancelRequest,
  ]);

  return {
    archivedSessions,
    setArchivedSessions,
    archivedSessionsLoading,
    archivedSessionsError,
    hasMoreArchivedSessions,
    setHasMoreArchivedSessions,
    fetchArchivedSessionsPage,
  };
}
