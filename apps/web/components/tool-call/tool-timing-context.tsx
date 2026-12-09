"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";

export interface ToolTimingContextValue {
  toolCallId?: string;
  startedAt?: number;
}

const ToolTimingContext = createContext<ToolTimingContextValue>({});

export function ToolTimingProvider({
  toolCallId,
  startedAt,
  children,
}: ToolTimingContextValue & { children: ReactNode }) {
  const value = useMemo(
    () => ({ toolCallId, startedAt }),
    [toolCallId, startedAt],
  );
  return (
    <ToolTimingContext.Provider value={value}>
      {children}
    </ToolTimingContext.Provider>
  );
}

export function useToolTiming(): ToolTimingContextValue {
  return useContext(ToolTimingContext);
}
