import {
  normalizeToolMessagePairs,
  isOpenAICompatibleToolHistory,
} from "./context-management/tool-message-pairing";
import {
  buildPreparedContextFingerprint,
  selectPreparedContinuation,
  type PreparedContextGuard,
} from "./context-management/context-identity";
import type { Sandbox, SandboxState } from "@entry-agents/sandbox";
import { stepCountIs, ToolLoopAgent, type ToolSet } from "ai";
import { z } from "zod";
import {
  extractPendingBackgroundTaskIds,
  formatBackgroundTaskReminders,
  pollCompletedBackgroundTasks,
} from "./background-tasks";
import { addCacheControl, maybeCompactMessages } from "./context-management";
import {
  createReadFileState,
  rebuildReadFileState,
  type ReadFileState,
} from "./tools/read-state";
import { getSandbox } from "./tools/utils";
import {
  createSubmitPrReviewTool,
  submitPrReviewTool,
} from "./tools/submit-pr-review";
import type { ReviewSubmissionAttestation } from "./review-submission";
import { repairMalformedToolCall } from "./tools/repair-tool-call";
import {
  type SharedProviderModelId,
  type GatewayConfig,
  resolveGatewayProtocol,
  createInertPlaceholderModel,
  sharedProvider,
  getProviderOptionsForModel,
  type ProviderOptionsByProvider,
} from "./models";
import { defaultModelLabel } from "./default-model";
import {
  applyToolDisclosure,
  estimateToolSetTokens,
} from "./tools/tool-bridge";
import {
  createSecretRedactor,
  type RuntimeSecret,
  type SecretCatalogEntry,
} from "./lib/secret-redactor";

import type { SkillMetadata } from "./skills/types";
import {
  applyPluginHooksToTools,
  createPluginRunner,
  type PluginRunner,
  type ResolvedEntryPlugin,
} from "./plugins";
import { rebuildTeamBoardFromMessages } from "./team";
import type {
  GenerateImageToolContext,
  SubagentBudgetGuard,
  GithubToolContext,
  AutomationMemoryContext,
  InboxToolContext,
  SandboxControlContext,
  SandboxLifecycleHooksContext,
  VercelToolContext,
} from "./types";
import { buildSystemPrompt, buildSystemPromptParts } from "./system-prompt";
import {
  filterReviewTools,
  filterSandboxFreeTools,
  isReviewPromptMode,
} from "./unattended-prompt";
import { filterToolsForPlanMode } from "./tools/plan-mode";
import { browserTool } from "./tools/browser";
import { renderPdfTool } from "./tools/render-pdf";
import {
  askUserQuestionTool,
  requestCredentialsTool,
  bashTool,
  createPgxTool,
  editFileTool,
  gitCloneTool,
  gitStatusTool,
  githubCliTool,
  globTool,
  grepTool,
  inboxTool,
  killProcessTool,
  processStatusTool,
  readFileTool,
  sandboxControlTool,
  sightlineCallersTool,
  sightlineFileTool,
  sightlineFindTool,
  sightlineListTool,
  sightlineMapTool,
  skillTool,
  calculateTool,
  createDocumentTool,
  archiveTool,
  dataTransformTool,
  automationMemoryTool,
  createArtifactTool,
  datetimeCalcTool,
  diagramRenderTool,
  feedReadTool,
  financeCalcTool,
  githubReadTool,
  httpRequestTool,
  schemaValidateTool,
  textToolsTool,
  virtualBashTool,
  webExtractTool,
  stopSubagentTool,
  taskTool,
  teamBoardTool,
  todoReadTool,
  todoWriteTool,
  vercelApiTool,
  vercelCliTool,
  visualizeTool,
  generateImageTool,
  xLookupTool,
  webFetchTool,
  webSearchTool,
  writeFileTool,
} from "./tools";

import { configuredGenerateImageTool } from "./tools/generate-image";

export interface AgentModelSelection {
  id: SharedProviderModelId;
  providerOptionsOverrides?: ProviderOptionsByProvider;
  gatewayProtocols?: string[];
  gatewayOwnedBy?: string;
  /**
   * Per-call gateway transport override (desktop/Phase 6, 2026-10-01).
   * When set, prepareCall passes it to sharedProvider() as `config` so the
   * model request authenticates WITHOUT GATEWAY_BASE_URL/GATEWAY_API_KEY
   * ever being present in the host process environment — agent-run
   * subprocesses therefore cannot read them. The web host leaves this
   * undefined and keeps the existing env-var path; behavior is unchanged
   * when absent.
   */
  gatewayConfig?: GatewayConfig;
  /**
   * Live context_window from Entry's gateway model catalog. The agent
   * package keeps a conservative static fallback for non-web hosts/tests,
   * but the production web app passes the gateway value so new models do
   * not require a second hardcoded context-window entry here.
   */
  contextWindow?: number;
  maxOutputTokens?: number;
  compactionThreshold?: number;
}

