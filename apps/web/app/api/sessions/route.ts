import { after } from "next/server";
import { nanoid } from "nanoid";
import {
  DEFAULT_SANDBOX_PROVIDER,
  isUserSelectableSandboxType,
  type SandboxProviderId,
} from "@entry-agents/sandbox/registry.js";
import { checkBotProtection } from "@/lib/botid";
import { sanitizeMessageForDatabase } from "@/lib/chat/sanitize-db-message";
import {
  confirmedReviewFixSchema,
  type ConfirmedReviewFix,
  type ReviewFixDraft,
} from "@/lib/review/fix-draft";
import {
  createSessionWithInitialChat,
  getArchivedSessionCountByUserId,
  getSessionsWithUnreadByUserId,
  getUsedSessionTitles,
} from "@/lib/db/sessions";
import { getProjectById } from "@/lib/db/projects";
import {
  getVercelProjectLinkByRepo,
  upsertVercelProjectLink,
} from "@/lib/db/vercel-project-links";
import { getUserPreferences } from "@/lib/db/user-preferences";
import {
  sanitizeSelectedModelIdForSession,
  sanitizeUserPreferencesForSession,
} from "@/lib/model-access";
import {
  reasoningEffortSchema,
  sanitizeReasoningEffort,
} from "@/lib/model-reasoning";
import {
  isValidGitHubRepoName,
  isValidGitHubRepoOwner,
  parseGitHubHttpsUrl,
} from "@/lib/github/urls";
import { checkRateLimit, rateLimitKey } from "@/lib/rate-limit";
import { kickSandboxProvisioningWorkflow } from "@/lib/sandbox/provisioning-kick";
import { getDefaultSessionTitle } from "@/lib/random-city";
import { getServerSession } from "@/lib/session/get-server-session";
import {
  isVercelInvalidTokenError,
  listMatchingVercelProjects,
} from "@/lib/vercel/projects";
import { getUserVercelToken } from "@/lib/vercel/token";
import {
  vercelProjectSelectionSchema,
  type VercelProjectSelection,
} from "@/lib/vercel/types";

const VALID_PERMISSION_MODES = new Set(["ask", "autoAccept", "fullAccess"]);

interface CreateSessionRequest {
  title?: string;
  projectId?: string | null;
  repoOwner?: string;
  repoName?: string;
  branch?: string;
  cloneUrl?: string;
  isNewBranch?: boolean;
  sandboxType?: SandboxProviderId;
  autoCommitPush?: boolean;
  autoCreatePr?: boolean;
  permissionModeOverride?: "ask" | "autoAccept" | "fullAccess" | null;
  modelId?: string;
  reasoningEffort?: string | null;
  vercelProject?: VercelProjectSelection | null;
  initialMessage?: import("@/app/types").WebAgentUIMessage;
  reviewFix?: ConfirmedReviewFix;
}

function generateBranchName(username: string, name?: string | null): string {
  let initials = "nb";
  if (name) {
    initials =
      name
        .split(" ")
        .map((n) => n[0]?.toLowerCase() ?? "")
        .join("")
        .slice(0, 2) || "nb";
  } else if (username) {
    initials = username.slice(0, 2).toLowerCase();
  }
  const randomSuffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `${initials}/${randomSuffix}`;
}

async function resolveSessionTitle(
  input: CreateSessionRequest,
  userId: string,
): Promise<string> {
  if (input.title && input.title.trim()) {
    return input.title.trim();
  }
  const usedNames = await getUsedSessionTitles(userId);
  return getDefaultSessionTitle(usedNames, { repoName: input.repoName });
}

const DEFAULT_ARCHIVED_SESSIONS_LIMIT = 50;
const MAX_ARCHIVED_SESSIONS_LIMIT = 100;

type SessionsStatusFilter = "all" | "active" | "archived";

function parseNonNegativeInteger(value: string | null): number | null {
  if (value === null) {
    return null;
  }

  if (!/^[0-9]+$/.test(value)) {
    return null;
  }

  return Number(value);
}

