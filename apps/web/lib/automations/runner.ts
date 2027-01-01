import {
  buildAutomationTaskEnvelope,
  buildReviewTaskEnvelope,
} from "./task-envelope";
import { generateId } from "ai";
import { getRun, getHookByToken } from "workflow/api";
import {
  startAutomationRun,
  startPrReviewRun,
} from "@/lib/release-admission/start";
import { runAgentWorkflow } from "@/app/workflows/chat";
import type { WebAgentUIMessage } from "@/app/types";
import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import type { ManagedAccessCode } from "@/lib/billing/managed-feature-access";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import {
  createAutomationRun,
  createPrReviewRun,
  finalizeAutomationRunRecord,
  finalizePrReviewRunRecord,
  findExistingPrReviewRunForSha,
  claimAutomaticPrReviewAdmission,
  findActivePrReviewRunForPr,
  findDeferredPrReviewRunForSha,
  getRepoReviewConfig,
  getRepoReviewDispatchPolicy,
  getPrReviewRunById,
  DEFERRED_PR_REVIEW_REASON,
  getAutomationRunByChatId,
  getPrReviewRunByChatId,
  updateAutomationRun,
  updatePrReviewRun,
} from "@/lib/db/automations";
import {
  claimChatActiveStreamId,
  compareAndSetChatActiveStreamId,
  createChat,
  createChatMessageIfNotExists,
  createSession,
  getChatById,
  getSessionById,
  setChatRunStatus,
  clearOwnedActiveSandboxCommand,
} from "@/lib/db/sessions";
import { getUserPreferences } from "@/lib/db/user-preferences";
import {
  verifyReviewRepoAccess,
  resolveReviewHead,
  resolveReviewFixPullRequest,
} from "@/lib/github/review-repo-access";
import {
  enqueueAutomaticReview,
  listAutomaticReviewRequests,
  claimAutomaticReviewRequest,
  beginAutomaticReviewStart,
  finishAutomaticReviewRequest,
  createClaimedPrReviewSetup,
  discardUnstartedAutomaticReview,
  requeueUnstartedAutomaticReview,
  touchAutomaticReviewRequest,
} from "@/lib/db/automatic-review-requests";
import type { AutomaticReviewScope } from "@/lib/review/automatic-request";
import { createStandalonePrReviewSetup } from "@/lib/db/pr-review-admission";
import { canTriggerReview } from "@/lib/github/review-permission";
import { getInstallationsByInstallationId } from "@/lib/db/installations";
import { resolveEntryUsersForRepoInstallation } from "@/lib/github/installation-users";
import { isUserAdmin } from "@/lib/db/users";
import type {
  AutomaticPrReviewRequestRow,
  NewSession,
  AutomationRow,
  RepoReviewConfigRow,
} from "@/lib/db/schema";
import { canOperateOnSandbox } from "@/lib/sandbox/utils";
import { isDefinitelyGoneRunError } from "@/lib/workflow-run-recovery";

const APP_URL = (
  process.env.NEXT_PUBLIC_APP_URL ||
  process.env.APP_URL ||
  "https://entry-agents.dev"
).replace(/\/+$/, "");

async function checkUserCanAffordRun(
  userId: string,
  strict = false,
): Promise<{
  ok: boolean;
  reason?: string;
  temporarilyUnavailable?: boolean;
}> {
  try {
    const admin = await isUserAdmin(userId).catch(() => false);
    if (admin) {
      return { ok: true };
    }
    const billing = await getUserBillingState(userId);
    if (!billing && strict)
      return {
        ok: false,
        reason: "Billing unavailable; automatic review not admitted.",
        temporarilyUnavailable: true,
      };
    if (billing && billing.plan !== "free" && billing.creditBalanceCents <= 0) {
      return {
        ok: false,
        reason: "Insufficient Entry credits to start automated run.",
      };
    }
  } catch {
    if (strict)
      return {
        ok: false,
        reason: "Billing unavailable; automatic review not admitted.",
        temporarilyUnavailable: true,
      };
    // Allow run if billing probe fails; chatWorkflow enforces real-time billing, usage windows, and concurrency inside step
  }
  return { ok: true };
}

