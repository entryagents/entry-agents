import { mustRetainBoxdWorkspace } from "./workspace-identity-policy";
import "server-only";

import {
  connectSandbox,
  DEFAULT_SANDBOX_PROVIDER,
  requireSandboxProvider,
  type Sandbox,
  type SandboxProvider,
  type SandboxState,
  type Source,
} from "@entry-agents/sandbox";
import {
  ACTIVE_CHAT_RUN_STATUSES,
  getSessionById,
  getSessionsByUserId,
  updateSession,
  updateSessionIfNotArchived,
  type SessionRecord,
} from "@/lib/db/sessions";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import { getPlanDefinition } from "@/lib/billing/plans";
import {
  FREE_USER_SANDBOX_INACTIVITY_TIMEOUT_MS,
  getSandboxPlanPolicy,
  getSandboxAdmissionBusySessionIds,
  getSandboxRuntimeHandle,
  isSnapshotRestorable,
  isReadOnlyReviewSandbox,
  isSandboxSharedAcrossSessions,
  planSandboxAdmission,
  resolveFreeTierSandboxReuse,
  resolveSandboxVcpusForPlan,
} from "@/lib/billing/sandbox-limits";
import { db } from "@/lib/db/client";
import { chats, sessions, users } from "@/lib/db/schema";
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
  isR2SnapshotUrl,
  restoreSandboxWorkspaceFromR2,
  saveSandboxWorkspaceToR2,
} from "@/lib/sandbox/r2-sandbox-io";
import { enforceUserSnapshotCap } from "@/lib/sandbox/snapshot-retention";
import {
  clearSandboxState,
  isSandboxActive,
  isSandboxState,
} from "@/lib/sandbox/utils";
import { installGlobalSkills } from "@/lib/skills/global-skill-installer";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";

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

async function stopSandboxAfterArchiveRace(params: {
  sessionId: string;
  userId: string;
  sandbox: Sandbox;
  sandboxState: SandboxState;
  reusedExistingWorkspace: boolean;
}): Promise<never> {
  try {
    // An attach did not create/own the source VM. Never stop it because
    // a newly attached session was archived, even if its alias disappeared.
    if (
      !params.reusedExistingWorkspace &&
      getSandboxRuntimeHandle(params.sandboxState)
    ) {
      const liveSessions = await getSessionsByUserId(params.userId, {
        includeAllKinds: true,
      });
      if (
        !isSandboxSharedAcrossSessions(
          params.sessionId,
          params.sandboxState,
          liveSessions,
        )
      ) {
        await params.sandbox.stop();
      }
    }
  } catch (error) {
    console.warn(
      `Sandbox retained after session ${params.sessionId} was archived during provisioning; exclusive ownership could not be proved:`,
      error,
    );
  }

  throw new SessionArchivedDuringProvisioningError(params.sessionId);
}

