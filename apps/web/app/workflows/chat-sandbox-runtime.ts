import type { discoverSkills } from "@entry-agents/agent";
import type { SandboxState } from "@entry-agents/sandbox";
import type { ManagedReviewRunScope } from "@/lib/db/pr-review-closure";
import type { SessionWithoutCachedDiff } from "@/lib/db/sessions";
import { IMAGE_UPLOADS_DIR } from "@/lib/sandbox/uploads-gitignore";
import { withoutUndefined } from "@/app/workflows/serialization";
import { isSandboxActive } from "@/lib/sandbox/utils";

type SessionRecord = SessionWithoutCachedDiff;
type DiscoveredSkills = Awaited<ReturnType<typeof discoverSkills>>;

export type ResolvedChatSandboxRuntime = {
  cancelledReason?: "managed_pr_closed";
  sandboxState?: SandboxState;
  /**
   * A DB-observed working-directory hint only; not a connection receipt.
   * Absent when provisioning, migrating, or failed --
   * the turn must not block on any of those, so the agent starts without a
   * workspace and its tools pick one up on their own later.
   */
  workingDirectory?: string;
  currentBranch?: string;
  environmentDetails?: string;
  skills: DiscoveredSkills;
  didSetupWorkspace: boolean;
  sessionTitle: string;
  repoOwner?: string;
  repoName?: string;
};

async function cachedSessionSkills(params: {
  sessionId: string;
  sandboxState: SandboxState | null | undefined;
}): Promise<DiscoveredSkills> {
  const [{ getCachedSkills }, { hasPersonalWorkspaceMarker }] =
    await Promise.all([
      import("@/lib/skills-cache"),
      import("@entry-agents/sandbox/state.js"),
    ]);
  const cached = hasPersonalWorkspaceMarker(params.sandboxState)
    ? null
    : await getCachedSkills(params.sessionId, params.sandboxState);
  const { getBuiltinSkillsMetadata } =
    await import("@entry-agents/agent/builtin-skills");
  const builtins = getBuiltinSkillsMetadata();
  const discovered = cached ?? [];
  const names = new Set(discovered.map((skill) => skill.name.toLowerCase()));
  return [
    ...discovered,
    ...builtins.filter((skill) => !names.has(skill.name.toLowerCase())),
  ];
}

type ReadySessionSandbox = {
  cancelledReason?: "managed_pr_closed";
  session: SessionRecord;
  didSetupWorkspace: boolean;
  /** True only when a usable sandbox is up right now. */
  liveSandbox: boolean;
};

/** Validate ownership and report existing live sandbox state without starting a VM.
 * The agent starts with repository metadata; an actual workspace tool or
 * explicit workspace action is the only provisioning trigger. */
async function getReadySessionSandbox(params: {
  sessionId: string;
  userId: string;
  sandboxFreeOnly?: boolean;
  managedReview?: ManagedReviewRunScope;
}): Promise<ReadySessionSandbox> {
  const { getSessionById } = await import("@/lib/db/sessions");
  const session = await getSessionById(params.sessionId, {
    omitCachedDiff: true,
  });
  if (!session) {
    throw new Error("Session not found");
  }
  if (session.userId !== params.userId) {
    throw new Error("Unauthorized");
  }
  if (session.status === "archived") {
    if (
      params.managedReview &&
      params.managedReview.userId === params.userId &&
      params.managedReview.sessionId === params.sessionId &&
      session.kind === "pr_review" &&
      (session.prStatus === "closed" || session.prStatus === "merged")
    ) {
      const { isManagedReviewClosed } =
        await import("@/lib/db/pr-review-closure");
      if (await isManagedReviewClosed(params.managedReview)) {
        return {
          session,
          didSetupWorkspace: false,
          liveSandbox: false,
          cancelledReason: "managed_pr_closed",
        };
      }
    }
    throw new Error("Session is archived");
  }

  // A sandbox-free turn needs the repository metadata for GitHub read tools,
  // not a VM, provision state, skill scan or connection.
  if (params.sandboxFreeOnly) {
    return { session, didSetupWorkspace: false, liveSandbox: false };
  }

  // Bootstrap is strictly metadata-only. A retained handle or an in-flight
  // backup is not a reason to block a text answer, reconcile sibling VMs, or
  // authorize a later workspace side effect. The explicit demand gate owns
  // active workspace checks, including review isolation.
  const { hasPersonalWorkspaceMarker } =
    await import("@entry-agents/sandbox/state.js");
  return {
    session,
    didSetupWorkspace: false,
    liveSandbox:
      !hasPersonalWorkspaceMarker(session.sandboxState) &&
      isLiveChatSandbox(session),
  };
}

