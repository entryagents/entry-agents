import {
  deleteSession,
  getSessionById,
  unarchiveBoxdSession,
  updateSession,
} from "@/lib/db/sessions";
import { getProjectById } from "@/lib/db/projects";
import { archiveSession } from "@/lib/sandbox/archive-session";
import {
  hasRuntimeSandboxState,
  isRetiredSandboxState,
} from "@/lib/sandbox/utils";
import {
  hasRetainedLegacyWorkspace,
  RETAINED_LEGACY_WORKSPACE_NOTICE,
} from "@/lib/sandbox/provisioning-blockers";
import { getServerSession } from "@/lib/session/get-server-session";
import { isUserAdmin } from "@/lib/db/users";

interface UpdateSessionRequest {
  title?: string;
  projectId?: string | null;
  status?: "running" | "completed" | "failed" | "archived";
  linesAdded?: number;
  linesRemoved?: number;
  prNumber?: number;
  prStatus?: "open" | "merged" | "closed";
  // Per-session override for the permission mode ("ask" | "autoAccept"
  // | "fullAccess" -- see packages/agent/open-agent.ts and
  // tools/{bash,read,write,fetch}.ts for what each mode gates). null
  // clears the override so the session falls back to the user's
  // default preference.
  permissionModeOverride?: "ask" | "autoAccept" | "fullAccess" | null;
  // Per-session overrides for auto-commit-and-push and auto-create-PR
  // (see apps/web/app/workflows/chat.ts buildChatRunOptions, which reads
  // these live from the session record on every turn). null clears the
  // override so the session falls back to the user's default preference.
  autoCommitPushOverride?: boolean | null;
  autoCreatePrOverride?: boolean | null;
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const session = await getServerSession();
  if (!session?.user) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { sessionId } = await params;
  const existingSession = await getSessionById(sessionId);

