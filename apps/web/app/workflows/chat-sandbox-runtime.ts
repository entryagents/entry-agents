import type { discoverSkills } from "@entry-agents/agent";
import type { SandboxState } from "@entry-agents/sandbox";
import type { ManagedReviewRunScope } from "@/lib/db/pr-review-closure";
import type { getSessionById } from "@/lib/db/sessions";
import { IMAGE_UPLOADS_DIR } from "@/lib/sandbox/uploads-gitignore";
import { withoutUndefined } from "@/app/workflows/serialization";
import { isSandboxActive } from "@/lib/sandbox/utils";
import { isSharedTerminalMachineEligible } from "@/lib/sandbox/verified-cleanup-core";

type SessionRecord = NonNullable<Awaited<ReturnType<typeof getSessionById>>>;
type DiscoveredSkills = Awaited<ReturnType<typeof discoverSkills>>;

export type ResolvedChatSandboxRuntime = {
  cancelledReason?: "managed_pr_closed";
  sandboxState?: SandboxState;
  /** Bound to the same authoritative row as sandboxState, never reread at finish. */
  sandboxLifecycleVersion?: number;
  sharedTerminalMachineEligible?: true;
  /**
   * Present only when a live sandbox was actually connected this turn.
   * Absent when the sandbox is still provisioning, migrating, or failed --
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
  const { getCachedSkills } = await import("@/lib/skills-cache");
  const cached = await getCachedSkills(params.sessionId, params.sandboxState);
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
  const session = await getSessionById(params.sessionId);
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

  if (session.lifecycleState === "hibernating")
    throw new Error("Workspace backup in progress; retry shortly");

  let activeSession = session;
  if (isLiveChatSandbox(activeSession)) {
    const [
      { getSessionsByUserId },
      { isUserAdmin },
      { getUserBillingState },
      { getPlanDefinition },
      { isSandboxSharedAcrossSessions, isReadOnlyReviewSandbox },
    ] = await Promise.all([
      import("@/lib/db/sessions"),
      import("@/lib/db/users"),
      import("@/lib/billing/credit-ledger"),
      import("@/lib/billing/plans"),
      import("@/lib/billing/sandbox-limits"),
    ]);

    const [isAdmin, userSessions] = await Promise.all([
      isUserAdmin(params.userId).catch(() => false),
      getSessionsByUserId(params.userId).catch((error) => {
        if (isReadOnlyReviewSandbox(activeSession)) throw error;
        return [];
      }),
    ]);
    if (
      isReadOnlyReviewSandbox(activeSession) &&
      isSandboxSharedAcrossSessions(
        activeSession.id,
        activeSession.sandboxState,
        userSessions,
      )
    ) {
      throw new Error(
        "Read-only review cannot use a shared workspace. Start a new isolated review.",
      );
    }
    const billingState = await getUserBillingState(params.userId, {
      isAdmin,
    }).catch(() => null);
    const isFreeUser =
      !isAdmin && getPlanDefinition(billingState?.plan).id === "free";

    if (
      !isFreeUser &&
      isSandboxSharedAcrossSessions(
        activeSession.id,
        activeSession.sandboxState,
        userSessions,
      )
    ) {
      const { reconcileUserSandboxesOnPlanUpgrade } =
        await import("@/lib/sandbox/upgrade-reconcile");
      await reconcileUserSandboxesOnPlanUpgrade(params.userId).catch(() => {});
      const refreshed = await getSessionById(params.sessionId);
      if (refreshed) {
        activeSession = refreshed;
      }
    }

    if (isLiveChatSandbox(activeSession)) {
      return {
        session: activeSession,
        didSetupWorkspace: false,
        liveSandbox: true,
      };
    }
  }

  return {
    session: activeSession,
    didSetupWorkspace: false,
    liveSandbox: false,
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
  // The sandbox is marked active in DB, so return immediately with the
  // standard workspace directory and branch. Container connection and
  // execution happen lazily when a tool is called via
  // sandboxLifecycleHooks.beforeCommand(), allowing the model to start
  // streaming tokens immediately upon message send.
  return withoutUndefined({
    ...sessionContext,
    sandboxState: session.sandboxState,
    sandboxLifecycleVersion: session.lifecycleVersion,
    ...(session.sandboxState.type === "boxd" &&
    isSharedTerminalMachineEligible(process.env, session.sandboxState.machineId)
      ? { sharedTerminalMachineEligible: true as const }
      : {}),
    workingDirectory: "/workspace",
    ...(session.branch ? { currentBranch: session.branch } : {}),
    skills,
  });
}

// ── Image attachment offload ────────────────────────────────────────
//
// Owner decision (2026-08-12): images attached in chat should never be
// re-sent to the model as raw multimodal content on every turn (expensive,
// and most of our current models aren't vision-capable anyway). Instead,
// write the decoded image once into the session's own sandbox filesystem
// and hand the agent nothing but the file path -- it already has `read`
// and `bash` tools to look at the file itself if it needs to.

export type PendingImageAttachment = {
  /** e.g. "image/png" */
  mediaType: string;
  /** data: URL, e.g. "data:image/png;base64,...." */
  dataUrl: string;
};

function extensionForMediaType(mediaType: string): string {
  const subtype = mediaType.split("/")[1] ?? "bin";
  // jpeg is the only common mismatch between MIME subtype and conventional extension.
  return subtype === "jpeg" ? "jpg" : subtype.replace(/[^a-z0-9]/gi, "");
}

function decodeImageDataUrl(dataUrl: string): Buffer {
  const commaIndex = dataUrl.indexOf(",");
  const base64Payload =
    commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : dataUrl;
  return Buffer.from(base64Payload, "base64");
}

/**
 * Writes each attached image into the sandbox (skipping any that are
 * already there) and returns the workspace-relative path for each, in the
 * same order as the input array.
 */
export async function persistImageAttachmentsToSandbox(params: {
  sandboxState: SandboxState;
  images: PendingImageAttachment[];
}): Promise<string[]> {
  "use step";

  if (params.images.length === 0) {
    return [];
  }

  const [{ createHash }, { connectSandbox }, { ensureUploadsGitignored }] =
    await Promise.all([
      import("node:crypto"),
      import("@entry-agents/sandbox"),
      import("@/lib/sandbox/uploads-gitignore"),
    ]);

  const sandbox = await connectSandbox(params.sandboxState);

  // Belt-and-suspenders: make sure this directory is gitignored *before*
  // writing anything into it, so there's no window where an uncommitted
  // auto-commit step (or the agent's own bash tool) could sweep it up.
  await ensureUploadsGitignored(sandbox);

  const paths: string[] = [];

  for (const image of params.images) {
    const buffer = decodeImageDataUrl(image.dataUrl);
    const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
    const extension = extensionForMediaType(image.mediaType);
    const path = `${IMAGE_UPLOADS_DIR}/${hash}.${extension}`;

    const alreadyExists = await sandbox
      .access(path)
      .then(() => true)
      .catch(() => false);

    if (!alreadyExists) {
      await sandbox.writeFileBuffer(path, buffer);
    }

    paths.push(path);
  }

  return paths;
}