function isLiveChatSandbox(
  session: SessionRecord,
): session is SessionRecord & { sandboxState: SandboxState } {
  return (
    (session.lifecycleState === "active" || session.lifecycleState == null) &&
    isSandboxActive(session.sandboxState)
  );
}

/**
 * Resolves the session's workspace runtime for this turn.
 *
 * AGENT-FIRST CONTRACT: no implicit provisioning. Existing active
 * workspaces retain context; otherwise the agent decides whether a real
 * workspace tool is needed and invokes the admission-aware tool gate.
 *
 * Every value returned here crosses a `"use step"` boundary, so no property
 * may be `undefined`: the Workflow SDK rejects `undefined` outright and
 * fails the run with a non-retryable SerializationError. Optional fields
 * are therefore *omitted*, not set to undefined.
 */
export async function resolveChatSandboxRuntime(params: {
  userId: string;
  sessionId: string;
  sandboxFreeOnly?: boolean;
  managedReview?: ManagedReviewRunScope;
}): Promise<ResolvedChatSandboxRuntime> {
  "use step";

  const { session, didSetupWorkspace, liveSandbox, cancelledReason } =
    await getReadySessionSandbox({
      sessionId: params.sessionId,
      userId: params.userId,
      sandboxFreeOnly: params.sandboxFreeOnly,
      managedReview: params.managedReview,
    });

  if (cancelledReason) {
    return {
      cancelledReason,
      didSetupWorkspace: false,
      sessionTitle: session.title,
      skills: [],
    };
  }

  if (params.sandboxFreeOnly) {
    return withoutUndefined({
      didSetupWorkspace: false,
      sessionTitle: session.title,
      ...(session.repoOwner ? { repoOwner: session.repoOwner } : {}),
      ...(session.repoName ? { repoName: session.repoName } : {}),
      ...(session.branch ? { currentBranch: session.branch } : {}),
      skills: [],
    });
  }

  const sessionContext = {
    didSetupWorkspace,
    sessionTitle: session.title,
    ...(session.repoOwner ? { repoOwner: session.repoOwner } : {}),
    ...(session.repoName ? { repoName: session.repoName } : {}),
  };
  const skills = await cachedSessionSkills({
    sessionId: params.sessionId,
    sandboxState: session.sandboxState,
  });

  if (!liveSandbox || !session.sandboxState) {
    // Never include a placeholder as a live handle: turn finalization, diff
    // and backup paths may connect it and inadvertently create a sandbox.
    return withoutUndefined({
      ...sessionContext,
      ...(session.branch ? { currentBranch: session.branch } : {}),
      skills,
    });
  }

  // AGENT-FIRST GUARANTEE: Never wait or block the turn on a slow sandbox
  // connect or container skills discovery before the model can start.
  // An active DB pointer is only a context hint, not physical liveness.
  // Container connection and
  // execution happen lazily when a tool is called via
  // sandboxLifecycleHooks.beforeCommand(), allowing the model to start
  // streaming tokens immediately upon message send.
  return withoutUndefined({
    ...sessionContext,
    sandboxState: session.sandboxState,
    workingDirectory: "/workspace",
    ...(session.branch ? { currentBranch: session.branch } : {}),
    skills,
  });
}

// Attachment paths are derived before model conversion without touching the
// provider. Only compact references cross subsequent Workflow steps. Original
// bytes stay in the exact authorized chat message.
export type PendingImageAttachment = {
  messageId: string;
  mediaType: string;
  dataUrl: string;
};
export type WorkspaceImageReference = {
  messageId: string;
  mediaType: string;
  path: string;
};

function decodeImage(image: PendingImageAttachment): Buffer {
  const prefix = `data:${image.mediaType};base64,`;
  if (
    !/^image\/[a-zA-Z0-9.+-]+$/.test(image.mediaType) ||
    !image.dataUrl.startsWith(prefix)
  )
    throw new Error("Unsupported workspace attachment format");
  return Buffer.from(image.dataUrl.slice(prefix.length), "base64");
}
async function deriveImagePath(
  image: PendingImageAttachment,
  chatId: string,
): Promise<string> {
  const { createHash } = await import("node:crypto");
  const chatHash = createHash("sha256")
    .update(chatId)
    .digest("hex")
    .slice(0, 24);
  const hash = createHash("sha256")
    .update(decodeImage(image))
    .digest("hex")
    .slice(0, 24);
  const subtype = image.mediaType.split("/")[1] ?? "bin";
  const ext =
    subtype === "jpeg"
      ? "jpg"
      : /^[a-zA-Z0-9]{1,12}$/.test(subtype)
        ? subtype
        : "bin";
  return `${IMAGE_UPLOADS_DIR}/chat-${chatHash}/${hash}.${ext}`;
}

