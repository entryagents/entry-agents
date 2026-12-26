import {
  buildAutomationTaskEnvelope,
  buildReviewTaskEnvelope,
} from "./task-envelope";
import { generateId } from "ai";
import { getRun, start } from "workflow/api";
import { runAgentWorkflow } from "@/app/workflows/chat";
import type { WebAgentUIMessage } from "@/app/types";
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
} from "@/lib/github/review-repo-access";
import { isUserAdmin } from "@/lib/db/users";
import type { AutomationRow, RepoReviewConfigRow } from "@/lib/db/schema";
import { canOperateOnSandbox } from "@/lib/sandbox/utils";
import { isDefinitelyGoneRunError } from "@/lib/workflow-run-recovery";

const APP_URL = (
  process.env.NEXT_PUBLIC_APP_URL ||
  process.env.APP_URL ||
  "https://entry-agents.dev"
).replace(/\/+$/, "");

async function checkUserCanAffordRun(userId: string): Promise<{
  ok: boolean;
  reason?: string;
}> {
  try {
    const admin = await isUserAdmin(userId).catch(() => false);
    if (admin) {
      return { ok: true };
    }
    const billing = await getUserBillingState(userId);
    if (billing && billing.plan !== "free" && billing.creditBalanceCents <= 0) {
      return {
        ok: false,
        reason: "Insufficient Entry credits to start automated run.",
      };
    }
  } catch {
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
}> {
  const { automation, triggerType } = params;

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

  let wfRun: Awaited<ReturnType<typeof start>>;
  try {
    wfRun = await start(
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
};
type PrReviewRunResult = {
  triggered: boolean;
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
  // Never race two automatic deliveries for the same payer and PR. If the
  // lease store is unavailable, don't risk spending duplicate credits.
  const release = await claimAutomaticPrReviewAdmission(request).catch(
    () => null,
  );
  if (!release)
    return {
      triggered: false,
      reason:
        "Another automatic review request is being admitted or admission is unavailable. Retry after the current request settles.",
    };
  try {
    return await triggerPrReviewRunInternal(request);
  } finally {
    await release().catch(() => {});
  }
}

async function triggerPrReviewRunInternal(
  request: PrReviewRunRequest,
): Promise<PrReviewRunResult> {
  let params = request;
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
      params.headSha !== actualHead
    ) {
      return {
        triggered: false,
        reason:
          "Pull request head changed before review; review the latest commit.",
      };
    }
    params = { ...params, headSha: actualHead };
  }

  // Deduplicate identical headSha reviews for automatic webhooks (mentions & manual always run)
  if (isAutomaticReview(params)) {
    const existing = await findExistingPrReviewRunForSha({
      userId: params.userId,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
      prNumber: params.prNumber,
      headSha: params.headSha,
    });
    if (existing) {
      return {
        triggered: false,
        runId: existing.id,
        chatId: existing.chatId ?? undefined,
        reason: "Already reviewed this commit SHA.",
      };
    }

    // A newer HEAD does not authorize cancelling an earlier run. Its engine
    // and sandbox may still be active, and its accounting must finish safely.
    // Keep a visible receipt of the deferred latest head; do not allocate a
    // chat, workspace or workflow. A later delivery/manual request can retry.
    const active = await findActivePrReviewRunForPr(params);
    if (active) {
      const previous = await findDeferredPrReviewRunForSha(params);
      const deferred =
        previous ??
        (await createPrReviewRun({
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
          status: "cancelled",
          errorMessage: DEFERRED_PR_REVIEW_REASON,
          startedAt: new Date(),
          completedAt: new Date(),
        }));
      return {
        triggered: false,
        runId: deferred.id,
        reason: DEFERRED_PR_REVIEW_REASON,
      };
    }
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
    return { triggered: false, runId: skipped.id, reason: creditCheck.reason };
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

  const sessionRecord = await createSession({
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
  });

  const chatRecord = await createChat({
    id: crypto.randomUUID(),
    sessionId: sessionRecord.id,
    title: `${isCustomTask ? "@entry-agents" : "Review"} ${params.repoOwner}/${params.repoName} #${params.prNumber}${params.prTitle ? ` · ${params.prTitle.slice(0, 60)}` : ""}`,
    modelId: modelId ?? undefined,
  });

  const runRecord = await createPrReviewRun({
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
    sessionId: sessionRecord.id,
    chatId: chatRecord.id,
    status: "queued",
    startedAt: new Date(),
  });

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

  await createChatMessageIfNotExists({
    id: userMessage.id,
    chatId: chatRecord.id,
    role: "user",
    parts: userMessage.parts,
  });

  await setChatRunStatus(chatRecord.id, "queued", {
    onlyIfActiveStreamId: null,
  }).catch(() => {});

  let wfRun: Awaited<ReturnType<typeof start>>;
  try {
    wfRun = await start(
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
    const msg =
      err instanceof Error ? err.message : "Failed to start PR review workflow";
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

  await claimChatActiveStreamId(chatRecord.id, wfRun.runId).catch(() => {});
  await updatePrReviewRun(
    runRecord.id,
    {
      workflowRunId: wfRun.runId,
      status: "running",
    },
    true,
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
}): Promise<{ stopped: boolean }> {
  const chat = await getChatById(params.chatId);
  if (!chat) {
    await markLinkedRunCancelledForChat(params.chatId, params.userId);
    return { stopped: true };
  }

  const ownedSession = await getSessionById(chat.sessionId);
  if (ownedSession?.userId !== params.userId) return { stopped: false };
  const activeStreamId = chat.activeStreamId;
  if (!activeStreamId) {
    await setChatRunStatus(params.chatId, "cancelled", {
      onlyIfActiveStreamId: null,
    }).catch(() => {});
    await markLinkedRunCancelledForChat(params.chatId, params.userId);
    return { stopped: true };
  }

  // 1. Durably mark chat cancelled
  await setChatRunStatus(params.chatId, "cancelled", {
    onlyIfActiveStreamId: activeStreamId,
  }).catch(() => {});

  // Commit linked cancellation before any potentially slow remote stop.
  await markLinkedRunCancelledForChat(params.chatId, params.userId);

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

  return { stopped: true };
}
