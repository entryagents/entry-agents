import { botDeniedResponse } from "@/lib/bot-protection/ingress-denial";
import { connectSandbox } from "@entry-agents/sandbox";
import {
  DEFAULT_SANDBOX_PROVIDER,
  isKnownSandboxType,
  isUserSelectableSandboxType,
  type SandboxProviderId,
} from "@entry-agents/sandbox/registry.js";
import {
  requireAuthenticatedUser,
  requireOwnedSession,
} from "@/app/api/sessions/_lib/session-context";
import { checkBotProtection } from "@/lib/botid";
import { getSessionById, updateSession } from "@/lib/db/sessions";
import { getSandboxAdmissionBySessionId } from "@/lib/db/sandbox-admissions";
import { checkRateLimit, rateLimitKey } from "@/lib/rate-limit";
import { DEFAULT_SANDBOX_TIMEOUT_MS } from "@/lib/sandbox/config";
import { observeProvisioningRun } from "@/lib/sandbox/provisioning-run-recovery";
import { isVerifiedDemandWorkspace } from "@/lib/sandbox/workspace-demand-gate";
import {
  PROVISIONING_RECOVERY_REQUIRED_NOTICE,
  PROVISIONING_STATE_UNKNOWN_NOTICE,
  PROVISIONING_STILL_RUNNING_NOTICE,
} from "@/lib/sandbox/provisioning-blockers";
import { provisionSessionSandbox } from "@/lib/sandbox/provisioning";
import { kickSandboxProvisioningWorkflow } from "@/lib/sandbox/provisioning-kick";
import {
  SandboxCapacityQueuedError,
  SandboxAdmissionCancelledError,
  SandboxAdmissionRecoveryRequiredError,
} from "@/lib/sandbox/admission-errors";
import {
  canOperateOnSandbox,
  clearSandboxState,
  hasResumableSandboxState,
} from "@/lib/sandbox/utils";
import { getServerSession } from "@/lib/session/get-server-session";

interface CreateSandboxRequest {
  repoUrl?: string;
  branch?: string;
  isNewBranch?: boolean;
  sessionId?: string;
  sandboxType?: SandboxProviderId;
  queueId?: string;
}

function extractErrorCode(error: unknown): string | null {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return null;
}

