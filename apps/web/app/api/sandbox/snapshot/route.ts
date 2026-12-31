import { hasPersonalWorkspaceMarker } from "@entry-agents/sandbox/state.js";
import { PERSONAL_WORKSPACE_RECOVERY_NOTICE } from "@/lib/sandbox/workspace-demand-gate";
import {
  connectSandbox,
  requireSandboxProvider,
  type SandboxState,
} from "@entry-agents/sandbox";
import {
  DEFAULT_SANDBOX_PROVIDER,
  getSandboxCapabilities,
  isKnownSandboxType,
} from "@entry-agents/sandbox/registry.js";
import {
  requireAuthenticatedUser,
  requireOwnedSession,
  requireOwnedSessionWithSandboxGuard,
} from "@/app/api/sessions/_lib/session-context";
import {
  updateSession,
  publishSnapshotRestoreIfUnchanged,
} from "@/lib/db/sessions";
import { SandboxCapacityQueuedError } from "@/lib/sandbox/admission-errors";
import { kickSandboxProvisioningWorkflow } from "@/lib/sandbox/provisioning-kick";
import {
  DEFAULT_SANDBOX_PORTS,
  DEFAULT_SANDBOX_TIMEOUT_MS,
  DEFAULT_SANDBOX_VCPUS,
} from "@/lib/sandbox/config";
import {
  buildActiveLifecycleUpdate,
  buildHibernatedLifecycleUpdate,
  getNextLifecycleVersion,
} from "@/lib/sandbox/lifecycle";
import { kickSandboxLifecycleWorkflow } from "@/lib/sandbox/lifecycle-kick";
import {
  canOperateOnSandbox,
  clearSandboxResumeState,
  clearSandboxState,
  getResumableSandboxName,
  getSessionSandboxName,
  hasRuntimeSandboxState,
  isSandboxNotFoundError,
  isSandboxUnavailableError,
} from "@/lib/sandbox/utils";

interface CreateSnapshotRequest {
  sessionId: string;
}

interface RestoreSnapshotRequest {
  sessionId: string;
  queueId?: string;
}

/**
 * POST - Compatibility pause endpoint.
 * Stops the current persistent sandbox session and preserves resumability via sandboxName.
 */
