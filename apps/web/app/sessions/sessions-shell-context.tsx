"use client";

import type { ReactNode } from "react";
import { createContext, useContext, useMemo } from "react";

import type {
  CreateSessionInput,
  SessionWithUnread,
} from "@/hooks/use-sessions";
import { sessionListCacheMatcher } from "@/lib/sessions/list-cache";

type SessionsShellContextValue = {
  viewerId: string | null;
  openNewSessionDialog: () => void;
  reportActiveChat?: (target: { sessionId: string; chatId: string }) => void;
  createSession: (input: CreateSessionInput) => Promise<{
    session: { id: string };
    chat: { id: string };
    workflowRunId?: string | null;
    initialWorkflowScheduled?: boolean;
    initialMessageAccepted?: boolean;
  }>;
};

const SessionsShellContext = createContext<
  SessionsShellContextValue | undefined
>(undefined);

export function SessionsShellProvider({
  children,
  value,
}: {
  children: ReactNode;
  value: SessionsShellContextValue;
}) {
  return (
    <SessionsShellContext.Provider value={value}>
      {children}
    </SessionsShellContext.Provider>
  );
}

export function useSessionsShell() {
  const context = useContext(SessionsShellContext);

  if (!context) {
    throw new Error(
      "useSessionsShell must be used within SessionsShellProvider",
    );
  }

  return context;
}

export function useOptionalSessionsShell() {
  return useContext(SessionsShellContext);
}

// Title consumers are read-only descendants of the owner of the active list.
// A separate context avoids registering a second SWR revalidator/fetcher.
const SessionTitlesContext = createContext<
  | {
      viewerId: string | null;
      titles: ReadonlyMap<string, string>;
      sessions: readonly SessionWithUnread[];
    }
  | undefined
>(undefined);

export function SessionTitlesProvider({
  children,
  viewerId,
  sessions,
}: {
  children: ReactNode;
  viewerId: string | null;
  sessions: readonly SessionWithUnread[];
}) {
  const value = useMemo(
    () => ({
      viewerId,
      sessions,
      titles: new Map(sessions.map((session) => [session.id, session.title])),
    }),
    [viewerId, sessions],
  );
  return (
    <SessionTitlesContext.Provider value={value}>
      {children}
    </SessionTitlesContext.Provider>
  );
}

export function useSessionShellTitle(
  sessionId: string,
  ownerId: string,
): string | undefined {
  const snapshot = useContext(SessionTitlesContext);
  return snapshot?.viewerId === ownerId
    ? snapshot.titles.get(sessionId)
    : undefined;
}

const EMPTY_SESSIONS: readonly SessionWithUnread[] = [];
export function useSessionShellSessions() {
  return useContext(SessionTitlesContext)?.sessions ?? EMPTY_SESSIONS;
}
export function useSessionShellListMatcher() {
  const viewerId = useOptionalSessionsShell()?.viewerId;
  return useMemo(() => sessionListCacheMatcher(viewerId), [viewerId]);
}
