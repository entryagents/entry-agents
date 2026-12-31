import { mustRetainBoxdWorkspace } from "./workspace-identity-policy";
import {
  SandboxAdmissionCancelledError,
  SandboxAdmissionRecoveryRequiredError,
} from "./admission-errors";
import {
  requestSandboxAdmission,
  assertSandboxAdmissionOwner,
  beginSandboxAllocationDispatch,
  recordSandboxAllocationCandidate,
  releaseUndispatchedSandboxAdmission,
  markSandboxAdmissionUncertain,
  publishSandboxAdmission,
  publishExistingSandbox,
  preflightExistingSandboxAlias,
  sandboxWorkspacePublicationFence,
  sandboxAdmissionWorkspaceFingerprint,
  getSandboxAdmissionBySessionId,
  cancelSandboxAdmission,
  type SandboxAdmissionReservation,
} from "@/lib/db/sandbox-admissions";
import {
  hasRetainedLegacyWorkspace,
  RETAINED_LEGACY_WORKSPACE_NOTICE,
  ProvisioningClaimRetainedError,
} from "./provisioning-blockers";
import "server-only";
import { isVerifiedDemandWorkspace } from "./workspace-demand-gate";

import {
  connectSandbox,
  DEFAULT_SANDBOX_PROVIDER,
  requireSandboxProvider,
  type Sandbox,
  type BoxdExistingIdentity,
  type SandboxProvider,
  type SandboxState,
  type Source,
} from "@entry-agents/sandbox";
import {
  getSessionById,
  getSessionsByUserId,
  type SessionRecord,
} from "@/lib/db/sessions";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import { getPlanDefinition } from "@/lib/billing/plans";
import {
  FREE_USER_SANDBOX_INACTIVITY_TIMEOUT_MS,
  getSandboxPlanPolicy,
  getSandboxRuntimeHandle,
  isSnapshotRestorable,
  isReadOnlyReviewSandbox,
  isSandboxSharedAcrossSessions,
  resolveFreeTierSandboxReuse,
  resolveSandboxVcpusForPlan,
} from "@/lib/billing/sandbox-limits";
import { db } from "@/lib/db/client";
import { users } from "@/lib/db/schema";
import { isUserAdmin } from "@/lib/db/users";
import { isHobbyResourceProfile } from "@/lib/deployment/resource-profile";
import {
  verifyRepoAccess,
  getRepoAccessErrorMessage,
} from "@/lib/github/access";
import {
  mintInstallationToken,
  revokeInstallationToken,
} from "@/lib/github/app";
import { getGitHubUserProfile } from "@/lib/github/users";
import { getReviewSandboxSetupToken } from "./review-sandbox-access";
import {
  DEFAULT_SANDBOX_BASE_SNAPSHOT_ID,
  DEFAULT_SANDBOX_PORTS,
  DEFAULT_SANDBOX_TIMEOUT_MS,
  getSandboxDriveConfig,
} from "@/lib/sandbox/config";
import {
  buildActiveLifecycleUpdate,
  getNextLifecycleVersion,
} from "@/lib/sandbox/lifecycle";
import { kickSandboxLifecycleWorkflow } from "@/lib/sandbox/lifecycle-kick";
import {
  checkRecordedR2Archive,
  isR2SnapshotUrl,
  restoreSandboxWorkspaceFromR2,
} from "@/lib/sandbox/r2-sandbox-io";
import { requireRecordedArchive } from "./recorded-archive-restore";
import { isSandboxActive, isSandboxState } from "@/lib/sandbox/utils";
import { installGlobalSkills } from "@/lib/skills/global-skill-installer";
import { eq } from "drizzle-orm";

type UserRecord = {
  id: string;
  username: string;
  name: string | null;
  email: string | null;
};

export type ProvisionSessionSandboxResult = {
  sandbox: Sandbox;
  sandboxState: SandboxState;
  workingDirectory: string;
  currentBranch?: string;
  environmentDetails?: string;
  didSetupWorkspace: boolean;
  session: SessionRecord;
};