export async function POST(req: Request) {
  let body: CreateSandboxRequest;
  try {
    body = (await req.json()) as CreateSandboxRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (
    body.sandboxType !== undefined &&
    !isUserSelectableSandboxType(body.sandboxType)
  ) {
    return Response.json({ error: "Invalid sandbox type" }, { status: 400 });
  }

  const { repoUrl, branch = "main", sessionId } = body;

  if (!sessionId) {
    return Response.json({ error: "Missing sessionId" }, { status: 400 });
  }

  const session = await getServerSession();
  if (!session?.user) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const botVerification = await checkBotProtection("sandbox_create");
  const ingressDenial = botDeniedResponse(botVerification);
  if (ingressDenial) return ingressDenial;

  const limited = await checkRateLimit({
    key: rateLimitKey(["sandbox-create", session.user.id]),
    limit: 20,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  const sessionContext = await requireOwnedSession({
    userId: session.user.id,
    sessionId,
  });
  if (!sessionContext.ok) {
    return sessionContext.response;
  }

  const { sessionRecord } = sessionContext;
  // requireOwnedSession also permits admins to inspect a session, but this
  // mutation has always required the authenticated workspace owner:
  // provisionSessionSandbox rejects a mismatching userId. Enforce that
  // boundary before observing a bound workflow or returning queue metadata.
  if (sessionRecord.userId !== session.user.id)
    return Response.json({ error: "Forbidden" }, { status: 403 });
  const startTime = Date.now();
  const activeProviderId =
    (sessionRecord.sandboxState &&
    isKnownSandboxType(sessionRecord.sandboxState.type)
      ? sessionRecord.sandboxState.type
      : body.sandboxType) ?? DEFAULT_SANDBOX_PROVIDER;

  try {
    if (
      sessionRecord.sandboxProvisioningRunId &&
      !isVerifiedDemandWorkspace(sessionRecord)
    ) {
      // An explicit Create is not authority to replace a bound claim.
      // Even a completed workflow may have dispatched provider IO.
      const boundRunId = sessionRecord.sandboxProvisioningRunId;
      const outcome = await observeProvisioningRun(boundRunId);
      if (outcome === "live") {
        // A retry may merely ask for the status of its own existing queue.
        // Preserve the original 202 contract, without provisioning or
        // starting another worker. An omitted ID follows the original
        // admission behavior of looking up the current session's request.
        const admission = await getSandboxAdmissionBySessionId({
          userId: session.user.id,
          sessionId,
        }).catch(() => null);
        if (
          admission?.status === "waiting" &&
          (body.queueId === undefined || body.queueId === admission.queueId) &&
          admission.expiresAt &&
          admission.expiresAt.getTime() > Date.now() &&
          Number.isSafeInteger(admission.position) &&
          admission.position > 0
        ) {
          const latest = await getSessionById(sessionId).catch(() => null);
          if (
            latest?.userId === session.user.id &&
            latest.sandboxProvisioningRunId === boundRunId &&
            latest.status !== "archived" &&
            latest.lifecycleState === "provisioning" &&
            admission.expiresAt.getTime() > Date.now()
          ) {
            const waiting = new SandboxCapacityQueuedError(
              admission.queueId,
              admission.position,
            );
            return Response.json(
              {
                status: "waiting",
                error: waiting.message,
                code: waiting.code,
                queueId: waiting.queueId,
                position: waiting.position,
              },
              { status: 202 },
            );
          }
        }
      }
      return Response.json(
        {
          error:
            outcome === "live"
              ? PROVISIONING_STILL_RUNNING_NOTICE
              : outcome === "terminal"
                ? PROVISIONING_RECOVERY_REQUIRED_NOTICE
                : PROVISIONING_STATE_UNKNOWN_NOTICE,
          code:
            outcome === "live"
              ? "WORKSPACE_SETUP_IN_PROGRESS"
              : "WORKSPACE_RECOVERY_REQUIRED",
        },
        { status: 409 },
      );
    }
    const provisioned = await provisionSessionSandbox({
      sessionId,
      userId: session.user.id,
      expectedQueueId: body.queueId,
    });

    const readyMs = Date.now() - startTime;

    return Response.json({
      createdAt: Date.now(),
      timeout: DEFAULT_SANDBOX_TIMEOUT_MS,
      currentBranch: repoUrl ? branch : undefined,
      mode: activeProviderId === "boxd" ? "workspace" : activeProviderId,
      sandboxState: provisioned.sandboxState,
      lifecycleVersion: provisioned.session.lifecycleVersion,
      timing: { readyMs },
    });
  } catch (error: unknown) {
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
            status: "waiting",
            error:
              "Workspace remains queued but the background worker could not start; retry with the same queue ID.",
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
          error: error.message,
          code: error.code,
          queueId: error.queueId,
          position: error.position,
        },
        { status: 202 },
      );
    }
    if (
      error instanceof SandboxAdmissionCancelledError ||
      error instanceof SandboxAdmissionRecoveryRequiredError
    ) {
      return Response.json(
        { error: error.message, code: error.code },
        { status: 409 },
      );
    }
    const code = extractErrorCode(error);
    const message =
      error instanceof Error ? error.message : "Failed to start sandbox VM";
    if (
      code === "SANDBOX_CONCURRENCY_LIMIT_REACHED" ||
      code === "SANDBOX_CAP_REACHED" ||
      code === "PLAN_BALANCE_EXHAUSTED"
    ) {
      const status = code === "SANDBOX_CONCURRENCY_LIMIT_REACHED" ? 429 : 402;
      return Response.json({ error: message, code }, { status });
    }
    return Response.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return authResult.response;
  }

  const botVerification = await checkBotProtection("sandbox_delete");
  const ingressDenial = botDeniedResponse(botVerification);
  if (ingressDenial) return ingressDenial;

  const limited = await checkRateLimit({
    key: rateLimitKey(["sandbox-delete", authResult.userId]),
    limit: 10,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (
    !body ||
    typeof body !== "object" ||
    !("sessionId" in body) ||
    typeof (body as Record<string, unknown>).sessionId !== "string"
  ) {
    return Response.json({ error: "Missing sessionId" }, { status: 400 });
  }

  const { sessionId } = body as { sessionId: string };

  const sessionContext = await requireOwnedSession({
    userId: authResult.userId,
    sessionId,
  });
  if (!sessionContext.ok) {
    return sessionContext.response;
  }

  const { sessionRecord } = sessionContext;

  if (!canOperateOnSandbox(sessionRecord.sandboxState)) {
    return Response.json({ success: true, alreadyStopped: true });
  }

  if (sessionRecord.sandboxState.type === "boxd") {
    const { cleanupBoxdWorkspace } =
      await import("@/lib/sandbox/verified-boxd-cleanup");
    try {
      if (!(await cleanupBoxdWorkspace(sessionId)))
        return Response.json(
          { error: "Workspace busy; retry later" },
          { status: 409 },
        );
    } catch {
      return Response.json(
        { error: "Workspace backup or deletion failed; handle retained" },
        { status: 503 },
      );
    }
    return Response.json({ success: true });
  }
  const sandbox = await connectSandbox(sessionRecord.sandboxState);
  await sandbox.stop();

  const clearedState = clearSandboxState(sessionRecord.sandboxState);
  await updateSession(sessionId, {
    sandboxState: clearedState,
    snapshotUrl: null,
    snapshotCreatedAt: null,
    lifecycleState:
      hasResumableSandboxState(clearedState) || !!sessionRecord.snapshotUrl
        ? "hibernated"
        : "provisioning",
    sandboxExpiresAt: null,
    hibernateAfter: null,
    lifecycleRunId: null,
    lifecycleError: null,
  });

  return Response.json({ success: true });
}
