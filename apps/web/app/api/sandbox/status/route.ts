import {
  requireAuthenticatedUser,
  requireOwnedSession,
} from "@/app/api/sessions/_lib/session-context";
import { getChatsBySessionId } from "@/lib/db/sessions";
import { boxdProbeBlocked } from "@/lib/sandbox/connection-observation";
import { SANDBOX_EXPIRES_BUFFER_MS } from "@/lib/sandbox/config";
import { getLifecycleDueAtMs } from "@/lib/sandbox/lifecycle";
import { hasRetainedLegacyWorkspace } from "@/lib/sandbox/provisioning-blockers";
import { kickSandboxLifecycleWorkflow } from "@/lib/sandbox/lifecycle-kick";
import { isVerifiedDeleteEnabled } from "@/lib/sandbox/verified-cleanup-core";
import {
  hasPausedSandboxState,
  hasRuntimeSandboxState,
  isRetiredSandboxState,
} from "@/lib/sandbox/utils";

export type SandboxStatusResponse = {
  status: "active" | "no_sandbox";
  hasSnapshot: boolean;
  /** Metadata only; retained does not mean reachable. */
  boxdReferenceRetained?: boolean;
  boxdProbeBlocked?: boolean;
  workspaceBackup?: {
    recordedAt: number | null;
    bytes: number | null;
    verification: "verified" | "legacy" | "none";
    checkpointMayBeStale: boolean;
  };
  lifecycleVersion: number;
  noticeReceipt?: {
    sessionId: string;
    lifecycleVersion: number;
    blocked: boolean;
  };
  lifecycle: {
    serverTime: number;
    state: string | null;
    lastActivityAt: number | null;
    hibernateAfter: number | null;
    sandboxExpiresAt: number | null;
  };
};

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
  const effectiveSessionRecord = sessionRecord;
  const retired = isRetiredSandboxState(sessionRecord.sandboxState);
  const hasRuntimeState =
    !retired && hasRuntimeSandboxState(sessionRecord.sandboxState);
  const hasPausedState =
    !hasRuntimeState &&
    ((!retired && hasPausedSandboxState(sessionRecord.sandboxState)) ||
      !!sessionRecord.snapshotUrl);

  // Check expiry: the DB may still have sandbox runtime metadata even though the
  // current session has already expired. Use the same 10s buffer as the chat
  // route's isSandboxActive() so they agree.
  let isExpired = false;
  if (hasRuntimeState && sessionRecord.sandboxExpiresAt) {
    isExpired =
      Date.now() >=
      sessionRecord.sandboxExpiresAt.getTime() - SANDBOX_EXPIRES_BUFFER_MS;
  }

  const isActive = hasRuntimeState && !isExpired;

  // A persisted runtime handle is not provider reachability or an archive
  // receipt. Never clear failed lifecycle state from this metadata-only GET.
  // Reconnection and verified reconciliation own those state transitions.

  // Safety net: if the sandbox has stale runtime state (expired or overdue for
  // hibernation), kick the lifecycle to clean up DB state in the background —
  // unless an active chat stream is currently running in this session.
  const providerState = effectiveSessionRecord.sandboxState;
  const boxd = providerState?.type === "boxd";
  // Ordinary retained Boxd references are not destructive cleanup candidates.
  // Do not turn every overdue status poll into a new durable idle task.
  const canSchedule =
    !boxd ||
    (isVerifiedDeleteEnabled(process.env, providerState.machineId) &&
      !effectiveSessionRecord.lifecycleRunId &&
      !effectiveSessionRecord.activeSandboxCommand &&
      !effectiveSessionRecord.sandboxProvisioningRunId);
  if (
    hasRuntimeState &&
    effectiveSessionRecord.lifecycleState === "active" &&
    canSchedule
  ) {
    const now = Date.now();
    const dueAtMs = getLifecycleDueAtMs(effectiveSessionRecord);
    if (isExpired || now >= dueAtMs) {
      const sessionChats =
        isExpired && !boxd
          ? []
          : await getChatsBySessionId(effectiveSessionRecord.id).catch(
              () => null,
            );
      const hasActiveChat = sessionChats?.some(
        (chat) => chat.activeStreamId !== null,
      );
      if ((isExpired && !boxd) || (sessionChats !== null && !hasActiveChat)) {
        // Preserve the non-blocking status response; owned mutation callers
        // await the same kick. Do not leave a background rejection unhandled.
        void Promise.resolve(
          kickSandboxLifecycleWorkflow({
            sessionId: effectiveSessionRecord.id,
            reason: "status-check-overdue",
          }),
        ).catch(() =>
          console.warn("[Lifecycle] Status-triggered scheduling unconfirmed."),
        );
      }
    }
  }

  return Response.json({
    status: isActive ? "active" : "no_sandbox",
    hasSnapshot: hasPausedState,
    ...(!sessionRecord.sandboxState ||
    sessionRecord.sandboxState.type === "boxd"
      ? {
          boxdProbeBlocked: boxdProbeBlocked(sessionRecord),
          boxdReferenceRetained: Boolean(
            sessionRecord.sandboxState?.machineId ||
            sessionRecord.sandboxState?.machineName,
          ),
        }
      : {}),
    workspaceBackup: {
      recordedAt: effectiveSessionRecord.snapshotCreatedAt?.getTime() ?? null,
      bytes: effectiveSessionRecord.snapshotSizeBytes ?? null,
      verification: effectiveSessionRecord.snapshotUrl
        ? effectiveSessionRecord.snapshotUrl.includes("/verified/") &&
          /#sha256=[a-f0-9]{64}$/.test(effectiveSessionRecord.snapshotUrl) &&
          (effectiveSessionRecord.snapshotSizeBytes ?? 0) > 0
          ? "verified"
          : "legacy"
        : "none",
      checkpointMayBeStale:
        !effectiveSessionRecord.snapshotCreatedAt ||
        (effectiveSessionRecord.lastActivityAt?.getTime() ?? 0) >
          effectiveSessionRecord.snapshotCreatedAt.getTime(),
    },
    lifecycleVersion: effectiveSessionRecord.lifecycleVersion,
    noticeReceipt: {
      sessionId: effectiveSessionRecord.id,
      lifecycleVersion: effectiveSessionRecord.lifecycleVersion,
      blocked: Boolean(
        effectiveSessionRecord.lifecycleError ||
        effectiveSessionRecord.sandboxProvisioningRunId ||
        effectiveSessionRecord.lifecycleRunId?.startsWith(
          "verified-cleanup:",
        ) ||
        hasRetainedLegacyWorkspace(effectiveSessionRecord.sandboxState) ||
        [
          "failed",
          "provisioning",
          "hibernating",
          "restoring",
          "migrating",
        ].includes(effectiveSessionRecord.lifecycleState ?? ""),
      ),
    },
    lifecycle: {
      serverTime: Date.now(),
      state: effectiveSessionRecord.lifecycleState,
      lastActivityAt: effectiveSessionRecord.lastActivityAt?.getTime() ?? null,
      hibernateAfter: effectiveSessionRecord.hibernateAfter?.getTime() ?? null,
      sandboxExpiresAt:
        effectiveSessionRecord.sandboxExpiresAt?.getTime() ?? null,
    },
  } satisfies SandboxStatusResponse);
}