export class SessionArchivedDuringProvisioningError extends Error {
  constructor(sessionId: string) {
    super(`Session ${sessionId} was archived during sandbox provisioning`);
    this.name = "SessionArchivedDuringProvisioningError";
  }
}

export async function getUserById(userId: string): Promise<UserRecord | null> {
  const [user] = await db
    .select({
      id: users.id,
      username: users.username,
      name: users.name,
      email: users.email,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  return user ?? null;
}

function buildSandboxSource(session: SessionRecord): Source | undefined {
  if (!session.cloneUrl) {
    return undefined;
  }

  const branchExistsOnOrigin = session.prNumber != null;
  const shouldCreateNewBranch = session.isNewBranch && !branchExistsOnOrigin;

  return {
    repo: session.cloneUrl,
    ...(shouldCreateNewBranch
      ? { newBranch: session.branch ?? undefined }
      : { branch: session.branch ?? "main" }),
  };
}

/**
 * Resolve the provider that owns this session.
 *
 * The session's persisted `sandboxState.type` IS the user's choice (it is
 * written at session-create from the registry-driven selector), so
 * provisioning reads it here instead of asserting a vendor. A persisted
 * type that is not registered throws rather than defaulting: silently
 * provisioning Vercel for a session that asked for Boat would defeat the
 * entire selector.
 */
function resolveSessionProvider(session: SessionRecord): SandboxProvider {
  const rawType = session.sandboxState?.type;
  if (rawType === undefined || rawType === null) {
    return requireSandboxProvider(DEFAULT_SANDBOX_PROVIDER);
  }
  return requireSandboxProvider(String(rawType));
}

async function buildSandboxState(
  session: SessionRecord,
  overrideExistingState?: SandboxState | null,
): Promise<SandboxState> {
  const provider = resolveSessionProvider(session);
  const existingState =
    overrideExistingState === undefined
      ? session.sandboxState
      : overrideExistingState;
  const source = buildSandboxSource(session);

  return await provider.buildProvisionState({
    existing: isSandboxState(existingState) ? existingState : undefined,
    sessionId: session.id,
    source,
  });
}

async function getGitUser(user: UserRecord) {
  const profile = await getGitHubUserProfile(user.id);
  const githubNoreplyEmail =
    profile?.externalUserId && profile.username
      ? `${profile.externalUserId}+${profile.username}@users.noreply.github.com`
      : undefined;

  return {
    name: user.name ?? profile?.username ?? user.username,
    email:
      githubNoreplyEmail ??
      user.email ??
      `${user.username}@users.noreply.github.com`,
  };
}

async function getSetupToken(params: {
  userId: string;
  session: SessionRecord;
}): Promise<{ token: string; isInstallationToken: boolean } | undefined> {
  if (!params.session.cloneUrl) {
    return undefined;
  }
  if (!params.session.repoOwner || !params.session.repoName) {
    throw new Error("Session is missing repository metadata");
  }

  if (params.session.readOnlyGithub || params.session.kind === "pr_review") {
    return getReviewSandboxSetupToken({
      userId: params.userId,
      repoOwner: params.session.repoOwner,
      repoName: params.session.repoName,
    });
  }

  const access = await verifyRepoAccess({
    userId: params.userId,
    owner: params.session.repoOwner,
    repo: params.session.repoName,
  });
  if (!access.ok) {
    // verifyRepoAccess already confirmed the user's OAuth token can read this
    // repo before returning no_installation / app_no_access. Fall back to the
    // user's GitHub OAuth token so forks and org repos without the App still
    // clone and boot cleanly.
    if (
      access.reason === "no_installation" ||
      access.reason === "app_no_access"
    ) {
      const { getUserGitHubToken } = await import("@/lib/github/token");
      const userToken = await getUserGitHubToken(params.userId).catch(
        () => null,
      );
      if (userToken) {
        return { token: userToken, isInstallationToken: false };
      }
    }
    throw new Error(getRepoAccessErrorMessage(access.reason));
  }

  const minted = await mintInstallationToken({
    installationId: access.installationId,
    repositoryIds: [access.repositoryId],
    permissions: { contents: "read" },
  });
  return { token: minted.token, isInstallationToken: true };
}

async function installSessionGlobalSkills(params: {
  session: SessionRecord;
  sandbox: Sandbox;
  didSetupWorkspace: boolean;
}): Promise<void> {
  if (!params.didSetupWorkspace) {
    return;
  }

  const globalSkillRefs = params.session.globalSkillRefs ?? [];
  if (globalSkillRefs.length === 0) {
    return;
  }

  try {
    await installGlobalSkills({
      sandbox: params.sandbox,
      globalSkillRefs,
    });
  } catch (error) {
    console.error(
      `Failed to install global skills for session ${params.session.id}:`,
      error,
    );
  }
}

export async function provisionSessionSandbox(params: {
  sessionId: string;
  userId?: string;
  expectedQueueId?: string;
  queueOnCapacity?: boolean;
  /** Server-owned exact Workflow run, never a client field. */
  provisioningRunId?: string;
}): Promise<ProvisionSessionSandboxResult> {
  const session = await getSessionById(params.sessionId);
  if (!session) {
    throw new Error("Session not found");
  }
  if (params.userId && session.userId !== params.userId) {
    throw new Error("Unauthorized");
  }
  if (session.status === "archived") {
    throw new Error("Session is archived");
  }

  if (session.lifecycleState === "hibernating")
    throw new Error("Workspace backup in progress; retry shortly");

  // Retired adapters build a fresh Boxd identity, not a reconnect. A legacy
  // handle/disk cannot be silently replaced by an unverified empty VM.
  if (hasRetainedLegacyWorkspace(session.sandboxState))
    throw new Error(RETAINED_LEGACY_WORKSPACE_NOTICE);

  // All entrypoints (including editor and snapshot restore) share this
  // boundary. A retained claim is not permission to create a replacement.
  const bound = session.sandboxProvisioningRunId;
  const verifiedActive = isVerifiedDemandWorkspace(session);
  const ownsProvisioning =
    Boolean(params.provisioningRunId) &&
    params.provisioningRunId === bound &&
    session.lifecycleState === "provisioning";
  if (
    (params.provisioningRunId && params.provisioningRunId !== bound) ||
    (bound && !ownsProvisioning && !verifiedActive) ||
    (params.provisioningRunId && !ownsProvisioning && !verifiedActive)
  )
    throw new ProvisioningClaimRetainedError();
  const retainedClaimReconnectOnly = Boolean(bound && !ownsProvisioning);

  const didSetupWorkspace = !isSandboxActive(session.sandboxState);
  const [user, isAdmin, userSessions] = await Promise.all([
    getUserById(session.userId),
    isUserAdmin(session.userId).catch(() => false),
    getSessionsByUserId(session.userId, { includeAllKinds: true }),
  ]);
  if (!user) {
    throw new Error("User not found");
  }
  const billingState = await getUserBillingState(session.userId, {
    isAdmin,
  });
  const plan = getPlanDefinition(billingState?.plan);
  const isFreeUser = !isAdmin && plan.id === "free";

  const provider = resolveSessionProvider(session);
  const reviewIsolation = isReadOnlyReviewSandbox(session);
  const reuseDecision = resolveFreeTierSandboxReuse({
    currentSessionId: session.id,
    currentReviewIsolation: reviewIsolation,
    currentSandboxState: session.sandboxState,
    currentProjectId: session.projectId,
    currentRepoOwner: session.repoOwner,
    currentRepoName: session.repoName,
    currentBranch: session.branch,
    requestedProviderType: provider.id,
    userPlan: plan.id,
    isAdmin,
    userSessions,
  });

  if (
    retainedClaimReconnectOnly &&
    (params.expectedQueueId ||
      reuseDecision.mode === "attach-existing" ||
      reuseDecision.mode === "detach-and-provision-fresh" ||
      !getSandboxRuntimeHandle(session.sandboxState))
  )
    throw new ProvisioningClaimRetainedError();

  const publicationFence = sandboxWorkspacePublicationFence(session);
  const sourceSession =
    reuseDecision.mode === "attach-existing"
      ? userSessions.find(
          (candidate) => candidate.id === reuseDecision.sourceSessionId,
        )
      : undefined;
  if (reuseDecision.mode === "attach-existing" && !sourceSession)
    throw new Error("Workspace source changed before connection");
  const sourceFence = sourceSession
    ? sandboxWorkspacePublicationFence(sourceSession)
    : undefined;

  const preflightAlias = async (expectedWaitingQueueId?: string) => {
    if (provider.id !== "boxd" || reuseDecision.mode !== "attach-existing")
      return;
    const preflight =
      sourceFence &&
      (await preflightExistingSandboxAlias(
        publicationFence,
        reuseDecision.targetState,
        sourceFence,
        expectedWaitingQueueId,
      ));
    if (!preflight)
      throw new Error(
        "Workspace changed before sandbox connection; retry from current workspace state",
      );
    return preflight.boxdIdentity;
  };
  // Check before any provider work (including setup-token minting) or queue
  // cancellation. A valid waiting queue can pass only with its exact ID.
  await preflightAlias(params.expectedQueueId);

  if (
    mustRetainBoxdWorkspace({
      state: session.sandboxState,
      reuseMode: reuseDecision.mode,
      reviewIsolation,
    })
  ) {
    throw new Error(
      "This Boxd workspace is shared with another project or branch. Its disk was retained; create a separate session rather than replacing it without a verified migration.",
    );
  }

  const gitUser = await getGitUser(user);
  let setupToken: Awaited<ReturnType<typeof getSetupToken>>;

  const sandboxPolicy = getSandboxPlanPolicy(plan.id, isAdmin);

  const [userBillingPrefs] = await db
    .select({
      billingAnchorAt: users.billingAnchorAt,
      currentPeriodStart: users.currentPeriodStart,
      currentPeriodEnd: users.currentPeriodEnd,
      autoStepDownOnOverflow: users.autoStepDownOnOverflow,
    })
    .from(users)
    .where(eq(users.id, session.userId))
    .limit(1)
    .catch(() => []);

  // Enforce pre-flight zero-balance Boxd gate when included hours AND wallet are exhausted
  let sandboxUsage: Awaited<
    ReturnType<
      typeof import("@/lib/billing/sandbox-overflow-ledger").getUserSandboxUsageSummary
    >
  > | null = null;
  if (provider.id === "boxd" && !isAdmin) {
    const { getUserSandboxUsageSummary } =
      await import("@/lib/billing/sandbox-overflow-ledger");
    sandboxUsage = await getUserSandboxUsageSummary({
      userId: session.userId,
      planId: plan.id,
      isAdmin: false,
      billingCycleAnchor: billingState?.billingCycleAnchor,
      billingAnchorAt: userBillingPrefs?.billingAnchorAt ?? null,
      currentPeriodStart: userBillingPrefs?.currentPeriodStart ?? null,
      currentPeriodEnd: userBillingPrefs?.currentPeriodEnd ?? null,
    }).catch(() => null);
    if (sandboxUsage?.billingMode === "blocked") {
      const capMsg =
        plan.tier === "free"
          ? "SANDBOX_CAP_REACHED: You've used your 2 included sandbox hours on Free. Upgrade to Sprint Weekly ($1.50 / 7d) for 6h included Linux VM hours, or keep chatting on :free models with virtual_bash."
          : "SANDBOX_CAP_REACHED: Included sandbox hours and wallet balance are both exhausted. Add $5 Extra Credits or upgrade your plan to keep booting Linux VMs.";
      throw new Error(capMsg);
    }
  }

  let projectSandboxTier: "standard" | "heavy" = "standard";
  let projectSandboxSize: "1x4" | "2x8" | "4x16" = "1x4";
  if (session.projectId) {
    const { projects } = await import("@/lib/db/schema");
    const [projRow] = await db
      .select({
        sandboxTier: projects.sandboxTier,
        sandboxSize: projects.sandboxSize,
      })
      .from(projects)
      .where(eq(projects.id, session.projectId))
      .limit(1)
      .catch(() => []);
    if (projRow?.sandboxSize === "4x16" || projRow?.sandboxSize === "2x8") {
      projectSandboxSize = projRow.sandboxSize;
      projectSandboxTier = "heavy";
    } else if (projRow?.sandboxTier === "heavy") {
      projectSandboxSize = "2x8";
      projectSandboxTier = "heavy";
    }
  }

  // Anti-waste guard: if user has autoStepDownOnOverflow enabled (default true)
  // and included vCPU-hours are exhausted while on 2x8/4x16, step down to 1x4
  // ($0.12/hr overflow instead of $0.24/$0.48) before booting.
  if (
    provider.id === "boxd" &&
    session.projectId &&
    projectSandboxSize !== "1x4" &&
    userBillingPrefs?.autoStepDownOnOverflow !== false &&
    sandboxUsage?.runway.remainingWeightedSeconds === 0
  ) {
    projectSandboxSize = "1x4";
    projectSandboxTier = "standard";
    const { projects } = await import("@/lib/db/schema");
    await db
      .update(projects)
      .set({
        sandboxSize: "1x4",
        sandboxTier: "standard",
        updatedAt: new Date(),
      })
      .where(eq(projects.id, session.projectId))
      .catch(() => {});
  }

  const { resolveSandboxSizeForPlan } =
    await import("@/lib/billing/sandbox-limits");
  const resolvedBoxdSize = resolveSandboxSizeForPlan({
    planId: plan.id,
    isAdmin,
    sandboxSize: projectSandboxSize,
    sandboxTier: projectSandboxTier,
    providerType: provider.id,
    isHobbyProfile: isHobbyResourceProfile(),
  });
  const sandboxVcpus = resolveSandboxVcpusForPlan({
    planId: plan.id,
    isAdmin,
    sandboxSize: resolvedBoxdSize,
    sandboxTier: projectSandboxTier,
    providerType: provider.id,
    isHobbyProfile: isHobbyResourceProfile(),
  });

  const snapshotRetentionMs =
    sandboxPolicy.snapshotRetentionDays * 24 * 60 * 60 * 1000;
  const restorableR2SnapshotUrl =
    isR2SnapshotUrl(session.snapshotUrl) &&
    (session.snapshotUrl?.includes("/verified/") ||
      isSnapshotRestorable(
        session.snapshotUrl,
        session.snapshotCreatedAt,
        Date.now(),
        snapshotRetentionMs,
      ))
      ? (session.snapshotUrl ?? undefined)
      : undefined;

  let admissionReservation: SandboxAdmissionReservation | undefined;
  let allocationDispatched = false;
  const connectWithOptions = async (
    stateOverride: SandboxState | null | undefined,
    createIfMissing: boolean,
    preserveExistingWorkspace = false,
    boxdExistingIdentity?: BoxdExistingIdentity,
  ) => {
    const state = await buildSandboxState(session, stateOverride);
    if (
      retainedClaimReconnectOnly &&
      (createIfMissing ||
        getSandboxRuntimeHandle(state) !==
          getSandboxRuntimeHandle(session.sandboxState))
    )
      throw new ProvisioningClaimRetainedError();
    if (createIfMissing && state.type === "boxd") {
      if (
        !admissionReservation ||
        state.machineName !== admissionReservation.machineName
      )
        throw new Error("Missing matching sandbox admission reservation");
      await assertSandboxAdmissionOwner(admissionReservation);
      allocationDispatched = true;
    }
    return connectSandbox({
      state,
      options: {
        githubToken: setupToken?.token,
        gitUser,
        timeout: DEFAULT_SANDBOX_TIMEOUT_MS,
        // Existing physical VM sizes stay fixed until a new admitted allocation.
        // A reconnect must not silently resize beyond the reservation budget.
        ...(createIfMissing ? { vcpus: sandboxVcpus } : {}),
        ...(state.type === "boxd" && createIfMissing
          ? { boxdSize: resolvedBoxdSize }
          : {}),
        autoSuspendSeconds: sandboxPolicy.autoSuspendSeconds,
        autoHibernateSeconds: sandboxPolicy.autoHibernateSeconds,
        autoDestroySeconds: sandboxPolicy.autoDestroySeconds,
        ...(provider.id === "boxd" && {
          workingDirectory: "/home/boxd/workspace",
        }),
        ports: DEFAULT_SANDBOX_PORTS,
        baseSnapshotId: DEFAULT_SANDBOX_BASE_SNAPSHOT_ID,
        persistent: false,
        resume: !retainedClaimReconnectOnly,
        ...(getSandboxDriveConfig(session.id) && {
          drives: getSandboxDriveConfig(session.id),
        }),
        createIfMissing,
        ...(provider.id === "boxd" &&
        reuseDecision.mode === "attach-existing" &&
        preserveExistingWorkspace &&
        !createIfMissing
          ? {
              ...(boxdExistingIdentity ? { boxdExistingIdentity } : {}),
              // Check even a higher-tier alias immediately before a paid wake:
              // the plan could expire/downgrade after the first preflight. A
              // higher plan that is still eligible retains its existing policy.
              boxdBeforeExistingWake: async (
                observed: Omit<BoxdExistingIdentity, "allocatedVcpus"> & {
                  allocatedVcpus: number | null;
                },
              ) => {
                const fresh = await preflightAlias();
                if (
                  fresh &&
                  (fresh.machineId !== observed.machineId ||
                    fresh.machineName !== observed.machineName ||
                    fresh.allocatedVcpus !== observed.allocatedVcpus)
                )
                  throw new Error(
                    "Workspace changed before sandbox wake; retry from current workspace state",
                  );
              },
            }
          : {}),
        ...(state.type === "boxd" && createIfMissing && admissionReservation
          ? {
              boxdAllocationEvidence: {
                beforeCreate: (scope) =>
                  beginSandboxAllocationDispatch(admissionReservation!, scope),
                afterCreate: (candidate) =>
                  recordSandboxAllocationCandidate(
                    admissionReservation!,
                    candidate,
                  ),
              },
            }
          : {}),
        // Attaching to an existing persistent workspace cannot safely run
        // the full Boxd bootstrap/resize/recovery sequence on a live VM.
        ...(provider.id === "boxd" &&
        (preserveExistingWorkspace || retainedClaimReconnectOnly)
          ? { lightweight: true }
          : {}),
      },
    });
  };

  // Every new physical VM must pass admission, including Sprint
  // and free shared plans switching to a distinct repository/workspace.
  const needsFreshDedicatedVm =
    reuseDecision.mode === "detach-and-provision-fresh" ||
    ((reuseDecision.mode === "dedicated" ||
      reuseDecision.mode === "provision-first") &&
      getSandboxRuntimeHandle(session.sandboxState) === null);

  if (needsFreshDedicatedVm) {
    if (restorableR2SnapshotUrl) {
      await requireRecordedArchive(
        () =>
          checkRecordedR2Archive({
            snapshotUrl: restorableR2SnapshotUrl,
            expectedUserId: session.userId,
            expectedBytes: session.snapshotSizeBytes,
          }),
        (result) => result.available,
      );
    }
    const freshState = await buildSandboxState(
      session,
      reuseDecision.mode === "detach-and-provision-fresh" ? null : undefined,
    );
    if (freshState.type === "boxd") {
      if (!freshState.machineName)
        throw new Error("Workspace has no stable admission identity");
      admissionReservation = await requestSandboxAdmission({
        userId: session.userId,
        sessionId: session.id,
        requestedVcpus: sandboxVcpus,
        machineName: freshState.machineName,
        expectedLifecycleVersion: session.lifecycleVersion,
        expectedRuntimeHandle: getSandboxRuntimeHandle(session.sandboxState),
        expectedWorkspaceFingerprint:
          sandboxAdmissionWorkspaceFingerprint(session),
        expectedQueueId: params.expectedQueueId,
        queueOnCapacity: params.queueOnCapacity,
      });
    }
  } else if (params.expectedQueueId) {
    // Another compatible workspace became available after we queued. Only a
    // still-live matching waiting request may take this reuse path.
    const queued = await getSandboxAdmissionBySessionId({
      userId: session.userId,
      sessionId: session.id,
    });
    if (
      queued?.queueId !== params.expectedQueueId ||
      queued.status !== "waiting" ||
      !(await cancelSandboxAdmission({
        userId: session.userId,
        sessionId: session.id,
        queueId: params.expectedQueueId,
      }))
    )
      throw new SandboxAdmissionCancelledError();
  }

  try {
    setupToken = await getSetupToken({ userId: session.userId, session });

    let sandbox: Sandbox;
    let reusedExistingWorkspace = false;
    let stateOverrideForFallback: SandboxState | null | undefined =
      reuseDecision.mode === "detach-and-provision-fresh" ? null : undefined;
    try {
      if (reuseDecision.mode === "attach-existing") {
        // An attach error (including a timeout) is not proof that the source
        // VM is gone. Never clear another session's pointer or fall back to a
        // new allocation that did not pass admission.
        // Recheck after potentially slow token setup, immediately before
        // the provider call. Publication will check again; this is a passive
        // preflight, not a durable grant across the external call.
        const exact = await preflightAlias();
        sandbox = await connectWithOptions(
          reuseDecision.targetState,
          false,
          true,
          exact,
        );
        reusedExistingWorkspace = true;
        stateOverrideForFallback = reuseDecision.targetState;
      } else if (reuseDecision.mode === "detach-and-provision-fresh") {
        sandbox = await connectWithOptions(null, true);
      } else {
        reusedExistingWorkspace =
          getSandboxRuntimeHandle(session.sandboxState) !== null;
        const sharesWorkspace = isSandboxSharedAcrossSessions(
          session.id,
          session.sandboxState,
          userSessions,
        );
        sandbox = await connectWithOptions(
          undefined,
          !reusedExistingWorkspace,
          reusedExistingWorkspace && sharesWorkspace,
        );
      }
    } finally {
      if (setupToken?.isInstallationToken) {
        await revokeInstallationToken(setupToken.token);
      }
    }

    let effectiveR2SnapshotUrl = restorableR2SnapshotUrl;
    if (!effectiveR2SnapshotUrl) {
      const { buildWorkspaceArchiveKey, isR2WorkspaceConfigured } =
        await import("./r2-workspace");
      if (isR2WorkspaceConfigured()) {
        effectiveR2SnapshotUrl = `r2:${buildWorkspaceArchiveKey({
          userId: session.userId,
          sessionId: session.id,
          projectId: session.projectId,
        })}`;
      }
    }

    let restoredFromR2 = false;
    if (
      effectiveR2SnapshotUrl &&
      !reusedExistingWorkspace &&
      (didSetupWorkspace || needsFreshDedicatedVm)
    ) {
      const restore = () =>
        restoreSandboxWorkspaceFromR2({
          sandbox,
          snapshotUrl: effectiveR2SnapshotUrl!,
          expectedUserId: session.userId,
        });
      const restoreResult = restorableR2SnapshotUrl
        ? await requireRecordedArchive(restore, (result) => result.restored)
        : await restore().catch(() => ({ restored: false, bytes: 0 }));
      restoredFromR2 = restoreResult.restored;
    }

    const rawSandboxState = sandbox.getState?.();
    const reportedState = isSandboxState(rawSandboxState)
      ? rawSandboxState
      : await buildSandboxState(session, stateOverrideForFallback);
    if (
      admissionReservation &&
      reportedState.type === "boxd" &&
      reportedState.allocatedVcpus !== undefined &&
      reportedState.allocatedVcpus !== admissionReservation.requestedVcpus
    )
      throw new SandboxAdmissionRecoveryRequiredError();
    const sandboxState =
      reportedState.type === "boxd" && admissionReservation
        ? {
            ...reportedState,
            allocatedVcpus: admissionReservation.requestedVcpus,
          }
        : reportedState;
    if (
      admissionReservation &&
      (!getSandboxRuntimeHandle(sandboxState) ||
        sandboxState.type !== "boxd" ||
        sandboxState.machineName !== admissionReservation.machineName)
    )
      throw new SandboxAdmissionRecoveryRequiredError();

    // Preserve R2 snapshot pointers across wakeups because R2 archives are
    // reusable and overwritten in-place; only clear legacy native snapshot IDs.
    const preservedSnapshotUrl = isR2SnapshotUrl(session.snapshotUrl)
      ? session.snapshotUrl
      : restoredFromR2 && effectiveR2SnapshotUrl
        ? effectiveR2SnapshotUrl
        : null;
    const preservedSnapshotCreatedAt = preservedSnapshotUrl
      ? (session.snapshotCreatedAt ?? new Date())
      : null;

    const lifecycleUpdate = {
      sandboxState,
      snapshotUrl: preservedSnapshotUrl,
      snapshotCreatedAt: preservedSnapshotCreatedAt,
      lifecycleVersion: getNextLifecycleVersion(session.lifecycleVersion),
      lifecycleError: null,
      ...buildActiveLifecycleUpdate(sandboxState, {
        inactivityTimeoutMs: isFreeUser
          ? FREE_USER_SANDBOX_INACTIVITY_TIMEOUT_MS
          : undefined,
      }),
    };
    const updatedSession = admissionReservation
      ? await publishSandboxAdmission(admissionReservation, lifecycleUpdate)
      : await publishExistingSandbox(
          publicationFence,
          lifecycleUpdate,
          sourceFence,
        );

    if (!updatedSession && admissionReservation) {
      // The provider result may now be real, but the old workspace identity
      // is no longer authoritative. Retain capacity and do not stop a VM
      // which may have gained a different owner or alias.
      throw new SandboxAdmissionRecoveryRequiredError();
    }

    if (!updatedSession) {
      // Connecting an existing VM conveys no authority to stop it or
      // overwrite a newer owner. Preserve both old and current identities.
      const latest = await getSessionById(params.sessionId);
      if (
        !latest ||
        latest.status === "archived" ||
        latest.lifecycleState === "archived"
      )
        throw new SessionArchivedDuringProvisioningError(params.sessionId);
      throw new Error(
        "Workspace changed during sandbox connection; retry from current workspace state",
      );
    }

    // Install global skills in the background once the sandbox is already active
    // so sandbox startup stays instant and is never blocked by downloads.
    void installSessionGlobalSkills({
      session,
      sandbox,
      didSetupWorkspace: didSetupWorkspace && !reusedExistingWorkspace,
    }).catch((err) => {
      console.warn(
        `[sandbox] Background global skill install failed for session ${session.id}:`,
        err instanceof Error ? err.message : err,
      );
    });

    try {
      if (!retainedClaimReconnectOnly)
        await kickSandboxLifecycleWorkflow({
          sessionId: params.sessionId,
          reason: "sandbox-created",
        });
    } catch {
      // The workspace mutation already succeeded. Scheduling uncertainty is
      // not allocation/restore failure, and must not trigger provider retry.
      console.warn(
        "[Lifecycle] Workspace updated but lifecycle scheduling unconfirmed.",
      );
    }

    return {
      sandbox,
      sandboxState,
      workingDirectory: sandbox.workingDirectory,
      currentBranch: sandbox.currentBranch,
      environmentDetails: sandbox.environmentDetails,
      didSetupWorkspace,
      session: updatedSession ?? session,
    };
  } catch (error) {
    if (admissionReservation) {
      // A provider timeout is not evidence of non-allocation. Keep capacity
      // reserved until explicit reconciliation proves the actual result.
      if (allocationDispatched) {
        await markSandboxAdmissionUncertain(admissionReservation).catch(
          () => {},
        );
      } else {
        await releaseUndispatchedSandboxAdmission(admissionReservation).catch(
          () => {},
        );
      }
    }
    throw error;
  }
}