export async function planWorkspaceImageReferences(params: {
  chatId: string;
  images: PendingImageAttachment[];
}): Promise<WorkspaceImageReference[]> {
  "use step";
  return Promise.all(
    params.images.map(async (image) => ({
      messageId: image.messageId,
      mediaType: image.mediaType,
      path: await deriveImagePath(image, params.chatId),
    })),
  );
}

/** Only invoked from an explicit workspace demand after obtaining a
 * non-creating, non-resuming sandbox handle for the exact active chat. A
 * future scoped personal runtime must use a private attachment mount: the
 * legacy shared fixed root is not an attachment privacy boundary. */
/** This is a conservative legacy-root eligibility read only, before an
 * explicit attachment tool can spend VM capacity. The active lease and
 * project/privacy scope are revalidated again before staging. */
export async function canStagePrivateWorkspaceImage(params: {
  userId: string;
  sessionId: string;
  chatId: string;
}): Promise<boolean> {
  const [
    { getSessionById, getChatsBySessionId, getSessionsByUserId },
    { getUserBillingState },
    { isUserAdmin },
    { getSandboxPlanPolicy, isSandboxSharedAcrossSessions },
    { hasPersonalWorkspaceMarker },
  ] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/billing/credit-ledger"),
    import("@/lib/db/users"),
    import("@/lib/billing/sandbox-limits"),
    import("@entry-agents/sandbox/state.js"),
  ]);
  const [session, chats, siblings, admin, billing] = await Promise.all([
    getSessionById(params.sessionId, { omitCachedDiff: true }),
    getChatsBySessionId(params.sessionId),
    getSessionsByUserId(params.userId, { includeAllKinds: true }),
    isUserAdmin(params.userId),
    getUserBillingState(params.userId),
  ]);
  return Boolean(
    session &&
    session.userId === params.userId &&
    session.kind === "interactive" &&
    session.status !== "archived" &&
    !session.projectId &&
    !hasPersonalWorkspaceMarker(session.sandboxState) &&
    (!session.sandboxState || session.sandboxState.type === "boxd") &&
    chats.length === 1 &&
    chats[0]?.id === params.chatId &&
    !getSandboxPlanPolicy(billing?.plan, admin).sharedVm &&
    !isSandboxSharedAcrossSessions(session.id, session.sandboxState, siblings),
  );
}

