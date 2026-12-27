import {
  requireAuthenticatedUser,
  requireOwnedSession,
} from "@/app/api/sessions/_lib/session-context";
import { getChatsBySessionId, updateSession } from "@/lib/db/sessions";
import { SANDBOX_EXPIRES_BUFFER_MS } from "@/lib/sandbox/config";
import {
  getLifecycleDueAtMs,
  getSandboxExpiresAtDate,
} from "@/lib/sandbox/lifecycle";
import { kickSandboxLifecycleWorkflow } from "@/lib/sandbox/lifecycle-kick";
import {
  hasPausedSandboxState,
  hasRuntimeSandboxState,
  isRetiredSandboxState,
} from "@/lib/sandbox/utils";

export type SandboxStatusResponse = {
  status: "active" | "no_sandbox";
  hasSnapshot: boolean;
  workspaceBackup?: {
    recordedAt: number | null;
    bytes: number | null;
    verification: "verified" | "legacy" | "none";
    checkpointMayBeStale: boolean;
  };
  lifecycleVersion: number;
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
  let effectiveSessionRecord = sessionRecord;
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

  // If the lifecycle evaluator previously failed but runtime state is still
  // active, recover lifecycle state so UI does not get stuck in "Paused".
  if (isActive && sessionRecord.lifecycleState === "failed") {
    const recoveredSession = await updateSession(sessionRecord.id, {
      lifecycleState: "active",
      lifecycleError: null,
      sandboxExpiresAt: getSandboxExpiresAtDate(sessionRecord.sandboxState),
    });
    if (recoveredSession) {
      effectiveSessionRecord = recoveredSession;
    }
  }

  // Safety net: if the sandbox has stale runtime state (expired or overdue for
  // hibernation), kick the lifecycle to clean up DB state in the background —
  // unless an active chat stream is currently running in this session.
  if (hasRuntimeState && effectiveSessionRecord.lifecycleState === "active") {
    const now = Date.now();
    const dueAtMs = getLifecycleDueAtMs(effectiveSessionRecord);
    if (isExpired || now >= dueAtMs) {
      const sessionChats = isExpired
        ? []
        : await getChatsBySessionId(effectiveSessionRecord.id).catch(() => []);
      const hasActiveChat = sessionChats.some(
        (chat) => chat.activeStreamId !== null,
      );
      if (isExpired || !hasActiveChat) {
        kickSandboxLifecycleWorkflow({
          sessionId: effectiveSessionRecord.id,
          reason: "status-check-overdue",
        });
      }
    }
  }

  return Response.json({
    status: isActive ? "active" : "no_sandbox",
    hasSnapshot: hasPausedState,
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