export async function GET(req: Request) {
  const session = await getServerSession();
  if (!session?.user) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const rawStatus = searchParams.get("status");
  if (
    rawStatus !== null &&
    rawStatus !== "all" &&
    rawStatus !== "active" &&
    rawStatus !== "archived"
  ) {
    return Response.json({ error: "Invalid status filter" }, { status: 400 });
  }

  const statusParam: SessionsStatusFilter = rawStatus ?? "all";

  if (statusParam === "archived") {
    const rawLimit = parseNonNegativeInteger(searchParams.get("limit"));
    const rawOffset = parseNonNegativeInteger(searchParams.get("offset"));

    if (searchParams.get("limit") !== null && rawLimit === null) {
      return Response.json(
        { error: "Invalid archived limit" },
        { status: 400 },
      );
    }

    if (searchParams.get("offset") !== null && rawOffset === null) {
      return Response.json(
        { error: "Invalid archived offset" },
        { status: 400 },
      );
    }

    const limit = Math.min(
      Math.max(rawLimit ?? DEFAULT_ARCHIVED_SESSIONS_LIMIT, 1),
      MAX_ARCHIVED_SESSIONS_LIMIT,
    );
    const offset = rawOffset ?? 0;

    const [sessions, archivedCount] = await Promise.all([
      getSessionsWithUnreadByUserId(session.user.id, {
        status: "archived",
        includeAllKinds: true,
        excludeDesktop: true,
        limit,
        offset,
      }),
      getArchivedSessionCountByUserId(session.user.id, {
        includeAllKinds: true,
        excludeDesktop: true,
      }),
    ]);

    return Response.json({
      sessions,
      archivedCount,
      pagination: {
        limit,
        offset,
        hasMore: offset + sessions.length < archivedCount,
        nextOffset: offset + sessions.length,
      },
    });
  }

  if (statusParam === "active") {
    const [sessions, archivedCount] = await Promise.all([
      getSessionsWithUnreadByUserId(session.user.id, {
        status: "active",
        includeAllKinds: true,
        excludeDesktop: true,
      }),
      getArchivedSessionCountByUserId(session.user.id, {
        includeAllKinds: true,
        excludeDesktop: true,
      }),
    ]);

    return Response.json({ sessions, archivedCount });
  }

  const sessions = await getSessionsWithUnreadByUserId(session.user.id, {
    includeAllKinds: true,
    excludeDesktop: true,
  });
  return Response.json({ sessions });
}