export type OpenAgentModelInput = SharedProviderModelId | AgentModelSelection;

export interface AgentSandboxContext {
  state: SandboxState;
  workingDirectory: string;
  currentBranch?: string;
  environmentDetails?: string;
}

const callOptionsSchema = z.object({
  // Optional since the agent-first rework (owner 2026-09-19): the model
  // turn must be able to start -- and finish -- before the workspace is
  // provisioned. buildSystemPrompt already treats every sandbox-derived
  // field as optional, and the workspace tools resolve + self-heal their
  // connection per call, so omitting this degrades the turn's workspace
  // tools rather than the turn itself.
  sandbox: z.custom<AgentSandboxContext>().optional(),
  model: z.custom<OpenAgentModelInput>().optional(),
  subagentModel: z.custom<OpenAgentModelInput>().optional(),
  teamRoleModels: z.record(z.string(), z.string()).optional(),
  teamModelRoutes: z
    .record(
      z.string(),
      z.object({
        protocols: z.array(z.string()).optional(),
        ownedBy: z.string().optional(),
      }),
    )
    .optional(),
  customInstructions: z.string().optional(),
  skills: z.custom<SkillMetadata[]>().optional(),
  // Permission mode for this call, threaded to every tool via
  // experimental_context.permissionMode -- see tools/bash.ts,
  // tools/read.ts, tools/write.ts, tools/fetch.ts.
  // "ask" (default): gate dangerous bash, .env reads/writes, and every
  //   web_fetch behind a manual approval click.
  // "autoAccept": skip the web_fetch gate only (it fires on every single
  //   outbound request) -- still gates dangerous bash and .env access.
  // "fullAccess": skip every approval gate entirely.
  permissionMode: z.enum(["ask", "autoAccept", "fullAccess"]).optional(),
  // Per-call active-tool allowlist (desktop harness): trims the schema set
  // sent to the model without touching the constructor toolset.
  toolset: z.array(z.string()).optional(),
  // Injected by apps/web (see app/workflows/chat.ts) so the
  // github_commit_and_push tool can reuse the exact same verified-commit
  // path as the manual "Commit & Push" button. Undefined in any host that
  // doesn't wire up GitHub (e.g. tests) -- the tool degrades to a clear
  // error in that case rather than throwing.
  github: z.custom<GithubToolContext>().optional(),
  // Injected by apps/web the same way `github` is -- see
  // AgentContext.vercel in ./types and app/workflows/chat.ts. Undefined
  // in any host that doesn't wire up Vercel (e.g. tests) -- the
  // vercel_cli tool degrades to a clear error in that case.
  vercel: z.custom<VercelToolContext>().optional(),
  // Injected by apps/web so the bash tool's sandbox connection can
  // persist/clear the durable active-command record used by the
  // sandbox-migration safety net. Undefined in any host that doesn't
  // wire it up (e.g. tests) -- getSandbox() just skips passing hooks.
  sandboxLifecycleHooks: z.custom<SandboxLifecycleHooksContext>().optional(),
  // Host-backed workspace lifecycle control (tools/sandbox.ts) -- lets the
  // agent provision/migrate/extend/delete this session's own sandbox
  // through the server's own code paths. Optional: non-web hosts and tests
  // simply don't offer the tool.
  sandboxControl: z.custom<SandboxControlContext>().optional(),
  generateImage: z.custom<GenerateImageToolContext>().optional(),
  // Extra tools merged on top of the built-in set for this call only
  // (e.g. tools/mcp.ts's createMcpToolSet() output). The caller owns
  // the full lifecycle -- resolving which servers to connect to,
  // connecting, and closing the connections once this call's stream
  // is fully consumed. This package deliberately stays vendor-agnostic
  // about *where* extra tools come from; it only knows how to merge
  // an already-built ToolSet in.
  extraTools: z.custom<ToolSet>().optional(),
  // Opt-in mode (user_preferences.guidedFrontendWorkflowEnabled, or a
  // single-turn trigger phrase -- see apps/web/app/workflows/chat.ts)
  // that injects the Guided Frontend Workflow section into the system
  // prompt. See system-prompt.ts's GUIDED_FRONTEND_WORKFLOW_PROMPT.
  guidedFrontendWorkflow: z.boolean().optional(),
  planMode: z.boolean().optional(),
  // Host-injected real-time budget enforcement for subagents
  // (apps/web, 2026-09-15 -- see SubagentBudgetGuard in ./types).
  // Undefined in hosts without billing (tests, local dev) -- the task
  // tool simply runs unguarded, exactly as before.
  billingGuard: z.custom<SubagentBudgetGuard>().optional(),
  // Per-call output-token cap (apps/web real-time billing, 2026-09-15:
  // "make Entry-window usage real time so users can't drain more than
  // their allowance"). apps/web computes what the user's remaining
  // window/balance can afford and passes it here; the model physically
  // cannot generate past it, so worst-case output spend fits the
  // budget. Undefined = no cap (ordinary turns).
  maxOutputTokens: z.number().int().positive().optional(),
  inboxHooks: z.custom<InboxToolContext>().optional(),
  secretCatalog: z.custom<SecretCatalogEntry[]>().optional(),
  secrets: z.custom<RuntimeSecret[]>().optional(),
  onSecretUsed: z.custom<(names: string[]) => void>().optional(),
  teamId: z.string().optional(),
  plugins: z.custom<ResolvedEntryPlugin[]>().optional(),
  mcpMetadata: z
    .object({
      connectedIntegrations: z.array(z.string()).optional(),
      composioConnectedToolkits: z.array(z.string()).optional(),
    })
    .optional(),
  subagentMessageHistory: z.record(z.string(), z.array(z.unknown())).optional(),
  promptCacheKey: z.string().optional(),
  // Only server-side invocation code supplies this callback. It is never
  // serialized as a workflow argument or exposed as a user tool.
  preparedContextGuard: z.custom<PreparedContextGuard>().optional(),
  // Server-owned per-invocation SDK stream error callback, never a model
  // tool argument or durable workflow input.
  onModelStreamError: z
    .custom<(error: unknown) => void>((value) => typeof value === "function")
    .optional(),
  lastKnownInputTokens: z.number().int().nonnegative().optional(),
  skipCompaction: z.boolean().optional(),
  unattended: z.boolean().optional(),
  // Set only by the workflow on the last globally budgeted managed step.
  managedFinalStep: z.boolean().optional(),
  // Server-only hook installed inside the executing workflow step (never a
  // serialized workflow option or model tool argument).
  onReviewSubmission: z
    .custom<(attestation: ReviewSubmissionAttestation) => void>()
    .optional(),
  unattendedPromptMode: z
    .enum([
      "pr_review",
      "github_mention",
      "review_followup",
      "automation_sandbox",
      "automation_sandbox_free",
    ])
    .optional(),
  sandboxFreeOnly: z.boolean().optional(),
  automationMemory: z.custom<AutomationMemoryContext>().optional(),
});