  if (!existingSession) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }

  const isOwner = existingSession.userId === session.user.id;
  const isAdmin = isOwner
    ? false
    : await isUserAdmin(session.user.id).catch(() => false);
  if (!isOwner && !isAdmin) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  return Response.json({ session: existingSession });
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const session = await getServerSession();
  if (!session?.user) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { sessionId } = await params;
  const existingSession = await getSessionById(sessionId);

  if (!existingSession) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }

  const isOwner = existingSession.userId === session.user.id;
  const isAdmin = isOwner
    ? false
    : await isUserAdmin(session.user.id).catch(() => false);
  if (!isOwner && !isAdmin) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  let body: UpdateSessionRequest;
  try {
    body = (await req.json()) as UpdateSessionRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid session update" }, { status: 400 });
  }
  // Session kind and read-only policy are server-owned. TypeScript alone
  // does not remove extra fields from the JSON object passed to updateSession.
  const allowedFields = new Set([
    "title",
    "projectId",
    "status",
    "linesAdded",
    "linesRemoved",
    "prNumber",
    "prStatus",
    "permissionModeOverride",
    "autoCommitPushOverride",
    "autoCreatePrOverride",
  ]);
  if (Object.keys(body).some((key) => !allowedFields.has(key))) {
    return Response.json(
      { error: "Unsupported session update field" },
      { status: 400 },
    );
  }
  if (
    (existingSession.kind === "pr_review" || existingSession.readOnlyGithub) &&
    existingSession.status === "archived" &&
    body.status &&
    body.status !== "archived"
  ) {
    return Response.json(
      { error: "Completed review is read-only. Start a separate fix chat." },
      { status: 409 },
    );
  }

  const shouldStopSandboxAfterArchive =
    body.status === "archived" && existingSession.status !== "archived";

  const shouldUnarchive =
    body.status === "running" && existingSession.status === "archived";

  const isBoxdUnarchive =
    shouldUnarchive && existingSession.sandboxState?.type === "boxd";
  const ARCHIVE_STOP_GRACE_MS = 30_000;
  const hasPendingArchiveSandbox =
    shouldUnarchive &&
    !isRetiredSandboxState(existingSession.sandboxState) &&
    !existingSession.snapshotUrl &&
    hasRuntimeSandboxState(existingSession.sandboxState);
  const archiveUpdatedMs = existingSession.updatedAt
    ? new Date(existingSession.updatedAt).getTime()
    : 0;
  const isFreshArchiveStop =
    !isBoxdUnarchive &&
    hasPendingArchiveSandbox &&
    Number.isFinite(archiveUpdatedMs) &&
    Date.now() - archiveUpdatedMs < ARCHIVE_STOP_GRACE_MS;

  if (
    isFreshArchiveStop ||
    (isBoxdUnarchive &&
      (existingSession.lifecycleState === "hibernating" ||
        existingSession.lifecycleRunId?.startsWith("verified-cleanup:")))
  ) {
    return Response.json(
      {
        error:
          "Sandbox is still being paused for this archived session. Please try unarchiving again in a few seconds.",
      },
      { status: 409 },
    );
  }

  if (
    body.permissionModeOverride !== undefined &&
    body.permissionModeOverride !== null &&
    body.permissionModeOverride !== "ask" &&
    body.permissionModeOverride !== "autoAccept" &&
    body.permissionModeOverride !== "fullAccess"
  ) {
    return Response.json(
      { error: "Invalid permissionModeOverride value" },
      { status: 400 },
    );
  }

  if (body.projectId !== undefined && body.projectId !== null) {
    if (typeof body.projectId !== "string" || !body.projectId.trim()) {
      return Response.json({ error: "Invalid folder ID" }, { status: 400 });
    }
    const targetProject = await getProjectById(body.projectId.trim());
    if (!targetProject || targetProject.userId !== existingSession.userId) {
      return Response.json({ error: "Folder not found" }, { status: 404 });
    }
  }

  const updatePayload: UpdateSessionRequest &
    Partial<{
      lifecycleState: "archived" | "failed" | null;
      lifecycleError: string | null;
      sandboxState: null;
      sandboxExpiresAt: null;
      hibernateAfter: null;
    }> = { ...body };

  if (shouldUnarchive) {
    // Reset lifecycle state so the session can be resumed normally.
    // If an older archive-stop job never cleared sandboxState, clear the stale
    // runtime handle here instead of permanently deadlocking unarchive with 409.
    const retainedLegacy = hasRetainedLegacyWorkspace(
      existingSession.sandboxState,
    );
    updatePayload.lifecycleState = retainedLegacy ? "failed" : null;
    updatePayload.lifecycleError = retainedLegacy
      ? RETAINED_LEGACY_WORKSPACE_NOTICE
      : null;
    if (hasPendingArchiveSandbox && !isBoxdUnarchive) {
      updatePayload.sandboxState = null;
    }
  }

  const updatedSession = shouldStopSandboxAfterArchive
    ? (
        await archiveSession(sessionId, {
          currentSession: existingSession,
          update: updatePayload,
          logPrefix: "[Sessions]",
        })
      ).session
    : isBoxdUnarchive
      ? await unarchiveBoxdSession(sessionId, updatePayload)
      : await updateSession(sessionId, updatePayload);

  if (!updatedSession) {
    if (isBoxdUnarchive) {
      return Response.json(
        {
          error:
            "Workspace changed or backup is in progress; retry unarchiving.",
        },
        { status: 409 },
      );
    }
    return Response.json({ error: "Session not found" }, { status: 404 });
  }

  if (
    typeof body.projectId === "string" &&
    body.projectId.trim().length > 0 &&
    body.projectId.trim() !== existingSession.projectId
  ) {
    const { migrateSessionToProjectSandbox } =
      await import("@/lib/sandbox/migrate-to-project");
    await migrateSessionToProjectSandbox({
      session: existingSession,
      targetProjectId: body.projectId.trim(),
    }).catch(() => {});
  }

  return Response.json({ session: updatedSession });
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const session = await getServerSession();
  if (!session?.user) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { sessionId } = await params;
  const existingSession = await getSessionById(sessionId);

  if (!existingSession) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }

  const isOwner = existingSession.userId === session.user.id;
  const isAdmin = isOwner
    ? false
    : await isUserAdmin(session.user.id).catch(() => false);
  if (!isOwner && !isAdmin) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  if (!(await deleteSession(sessionId))) {
    // The locked database predicate is authoritative, including when the
    // workspace changed since the initial access check. This notice is
    // only specific when the already-authorized row has a legacy handle.
    if (hasRetainedLegacyWorkspace(existingSession.sandboxState)) {
      return Response.json(
        {
          code: "RETAINED_LEGACY_WORKSPACE",
          error:
            "This chat has a retained workspace from a retired provider. Contact support for verified recovery or cleanup before permanently deleting it. The workspace reference was retained.",
        },
        { status: 409 },
      );
    }
    return Response.json(
      {
        error:
          "Workspace still has a retained machine or is provisioning. Archive it instead; permanent deletion requires verified cleanup.",
      },
      { status: 409 },
    );
  }
  return Response.json({ success: true });
}