export async function POST(req: Request) {
  const session = await getServerSession();
  if (!session?.user) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const botVerification = await checkBotProtection();
  if (botVerification.isBot) {
    return Response.json({ error: "Access denied" }, { status: 403 });
  }

  const limited = await checkRateLimit({
    key: rateLimitKey(["sessions-create", session.user.id]),
    limit: 10,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  let body: CreateSessionRequest;
  try {
    body = (await req.json()) as CreateSessionRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  let verifiedReviewFix: ReviewFixDraft | null = null;
  if (body.reviewFix !== undefined) {
    const parsed = confirmedReviewFixSchema.safeParse(body.reviewFix);
    if (!parsed.success)
      return Response.json(
        { error: "Invalid confirmed review fix." },
        { status: 400 },
      );
    const { verifyReviewFixDraft } =
      await import("@/lib/review/verify-fix-draft");
    const result = await verifyReviewFixDraft(session.user.id, parsed.data);
    if (!result.ok)
      return Response.json({ error: result.error }, { status: result.status });
    const draft = result.draft;
    if (
      typeof body.repoOwner !== "string" ||
      body.repoOwner.toLowerCase() !== draft.repoOwner.toLowerCase() ||
      typeof body.repoName !== "string" ||
      body.repoName.toLowerCase() !== draft.repoName.toLowerCase() ||
      body.branch !== draft.branch ||
      body.isNewBranch ||
      !body.initialMessage
    ) {
      return Response.json(
        {
          error:
            "The review fix repository or branch no longer matches the verified draft.",
        },
        { status: 409 },
      );
    }
    verifiedReviewFix = draft;
    // Never alter the original review session. A confirmed Send is a new
    // workspace with conservative approvals and automatic publishing off.
    body = {
      ...body,
      repoOwner: draft.repoOwner,
      repoName: draft.repoName,
      cloneUrl: `https://github.com/${draft.repoOwner}/${draft.repoName}`,
      permissionModeOverride: "ask",
      autoCommitPush: false,
      autoCreatePr: false,
    };
  }

  if (
    body.sandboxType !== undefined &&
    !isUserSelectableSandboxType(body.sandboxType)
  ) {
    return Response.json({ error: "Invalid sandbox type" }, { status: 400 });
  }

  if (
    body.autoCommitPush !== undefined &&
    typeof body.autoCommitPush !== "boolean"
  ) {
    return Response.json(
      { error: "Invalid autoCommitPush value" },
      { status: 400 },
    );
  }

  if (
    body.autoCreatePr !== undefined &&
    typeof body.autoCreatePr !== "boolean"
  ) {
    return Response.json(
      { error: "Invalid autoCreatePr value" },
      { status: 400 },
    );
  }

  if (
    body.permissionModeOverride !== undefined &&
    body.permissionModeOverride !== null &&
    (typeof body.permissionModeOverride !== "string" ||
      !VALID_PERMISSION_MODES.has(body.permissionModeOverride))
  ) {
    return Response.json(
      { error: "Invalid permissionModeOverride value" },
      { status: 400 },
    );
  }

  if (body.modelId !== undefined && typeof body.modelId !== "string") {
    return Response.json({ error: "Invalid modelId value" }, { status: 400 });
  }

  let requestedReasoningEffort: string | null | undefined;
  if (Object.hasOwn(body, "reasoningEffort")) {
    if (body.reasoningEffort === null) {
      requestedReasoningEffort = null;
    } else {
      const parsedReasoning = reasoningEffortSchema.safeParse(
        body.reasoningEffort,
      );
      if (!parsedReasoning.success) {
        return Response.json(
          { error: "Invalid reasoningEffort value" },
          { status: 400 },
        );
      }
      requestedReasoningEffort = parsedReasoning.data;
    }
  }

  if (
    body.repoOwner !== undefined &&
    (typeof body.repoOwner !== "string" ||
      !isValidGitHubRepoOwner(body.repoOwner))
  ) {
    return Response.json(
      { error: "Invalid repository owner" },
      { status: 400 },
    );
  }

  if (
    body.repoName !== undefined &&
    (typeof body.repoName !== "string" || !isValidGitHubRepoName(body.repoName))
  ) {
    return Response.json({ error: "Invalid repository name" }, { status: 400 });
  }

  if (body.cloneUrl !== undefined) {
    if (typeof body.cloneUrl !== "string") {
      return Response.json({ error: "Invalid clone URL" }, { status: 400 });
    }

    const parsedCloneUrl = parseGitHubHttpsUrl(body.cloneUrl);
    if (
      !parsedCloneUrl ||
      parsedCloneUrl.owner !== body.repoOwner ||
      parsedCloneUrl.repo !== body.repoName
    ) {
      return Response.json(
        { error: "Clone URL must match repository owner and name" },
        { status: 400 },
      );
    }
  }

  let explicitVercelProject: VercelProjectSelection | null | undefined;
  if (body.vercelProject === null) {
    explicitVercelProject = null;
  } else if (body.vercelProject !== undefined) {
    const parsedProject = vercelProjectSelectionSchema.safeParse(
      body.vercelProject,
    );
    if (!parsedProject.success) {
      return Response.json(
        { error: "Invalid Vercel project" },
        { status: 400 },
      );
    }
    explicitVercelProject = parsedProject.data;
  }

  const {
    projectId: rawProjectId,
    repoOwner,
    repoName,
    branch,
    cloneUrl,
    isNewBranch,
    sandboxType = DEFAULT_SANDBOX_PROVIDER,
    autoCommitPush,
    autoCreatePr,
    permissionModeOverride,
    modelId: rawModelId,
  } = body;

  let verifiedProjectId: string | null = null;
  if (typeof rawProjectId === "string" && rawProjectId.trim()) {
    const project = await getProjectById(rawProjectId.trim());
    if (!project || project.userId !== session.user.id) {
      return Response.json({ error: "Folder not found" }, { status: 404 });
    }
    verifiedProjectId = project.id;
  }

  let finalBranch = branch;
  if (isNewBranch) {
    finalBranch = generateBranchName(session.user.username, session.user.name);
  }

  // Validate optional initialMessage upfront before creating any DB records.
  const rawInitialMessage = body.initialMessage;
  let initialUserMessage: import("@/app/types").WebAgentUIMessage | null = null;
  if (
    rawInitialMessage &&
    typeof rawInitialMessage === "object" &&
    rawInitialMessage.role === "user" &&
    Array.isArray(rawInitialMessage.parts) &&
    rawInitialMessage.parts.length > 0
  ) {
    const attachmentParts = rawInitialMessage.parts.filter(
      (p) => p.type === "file" || p.type === "data-snippet",
    );
    if (attachmentParts.length > 5) {
      return Response.json(
        { error: "Maximum 5 attachments allowed per message" },
        { status: 400 },
      );
    }

    initialUserMessage = {
      ...rawInitialMessage,
      id:
        typeof rawInitialMessage.id === "string" &&
        rawInitialMessage.id.trim().length > 0
          ? rawInitialMessage.id
          : nanoid(),
      role: "user",
    };
  }

  if (verifiedReviewFix && !initialUserMessage) {
    return Response.json(
      { error: "Enter a fix prompt before starting." },
      { status: 400 },
    );
  }
  if (verifiedReviewFix && initialUserMessage) {
    initialUserMessage.parts = [
      ...initialUserMessage.parts,
      {
        type: "text",
        text: `Verified review scope: ${verifiedReviewFix.repoOwner}/${verifiedReviewFix.repoName} PR #${verifiedReviewFix.prNumber}, branch ${verifiedReviewFix.branch}, expected HEAD ${verifiedReviewFix.selection.expectedHeadSha}. Check the actual checked-out HEAD before edits and stop if it differs. No automatic push, merge, deploy or new PR.`,
      },
    ];
  }

  try {
    const trimmedRequestedModelId = rawModelId?.trim();
    const needsLiveModelsForReasoning =
      typeof requestedReasoningEffort === "string" &&
      requestedReasoningEffort.length > 0;
    const titlePromise = resolveSessionTitle(body, session.user.id);
    const preferencesPromise = getUserPreferences(session.user.id);
    const liveModelsPromise = needsLiveModelsForReasoning
      ? import("@/lib/models-with-context")
          .then((m) => m.fetchAvailableLanguageModels())
          .catch(() => [])
      : null;

    let resolvedVercelProject: VercelProjectSelection | null = null;
    const hasRepo = Boolean(repoOwner && repoName);
    if (hasRepo && repoOwner && repoName) {
      if (explicitVercelProject) {
        const vercelToken = await getUserVercelToken(session.user.id);
        if (!vercelToken) {
          return Response.json(
            { error: "Connect Vercel to select a Vercel project" },
            { status: 403 },
          );
        }

        const matchingProjects = await listMatchingVercelProjects({
          token: vercelToken,
          repoOwner,
          repoName,
        });
        const matchedProject =
          matchingProjects.find(
            (project) => project.projectId === explicitVercelProject.projectId,
          ) ?? null;
        if (!matchedProject) {
          return Response.json(
            {
              error:
                "Selected Vercel project no longer matches this repository",
            },
            { status: 400 },
          );
        }

        await upsertVercelProjectLink({
          userId: session.user.id,
          repoOwner,
          repoName,
          project: matchedProject,
        });
        resolvedVercelProject = matchedProject;
      } else if (explicitVercelProject === undefined) {
        resolvedVercelProject = await getVercelProjectLinkByRepo(
          session.user.id,
          repoOwner,
          repoName,
        );
      }
    }

    const [title, rawPreferences, prefetchedLiveModels] = await Promise.all([
      titlePromise,
      preferencesPromise,
      liveModelsPromise ?? Promise.resolve(null),
    ]);
    const preferences = sanitizeUserPreferencesForSession(
      rawPreferences,
      session,
      req.url,
    );
    const effectiveAutoCommitPush =
      autoCommitPush ?? preferences.autoCommitPush;
    const effectiveAutoCreatePr = autoCreatePr ?? preferences.autoCreatePr;
    const effectiveModelId = trimmedRequestedModelId
      ? (sanitizeSelectedModelIdForSession(
          trimmedRequestedModelId,
          session,
          req.url,
        ) ?? trimmedRequestedModelId)
      : (preferences.defaultModelId ??
        (await (
          await import("@/lib/models-with-context")
        ).resolveLatestGatewayModelId()));
    let effectiveReasoningEffort: string | null | undefined;
    if (requestedReasoningEffort === null) {
      effectiveReasoningEffort = null;
    } else if (requestedReasoningEffort && effectiveModelId) {
      const liveModels =
        prefetchedLiveModels ??
        (await (
          await import("@/lib/models-with-context")
        )
          .fetchAvailableLanguageModels()
          .catch(() => []));
      effectiveReasoningEffort = sanitizeReasoningEffort(
        effectiveModelId,
        requestedReasoningEffort,
        liveModels,
      );
    }

    const sanitizedInitialMessage = initialUserMessage
      ? sanitizeMessageForDatabase(initialUserMessage)
      : null;

    // Persist session + chat (+ queued status and initial user message when
    // present) in one atomic DB transaction so the client can navigate
    // immediately without waiting on workflow startup round-trips.
    const result = await createSessionWithInitialChat({
      session: {
        id: nanoid(),
        userId: session.user.id,
        projectId: verifiedProjectId,
        title,
        status: "running",
        repoOwner,
        repoName,
        branch: finalBranch,
        cloneUrl,
        vercelProjectId: resolvedVercelProject?.projectId ?? null,
        vercelProjectName: resolvedVercelProject?.projectName ?? null,
        vercelTeamId: resolvedVercelProject?.teamId ?? null,
        vercelTeamSlug: resolvedVercelProject?.teamSlug ?? null,
        isNewBranch: isNewBranch ?? false,
        ...(permissionModeOverride !== undefined
          ? { permissionModeOverride }
          : {}),
        autoCommitPushOverride: effectiveAutoCommitPush,
        autoCreatePrOverride: effectiveAutoCommitPush
          ? effectiveAutoCreatePr
          : false,
        globalSkillRefs: preferences.globalSkillRefs,
        sandboxState: {
          type: sandboxType,
        } as import("@entry-agents/sandbox").SandboxState,
        // Lazy sandbox provisioning: non-repo chats (general Q&A, Composio apps,
        // web research) do NOT eagerly spin up a VM until a workspace tool or UI
        // action actually needs one. Repo-backed sessions provision eagerly so
        // cloning is ready immediately.
        lifecycleState: hasRepo ? "provisioning" : null,
        lifecycleVersion: 0,
      },
      initialChat: {
        id: nanoid(),
        title: initialUserMessage ? title : "New chat",
        modelId: effectiveModelId,
        ...(effectiveReasoningEffort !== undefined
          ? { reasoningEffort: effectiveReasoningEffort }
          : {}),
        ...(initialUserMessage
          ? {
              status: "queued" as const,
              runStatusUpdatedAt: new Date(),
            }
          : {}),
      },
      ...(initialUserMessage && sanitizedInitialMessage
        ? {
            initialMessage: {
              id: initialUserMessage.id,
              role: "user",
              parts: sanitizedInitialMessage,
            },
          }
        : {}),
    });

    if (result.created === false) {
      // Exact acknowledged replay: do not launch a second workflow or
      // provision another VM after a lost session creation response.
      return Response.json({
        session: result.session,
        chat: result.chat,
        initialMessageAccepted: true,
        // The stored input is acknowledged even if the prior scheduling
        // attempt failed or its outcome is unknown. Do not auto-run it again.
        ...(result.chat.activeStreamId
          ? {
              workflowRunId: result.chat.activeStreamId,
              initialWorkflowScheduled: true,
            }
          : {}),
      });
    }

    if (verifiedReviewFix) {
      const { markPrReviewFixTriggered } = await import("@/lib/db/automations");
      await markPrReviewFixTriggered(verifiedReviewFix.selection.runId).catch(
        () => {},
      );
    }

    const scheduleBackgroundWork = (task: () => Promise<void>) => {
      try {
        after(task);
      } catch {
        void task();
      }
    };

    scheduleBackgroundWork(async () => {
      const tasks: Array<Promise<unknown>> = [];
      if (hasRepo) {
        tasks.push(
          kickSandboxProvisioningWorkflow(result.session.id).catch((error) => {
            console.error(
              `Failed to kick sandbox provisioning for session ${result.session.id}:`,
              error,
            );
          }),
        );
      }

      if (initialUserMessage) {
        const messageToRun = initialUserMessage;
        tasks.push(
          (async () => {
            const [
              { generateId },
              { start },
              { runAgentWorkflow },
              { claimChatActiveStreamId, setChatRunStatus },
            ] = await Promise.all([
              import("ai"),
              import("workflow/api"),
              import("@/app/workflows/chat"),
              import("@/lib/db/sessions"),
            ]);

            try {
              const run = await start(
                runAgentWorkflow,
                [
                  {
                    messages: [messageToRun],
                    chatId: result.chat.id,
                    sessionId: result.session.id,
                    userId: session.user.id,
                    requestUrl: req.url,
                    authSession: session ?? null,
                    assistantId: generateId(),
                    inputMessagesPersisted: true,
                  },
                ],
                {
                  attributes: {
                    chatId: result.chat.id,
                    sessionId: result.session.id,
                    userId: session.user.id,
                  },
                },
              );
              await claimChatActiveStreamId(result.chat.id, run.runId).catch(
                () => false,
              );
            } catch (workflowError) {
              await setChatRunStatus(result.chat.id, "failed", {
                onlyIfActiveStreamId: null,
              }).catch(() => {});
              console.error(
                `Failed to start initial workflow for chat ${result.chat.id}:`,
                workflowError,
              );
            }
          })(),
        );

        const promptText = messageToRun.parts
          .filter(
            (p): p is { type: "text"; text: string } =>
              p != null &&
              typeof p === "object" &&
              (p as { type?: unknown }).type === "text" &&
              typeof (p as { text?: unknown }).text === "string",
          )
          .map((p) => p.text)
          .join(" ")
          .trim();

        if (promptText.length > 0 && (!body.title || body.title === title)) {
          tasks.push(
            (async () => {
              try {
                const [
                  { generateSessionTitle },
                  { updateChat, updateSession },
                ] = await Promise.all([
                  import("@/app/api/generate-title/route"),
                  import("@/lib/db/sessions"),
                ]);
                const generatedTitle = await generateSessionTitle(promptText);
                if (generatedTitle && generatedTitle.trim().length > 0) {
                  const cleanGenerated = generatedTitle.trim();
                  await Promise.all([
                    updateSession(result.session.id, {
                      title: cleanGenerated,
                    }).catch(() => {}),
                    updateChat(result.chat.id, { title: cleanGenerated }).catch(
                      () => {},
                    ),
                  ]);
                }
              } catch {
                // Best-effort background title refinement
              }
            })(),
          );
        }
      }

      await Promise.allSettled(tasks);
    });

    return Response.json({
      ...result,
      chat: {
        ...result.chat,
        ...(initialUserMessage ? { status: "queued" as const } : {}),
      },
      ...(initialUserMessage
        ? { initialMessageAccepted: true, initialWorkflowScheduled: true }
        : {}),
    });
  } catch (error) {
    if (isVercelInvalidTokenError(error)) {
      console.warn(
        `Vercel token is invalid for user ${session.user.id}; reconnect required to create a session with env sync.`,
      );
      return Response.json(
        { error: "Reconnect Vercel to select a Vercel project" },
        { status: 403 },
      );
    }

    console.error("Failed to create session:", error);
    return Response.json(
      { error: "Failed to create session" },
      { status: 500 },
    );
  }
}