export async function POST(req: Request) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  let body: CreateSnapshotRequest;
  try {
    body = (await req.json()) as CreateSnapshotRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { sessionId } = body;

  if (!sessionId) {
    return Response.json({ error: "Missing sessionId" }, { status: 400 });
  }

  const sessionContext = await requireOwnedSessionWithSandboxGuard({
    userId: authResult.userId,
    sessionId,
    sandboxGuard: canOperateOnSandbox,
    sandboxErrorMessage: "Sandbox not initialized",
  });
  if (!sessionContext.ok) {
    return sessionContext.response;
  }

  const { sessionRecord } = sessionContext;
  if (hasPersonalWorkspaceMarker(sessionRecord.sandboxState))
    return Response.json(
      {
        error: PERSONAL_WORKSPACE_RECOVERY_NOTICE,
        code: "WORKSPACE_RECOVERY_REQUIRED",
      },
      { status: 409 },
    );
  const sandboxState = sessionRecord.sandboxState;
  if (!sandboxState) {
    return Response.json({ error: "Sandbox not initialized" }, { status: 400 });
  }

  if (sandboxState.type === "boxd") {
    const { cleanupBoxdWorkspace } =
      await import("@/lib/sandbox/verified-boxd-cleanup");
    try {
      if (!(await cleanupBoxdWorkspace(sessionId)))
        return Response.json(
          { error: "Workspace busy; retry later" },
          { status: 409 },
        );
      const { getSessionById } = await import("@/lib/db/sessions");
      return Response.json({
        snapshotId: (await getSessionById(sessionId))?.snapshotUrl,
        createdAt: Date.now(),
      });
    } catch {
      return Response.json(
        { error: "Workspace backup or deletion failed; handle retained" },
        { status: 503 },
      );
    }
  }
  try {
    const sandbox = await connectSandbox(sandboxState);
    await sandbox.stop();

    const clearedState = clearSandboxState(sessionRecord.sandboxState);
    await updateSession(sessionId, {
      snapshotUrl: null,
      snapshotCreatedAt: null,
      sandboxState: clearedState,
      lifecycleVersion: getNextLifecycleVersion(sessionRecord.lifecycleVersion),
      ...buildHibernatedLifecycleUpdate(),
    });

    return Response.json({
      snapshotId:
        getResumableSandboxName(clearedState) ??
        sessionRecord.snapshotUrl ??
        null,
      createdAt: Date.now(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json(
      { error: `Failed to pause sandbox: ${message}` },
      { status: 500 },
    );
  }
}

/**
 * PUT - Compatibility resume endpoint.
 * Resumes a named persistent sandbox, or lazily migrates a legacy snapshot-backed session.
 */
export async function PUT(req: Request) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  let body: RestoreSnapshotRequest;
  try {
    body = (await req.json()) as RestoreSnapshotRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { sessionId } = body;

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
  if (hasPersonalWorkspaceMarker(sessionRecord.sandboxState))
    return Response.json(
      {
        error: PERSONAL_WORKSPACE_RECOVERY_NOTICE,
        code: "WORKSPACE_RECOVERY_REQUIRED",
      },
      { status: 409 },
    );
  if (sessionRecord.lifecycleRunId?.startsWith("verified-cleanup:delete:"))
    return Response.json(
      {
        error: "Workspace cleanup in progress; retry shortly.",
        code: "WORKSPACE_RECOVERY_REQUIRED",
      },
      { status: 409 },
    );
  if (sessionRecord.lifecycleState === "hibernating") {
    return Response.json(
      { error: "Workspace backup in progress; retry shortly" },
      { status: 409 },
    );
  }
  const sandboxType =
    sessionRecord.sandboxState &&
    isKnownSandboxType(sessionRecord.sandboxState.type)
      ? sessionRecord.sandboxState.type
      : DEFAULT_SANDBOX_PROVIDER;
  if (sandboxType === "modal" || sandboxType === "novita") {
    return Response.json(
      {
        error:
          "Retired workspace provider requires verified recovery; backup and original reference retained",
      },
      { status: 409 },
    );
  }
  if (
    sandboxType === "boxd" &&
    sessionRecord.snapshotUrl?.includes("/verified/")
  ) {
    const { provisionSessionSandbox } =
      await import("@/lib/sandbox/provisioning");
    try {
      await provisionSessionSandbox({
        sessionId,
        userId: authResult.userId,
        expectedQueueId: body.queueId,
      });
      return Response.json({
        success: true,
        restoredFrom: sessionRecord.snapshotUrl,
      });
    } catch (error) {
      if (error instanceof SandboxCapacityQueuedError) {
        try {
          const kick = await kickSandboxProvisioningWorkflow(
            sessionId,
            error.queueId,
          );
          if (kick.status === "skipped")
            throw new Error("Admission worker did not start", { cause: error });
        } catch {
          return Response.json(
            {
              error:
                "Restore queued but worker could not start. Retry with the queue ID.",
              code: error.code,
              queueId: error.queueId,
              position: error.position,
            },
            { status: 503 },
          );
        }
        return Response.json(
          {
            status: "waiting",
            code: error.code,
            queueId: error.queueId,
            position: error.position,
          },
          { status: 202 },
        );
      }
      return Response.json(
        { error: "Verified workspace restoration failed; backup retained" },
        { status: 503 },
      );
    }
  }
  const sandboxProvider = requireSandboxProvider(String(sandboxType));

  if (!getSandboxCapabilities(String(sandboxType)).snapshots) {
    return Response.json(
      {
        error: "Snapshot restoration is not supported by this sandbox provider",
      },
      { status: 400 },
    );
  }

  if (
    sessionRecord.lifecycleState !== "hibernated" &&
    hasRuntimeSandboxState(sessionRecord.sandboxState)
  ) {
    const restoredFrom =
      getResumableSandboxName(sessionRecord.sandboxState) ??
      sessionRecord.snapshotUrl ??
      undefined;
    console.log(
      `[Snapshot Restore] session=${sessionId} already_running=true sandboxType=${sandboxType}`,
    );
    return Response.json({
      success: true,
      alreadyRunning: true,
      restoredFrom,
    });
  }

  const persistentSandboxName = getResumableSandboxName(
    sessionRecord.sandboxState,
  );
  const legacySnapshotId = sessionRecord.snapshotUrl;

  // Boxd's name-only legacy restore API does not consume snapshotId:
  // its registry drops that field and can create an empty VM. Never call
  // it to replace an existing workspace or erase the only recovery pointer.
  if (sandboxType === "boxd" && !persistentSandboxName && legacySnapshotId) {
    return Response.json(
      {
        error:
          "Workspace recovery requires a verified backup; legacy backup retained",
      },
      { status: 409 },
    );
  }

  if (!persistentSandboxName && !legacySnapshotId) {
    console.error(
      `[Snapshot Restore] session=${sessionId} error=no_resume_state sandboxType=${sandboxType}`,
    );
    return Response.json(
      { error: "No sandbox available for resume" },
      { status: 404 },
    );
  }

  const restoreLegacySnapshot = async () =>
    connectSandbox(
      {
        state: await sandboxProvider.buildProvisionState({
          sessionId,
          existing: {
            type: sandboxProvider.id,
            sandboxName: getSessionSandboxName(sessionId),
            snapshotId: legacySnapshotId ?? undefined,
          } as SandboxState,
        }),
      },
      {
        timeout: DEFAULT_SANDBOX_TIMEOUT_MS,
        vcpus: DEFAULT_SANDBOX_VCPUS,
        ports: DEFAULT_SANDBOX_PORTS,
        resume: true,
        createIfMissing: false,
        persistent: true,
      },
    );

  try {
    let restoredFrom = legacySnapshotId ?? persistentSandboxName;

    const sandbox = persistentSandboxName
      ? await (async () => {
          try {
            restoredFrom = persistentSandboxName;
            return await connectSandbox(
              {
                state: await sandboxProvider.buildProvisionState({
                  sessionId,
                  existing:
                    sessionRecord.sandboxState &&
                    isKnownSandboxType(sessionRecord.sandboxState.type)
                      ? sessionRecord.sandboxState
                      : ({
                          type: sandboxProvider.id,
                          sandboxName: persistentSandboxName,
                          machineId: persistentSandboxName,
                        } as SandboxState),
                }),
              },
              {
                timeout: DEFAULT_SANDBOX_TIMEOUT_MS,
                vcpus: DEFAULT_SANDBOX_VCPUS,
                ports: DEFAULT_SANDBOX_PORTS,
                resume: true,
                ...(sandboxType === "boxd" && { createIfMissing: false }),
              },
            );
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            if (
              sandboxType === "boxd" ||
              !legacySnapshotId ||
              !isSandboxNotFoundError(message)
            ) {
              throw error;
            }

            restoredFrom = legacySnapshotId;
            return restoreLegacySnapshot();
          }
        })()
      : await restoreLegacySnapshot();

    const newState = sandbox.getState?.();
    const restoredState = (newState ??
      (await sandboxProvider.buildProvisionState({
        sessionId,
        existing: {
          type: sandboxProvider.id,
          sandboxName:
            persistentSandboxName ?? getSessionSandboxName(sessionId),
        } as SandboxState,
      }))) as Parameters<typeof updateSession>[1]["sandboxState"];

    const published = await publishSnapshotRestoreIfUnchanged(sessionRecord, {
      sandboxState: restoredState,
      ...(sandboxType !== "boxd" && {
        snapshotUrl: null,
        snapshotCreatedAt: null,
      }),
      lifecycleVersion: getNextLifecycleVersion(sessionRecord.lifecycleVersion),
      ...buildActiveLifecycleUpdate(restoredState),
    });
    if (!published)
      return Response.json(
        {
          error:
            "Workspace changed during restoration; original state retained. Retry shortly.",
          code: "WORKSPACE_RECOVERY_REQUIRED",
        },
        { status: 409 },
      );

    try {
      await kickSandboxLifecycleWorkflow({
        sessionId,
        reason: "snapshot-restored",
      });
    } catch {
      // The workspace mutation already succeeded. Scheduling uncertainty is
      // not allocation/restore failure, and must not trigger provider retry.
      console.warn(
        "[Lifecycle] Workspace updated but lifecycle scheduling unconfirmed.",
      );
    }

    const restoredSandboxName =
      getResumableSandboxName(restoredState) ?? "unknown";
    const restoredFromLabel = restoredFrom ?? "unknown";
    console.log(
      `[Snapshot Restore] session=${sessionId} success=true sandboxType=${sandboxType} sandboxName=${restoredSandboxName} restoredFrom=${restoredFromLabel}`,
    );

    return Response.json({
      success: true,
      restoredFrom,
      sandboxId: "id" in sandbox ? sandbox.id : undefined,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    // Provider errors are not deletion authorization. Preserve both Boxd
    // machine identity and every backup pointer for later verified recovery.
    if (
      sandboxType === "boxd" &&
      (isSandboxNotFoundError(message) || isSandboxUnavailableError(message))
    ) {
      return Response.json(
        {
          error:
            "Saved sandbox is no longer available. Workspace handle and backup retained for recovery.",
        },
        { status: 409 },
      );
    }

    // Found 2026-08-30 in production: a session whose stored sandbox
    // snapshot has expired or been cleaned up comes back from the
    // resume attempt as 400 "Cannot resume sandbox: no snapshot
    // available" -- which is NOT the 404/"not found" shape that
    // isSandboxNotFoundError matches, so this block used to be skipped
    // and the request fell through to the generic 500 "Failed to restore
    // snapshot" below. isSandboxUnavailableError broadens the same
    // "the saved sandbox is gone" decision to include that 400, so we
    // clear the dead resume state and surface a friendly "create a new
    // sandbox" 404 instead of a hard 500 on every retry.
    if (
      persistentSandboxName &&
      !legacySnapshotId &&
      (isSandboxNotFoundError(message) || isSandboxUnavailableError(message))
    ) {
      const cleared = await publishSnapshotRestoreIfUnchanged(
        sessionRecord,
        {
          sandboxState: clearSandboxResumeState(sessionRecord.sandboxState),
          ...buildHibernatedLifecycleUpdate(),
        },
        { requireUnclaimed: true },
      );
      if (!cleared)
        return Response.json(
          {
            error:
              "Workspace changed during restoration; original state retained. Retry shortly.",
            code: "WORKSPACE_RECOVERY_REQUIRED",
          },
          { status: 409 },
        );
      console.error(
        `[Snapshot Restore] session=${sessionId} success=false error=${message}`,
      );
      return Response.json(
        {
          error: "Saved sandbox is no longer available. Create a new sandbox.",
        },
        { status: 404 },
      );
    }

    console.error(
      `[Snapshot Restore] session=${sessionId} success=false error=${message}`,
    );
    return Response.json(
      { error: `Failed to restore snapshot: ${message}` },
      { status: 500 },
    );
  }
}