export async function materializeWorkspaceImagesForChat(params: {
  userId: string;
  sessionId: string;
  chatId: string;
  workflowRunId: string;
  sandboxState: SandboxState;
  sandbox: import("@entry-agents/sandbox").Sandbox;
  references: WorkspaceImageReference[];
  checkCancelled: () => void;
}): Promise<{ staged: boolean }> {
  if (!params.references.length) return { staged: true };
  params.checkCancelled();
  const [
    {
      getSessionById,
      getChatById,
      getChatMessageByIdForChat,
      getSessionsByUserId,
      getChatsBySessionId,
    },
    {
      getSandboxRuntimeHandle,
      isSandboxSharedAcrossSessions,
      getSandboxPlanPolicy,
    },
    { getUserBillingState },
    { isUserAdmin },
    { ensureUploadsGitignored },
    { hasPersonalWorkspaceMarker },
  ] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/billing/sandbox-limits"),
    import("@/lib/billing/credit-ledger"),
    import("@/lib/db/users"),
    import("@/lib/sandbox/uploads-gitignore"),
    import("@entry-agents/sandbox/state.js"),
  ]);
  let generation: number | undefined;
  let projectId: string | null | undefined;
  let initialized = false;
  const assertActive = async () => {
    params.checkCancelled();
    const [session, chat] = await Promise.all([
      getSessionById(params.sessionId, { omitCachedDiff: true }),
      getChatById(params.chatId),
    ]);
    const handle = getSandboxRuntimeHandle(params.sandboxState);
    if (
      !session ||
      session.userId !== params.userId ||
      session.status === "archived" ||
      session.lifecycleState !== "active" ||
      (initialized &&
        (session.lifecycleVersion !== generation ||
          session.projectId !== projectId)) ||
      !chat ||
      chat.sessionId !== params.sessionId ||
      chat.activeStreamId !== params.workflowRunId ||
      !handle ||
      getSandboxRuntimeHandle(session.sandboxState) !== handle
    )
      throw new Error(
        "The active workspace changed; retry the attachment operation.",
      );
    return session;
  };
  const session = await assertActive();
  generation = session.lifecycleVersion;
  projectId = session.projectId;
  initialized = true;
  const [siblings, chats, isAdmin, billing] = await Promise.all([
    getSessionsByUserId(params.userId, { includeAllKinds: true }),
    getChatsBySessionId(params.sessionId),
    isUserAdmin(params.userId),
    getUserBillingState(params.userId),
  ]);
  // Neither a per-chat path nor a shared checkout is a security boundary.
  // Do not hydrate private images into legacy shared-plan/project roots or a
  // marked personal VM without a real per-chat attachment mount.
  if (
    session.projectId ||
    chats.length !== 1 ||
    chats[0]?.id !== params.chatId ||
    getSandboxPlanPolicy(billing?.plan, isAdmin).sharedVm ||
    isSandboxSharedAcrossSessions(session.id, session.sandboxState, siblings) ||
    hasPersonalWorkspaceMarker(params.sandboxState)
  )
    return { staged: false };
  const candidates: { path: string; buffer: Buffer }[] = [];
  const byMessage = new Map<string, WorkspaceImageReference[]>();
  for (const ref of params.references)
    byMessage.set(ref.messageId, [
      ...(byMessage.get(ref.messageId) ?? []),
      ref,
    ]);
  for (const [messageId, refs] of byMessage) {
    params.checkCancelled();
    const row = await getChatMessageByIdForChat(messageId, params.chatId);
    if (!row || row.role !== "user")
      throw new Error("This chat attachment is unavailable.");
    const stored = row.parts;
    const parts = Array.isArray(stored)
      ? stored
      : stored &&
          typeof stored === "object" &&
          "parts" in stored &&
          Array.isArray(stored.parts)
        ? stored.parts
        : [];
    const matched = new Set<WorkspaceImageReference>();
    for (const part of parts) {
      if (
        !part ||
        typeof part !== "object" ||
        part.type !== "file" ||
        typeof part.mediaType !== "string" ||
        typeof part.url !== "string" ||
        !part.mediaType.startsWith("image/") ||
        !part.url.startsWith(`data:${part.mediaType};base64,`)
      )
        continue;
      const image = { messageId, mediaType: part.mediaType, dataUrl: part.url };
      const path = await deriveImagePath(image, params.chatId);
      for (const ref of refs)
        if (ref.path === path && ref.mediaType === image.mediaType) {
          matched.add(ref);
          const buffer = decodeImage(image);
          if (buffer.length > 20 * 1024 * 1024)
            throw new Error(
              "This chat attachment exceeds the workspace file size limit.",
            );
          candidates.push({ path, buffer });
        }
    }
    if (matched.size !== refs.length)
      throw new Error("This chat attachment is unavailable.");
  }
  await assertActive();
  await ensureUploadsGitignored(params.sandbox);
  for (const file of candidates) {
    await assertActive();
    const exists = await params.sandbox.access(file.path).then(
      () => true,
      () => false,
    );
    if (exists) {
      const stats = await params.sandbox.stat(file.path);
      if (
        !stats.isFile() ||
        stats.size !== file.buffer.length ||
        !file.buffer.equals(await params.sandbox.readFileBuffer(file.path))
      )
        throw new Error(
          "Existing attachment path contains different bytes; retry from an isolated workspace.",
        );
    } else {
      await params.sandbox.mkdir(
        file.path.slice(0, file.path.lastIndexOf("/")),
        { recursive: true },
      );
      await params.sandbox.writeFileBuffer(file.path, file.buffer);
    }
  }
  return { staged: true };
}

/** Private files remain unavailable on shared legacy roots; ordinary tools
 * can still work. Do not silently return another chat's same-named bytes. */
export function restrictUnstagedWorkspaceImages(
  sandbox: import("@entry-agents/sandbox").Sandbox,
  refs: WorkspaceImageReference[],
  checkPrivateScope?: () => Promise<boolean>,
): import("@entry-agents/sandbox").Sandbox {
  const paths = new Set(refs.map((ref) => ref.path));
  return new Proxy(sandbox, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (
        [
          "stat",
          "access",
          "readFile",
          "readFileBuffer",
          "readWorkspaceFile",
        ].includes(String(key))
      )
        return async (path: string, ...args: unknown[]) => {
          const relative = path.startsWith(target.workingDirectory + "/")
            ? path.slice(target.workingDirectory.length + 1)
            : path;
          if (paths.has(relative)) {
            const exactDigest = relative.split("/").at(-1)?.split(".")[0];
            const verifiedPriorFile = await (async () => {
              if (!checkPrivateScope || !(await checkPrivateScope()))
                return false;
              const stats = await target.stat(relative);
              if (!stats.isFile() || stats.size > 20 * 1024 * 1024)
                return false;
              const bytes = await target.readFileBuffer(relative);
              const { createHash } = await import("node:crypto");
              return (
                createHash("sha256")
                  .update(bytes)
                  .digest("hex")
                  .slice(0, 24) === exactDigest
              );
            })().catch(() => false);
            if (!verifiedPriorFile)
              throw new Error(
                "This attachment is not a workspace file yet. Use workspace_image_stage for the exact reference if file bytes are needed. Shared or unsupported workspaces require a vision-capable model or an isolated standalone workspace.",
              );
          }
          return value.call(target, path, ...args);
        };
      return value.bind(target);
    },
  });
}
