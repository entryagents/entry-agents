"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type SetStateAction,
} from "react";
import type { DevServerLaunchResponse } from "@/app/api/sessions/[sessionId]/dev-server/route";
import { interpretDevServerStatus } from "@/lib/preview/dev-server-status";

export type DevServerLaunchState =
  | { status: "idle" }
  | { status: "starting" }
  | { status: "stopping"; info: DevServerLaunchResponse }
  | { status: "error"; message: string }
  | { status: "ready"; info: DevServerLaunchResponse };

export interface DevServerControls {
  /** Null until the hook has invalidated the preceding session lifecycle. */
  stateSessionId: string | null;
  state: DevServerLaunchState;
  menuLabel: string;
  menuDetail: string | null;
  showStopAction: boolean;
  handlePrimaryAction: (options?: { openInNewTab?: boolean }) => Promise<void>;
  handleStopAction: () => Promise<void>;
}

type EnsureSandboxReady = () => Promise<boolean>;
const IDLE_DEV_SERVER: DevServerLaunchState = { status: "idle" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getErrorMessage(body: unknown, fallback: string): string {
  if (!isRecord(body) || typeof body.error !== "string") {
    return fallback;
  }

  return body.error;
}

function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function parseLaunchResponse(body: unknown): DevServerLaunchResponse | null {
  if (!isRecord(body)) {
    return null;
  }

  const { packagePath, port, url } = body;
  if (
    typeof packagePath !== "string" ||
    typeof port !== "number" ||
    !Number.isFinite(port) ||
    typeof url !== "string" ||
    url.trim().length === 0
  ) {
    return null;
  }

  return {
    packagePath,
    port,
    url: normalizeUrl(url),
  };
}

export function useDevServer({
  sessionId,
  canRun,
  ensureSandboxReady: _ensureSandboxReady,
}: {
  sessionId: string;
  canRun: boolean;
  ensureSandboxReady?: EnsureSandboxReady;
}): DevServerControls {
  const [scopedState, setScopedState] = useState<{
    sessionId: string | null;
    state: DevServerLaunchState;
  }>({ sessionId: null, state: IDLE_DEV_SERVER });
  // A new session must not render an old ready URL or start a child action
  // before the effect resets the previous session's action generation.
  const scopeReady = scopedState.sessionId === sessionId;
  const state = scopeReady ? scopedState.state : IDLE_DEV_SERVER;
  const setState = useCallback(
    (next: SetStateAction<DevServerLaunchState>) =>
      setScopedState((previous) => {
        const prior =
          previous.sessionId === sessionId ? previous.state : IDLE_DEV_SERVER;
        const value = typeof next === "function" ? next(prior) : next;
        return previous.sessionId === sessionId && prior === value
          ? previous
          : { sessionId, state: value };
      }),
    [sessionId],
  );
  const actionGenerationRef = useRef(0);
  const actionPendingRef = useRef(false);

  useEffect(() => {
    actionGenerationRef.current += 1;
    actionPendingRef.current = false;
    setState(IDLE_DEV_SERVER);
  }, [sessionId, setState]);

  useEffect(() => {
    if (!canRun) {
      setState({ status: "idle" });
      return;
    }
    let cancelled = false;
    let pollInFlight = false;

    async function syncStatus() {
      if (
        document.hidden ||
        cancelled ||
        actionPendingRef.current ||
        pollInFlight
      )
        return;
      const generation = actionGenerationRef.current;
      const current = () =>
        !cancelled &&
        generation === actionGenerationRef.current &&
        !actionPendingRef.current;
      pollInFlight = true;
      try {
        const response = await fetch(
          `/api/sessions/${sessionId}/dev-server?autoStart=false`,
          { cache: "no-store", signal: AbortSignal.timeout(15_000) },
        );
        const body: unknown = await response.json().catch(() => null);
        if (!current()) return;
        if (!response.ok) {
          setState((previous) =>
            previous.status === "ready"
              ? {
                  status: "error",
                  message: getErrorMessage(
                    body,
                    "Dev server status unavailable. Check again.",
                  ),
                }
              : previous,
          );
          return;
        }
        setState(interpretDevServerStatus(body));
      } catch {
        if (current())
          setState((previous) =>
            previous.status === "ready"
              ? {
                  status: "error",
                  message: "Dev server status unavailable. Check again.",
                }
              : previous,
          );
      } finally {
        pollInFlight = false;
      }
    }
    let timer: number | undefined;
    const syncVisibility = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
      if (!document.hidden) {
        void syncStatus();
        timer = window.setInterval(() => void syncStatus(), 30_000);
      }
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      cancelled = true;
      actionGenerationRef.current += 1;
      actionPendingRef.current = false;
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, [canRun, sessionId, setState]);

  const openDevServerUrl = useCallback((url: string) => {
    window.open(normalizeUrl(url), "_blank", "noopener,noreferrer");
  }, []);

  const handlePrimaryAction = useCallback(
    async (options?: { openInNewTab?: boolean }) => {
      if (!scopeReady) return;
      const shouldOpenTab = options?.openInNewTab !== false;
      if (state.status === "ready") {
        if (shouldOpenTab) {
          openDevServerUrl(state.info.url);
        }
        return;
      }

      if (
        !canRun ||
        actionPendingRef.current ||
        state.status === "starting" ||
        state.status === "stopping"
      ) {
        return;
      }

      const generation = ++actionGenerationRef.current;
      actionPendingRef.current = true;
      const current = () => generation === actionGenerationRef.current;
      setState({ status: "starting" });

      try {
        const response = await fetch(`/api/sessions/${sessionId}/dev-server`, {
          method: "POST",
        });
        const body: unknown = await response.json().catch(() => null);

        if (!response.ok) {
          throw new Error(getErrorMessage(body, "Failed to launch dev server"));
        }

        const launchResponse = parseLaunchResponse(body);
        if (!launchResponse) {
          throw new Error("Invalid dev server response");
        }

        if (!current()) return;
        setState({
          status: "ready",
          info: launchResponse,
        });
        if (shouldOpenTab) {
          openDevServerUrl(launchResponse.url);
        }
      } catch (error) {
        if (!current()) return;
        console.error("Failed to launch dev server:", error);
        setState({
          status: "error",
          message:
            error instanceof Error
              ? error.message
              : "Failed to launch dev server",
        });
      } finally {
        if (current()) actionPendingRef.current = false;
      }
    },
    [canRun, openDevServerUrl, scopeReady, sessionId, setState, state],
  );

  const handleStopAction = useCallback(async () => {
    if (!scopeReady || state.status !== "ready" || actionPendingRef.current) {
      return;
    }

    const generation = ++actionGenerationRef.current;
    actionPendingRef.current = true;
    const current = () => generation === actionGenerationRef.current;
    setState({ status: "stopping", info: state.info });

    try {
      const response = await fetch(`/api/sessions/${sessionId}/dev-server`, {
        method: "DELETE",
      });
      const body: unknown = await response.json().catch(() => null);

      if (!response.ok) {
        throw new Error(getErrorMessage(body, "Failed to stop dev server"));
      }

      if (current()) setState({ status: "idle" });
    } catch (error) {
      if (!current()) return;
      console.error("Failed to stop dev server:", error);
      setState({
        status: "error",
        message:
          error instanceof Error ? error.message : "Failed to stop dev server",
      });
    } finally {
      if (current()) actionPendingRef.current = false;
    }
  }, [scopeReady, sessionId, setState, state]);

  const menuLabel =
    state.status === "ready"
      ? state.info.packagePath === "root"
        ? "Open Dev Server"
        : `Open ${state.info.packagePath}`
      : state.status === "starting"
        ? "Starting Dev Server..."
        : state.status === "stopping"
          ? "Stopping Dev Server..."
          : state.status === "error"
            ? "Retry Dev Server"
            : "Run Dev Server";
  const menuDetail =
    state.status === "ready" || state.status === "stopping"
      ? state.info.url
      : state.status === "error"
        ? state.message
        : null;
  const showStopAction =
    canRun && (state.status === "ready" || state.status === "stopping");

  return {
    stateSessionId: scopeReady ? sessionId : null,
    state,
    menuLabel,
    menuDetail,
    showStopAction,
    handlePrimaryAction,
    handleStopAction,
  } as const;
}