export async function triggerAutomationRun(params: {
  automation: AutomationRow;
  triggerType: "scheduled" | "manual";
}): Promise<{
  triggered: boolean;
  runId?: string;
  chatId?: string;
  sessionId?: string;
  reason?: string;
  code?: ManagedAccessCode;
}> {
  const { automation, triggerType } = params;
  const access = await getUserManagedFeatureAccess(
    automation.userId,
    "automations",
  );
  if (!access.allowed)
    return { triggered: false, reason: access.reason, code: access.code };

  const creditCheck = await checkUserCanAffordRun(automation.userId);
  if (!creditCheck.ok) {
    const skippedRun = await createAutomationRun({
      automationId: automation.id,
      userId: automation.userId,
      triggerType,
      executionMode: automation.executionMode,
      status: "queued",
      errorMessage: creditCheck.reason ?? "Insufficient credits",
      startedAt: new Date(),
    });
    await finalizeAutomationRunRecord({
      runId: skippedRun.id,
      automationId: automation.id,
      status: "skipped_insufficient_credits",
      errorMessage: creditCheck.reason ?? "Insufficient credits",
    });
    return {
      triggered: false,
      runId: skippedRun.id,
      reason: creditCheck.reason,
    };
  }

  const prefs = await getUserPreferences(automation.userId).catch(() => null);
  const modelId = automation.modelId || prefs?.defaultModelId || undefined;
  const hasRepo = Boolean(automation.repoOwner && automation.repoName);
  const needsSandbox = automation.executionMode === "sandbox";

  const sessionRecord = await createSession({
    id: crypto.randomUUID(),
    userId: automation.userId,
    title: `[Automation] ${automation.name}`.slice(0, 140),
    kind: "automation",
    status: "running",
    repoOwner: automation.repoOwner ?? undefined,
    repoName: automation.repoName ?? undefined,
    branch: automation.repoBranch ?? undefined,
    cloneUrl:
      hasRepo && needsSandbox
        ? `https://github.com/${automation.repoOwner}/${automation.repoName}.git`
        : undefined,
    permissionModeOverride: "fullAccess",
  });

  const chatRecord = await createChat({
    id: crypto.randomUUID(),
    sessionId: sessionRecord.id,
    title: `${automation.name} · ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`,
    modelId: modelId ?? undefined,
    reasoningEffort: automation.reasoningEffort ?? undefined,
  });

  const runRecord = await createAutomationRun({
    automationId: automation.id,
    userId: automation.userId,
    sessionId: sessionRecord.id,
    chatId: chatRecord.id,
    triggerType,
    executionMode: automation.executionMode,
    status: "queued",
    startedAt: new Date(),
  });

  const promptText = buildAutomationTaskEnvelope({
    ...automation,
    triggerType,
  });

  const userMessage: WebAgentUIMessage = {
    id: generateId(),
    role: "user",
    parts: [{ type: "text", text: promptText }],
  };

  await createChatMessageIfNotExists({
    id: userMessage.id,
    chatId: chatRecord.id,
    role: "user",
    parts: userMessage.parts,
  });

  await setChatRunStatus(chatRecord.id, "queued", {
    onlyIfActiveStreamId: null,
  }).catch(() => {});

  const finalAccess = await getUserManagedFeatureAccess(
    automation.userId,
    "automations",
  );
  if (!finalAccess.allowed) {
    await finalizeAutomationRunRecord({
      runId: runRecord.id,
      automationId: automation.id,
      status: "failed",
      errorMessage: finalAccess.reason,
    });
    await setChatRunStatus(chatRecord.id, "failed", {
      onlyIfActiveStreamId: null,
    }).catch(() => {});
    return {
      triggered: false,
      runId: runRecord.id,
      reason: finalAccess.reason,
      code: finalAccess.code,
    };
  }
  let wfRun: Awaited<ReturnType<typeof startAutomationRun>>;
  try {
    wfRun = await startAutomationRun(
      runAgentWorkflow,
      [
        {
          messages: [userMessage],
          chatId: chatRecord.id,
          sessionId: sessionRecord.id,
          userId: automation.userId,
          requestUrl: `${APP_URL}/api/automations/${automation.id}/run`,
          authSession: null,
          assistantId: generateId(),
          inputMessagesPersisted: true,
          maxSteps: 120,
          overrideModelId: modelId ?? null,
          overrideReasoningEffort: automation.reasoningEffort ?? null,
          unattended: true,
          autoCommitEnabled: false,
          autoCreatePrEnabled: false,
          sandboxFreeOnly: automation.executionMode === "sandbox_free",
          automationId: automation.id,
          automationRunId: runRecord.id,
          ...(automation.maxSpendCentsPerRun
            ? { maxTurnSpendCents: automation.maxSpendCentsPerRun }
            : {}),
        },
      ],
      {
        attributes: {
          chatId: chatRecord.id,
          sessionId: sessionRecord.id,
          userId: automation.userId,
          automationId: automation.id,
          automationRunId: runRecord.id,
          segmentOffset: "0",
        },
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to start workflow";
    await finalizeAutomationRunRecord({
      runId: runRecord.id,
      automationId: automation.id,
      status: "failed",
      errorMessage: msg,
    });
    await setChatRunStatus(chatRecord.id, "failed").catch(() => {});
    return {
      triggered: false,
      runId: runRecord.id,
      chatId: chatRecord.id,
      sessionId: sessionRecord.id,
      reason: msg,
    };
  }

  await claimChatActiveStreamId(chatRecord.id, wfRun.runId).catch(() => {});
  await updateAutomationRun(runRecord.id, {
    workflowRunId: wfRun.runId,
    status: "running",
  }).catch(() => {});

  return {
    triggered: true,
    runId: runRecord.id,
    chatId: chatRecord.id,
    sessionId: sessionRecord.id,
  };
}

type PrReviewRunRequest = {
  userId: string;
  config?: RepoReviewConfigRow | null;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  prTitle?: string | null;
  prUrl?: string | null;
  headSha: string;
  headBranch?: string | null;
  baseBranch?: string | null;
  triggerType: "pr_opened" | "pr_synchronize" | "pr_mention" | "manual";
  customInstruction?: string | null;
  isIssueOnly?: boolean;
  automaticAuthorization?: { actorLogin: string; installationId: number };
};
type PrReviewRunResult = {
  triggered: boolean;
  code?:
    | ManagedAccessCode
    | "REVIEW_ALREADY_RUNNING"
    | "REVIEW_START_UNCONFIRMED";
  runId?: string;
  chatId?: string;
  sessionId?: string;
  reason?: string;
};
function isAutomaticReview(request: PrReviewRunRequest): boolean {
  return (
    request.triggerType === "pr_opened" ||
    request.triggerType === "pr_synchronize"
  );
}

export async function triggerPrReviewRun(
  request: PrReviewRunRequest,
): Promise<PrReviewRunResult> {
  if (!isAutomaticReview(request)) return triggerPrReviewRunInternal(request);
  const auth = request.automaticAuthorization;
  if (
    !auth?.actorLogin ||
    !Number.isInteger(auth.installationId) ||
    auth.installationId <= 0 ||
    !/^[a-f0-9]{40}$/i.test(request.headSha)
  ) {
    return {
      triggered: false,
      reason: "Automatic review requires verified webhook authority.",
    };
  }
  // The webhook authority has been validated. A billing outage is not a denial:
  // save its exact receipt before acknowledging; reconciliation rechecks
  // entitlement before allocating a session or starting any paid work.
  const access = await getUserManagedFeatureAccess(request.userId, "prReviews");
  if (!access.allowed && access.code === "PLAN_UPGRADE_REQUIRED")
    return { triggered: false, reason: access.reason, code: access.code };
  const receipt = await enqueueAutomaticReview({
    userId: request.userId,
    repoOwner: request.repoOwner,
    repoName: request.repoName,
    prNumber: request.prNumber,
    headSha: request.headSha,
    prTitle: request.prTitle ?? null,
    prUrl: request.prUrl ?? null,
    headBranch: request.headBranch ?? null,
    baseBranch: request.baseBranch ?? null,
    triggerType:
      request.triggerType === "pr_synchronize" ? "pr_synchronize" : "pr_opened",
    configId: request.config?.id ?? null,
    actorLogin: auth.actorLogin,
    installationId: auth.installationId,
  });
  if (!access.allowed && receipt.state === "pending") {
    await touchAutomaticReviewRequest(receipt.id, access.reason).catch(
      () => {},
    );
    return { triggered: false, reason: access.reason, code: access.code };
  }
  return reconcileAutomaticReviewReceipt(receipt);
}

async function recoverAutomaticReviewStart(
  receipt: AutomaticPrReviewRequestRow,
): Promise<boolean> {
  if (
    receipt.state !== "starting" ||
    !receipt.hookToken ||
    !receipt.claimToken ||
    !receipt.reviewRunId
  )
    return false;
  // A timed-out start is ambiguous. Lookup only; never issue another paid
  // start after the durable starting marker. The stable retained Workflow
  // start Hook can recover a confirmed owner even after it finishes.
  const review = await getPrReviewRunById(receipt.reviewRunId);
  if (
    !review?.chatId ||
    review.userId !== receipt.userId ||
    review.headSha !== receipt.payload.headSha
  )
    return false;
  const hook = await getHookByToken(receipt.hookToken).catch(() => null);
  const meta = hook
    ? ((await hook.metadata.catch(() => null)) as {
        requestId?: string;
        reviewRunId?: string;
      } | null)
    : null;
  const ownerRunId =
    meta?.requestId === receipt.id && meta.reviewRunId === receipt.reviewRunId
      ? hook?.runId
      : review.workflowRunId;
  const status = ownerRunId
    ? await getRun(ownerRunId).status.catch(() => null)
    : null;
  if (!ownerRunId || !status) {
    const reason =
      "Automatic review launch is unconfirmed. New automatic heads are blocked until the prior workflow is verified. Manual recovery is required if the start hook is unavailable.";
    await touchAutomaticReviewRequest(receipt.id, reason);
    await updatePrReviewRun(review.id, { errorMessage: reason }, true).catch(
      () => {},
    );
    return false;
  }
  if (status === "pending" || status === "running") {
    // Workflow registers its own active stream. Never restore a pointer
    // from a stale lookup after that workflow has already cleared it.
    const stillActive = await updatePrReviewRun(
      review.id,
      { workflowRunId: ownerRunId, status: "running" },
      true,
    );
    if (!stillActive) {
      // A user may have cancelled the review record while its engine was
      // still stopping. Do not release the scope until the engine settles.
      return false;
    }
  } else if (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled"
  ) {
    await finalizePrReviewRunRecord({
      runId: review.id,
      onlyIfActive: true,
      status: "failed",
      errorMessage:
        "Workflow terminated without a confirmed review result; no automatic retry.",
    });
  } else return false;
  await finishAutomaticReviewRequest(
    receipt.id,
    "consumed",
    "Workflow admission recovered.",
    receipt.claimToken,
  );
  return true;
}

async function reconcileAutomaticReviewReceipt(
  receipt: AutomaticPrReviewRequestRow,
): Promise<PrReviewRunResult> {
  const request = receipt.payload;
  if (receipt.state === "starting") {
    const recovered = await recoverAutomaticReviewStart(receipt);
    return {
      triggered: false,
      ...(recovered ? {} : { code: "REVIEW_START_UNCONFIRMED" as const }),
      reason: recovered
        ? "Existing launch confirmation reconciled."
        : "Unconfirmed automatic launch remains blocked; no duplicate start.",
    };
  }
  if (receipt.state === "claimed" && receipt.claimToken) {
    const staleBefore = new Date(Date.now() - 10 * 60_000);
    if (receipt.updatedAt.getTime() >= staleBefore.getTime())
      return { triggered: false, reason: "Automatic review already claimed." };
    // An explicitly stopped staged review cannot be retried.
    if (receipt.reviewRunId) {
      const review = await getPrReviewRunById(receipt.reviewRunId);
      if (
        review?.userId === receipt.userId &&
        review.status === "cancelled" &&
        !review.workflowRunId
      ) {
        await discardUnstartedAutomaticReview(
          receipt.id,
          receipt.claimToken,
          staleBefore,
        );
        return {
          triggered: false,
          reason: "Cancelled automatic review will not restart.",
        };
      }
    }
    // CAS requeue only while still claimed, stale and provably unstarted.
    // A concurrent owner crossing the starting marker wins, never retries.
    const recovered = await requeueUnstartedAutomaticReview(
      receipt.id,
      receipt.claimToken,
      staleBefore,
    ).catch(() => null);
    if (recovered) return reconcileAutomaticReviewReceipt(recovered);
    console.warn("[auto-review] Stale claim could not be safely requeued", {
      requestId: receipt.id,
    });
    return {
      triggered: false,
      reason:
        "Stale automatic claim requires reconciliation; no duplicate start.",
    };
  }
  if (receipt.state !== "pending")
    return { triggered: false, reason: "Automatic review already claimed." };
  if (Date.now() - receipt.createdAt.getTime() > 48 * 60 * 60_000) {
    await finishAutomaticReviewRequest(
      receipt.id,
      "discarded",
      "Deferred automatic authorization expired; request a new manual review.",
    );
    return { triggered: false, reason: "Deferred automatic review expired." };
  }
  const planAccess = await getUserManagedFeatureAccess(
    request.userId,
    "prReviews",
  );
  if (!planAccess.allowed)
    return {
      triggered: false,
      reason: planAccess.reason,
      code: planAccess.code,
    };
  const release = await claimAutomaticPrReviewAdmission(request).catch(
    () => null,
  );
  if (!release)
    return { triggered: false, reason: "Automatic review remains pending." };
  try {
    // Recheck current configuration, not the webhook's historical policy.
    const { configs, caseAlias } = await getRepoReviewDispatchPolicy(
      request.repoOwner,
      request.repoName,
    );
    const cfg = await getRepoReviewConfig(
      request.userId,
      request.repoOwner,
      request.repoName,
    );
    if (
      caseAlias ||
      (request.configId
        ? !cfg?.enabled || cfg.id !== request.configId
        : configs.length !== 0)
    ) {
      await finishAutomaticReviewRequest(
        receipt.id,
        "discarded",
        "Automatic review configuration changed.",
      );
      return {
        triggered: false,
        reason: "Automatic review configuration changed.",
      };
    }
    if (!request.configId) {
      const installations = await getInstallationsByInstallationId(
        request.installationId,
      );
      const owners = installations.length
        ? installations.map((i) => i.userId)
        : await resolveEntryUsersForRepoInstallation(request);
      if (!owners.includes(request.userId)) {
        await finishAutomaticReviewRequest(
          receipt.id,
          "discarded",
          "Installation ownership changed.",
        );
        return { triggered: false, reason: "Installation ownership changed." };
      }
    }
    const access = await verifyReviewRepoAccess(request);
    if (!access || access.installationId !== request.installationId)
      return {
        triggered: false,
        reason: "Current repository authority could not be verified.",
      };
    const permitted = await canTriggerReview({
      ...request,
      githubLogin: request.actorLogin,
      authorAssociation: null,
    }).catch(() => false);
    if (!permitted)
      return {
        triggered: false,
        reason: "Current webhook actor authority could not be verified.",
      };
    const head = await resolveReviewFixPullRequest(request, access);
    if (!head || typeof head.draft !== "boolean")
      return {
        triggered: false,
        reason: "Current PR state could not be verified.",
      };
    if (
      head.sha.toLowerCase() !== request.headSha.toLowerCase() ||
      (head.draft && !cfg?.autoReviewDrafts)
    ) {
      await finishAutomaticReviewRequest(
        receipt.id,
        "discarded",
        "Deferred head is no longer eligible.",
      );
      return {
        triggered: false,
        reason: "Deferred head is no longer eligible.",
      };
    }
    const existing = await findExistingPrReviewRunForSha(request);
    if (existing) {
      await finishAutomaticReviewRequest(
        receipt.id,
        "discarded",
        "This head already has a review attempt.",
      );
      return {
        triggered: false,
        runId: existing.id,
        reason: "Already reviewed this commit SHA.",
      };
    }
    const active = await findActivePrReviewRunForPr(request);
    if (active) {
      const previous = await findDeferredPrReviewRunForSha(request);
      const deferred =
        previous ??
        (await createPrReviewRun({
          configId: cfg?.id ?? null,
          userId: request.userId,
          repoOwner: request.repoOwner,
          repoName: request.repoName,
          prNumber: request.prNumber,
          headSha: request.headSha,
          prTitle: request.prTitle ?? null,
          prUrl: request.prUrl ?? null,
          headBranch: request.headBranch ?? null,
          baseBranch: request.baseBranch ?? null,
          triggerType: request.triggerType,
          status: "cancelled",
          errorMessage: DEFERRED_PR_REVIEW_REASON,
          startedAt: new Date(),
          completedAt: new Date(),
        }));
      return {
        triggered: false,
        code: "REVIEW_ALREADY_RUNNING",
        runId: deferred.id,
        reason: DEFERRED_PR_REVIEW_REASON,
      };
    }
    const credit = await checkUserCanAffordRun(request.userId, true);
    if (!credit.ok)
      return {
        triggered: false,
        reason: credit.reason,
        ...(credit.temporarilyUnavailable
          ? { code: "BILLING_UNAVAILABLE" as const }
          : {}),
      };
    const claimed = await claimAutomaticReviewRequest(receipt.id);
    if (!claimed?.claimToken || !claimed.hookToken)
      return {
        triggered: false,
        reason: "Automatic review launch claim unavailable.",
      };
    // Only the unique scope/head claim holder reaches session allocation.
    try {
      return await triggerPrReviewRunInternal(
        { ...request, config: cfg ?? null },
        claimed,
      );
    } catch (error) {
      // This can only discard while the external start marker is absent.
      await discardUnstartedAutomaticReview(
        claimed.id,
        claimed.claimToken,
      ).catch(() => {});
      throw error;
    }
  } finally {
    await release().catch(() => {});
  }
}

/** Called after the earlier review becomes terminal, and by daily cron to
 * cover lost completion callbacks. Each head is claimed at most once. */
export async function reconcileDeferredAutomaticReviews(
  scope?: AutomaticReviewScope,
): Promise<number> {
  const rows = await listAutomaticReviewRequests(scope, scope ? 10 : 20);
  let started = 0;
  for (const row of rows) {
    const result = await reconcileAutomaticReviewReceipt(row).catch(() => ({
      triggered: false,
    }));
    await touchAutomaticReviewRequest(row.id).catch(() => {});
    if (result.triggered) started++;
    if (scope && started > 0) break;
  }
  return started;
}

/** Billing failure is not authority loss. Requeue only with confirmed CAS;
 * otherwise leave the claim to existing stale-claim reconciliation and expose
 * a diagnostic rather than claiming retry was scheduled. */
async function settleUnavailableAutomaticReview(
  claim: AutomaticPrReviewRequestRow,
  reason: string,
): Promise<string> {
  const requeued = claim.claimToken
    ? await requeueUnstartedAutomaticReview(claim.id, claim.claimToken).catch(
        () => null,
      )
    : null;
  if (requeued) return reason;
  console.warn(
    "[auto-review] Could not confirm unpaid claim requeue; reconciliation needed",
    { requestId: claim.id },
  );
  return (
    reason +
    " Automatic review retry could not be confirmed. The launch claim requires reconciliation; no new workflow was started by this admission."
  );
}

async function mentionConfigStillValid(
  params: PrReviewRunRequest,
): Promise<boolean> {
  try {
    const policy = await getRepoReviewDispatchPolicy(
      params.repoOwner,
      params.repoName,
    );
    return (
      !policy.caseAlias &&
      (params.config
        ? policy.configs.some(
            (cfg) =>
              cfg.id === params.config?.id &&
              cfg.userId === params.userId &&
              cfg.triggerOnMention &&
              cfg.updatedAt?.getTime() === params.config?.updatedAt?.getTime(),
          )
        : policy.configs.length === 0)
    );
  } catch {
    return false;
  }
}

async function triggerPrReviewRunInternal(
  request: PrReviewRunRequest,
  automaticClaim?: AutomaticPrReviewRequestRow,
): Promise<PrReviewRunResult> {
  let params = request;
  const planAccess = await getUserManagedFeatureAccess(
    params.userId,
    "prReviews",
  );
  if (!planAccess.allowed) {
    if (automaticClaim?.claimToken) {
      if (planAccess.code === "BILLING_UNAVAILABLE") {
        return {
          triggered: false,
          code: planAccess.code,
          reason: await settleUnavailableAutomaticReview(
            automaticClaim,
            planAccess.reason,
          ),
        };
      } else {
        await discardUnstartedAutomaticReview(
          automaticClaim.id,
          automaticClaim.claimToken,
        );
      }
    }
    return {
      triggered: false,
      reason: planAccess.reason,
      code: planAccess.code,
    };
  }
  if (!automaticClaim) {
    if (
      params.triggerType === "pr_mention" &&
      !(await mentionConfigStillValid(params))
    ) {
      return { triggered: false, reason: "Review configuration changed." };
    }
    // Prove that the billed Entry user has repository write access and the
    // app installation covers this repository before spending any credits.
    const access = await verifyReviewRepoAccess(params);
    if (!access)
      return {
        triggered: false,
        reason:
          "Repository write access and an Entry GitHub App installation are required.",
      };
    if (!params.isIssueOnly) {
      const actualHead = await resolveReviewHead(params, access);
      if (!actualHead)
        return {
          triggered: false,
          reason: "Could not verify open pull request head.",
        };
      if (
        /^[a-f0-9]{40}$/i.test(params.headSha) &&
        params.headSha.toLowerCase() !== actualHead.toLowerCase()
      ) {
        return {
          triggered: false,
          reason:
            "Pull request head changed before review; review the latest commit.",
        };
      }
      params = { ...params, headSha: actualHead.toLowerCase() };
    }

    const creditCheck = await checkUserCanAffordRun(params.userId);
    if (!creditCheck.ok) {
      const skipped = await createPrReviewRun({
        configId: params.config?.id ?? null,
        userId: params.userId,
        repoOwner: params.repoOwner,
        repoName: params.repoName,
        prNumber: params.prNumber,
        prTitle: params.prTitle ?? null,
        prUrl: params.prUrl ?? null,
        headSha: params.headSha,
        headBranch: params.headBranch ?? null,
        baseBranch: params.baseBranch ?? null,
        triggerType: params.triggerType,
        status: "skipped_insufficient_credits",
        errorMessage: creditCheck.reason ?? "Insufficient credits",
        startedAt: new Date(),
      });
      await finalizePrReviewRunRecord({
        runId: skipped.id,
        status: "skipped_insufficient_credits",
        errorMessage: creditCheck.reason ?? "Insufficient credits",
      });
      return {
        triggered: false,
        runId: skipped.id,
        reason: creditCheck.reason,
      };
    }
  }
  const prefs = await getUserPreferences(params.userId).catch(() => null);
  const modelId = params.config?.modelId || prefs?.defaultModelId || undefined;
  const runSandboxChecks = Boolean(
    params.config?.runSandboxChecks && !params.isIssueOnly,
  );

  const trimmedCustom = (params.customInstruction ?? "").trim();
  const isCustomTask =
    params.isIssueOnly === true ||
    (params.triggerType === "pr_mention" &&
      trimmedCustom.length > 0 &&
      !/^(please\s+)?(re-?)?review(\s+this(\s+pr)?)?[.!?]*$/i.test(
        trimmedCustom,
      ));

  const sessionData: NewSession = {
    id: crypto.randomUUID(),
    userId: params.userId,
    title:
      `[${isCustomTask ? "@entry-agents" : "PR Review"}] ${params.repoOwner}/${params.repoName} #${params.prNumber}`.slice(
        0,
        140,
      ),
    kind: "pr_review",
    readOnlyGithub: true,
    status: "running",
    repoOwner: params.repoOwner,
    repoName: params.repoName,
    branch: params.headBranch ?? undefined,
    prNumber: params.prNumber,
    prStatus: "open",
    cloneUrl: runSandboxChecks
      ? `https://github.com/${params.repoOwner}/${params.repoName}.git`
      : undefined,
    permissionModeOverride: "fullAccess",
  };

  const chatData = {
    id: crypto.randomUUID(),
    title: `${isCustomTask ? "@entry-agents" : "Review"} ${params.repoOwner}/${params.repoName} #${params.prNumber}${params.prTitle ? ` · ${params.prTitle.slice(0, 60)}` : ""}`,
    modelId: modelId ?? undefined,
  };

  const runData = {
    configId: params.config?.id ?? null,
    userId: params.userId,
    repoOwner: params.repoOwner,
    repoName: params.repoName,
    prNumber: params.prNumber,
    prTitle: params.prTitle ?? null,
    prUrl: params.prUrl ?? null,
    headSha: params.headSha,
    headBranch: params.headBranch ?? null,
    baseBranch: params.baseBranch ?? null,
    triggerType: params.triggerType,
    status: "queued" as const,
    startedAt: new Date(),
  };

  const promptText = buildReviewTaskEnvelope({
    ...params,
    customTask: isCustomTask,
    sandboxChecks: runSandboxChecks,
    customRules: params.config?.customRules,
    ignorePatterns: params.config?.ignorePatterns,
    requestedFocus: trimmedCustom,
  });

  const userMessage: WebAgentUIMessage = {
    id: generateId(),
    role: "user",
    parts: [{ type: "text", text: promptText }],
  };

  const setupInput = {
    session: sessionData,
    chat: chatData,
    review: runData,
    initialMessage: { id: userMessage.id, parts: userMessage.parts },
  };
  const setup = automaticClaim
    ? await createClaimedPrReviewSetup(
        automaticClaim.id,
        automaticClaim.claimToken!,
        setupInput,
      )
    : await createStandalonePrReviewSetup(setupInput);
  if (setup.kind === "active") {
    return {
      triggered: false,
      ...(automaticClaim ? {} : { code: "REVIEW_ALREADY_RUNNING" as const }),
      reason: setup.sameHead
        ? setup.run.status === "completed"
          ? "This exact commit already has a completed review."
          : "A review is already running for this exact commit."
        : DEFERRED_PR_REVIEW_REASON,
      runId: setup.run.id,
      ...(setup.run.chatId ? { chatId: setup.run.chatId } : {}),
      ...(setup.run.sessionId ? { sessionId: setup.run.sessionId } : {}),
    };
  }
  const { sessionRecord, chatRecord, runRecord } = setup;

  if (automaticClaim) {
    // Workspace setup can take time; pin the still-open exact head again
    // before crossing the paid-start boundary.
    const original = automaticClaim.payload;
    const currentConfig = await getRepoReviewConfig(
      params.userId,
      params.repoOwner,
      params.repoName,
    );
    const { configs: allConfigs, caseAlias } =
      await getRepoReviewDispatchPolicy(params.repoOwner, params.repoName);
    let configStillValid =
      !caseAlias &&
      (original.configId
        ? Boolean(
            currentConfig?.enabled &&
            currentConfig.id === original.configId &&
            currentConfig.updatedAt?.getTime() ===
              params.config?.updatedAt?.getTime(),
          )
        : allConfigs.length === 0);
    if (configStillValid && !original.configId) {
      const installations = await getInstallationsByInstallationId(
        original.installationId,
      );
      const owners = installations.length
        ? installations.map((i) => i.userId)
        : await resolveEntryUsersForRepoInstallation(original);
      configStillValid = owners.includes(params.userId);
    }
    const actorStillAllowed = await canTriggerReview({
      ...original,
      githubLogin: original.actorLogin,
      authorAssociation: null,
    }).catch(() => false);
    const finalPlanAccess = await getUserManagedFeatureAccess(
      params.userId,
      "prReviews",
    );
    if (!finalPlanAccess.allowed) {
      if (finalPlanAccess.code === "BILLING_UNAVAILABLE") {
        return {
          triggered: false,
          runId: runRecord.id,
          code: finalPlanAccess.code,
          reason: await settleUnavailableAutomaticReview(
            automaticClaim,
            finalPlanAccess.reason,
          ),
        };
      } else {
        await discardUnstartedAutomaticReview(
          automaticClaim.id,
          automaticClaim.claimToken!,
        );
      }
      return {
        triggered: false,
        runId: runRecord.id,
        reason: finalPlanAccess.reason,
        code: finalPlanAccess.code,
      };
    }
    const creditStillAvailable = await checkUserCanAffordRun(
      params.userId,
      true,
    );
    if (
      !creditStillAvailable.ok &&
      creditStillAvailable.temporarilyUnavailable
    ) {
      return {
        triggered: false,
        runId: runRecord.id,
        reason: await settleUnavailableAutomaticReview(
          automaticClaim,
          creditStillAvailable.reason ??
            "Billing verification temporarily unavailable.",
        ),
        code: "BILLING_UNAVAILABLE",
      };
    }
    const freshAccess = await verifyReviewRepoAccess(params);
    const freshHead =
      freshAccess &&
      freshAccess.installationId === automaticClaim.payload.installationId
        ? await resolveReviewFixPullRequest(params, freshAccess)
        : null;
    if (
      !configStillValid ||
      !actorStillAllowed ||
      !creditStillAvailable.ok ||
      !freshHead ||
      freshHead.sha.toLowerCase() !== params.headSha.toLowerCase() ||
      typeof freshHead.draft !== "boolean" ||
      (freshHead.draft && !params.config?.autoReviewDrafts)
    ) {
      await discardUnstartedAutomaticReview(
        automaticClaim.id,
        automaticClaim.claimToken!,
      );
      return {
        triggered: false,
        runId: runRecord.id,
        reason: "PR changed or authority was lost before automatic start.",
      };
    }
    const starting = await beginAutomaticReviewStart(
      automaticClaim.id,
      automaticClaim.claimToken!,
      runRecord.id,
    );
    if (!starting) {
      await finalizePrReviewRunRecord({
        runId: runRecord.id,
        onlyIfActive: true,
        status: "failed",
        errorMessage: "Automatic review launch claim lost before start.",
      });
      return {
        triggered: false,
        runId: runRecord.id,
        reason: "Automatic review launch claim lost.",
      };
    }
  }

  if (!automaticClaim) {
    const finalAccess = await getUserManagedFeatureAccess(
      params.userId,
      "prReviews",
    );
    if (!finalAccess.allowed) {
      await finalizePrReviewRunRecord({
        runId: runRecord.id,
        status: "failed",
        onlyIfActive: true,
        errorMessage: finalAccess.reason,
      });
      await setChatRunStatus(chatRecord.id, "failed", {
        onlyIfActiveStreamId: null,
      }).catch(() => {});
      return {
        triggered: false,
        runId: runRecord.id,
        reason: finalAccess.reason,
        code: finalAccess.code,
      };
    }
  }
  if (
    !automaticClaim &&
    params.triggerType === "pr_mention" &&
    !(await mentionConfigStillValid(params))
  ) {
    const reason = "Review configuration changed before mention start.";
    await finalizePrReviewRunRecord({
      runId: runRecord.id,
      status: "failed",
      onlyIfActive: true,
      errorMessage: reason,
    });
    await setChatRunStatus(chatRecord.id, "failed", {
      onlyIfActiveStreamId: null,
    }).catch(() => {});
    return { triggered: false, runId: runRecord.id, reason };
  }
  let wfRun: Awaited<ReturnType<typeof startPrReviewRun>>;
  try {
    wfRun = await startPrReviewRun(
      runAgentWorkflow,
      [
        {
          messages: [userMessage],
          chatId: chatRecord.id,
          sessionId: sessionRecord.id,
          userId: params.userId,
          requestUrl: `${APP_URL}/api/github/pr-reviews/trigger`,
          authSession: null,
          assistantId: generateId(),
          inputMessagesPersisted: true,
          maxSteps: 80,
          overrideModelId: modelId ?? null,
          unattended: true,
          autoCommitEnabled: false,
          autoCreatePrEnabled: false,
          sandboxFreeOnly: !runSandboxChecks,
          readOnlyGithub: true,
          prReviewRunId: runRecord.id,
          isMentionCustomTask: isCustomTask,
        },
      ],
      {
        ...(automaticClaim
          ? {
              hook: {
                token: automaticClaim.hookToken!,
                minRetention: "7d",
                metadata: {
                  requestId: automaticClaim.id,
                  reviewRunId: runRecord.id,
                },
              },
            }
          : {}),
        attributes: {
          chatId: chatRecord.id,
          sessionId: sessionRecord.id,
          userId: params.userId,
          prReviewRunId: runRecord.id,
          segmentOffset: "0",
        },
      },
    );
  } catch (err) {
    if (automaticClaim) {
      // Do not retry an ambiguous paid start. The retained hook permits
      // recovery by lookup; the starting row blocks another head until resolved.
      await updatePrReviewRun(
        runRecord.id,
        {
          errorMessage:
            "Automatic review launch could not be confirmed. Reconciliation is pending.",
        },
        true,
      ).catch(() => {});
      return {
        triggered: false,
        runId: runRecord.id,
        chatId: chatRecord.id,
        sessionId: sessionRecord.id,
        code: "REVIEW_START_UNCONFIRMED",
        reason: "Automatic review launch confirmation pending.",
      };
    }
    const msg =
      err instanceof Error ? err.message : "Failed to start PR review workflow";
    if (params.triggerType === "manual") {
      // A rejected start RPC may already have been accepted by the engine.
      // Retain the active reservation until the workflow settles or the user
      // explicitly Stops this owned review; never release to a blind retry.
      const reason =
        "Manual review launch could not be confirmed. Open the existing run or stop it before requesting another review.";
      await updatePrReviewRun(
        runRecord.id,
        { errorMessage: reason },
        true,
      ).catch(() => {});
      return {
        triggered: false,
        code: "REVIEW_START_UNCONFIRMED",
        runId: runRecord.id,
        chatId: chatRecord.id,
        sessionId: sessionRecord.id,
        reason,
      };
    }
    await finalizePrReviewRunRecord({
      runId: runRecord.id,
      status: "failed",
      errorMessage: msg,
    });
    await setChatRunStatus(chatRecord.id, "failed").catch(() => {});
    return {
      triggered: false,
      runId: runRecord.id,
      chatId: chatRecord.id,
      sessionId: sessionRecord.id,
      reason: msg,
    };
  }

  if (!automaticClaim)
    await claimChatActiveStreamId(chatRecord.id, wfRun.runId).catch(() => {});
  await updatePrReviewRun(
    runRecord.id,
    {
      workflowRunId: wfRun.runId,
      status: "running",
    },
    true,
  ).catch(() => {});

  if (automaticClaim)
    await finishAutomaticReviewRequest(
      automaticClaim.id,
      "consumed",
      "Workflow admitted.",
      automaticClaim.claimToken!,
    ).catch(() => {});

  return {
    triggered: true,
    runId: runRecord.id,
    chatId: chatRecord.id,
    sessionId: sessionRecord.id,
  };
}

export async function markLinkedRunCancelledForChat(
  chatId: string,
  userId: string,
): Promise<void> {
  const [autoRun, prRun] = await Promise.all([
    getAutomationRunByChatId(chatId),
    getPrReviewRunByChatId(chatId),
  ]);

  if (
    autoRun &&
    autoRun.userId === userId &&
    (autoRun.status === "queued" || autoRun.status === "running")
  ) {
    await finalizeAutomationRunRecord({
      runId: autoRun.id,
      automationId: autoRun.automationId,
      status: "cancelled",
    });
  }

  if (
    prRun &&
    prRun.userId === userId &&
    (prRun.status === "queued" || prRun.status === "running")
  ) {
    await finalizePrReviewRunRecord({
      runId: prRun.id,
      onlyIfActive: true,
      status: "cancelled",
    });
  }
}

/**
 * Exact 4-step Stop flow shared with /api/chat/[chatId]/stop so stopping from
 * /automations, /github/[owner]/[repo], or /chats/[chatId] behaves identically.
 */
export async function stopChatBackedAutomationOrReview(params: {
  userId: string;
  chatId: string;
}): Promise<{ stopped: true } | { stopped: false; reason: string }> {
  const conflictReason =
    "Could not confirm that this review or automation stopped. Refresh and retry Stop before starting another run.";
  let fencedChat: Awaited<ReturnType<typeof getChatById>>;
  // The stream pointer can be claimed or handed off between read and write.
  // Never release a linked active reservation on an unacknowledged cancellation.
  // Retry only against a newly read, owned exact stream; no network calls are
  // made while performing the guarded database transition.
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const chat = await getChatById(params.chatId);
      if (!chat) {
        // A confirmed missing chat cannot be claimed by a workflow.
        await markLinkedRunCancelledForChat(params.chatId, params.userId);
        return { stopped: true };
      }
      const ownedSession = await getSessionById(chat.sessionId);
      if (ownedSession?.userId !== params.userId)
        return {
          stopped: false,
          reason: "This run could not be verified as yours.",
        };
      const cancelled = await setChatRunStatus(params.chatId, "cancelled", {
        onlyIfActiveStreamId: chat.activeStreamId ?? null,
      });
      if (cancelled) {
        fencedChat = chat;
        break;
      }
    }
  } catch {
    // A write may have committed despite a lost response. Preserve the review
    // reservation until an explicit retry observes and confirms the fence.
    return { stopped: false, reason: conflictReason };
  }
  if (!fencedChat) return { stopped: false, reason: conflictReason };
  const chat = fencedChat;
  const activeStreamId = chat.activeStreamId;

  // Commit linked cancellation only AFTER the exact chat cancellation fence
  // is durable. Keep the existing ordering before any remote cancellation.
  let linkedCancelled = true;
  try {
    await markLinkedRunCancelledForChat(params.chatId, params.userId);
  } catch {
    linkedCancelled = false;
  }
  if (!activeStreamId)
    return linkedCancelled
      ? { stopped: true }
      : { stopped: false, reason: conflictReason };

  // 2. Kill only this workflow's active sandbox command.
  try {
    const session = await getSessionById(chat.sessionId);
    const activeCommand = session?.activeSandboxCommand;
    if (
      session &&
      session.userId === params.userId &&
      activeCommand?.cmdId &&
      activeCommand.workflowRunId === activeStreamId &&
      canOperateOnSandbox(session.sandboxState)
    ) {
      const { connectSandbox } = await import("@entry-agents/sandbox");
      const sandbox = await connectSandbox(session.sandboxState);
      if (sandbox.killCommand) {
        await sandbox.killCommand(activeCommand.cmdId);
        await clearOwnedActiveSandboxCommand({
          sessionId: session.id,
          userId: params.userId,
          workflowRunId: activeStreamId,
          cmdId: activeCommand.cmdId,
        });
      }
    }
  } catch {
    // Best-effort
  }

  // 3. Cancel Vercel Workflow run & clear activeStreamId
  try {
    const run = getRun(activeStreamId);
    await run.cancel({ cancelReason: "User stopped automated run" });
    await compareAndSetChatActiveStreamId(
      params.chatId,
      activeStreamId,
      null,
    ).catch(() => {});
  } catch (err) {
    if (isDefinitelyGoneRunError(err)) {
      await compareAndSetChatActiveStreamId(
        params.chatId,
        activeStreamId,
        null,
      ).catch(() => {});
    }
  } finally {
    // 4. Release billing turn lease immediately
    try {
      const { releaseUserBillingTurn } =
        await import("@/lib/billing/credit-ledger");
      await releaseUserBillingTurn(params.userId, activeStreamId).catch(
        () => {},
      );
    } catch {
      // Non-fatal
    }
  }

  return linkedCancelled
    ? { stopped: true }
    : { stopped: false, reason: conflictReason };
}
