import { connectSandbox, type SandboxState } from "@entry-agents/sandbox";
import {
  requireAuthenticatedUser,
  requireOwnedSession,
  type SessionRecord,
} from "@/app/api/sessions/_lib/session-context";
import { getSessionById, updateSession } from "@/lib/db/sessions";
import { boxdProbeBlocked } from "@/lib/sandbox/connection-observation";
import {
  buildHibernatedLifecycleUpdate,
  getSandboxExpiresAtDate,
} from "@/lib/sandbox/lifecycle";
import {
  clearUnavailableSandboxState,
  hasPausedSandboxState,
  hasResumableSandboxState,
  hasRuntimeSandboxState,
  isSandboxUnavailableError,
  isRetiredSandboxState,
  isSandboxState,
} from "@/lib/sandbox/utils";

export type ReconnectStatus =
  | "connected"
  | "expired"
  | "not_found"
  | "no_sandbox"
  | "unverified";

export type ReconnectResponse = {
  status: ReconnectStatus;
  hasSnapshot: boolean;
  lifecycleVersion?: number;
  /** Timestamp (ms) when sandbox expires. Only present when status is "connected". */
  expiresAt?: number;
  lifecycle: {
    serverTime: number;
    state: string | null;
    lastActivityAt: number | null;
    hibernateAfter: number | null;
    sandboxExpiresAt: number | null;
  };
};

function buildLifecyclePayload(
  sessionRecord: SessionRecord | null | undefined,
) {
  return {
    serverTime: Date.now(),
    state: sessionRecord?.lifecycleState ?? null,
    lastActivityAt: sessionRecord?.lastActivityAt?.getTime() ?? null,
    hibernateAfter: sessionRecord?.hibernateAfter?.getTime() ?? null,
    sandboxExpiresAt: sessionRecord?.sandboxExpiresAt?.getTime() ?? null,
  };
}

function getStateExpiresAt(state: unknown): number | undefined {
  if (!state || typeof state !== "object") return undefined;
  const expiresAt = (state as { expiresAt?: unknown }).expiresAt;
  return typeof expiresAt === "number" ? expiresAt : undefined;
}