export type OpenAgentCallOptions = z.infer<typeof callOptionsSchema>;

// Free-tier model -- kept working regardless of Opencode Zen billing
// status (see apps/web/lib/model-availability.ts, which currently hides
// kimi-k3/grok-4.5 from the picker for the same reason). This value is
// only ever used as the ToolLoopAgent constructor's placeholder model;
// prepareCall below always resolves the real per-request model from
// call options and overrides it before any real request is made.
// Defined in ./default-model (not here) to break an import cycle -- see
// that file's docstring.
export { defaultModelLabel };
// Inert placeholder: a real sharedProvider() call here at module scope
// would throw immediately if GATEWAY_BASE_URL/GATEWAY_API_KEY aren't set
// yet, which breaks Next.js's build-time page-data collection for any
// route that transitively imports this module (env vars are only
// guaranteed to exist at request time, not build time). See
// createInertPlaceholderModel in ./models.
export const defaultModel = createInertPlaceholderModel(defaultModelLabel);

function normalizeAgentModelSelection(
  selection: OpenAgentModelInput | undefined,
  fallbackId: SharedProviderModelId,
): AgentModelSelection {
  if (!selection) {
    return { id: fallbackId };
  }

  return typeof selection === "string" ? { id: selection } : selection;
}

function extractLatestTodos(messages: unknown[]): unknown[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string; content?: unknown };
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          part &&
          typeof part === "object" &&
          (part as { type?: string }).type === "tool-call" &&
          (part as { toolName?: string }).toolName === "todo_write"
        ) {
          const toolPart = part as {
            input?: { todos?: unknown[] };
            args?: { todos?: unknown[] };
          };
          const toolInput = toolPart.input ?? toolPart.args;
          if (Array.isArray(toolInput?.todos)) {
            return toolInput.todos;
          }
        }
      }
    }
  }
  return [];
}