export async function provisionSessionSandbox(params: {
  sessionId: string;
  userId?: string;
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

  const connectWithOptions = async (
    stateOverride: SandboxState | null | undefined,
    createIfMissing: boolean,
    preserveExistingWorkspace = false,
  ) =>
    connectSandbox({
      state: await buildSandboxState(session, stateOverride),
      options: {
        githubToken: setupToken?.token,
        gitUser,
        timeout: DEFAULT_SANDBOX_TIMEOUT_MS,
        vcpus: sandboxVcpus,
        ...(provider.id === "boxd" ? { boxdSize: resolvedBoxdSize } : {}),
        autoSuspendSeconds: sandboxPolicy.autoSuspendSeconds,
        autoHibernateSeconds: sandboxPolicy.autoHibernateSeconds,
        autoDestroySeconds: sandboxPolicy.autoDestroySeconds,
        ...(provider.id === "boxd" && {
          workingDirectory: "/home/boxd/workspace",
        }),
        ports: DEFAULT_SANDBOX_PORTS,
        baseSnapshotId: DEFAULT_SANDBOX_BASE_SNAPSHOT_ID,
        persistent: false,
        resume: true,
        ...(getSandboxDriveConfig(session.id) && {
          drives: getSandboxDriveConfig(session.id),
        }),
        createIfMissing,
        // Attaching to an existing persistent workspace cannot safely run
        // the full Boxd bootstrap/resize/recovery sequence on a live VM.
        ...(provider.id === "boxd" && preserveExistingWorkspace
          ? { lightweight: true }
          : {}),
      },
    });

  // Every new physical VM must pass admission, including Sprint
  // and free shared plans switching to a distinct repository/workspace.
  const needsFreshDedicatedVm =
    reuseDecision.mode === "detach-and-provision-fresh" ||
    ((reuseDecision.mode === "dedicated" ||
      reuseDecision.mode === "provision-first") &&
      getSandboxRuntimeHandle(session.sandboxState) === null);

  if (needsFreshDedicatedVm) {
    try {
      const { projects } = await import("@/lib/db/schema");
      const [busyRows, userProjectRows, admissionSessions] = await Promise.all([
        db
          .select({
            sessionId: chats.sessionId,
            status: chats.status,
            activeStreamId: chats.activeStreamId,
          })
          .from(chats)
          .innerJoin(sessions, eq(chats.sessionId, sessions.id))
          .where(
            and(
              eq(sessions.userId, session.userId),
              // Age is not proof a workflow is dead. Preserve pointers
              // and sleeping/resuming turns regardless of last heartbeat.
              or(
                isNotNull(chats.activeStreamId),
                inArray(chats.status, [...ACTIVE_CHAT_RUN_STATUSES]),
              ),
            ),
          ),
        db
          .select({
            id: projects.id,
            sandboxSize: projects.sandboxSize,
            sandboxTier: projects.sandboxTier,
          })
          .from(projects)
          .where(eq(projects.userId, session.userId)),
        getSessionsByUserId(session.userId, { includeAllKinds: true }),
      ]);
      const projectVcpusMap = new Map<string, number>();
      for (const proj of userProjectRows) {
        projectVcpusMap.set(
          proj.id,
          proj.sandboxSize === "4x16"
            ? 4
            : proj.sandboxSize === "2x8" || proj.sandboxTier === "heavy"
              ? 2
              : 1,
        );
      }

      const busySessionIds = getSandboxAdmissionBusySessionIds(busyRows);
      const enrichedUserSessions = admissionSessions.map((s) => ({
        ...s,
        vcpus: s.projectId ? (projectVcpusMap.get(s.projectId) ?? 1) : 1,
      }));
      const admission = planSandboxAdmission({
        currentSessionId: session.id,
        // A detach keeps the former shared VM allocated. Count the old
        // physical handle, rather than treating it as our replacement.
        currentSandboxState: null,
        requestedProviderType: provider.id,
        maxConcurrentActiveVms: sandboxPolicy.maxConcurrentActiveVms,
        maxConcurrentVcpus: sandboxPolicy.maxConcurrentVcpus,
        requestedVcpus: sandboxVcpus,
        userSessions: enrichedUserSessions,
        busySessionIds,
      });
      if (!admission.allowed) {
        throw new Error(
          `SANDBOX_CONCURRENCY_LIMIT_REACHED: Your ${plan.name} plan allows ${sandboxPolicy.maxConcurrentActiveVms} concurrent sandboxes (up to ${sandboxPolicy.maxConcurrentVcpus} active vCPUs). Running or preparing workspaces will not be stopped. Wait for a workspace to finish, or choose a smaller supported VM.`,
        );
      }
      const evictions = admission.evictions;

      const EVICTION_TIMEOUT_MS = 20_000;
      await Promise.all(
        evictions.map(async (candidate) => {
          if (candidate.state.type === "boxd") {
            const { cleanupBoxdWorkspace } =
              await import("./verified-boxd-cleanup");
            if (
              !candidate.sessionIds[0] ||
              !(await cleanupBoxdWorkspace(candidate.sessionIds[0]))
            )
              throw new Error(
                "Idle Boxd workspace is busy; cannot reclaim safely",
              );
            return;
          }
          let savedSnapshotUrl: string | null = null;
          const primaryEvictedSession = userSessions.find((s) =>
            candidate.sessionIds.includes(s.id),
          );
          const reclaimOne = async () => {
            try {
              const idleSandbox = await connectSandbox({
                state: candidate.state,
                options: { createIfMissing: false },
              });
              try {
                const archived = await saveSandboxWorkspaceToR2({
                  sandbox: idleSandbox,
                  userId: session.userId,
                  sessionId: candidate.sessionIds[0] ?? session.id,
                  projectId: primaryEvictedSession?.projectId,
                });
                if (archived?.snapshotUrl) {
                  savedSnapshotUrl = archived.snapshotUrl;
                }
              } catch (archiveErr) {
                console.warn(
                  `[sandbox] Best-effort R2 workspace archive failed before evicting ${candidate.handle}:`,
                  archiveErr instanceof Error ? archiveErr.message : archiveErr,
                );
              }
              if (typeof idleSandbox.destroy === "function") {
                await idleSandbox.destroy().catch(() => {});
              } else {
                await idleSandbox.stop().catch(() => {});
              }
            } catch {
              // VM may already be stopped/expired; still clear stale session state.
            }
          };

          await Promise.race([
            reclaimOne(),
            new Promise<void>((resolve) =>
              setTimeout(resolve, EVICTION_TIMEOUT_MS),
            ),
          ]);

          const snapshotCreatedAt = savedSnapshotUrl ? new Date() : null;
          await Promise.all(
            candidate.sessionIds.map((evictedSessionId) =>
              updateSession(evictedSessionId, {
                sandboxState: clearSandboxState(candidate.state),
                ...(savedSnapshotUrl
                  ? { snapshotUrl: savedSnapshotUrl, snapshotCreatedAt }
                  : {}),
              }).catch(() => {}),
            ),
          );
          console.log(
            `[sandbox] Reclaimed idle LRU sandbox ${candidate.handle} (r2Archive=${savedSnapshotUrl ?? "none"}) from sessions [${candidate.sessionIds.join(", ")}] to make room for ${session.id}`,
          );
        }),
      );

      if (evictions.length > 0) {
        await enforceUserSnapshotCap(session.userId, isAdmin, plan.id).catch(
          (err) => {
            console.warn(
              "[sandbox] Failed to enforce user snapshot cap:",
              err instanceof Error ? err.message : err,
            );
          },
        );
      }
    } catch (reclaimError) {
      if (
        provider.id === "boxd" ||
        (reclaimError instanceof Error &&
          reclaimError.message.includes("SANDBOX_CONCURRENCY_LIMIT_REACHED"))
      )
        throw reclaimError;
      console.warn(
        "[sandbox] Best-effort idle sandbox reclamation failed:",
        reclaimError instanceof Error ? reclaimError.message : reclaimError,
      );
    }
  }

  setupToken = await getSetupToken({ userId: session.userId, session });

  let sandbox: Sandbox;
  let reusedExistingWorkspace = false;
  let stateOverrideForFallback: SandboxState | null | undefined =
    reuseDecision.mode === "detach-and-provision-fresh" ? null : undefined;
  try {
    if (reuseDecision.mode === "attach-existing") {
      try {
        sandbox = await connectWithOptions(
          reuseDecision.targetState,
          false,
          true,
        );
        reusedExistingWorkspace = true;
        stateOverrideForFallback = reuseDecision.targetState;
      } catch (attachError) {
        if (reuseDecision.targetState.type === "boxd") throw attachError;
        console.warn(
          `[sandbox] Failed to attach reusable sandbox from session ${reuseDecision.sourceSessionId}; clearing stale state and provisioning fresh:`,
          attachError instanceof Error ? attachError.message : attachError,
        );
        await updateSession(reuseDecision.sourceSessionId, {
          sandboxState: clearSandboxState(reuseDecision.targetState),
        }).catch(() => {});
        stateOverrideForFallback = null;
        sandbox = await connectWithOptions(null, true);
      }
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
        true,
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
    const restoreResult = await restoreSandboxWorkspaceFromR2({
      sandbox,
      snapshotUrl: effectiveR2SnapshotUrl,
      expectedUserId: session.userId,
    }).catch((restoreErr) => {
      console.warn(
        `[sandbox] Failed to restore R2 workspace ${effectiveR2SnapshotUrl} for session ${session.id}:`,
        restoreErr instanceof Error ? restoreErr.message : restoreErr,
      );
      if (effectiveR2SnapshotUrl?.includes("/verified/")) throw restoreErr;
      return { restored: false, bytes: 0 };
    });
    if (
      effectiveR2SnapshotUrl.includes("/verified/") &&
      !restoreResult.restored
    )
      throw new Error("Verified workspace archive could not be restored");
    restoredFromR2 = restoreResult.restored;
  }

  const rawSandboxState = sandbox.getState?.();
  const sandboxState = isSandboxState(rawSandboxState)
    ? rawSandboxState
    : await buildSandboxState(session, stateOverrideForFallback);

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

  const updatedSession = await updateSessionIfNotArchived(params.sessionId, {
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
  });

  if (!updatedSession) {
    await stopSandboxAfterArchiveRace({
      sessionId: params.sessionId,
      userId: session.userId,
      sandbox,
      sandboxState,
      reusedExistingWorkspace,
    });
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

  kickSandboxLifecycleWorkflow({
    sessionId: params.sessionId,
    reason: "sandbox-created",
  });

  return {
    sandbox,
    sandboxState,
    workingDirectory: sandbox.workingDirectory,
    currentBranch: sandbox.currentBranch,
    environmentDetails: sandbox.environmentDetails,
    didSetupWorkspace,
    session: updatedSession ?? session,
  };
}