async function reconnectBoxd(
  record: SessionRecord,
  state: Extract<SandboxState, { type: "boxd" }>,
): Promise<Response> {
  const reply = (current: SessionRecord, status: ReconnectStatus) =>
    Response.json(
      {
        status,
        hasSnapshot: !!current.snapshotUrl,
        lifecycleVersion: current.lifecycleVersion,
        ...(status === "connected" &&
        current.sandboxExpiresAt &&
        current.sandboxExpiresAt.getTime() > Date.now()
          ? { expiresAt: current.sandboxExpiresAt.getTime() }
          : {}),
        lifecycle: buildLifecyclePayload(current),
      } satisfies ReconnectResponse,
      { headers: { "Cache-Control": "no-store" } },
    );
  if (boxdProbeBlocked(record)) return reply(record, "unverified");
  if (!state.machineId)
    return reply(record, state.machineName ? "unverified" : "no_sandbox");

  // A page visit is never permission to wake, allocate, restart or reconfigure
  // a VM. Do not publish refreshed provider state from a passive probe.
  let reachable = false;
  try {
    const sandbox = await connectSandbox({
      state,
      options: { lightweight: true, resume: false, createIfMissing: false },
    });
    const observed = sandbox.getState?.();
    if (
      isSandboxState(observed) &&
      observed.type === "boxd" &&
      observed.machineId === state.machineId
    ) {
      reachable =
        (await sandbox.exec("pwd", sandbox.workingDirectory, 15_000))
          .success === true;
    }
  } catch {
    // An unavailable or paused machine is not a deletion receipt.
  }

  let latest: SessionRecord | undefined;
  try {
    latest = await getSessionById(record.id, { omitCachedDiff: true });
  } catch {
    return Response.json(
      { error: "Workspace status unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  if (!latest || latest.userId !== record.userId) {
    return Response.json(
      { error: "Session no longer available" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }
  const matching =
    latest.lifecycleVersion === record.lifecycleVersion &&
    JSON.stringify(latest.sandboxState) === JSON.stringify(state) &&
    !boxdProbeBlocked(latest);
  return reply(latest, reachable && matching ? "connected" : "unverified");
}

export async function GET(req: Request): Promise<Response> {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId");

  if (!sessionId) {
    return Response.json({ error: "Missing sessionId" }, { status: 400 });
  }

  const sessionContext = await requireOwnedSession({
    userId: authResult.userId,
    sessionId,
  });
  if (!sessionContext.ok) {
    return sessionContext.response;
  }

  const { sessionRecord } = sessionContext;
  // Retired provider references cannot be connected or called snapshots.
  // Do not mutate the persisted disk identity or lifecycle in a status probe.
  if (isRetiredSandboxState(sessionRecord.sandboxState)) {
    return Response.json({
      status: "no_sandbox",
      lifecycleVersion: sessionRecord.lifecycleVersion,
      hasSnapshot: !!sessionRecord.snapshotUrl,
      lifecycle: buildLifecyclePayload(sessionRecord),
    } satisfies ReconnectResponse);
  }
  if (sessionRecord.sandboxState?.type === "boxd") {
    return reconnectBoxd(sessionRecord, sessionRecord.sandboxState);
  }
  const hasPausedState =
    !hasRuntimeSandboxState(sessionRecord.sandboxState) &&
    (hasPausedSandboxState(sessionRecord.sandboxState) ||
      !!sessionRecord.snapshotUrl);

  // No runtime sandbox state in DB
  if (!hasRuntimeSandboxState(sessionRecord.sandboxState)) {
    console.log(
      `[Reconnect] session=${sessionId} status=no_sandbox hasSnapshot=${hasPausedState} runtimeState=false`,
    );
    return Response.json({
      status: "no_sandbox",
      lifecycleVersion: sessionRecord.lifecycleVersion,
      hasSnapshot: hasPausedState,
      lifecycle: buildLifecyclePayload(sessionRecord),
    } satisfies ReconnectResponse);
  }

  const state = sessionRecord.sandboxState;
  if (!state) {
    console.log(
      `[Reconnect] session=${sessionId} status=no_sandbox hasSnapshot=${hasPausedState} runtimeState=false`,
    );
    return Response.json({
      status: "no_sandbox",
      lifecycleVersion: sessionRecord.lifecycleVersion,
      hasSnapshot: hasPausedState,
      lifecycle: buildLifecyclePayload(sessionRecord),
    } satisfies ReconnectResponse);
  }

  // Connect and probe the persisted runtime sandbox state.
  try {
    const sandbox = await connectSandbox(state as SandboxState);
    const probe = await sandbox.exec("pwd", sandbox.workingDirectory, 15_000);
    if (!probe.success) {
      const probeError =
        probe.stderr?.trim() || probe.stdout?.trim() || "sandbox probe failed";
      if (isSandboxUnavailableError(probeError)) {
        throw new Error(probeError);
      }
      console.warn(
        `[Reconnect] session=${sessionId} non-fatal probe failure while reconnecting: ${probeError}`,
      );
    }

    const refreshedState =
      (sandbox.getState?.() as SandboxState | undefined) ??
      ({
        ...state,
        ...(sandbox.expiresAt ? { expiresAt: sandbox.expiresAt } : {}),
      } as SandboxState);
    // Only sync sandbox state/expiry and recover stale failed lifecycle state
    // without resetting lastActivityAt/hibernateAfter, otherwise every reconnect
    // probe (including page entry) defeats the inactivity timer.
    const shouldRecoverFailedLifecycle =
      sessionRecord.lifecycleState === "failed";
    const updatedSession = await updateSession(sessionId, {
      sandboxState: refreshedState,
      sandboxExpiresAt: getSandboxExpiresAtDate(refreshedState),
      ...(shouldRecoverFailedLifecycle
        ? {
            lifecycleState: "active",
            lifecycleError: null,
          }
        : {}),
    });

    console.log(
      `[Reconnect] session=${sessionId} status=connected hasSnapshot=${hasPausedState} expiresAt=${sandbox.expiresAt ?? "null"}`,
    );
    return Response.json({
      status: "connected",
      hasSnapshot: hasPausedState,
      expiresAt: sandbox.expiresAt,
      lifecycle: buildLifecyclePayload(updatedSession ?? sessionRecord),
    } satisfies ReconnectResponse);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!isSandboxUnavailableError(message)) {
      console.warn(
        `[Reconnect] session=${sessionId} transient reconnect error, preserving runtime state: ${message}`,
      );
      // Only forward expiresAt if it's still in the future; stale values
      // cause the client to compute a zero/negative timeout and flip to expired.
      const rawExpiresAt = getStateExpiresAt(state);
      const safeExpiresAt =
        rawExpiresAt !== undefined && rawExpiresAt > Date.now()
          ? rawExpiresAt
          : undefined;
      return Response.json({
        status: "connected",
        hasSnapshot: hasPausedState,
        expiresAt: safeExpiresAt,
        lifecycle: buildLifecyclePayload(sessionRecord),
      } satisfies ReconnectResponse);
    }

    const clearedState = clearUnavailableSandboxState(
      sessionRecord.sandboxState,
      message,
    );
    const hasResumeStateAfterFailure =
      hasResumableSandboxState(clearedState) || !!sessionRecord.snapshotUrl;

    await updateSession(sessionId, {
      sandboxState: clearedState,
      ...buildHibernatedLifecycleUpdate(),
    });
    console.error(
      `[Reconnect] session=${sessionId} status=expired hasSnapshot=${hasResumeStateAfterFailure} error=${message}`,
    );
    return Response.json({
      status: "expired",
      hasSnapshot: hasResumeStateAfterFailure,
      lifecycle: {
        serverTime: Date.now(),
        state: "hibernated",
        lastActivityAt: null,
        hibernateAfter: null,
        sandboxExpiresAt: null,
      },
    } satisfies ReconnectResponse);
  }
}