const tools = {
  todo_write: todoWriteTool,
  todo_read: todoReadTool,
  read: readFileTool(),
  write: writeFileTool(),
  edit: editFileTool(),
  sightline_map: sightlineMapTool(),
  sightline_list: sightlineListTool(),
  sightline_file: sightlineFileTool(),
  sightline_find: sightlineFindTool(),
  sightline_callers: sightlineCallersTool(),
  grep: grepTool(),
  glob: globTool(),
  bash: bashTool(),
  task: taskTool,
  team_board: teamBoardTool,
  ask_user_question: askUserQuestionTool,
  request_credentials: requestCredentialsTool,
  skill: skillTool,
  web_fetch: webFetchTool,
  web_search: webSearchTool,
  git_clone: gitCloneTool(),
  git_status: gitStatusTool(),
  github_cli: githubCliTool(),
  vercel_cli: vercelCliTool(),
  vercel_api: vercelApiTool(),
  sandbox: sandboxControlTool(),
  process_status: processStatusTool,
  kill_process: killProcessTool,
  inbox: inboxTool,
  visualize: visualizeTool,
  generate_image: generateImageTool,
  x_lookup: xLookupTool,
  browser: browserTool(),
  render_pdf: renderPdfTool(),
  pgx: createPgxTool(),
  stop_subagent: stopSubagentTool,
  calculate: calculateTool,
  create_document: createDocumentTool,
  archive_tool: archiveTool,
  data_transform: dataTransformTool,
  virtual_bash: virtualBashTool,
  create_artifact: createArtifactTool,
  diagram_render: diagramRenderTool,
  feed_read: feedReadTool,
  web_extract: webExtractTool,
  github_read: githubReadTool,
  http_request: httpRequestTool,
  automation_memory: automationMemoryTool,
  text_tools: textToolsTool,
  datetime_calc: datetimeCalcTool,
  finance_calc: financeCalcTool,
  schema_validate: schemaValidateTool,
  submit_pr_review: submitPrReviewTool,
} satisfies ToolSet;

export const openAgent = new ToolLoopAgent({
  model: defaultModel,
  instructions: addCacheControl({
    instructions: buildSystemPrompt({}),
    model: defaultModel,
  }),
  tools,
  // The AI SDK passes the full tool map here (not prepareStep's activeTools);
  // restrictions are applied when the tool set is constructed, so the declared
  // tool names are the authoritative allowlist.
  experimental_repairToolCall: async ({ toolCall, tools: declaredTools }) => {
    const availableToolNames = new Set(Object.keys(declaredTools));
    return repairMalformedToolCall({ toolCall, availableToolNames });
  },
  stopWhen: stepCountIs(1),
  callOptionsSchema,
  prepareStep: async ({
    messages,
    model,
    steps: _steps,
    experimental_context,
  }) => {
    // Read-before-edit gate state (tools/read-state.ts): re-derived
    // from the message history on EVERY model step so it survives
    // refresh, resume, and workflow suspend/resume with no separate
    // storage to drift (the persisted read/edit/write outputs carry
    // contentHash; history IS the state). The same Map instance is
    // reused across steps so live in-turn updates from the tools
    // persist alongside the replay.
    const context = (experimental_context ?? {}) as {
      readFileState?: unknown;
      backgroundTaskIds?: unknown;
      reportedBackgroundTaskIds?: unknown;
      sandbox?: Sandbox;
      contextWindow?: number;
      compactionThreshold?: number;
      systemAndToolsTokens?: number;
      lastKnownInputTokens?: number;
      skipCompaction?: boolean;
      teamId?: string;
      pluginRunner?: PluginRunner;
      pluginCompactionHints?: string[];
      onModelCallStart?: () => void;
    };
    context.onModelCallStart?.();
    let readFileState: ReadFileState | undefined =
      context.readFileState instanceof Map ? context.readFileState : undefined;
    if (!readFileState) {
      readFileState = createReadFileState();
    }
    const backgroundTaskIds: Set<string> =
      context.backgroundTaskIds instanceof Set
        ? (context.backgroundTaskIds as Set<string>)
        : new Set<string>();
    const reportedBackgroundTaskIds: Set<string> =
      context.reportedBackgroundTaskIds instanceof Set
        ? (context.reportedBackgroundTaskIds as Set<string>)
        : new Set<string>();

    const pairedMessages = normalizeToolMessagePairs(messages, {
      openAICompatible: isOpenAICompatibleToolHistory(model),
      allowTrailingApprovals: false,
    });
    rebuildReadFileState(pairedMessages, readFileState);
    rebuildTeamBoardFromMessages(
      pairedMessages,
      context.teamId ?? "default-team",
    );
    const currentTodos = extractLatestTodos(pairedMessages);

    // Check if any detached background commands started earlier in the turn
    // (e.g., pnpm install, pnpm build, cargo build) have finished since the
    // previous step. If so, automatically inject a concise completion reminder
    // with exit code + output tail so the model never has to poll blindly.
    let stepMessages = pairedMessages;
    const pendingTaskIds = extractPendingBackgroundTaskIds(
      pairedMessages,
      backgroundTaskIds,
      reportedBackgroundTaskIds,
    );
    if (pendingTaskIds.length > 0) {
      const liveSandbox =
        context.sandbox ??
        (await getSandbox(experimental_context, "background_tasks").catch(
          () => null,
        ));
      if (liveSandbox) {
        const completedTasks = await pollCompletedBackgroundTasks({
          sandbox: liveSandbox,
          taskIds: pendingTaskIds,
          reportedIds: reportedBackgroundTaskIds,
        });
        if (completedTasks.length > 0) {
          stepMessages = [
            ...pairedMessages,
            {
              role: "user" as const,
              content: formatBackgroundTaskReminders(completedTasks),
            },
          ];
        }
      }
    }

    return {
      messages: addCacheControl({
        messages: normalizeToolMessagePairs(
          context.skipCompaction
            ? stepMessages
            : maybeCompactMessages({
                messages: stepMessages,
                model,
                contextWindowOverride: context.contextWindow,
                compactionThresholdOverride: context.compactionThreshold,
                systemAndToolsTokensOverride: context.systemAndToolsTokens,
                lastKnownInputTokens: context.lastKnownInputTokens,
              }),
          {
            openAICompatible: isOpenAICompatibleToolHistory(model),
            allowTrailingApprovals: false,
          },
        ),
        model,
      }),
      experimental_context: {
        ...context,
        readFileState,
        backgroundTaskIds,
        reportedBackgroundTaskIds,
        currentTodos,
      },
    };
  },
  prepareCall: async ({ options, ...settings }) => {
    if (!options) {
      throw new Error("Entry Agent requires call options with sandbox.");
    }

    const mainSelection = normalizeAgentModelSelection(
      options.model,
      defaultModelLabel,
    );
    const subagentSelection = options.subagentModel
      ? normalizeAgentModelSelection(options.subagentModel, defaultModelLabel)
      : undefined;

    const mainProtocol = resolveGatewayProtocol(
      mainSelection.id,
      mainSelection.gatewayProtocols,
    );
    const callModel = sharedProvider(mainSelection.id, {
      providerOptionsOverrides: mainSelection.providerOptionsOverrides,
      promptCacheKey: options.promptCacheKey,
      protocol: mainProtocol,
      ownedBy: mainSelection.gatewayOwnedBy,
      // Desktop (Phase 6): per-call transport/auth config — keeps the
      // session token out of the process environment entirely. Web hosts
      // omit it and keep the env-var path.
      ...(mainSelection.gatewayConfig
        ? { config: mainSelection.gatewayConfig }
        : {}),
    });
    const subagentModel = subagentSelection
      ? sharedProvider(subagentSelection.id, {
          providerOptionsOverrides: subagentSelection.providerOptionsOverrides,
          protocol: resolveGatewayProtocol(
            subagentSelection.id,
            subagentSelection.gatewayProtocols,
          ),
          ownedBy: subagentSelection.gatewayOwnedBy,
          ...(subagentSelection.gatewayConfig
            ? { config: subagentSelection.gatewayConfig }
            : {}),
        })
      : undefined;
    const sandbox = options.sandbox;
    const skills = options.skills ?? [];
    const secrets = options.secrets;
    const secretCatalog =
      options.secretCatalog ??
      secrets?.map((entry) => ({
        name: entry.name,
        description: entry.description,
        allowedHosts: entry.allowedHosts,
      }));
    const secretRedactor = createSecretRedactor(secrets);

    const disclosedExtraTools = options.extraTools
      ? applyToolDisclosure(options.extraTools)
      : undefined;

    let mcpSummary:
      | {
          bridged: boolean;
          servers: Array<{ name: string; toolCount: number }>;
          directToolNames: string[];
          connectedIntegrations?: string[];
          composioConnectedToolkits?: string[];
        }
      | undefined;

    if (options.extraTools && disclosedExtraTools) {
      const countsByServer = new Map<string, number>();
      const extraKeys = Object.keys(options.extraTools).sort();
      for (const toolKey of extraKeys) {
        if (toolKey.startsWith("mcp__")) {
          const rest = toolKey.slice("mcp__".length);
          const sepIndex = rest.indexOf("__");
          const serverName = sepIndex > 0 ? rest.slice(0, sepIndex) : rest;
          countsByServer.set(
            serverName,
            (countsByServer.get(serverName) ?? 0) + 1,
          );
        }
      }
      if (extraKeys.length > 0) {
        const connectedList =
          options.mcpMetadata?.connectedIntegrations ??
          options.mcpMetadata?.composioConnectedToolkits;
        mcpSummary = {
          bridged: disclosedExtraTools.bridged,
          servers: [...countsByServer.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, toolCount]) => ({ name, toolCount })),
          directToolNames: disclosedExtraTools.bridged ? [] : extraKeys,
          ...(connectedList
            ? {
                connectedIntegrations: connectedList,
                composioConnectedToolkits: connectedList,
              }
            : {}),
        };
      }
    }

    const teamId = options.teamId ?? "default-team";
    const pluginRunner = createPluginRunner(options.plugins ?? []);

    const baseMergedTools = disclosedExtraTools
      ? {
          ...(settings.tools ?? tools),
          ...disclosedExtraTools.tools,
        }
      : (settings.tools ?? tools);

    const contextHooks = pluginRunner.runContextHooks({
      modelId: mainSelection.id,
      agentId: "main",
      sessionId: teamId,
      toolNames: Object.keys(baseMergedTools),
    });

    const pluginCustomInstructions = [
      options.customInstructions,
      contextHooks.systemAdditions.length > 0
        ? `## Active Entry Plugins\n\n${contextHooks.systemAdditions.join("\n\n")}`
        : undefined,
      contextHooks.compactionHints.length > 0
        ? `## Context Compaction Hints\n${contextHooks.compactionHints.map((h) => `- ${h}`).join("\n")}`
        : undefined,
    ]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join("\n\n");

    const promptParts = buildSystemPromptParts({
      cwd: sandbox?.workingDirectory,
      currentBranch: sandbox?.currentBranch,
      github: options.github,
      sandboxFreeOnly: options.sandboxFreeOnly,
      customInstructions: pluginCustomInstructions || undefined,
      environmentDetails: sandbox?.environmentDetails,
      skills,
      secretCatalog,
      mcpSummary,
      modelId: mainSelection.id,
      guidedFrontendWorkflow: options.guidedFrontendWorkflow,
      planMode: options.planMode,
      unattendedPromptMode: options.unattendedPromptMode,
    });

    if (!options.managedFinalStep) {
      if (typeof options.generateImage?.generate !== "function")
        promptParts.dynamicContext +=
          "\nNative image generation is temporarily unavailable for this run. If relevant, tell the user it is temporarily unavailable without mentioning internal configuration or credentials. Do not claim an image was generated or attempt another image provider.";
      if (options.vercel?.connected !== true)
        promptParts.dynamicContext +=
          "\nNative Vercel tools are unavailable without a usable account connection. When relevant, direct the user to Settings → Accounts to connect or reconnect; do not claim a successful Vercel action.";
    }

    if (options.managedFinalStep && options.unattendedPromptMode) {
      promptParts.dynamicContext +=
        options.unattendedPromptMode === "pr_review"
          ? "\n\n## Final execution budget step\nThis is the last allowed execution step. Only submit_pr_review is available. Submit the result from verified evidence now; if coverage is incomplete, report that explicitly. Never manufacture checks or approval. The strict fenced JSON fallback is allowed if tool submission is unavailable."
          : "\n\n## Final execution budget step\nThis is the last allowed execution step. All tools are unavailable. Return the required terminal result from already verified evidence; if review coverage or automation completion is incomplete, report that explicitly. Never manufacture checks or approval. Follow the mode's output contract.";
    }

    const scopedSubmit =
      options.unattendedPromptMode === "pr_review" && options.onReviewSubmission
        ? createSubmitPrReviewTool(options.onReviewSubmission)
        : undefined;
    const resolvedTools = (() => {
      // Same typed SDK tool-map boundary as our other dynamic allowlists.
      // No plugin wrapping or mutation can reintroduce a terminal-step tool.
      if (options.managedFinalStep) {
        return (
          scopedSubmit ? { submit_pr_review: scopedSubmit } : {}
        ) as typeof baseMergedTools;
      }
      let current: Record<string, unknown> = { ...baseMergedTools };
      // These native tools require app-owned capability contexts. Gate the
      // declared schema before toolset/plugin policy intersections so an
      // explicit toolset cannot resurrect a disconnected integration.
      if (typeof options.generateImage?.generate !== "function")
        delete current.generate_image;
      else
        current.generate_image = configuredGenerateImageTool(
          options.generateImage.qualities,
        );
      if (
        options.vercel?.connected !== true ||
        typeof options.vercel?.run !== "function"
      )
        delete current.vercel_cli;
      if (
        options.vercel?.connected !== true ||
        typeof options.vercel?.request !== "function"
      )
        delete current.vercel_api;
      if (isReviewPromptMode(options.unattendedPromptMode)) {
        current = filterReviewTools(
          current,
          Boolean(options.sandboxFreeOnly),
          Boolean(scopedSubmit),
        );
      }
      if (!scopedSubmit) delete current.submit_pr_review;
      if (options.planMode) {
        current = filterToolsForPlanMode(current);
      }
      if (options.unattended) {
        delete current.ask_user_question;
        delete current.request_credentials;
      }
      if (!options.automationMemory) {
        delete current.automation_memory;
      }
      if (options.sandboxFreeOnly) {
        current = filterSandboxFreeTools(current);
      }
      if (options.toolset) {
        const picked: Record<string, unknown> = {};
        for (const name of options.toolset) {
          if (name in current) {
            picked[name] = current[name];
          }
        }
        current = picked;
      }
      if (contextHooks.allowedToolNames) {
        const allowedPicked: Record<string, unknown> = {};
        for (const [name, def] of Object.entries(current)) {
          if (contextHooks.allowedToolNames.has(name)) {
            allowedPicked[name] = def;
          }
        }
        current = allowedPicked;
      }
      if (contextHooks.blockedToolReasons.size > 0) {
        for (const blockedName of contextHooks.blockedToolReasons.keys()) {
          delete current[blockedName];
        }
      }
      const resolved = applyPluginHooksToTools(
        current as typeof baseMergedTools,
        pluginRunner,
        {
          agentId: "main",
          sessionId: teamId,
        },
      );
      // The terminal receipt is a server-owned protocol. Never let an
      // extra tool or plugin wrapper replace its implementation.
      if (scopedSubmit && "submit_pr_review" in resolved)
        resolved.submit_pr_review = scopedSubmit;
      return resolved;
    })();

    const systemAndToolsTokens =
      Math.ceil(
        (promptParts.staticCore.length + promptParts.dynamicContext.length) / 4,
      ) + estimateToolSetTokens(resolvedTools as ToolSet);

    const preparedTools = addCacheControl({
      tools: resolvedTools,
      model: callModel,
    });
    const preparedInstructions = addCacheControl({
      instructions: [promptParts.staticCore, promptParts.dynamicContext],
      model: callModel,
    });
    let continuationMessages;
    if (options.preparedContextGuard) {
      const fingerprint = await buildPreparedContextFingerprint({
        gatewayBaseUrl:
          mainSelection.gatewayConfig?.baseURL ?? process.env.GATEWAY_BASE_URL,
        // Per-call alternative gateways have no independently verified
        // continuation identity; never reuse their opaque projection.
        routeIdentity: mainSelection.gatewayConfig
          ? undefined
          : process.env.GATEWAY_CONTEXT_ROUTE_REVISION,
        deploymentRevision:
          process.env.VERCEL_GIT_COMMIT_SHA ??
          process.env.ENTRY_CONTEXT_BUILD_REVISION,
        modelId: typeof callModel === "object" ? callModel.modelId : undefined,
        provider:
          typeof callModel === "object" ? callModel.provider : undefined,
        modelSpecificationVersion:
          typeof callModel === "object"
            ? callModel.specificationVersion
            : undefined,
        providerOptions: {
          middleware: getProviderOptionsForModel(
            mainSelection.id,
            mainSelection.providerOptionsOverrides,
            options.promptCacheKey,
            mainProtocol,
            mainSelection.gatewayOwnedBy,
          ),
          call: settings.providerOptions ?? null,
        },
        samplingOptions: {
          temperature: settings.temperature,
          topP: settings.topP,
          topK: settings.topK,
          presencePenalty: settings.presencePenalty,
          frequencyPenalty: settings.frequencyPenalty,
          stopSequences: settings.stopSequences,
          seed: settings.seed,
          activeTools: settings.activeTools,
        },
        policyOptions: {
          permissionMode: options.permissionMode ?? "ask",
          planMode: Boolean(options.planMode),
          unattended: Boolean(options.unattended),
          sandboxFreeOnly: Boolean(options.sandboxFreeOnly),
        },
        system: preparedInstructions,
        tools: preparedTools,
        maxOutputTokens:
          options.maxOutputTokens ?? mainSelection.maxOutputTokens,
      });
      const candidate = options.preparedContextGuard.candidateMessages;
      const pairedCandidate =
        candidate &&
        normalizeToolMessagePairs(candidate, {
          openAICompatible: isOpenAICompatibleToolHistory(callModel),
        });
      // A malformed opaque projection is not exact continuation.
      continuationMessages = selectPreparedContinuation(
        {
          ...options.preparedContextGuard,
          candidateMessages:
            pairedCandidate === candidate ? candidate : undefined,
        },
        fingerprint,
      );
    }

    return {
      ...settings,
      model: callModel,
      maxOutputTokens: options.maxOutputTokens ?? mainSelection.maxOutputTokens,
      tools: preparedTools,
      instructions: preparedInstructions,
      ...(options.onModelStreamError
        ? {
            onError: ({ error }: { error: unknown }) =>
              options.onModelStreamError?.(error),
          }
        : {}),
      ...(continuationMessages
        ? { messages: continuationMessages }
        : settings.messages
          ? {
              messages: normalizeToolMessagePairs(settings.messages, {
                openAICompatible: isOpenAICompatibleToolHistory(callModel),
              }),
            }
          : {}),
      experimental_context: {
        // Key omitted entirely when there is no workspace yet: an
        // explicitly-undefined sandbox would make `"sandbox" in context`
        // lie about readiness, and the lazy resolver in tools/utils.ts
        // already treats "absent" as the pending case.
        ...(sandbox ? { sandbox } : {}),
        skills,
        model: callModel,
        subagentModel,
        ...(options.teamRoleModels &&
        Object.keys(options.teamRoleModels).length > 0
          ? {
              teamRoleModels: options.teamRoleModels,
              teamModelRoutes: options.teamModelRoutes,
            }
          : {}),
        ...((mainSelection.gatewayConfig ?? subagentSelection?.gatewayConfig)
          ? {
              gatewayConfig:
                mainSelection.gatewayConfig ?? subagentSelection?.gatewayConfig,
            }
          : {}),
        contextWindow: mainSelection.contextWindow,
        compactionThreshold: mainSelection.compactionThreshold,
        systemAndToolsTokens,
        ...(options.lastKnownInputTokens !== undefined
          ? { lastKnownInputTokens: options.lastKnownInputTokens }
          : {}),
        ...(options.skipCompaction ? { skipCompaction: true } : {}),
        permissionMode: options.permissionMode ?? "ask",
        planMode: Boolean(options.planMode),
        unattended: Boolean(options.unattended),
        ...(options.automationMemory
          ? { automationMemory: options.automationMemory }
          : {}),
        github: options.github,
        vercel: options.vercel,
        sandboxLifecycleHooks: options.sandboxLifecycleHooks,
        sandboxControl: options.sandboxControl,
        generateImage: options.generateImage,
        inboxHooks: options.inboxHooks,
        billingGuard: options.billingGuard,
        secretCatalog,
        secrets,
        secretRedactor,
        onSecretUsed: options.onSecretUsed,
        teamId,
        agentRole: "main",
        plugins: options.plugins,
        pluginRunner,
        pluginCompactionHints: contextHooks.compactionHints,
        ...(options.subagentMessageHistory
          ? { subagentMessageHistory: options.subagentMessageHistory }
          : {}),
      },
    };
  },
});

export type OpenAgent = typeof openAgent;
