import { beforeEach, describe, expect, mock, test } from "bun:test";
import { inspect } from "node:util";
import type { LanguageModelUsage, UIMessageChunk } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { z } from "zod";
import type { AvailableModel, AvailableModelCost } from "@/lib/models";
import type { WebAgentUIMessage } from "@/app/types";
import {
  createSyntheticTerminalTextReceipt,
  syntheticTerminalTextPart,
  syntheticTerminalProviderMetadata,
  resolveSyntheticTerminalTextIndex,
} from "@/lib/chat/synthetic-terminal-text";
import {
  applySpendToBudgets,
  buildSubagentBillingReference,
  buildSubagentBudgetGuard,
} from "@/lib/chat/realtime-spend-cap";

mock.module("server-only", () => ({}));
const startupPreflightAdmission = mock(async () => false);
mock.module("./startup-preflight-gate", () => ({
  verifyStagedStartupPreflightGateStep: startupPreflightAdmission,
}));
const startupModelPreflight = mock(async () => testPreferences);

// Import the real module after mocking server-only so the mock below can
// spread its other exports through untouched -- chat.ts (and other modules
// it loads) import additional named exports (e.g. APICallError,
// defaultSettingsMiddleware, wrapLanguageModel) from "ai" beyond the
// few this test intentionally stubs, and mock.module replaces the
// whole module namespace for every consumer, not just this file's own
// import.
const realAiModule = await import("ai");
const { sharedProvider } = await import("../../../../packages/agent/models");
const realWorkflowModule = await import("workflow");
const realWorkflowApiModule = await import("workflow/api");
const realChatPostFinish = await import("./chat-post-finish");
const realDbWorkflowRuns = await import("@/lib/db/workflow-runs");
const realAppConfig = await import("@/app/config");
const realWebAgent = (await import("../../../../packages/agent/open-agent"))
  .openAgent;
const realDbSessions = await import("@/lib/db/sessions");
const realDbUserPreferences = await import("@/lib/db/user-preferences");
const realDbUsers = await import("@/lib/db/users");
const realChatSandboxRuntime = await import("./chat-sandbox-runtime");
const realSandbox = await import("@entry-agents/sandbox");
const workspaceDemandTouch = mock(async () => true);
const syntheticConnect = mock(
  async (
    state: unknown,
    options?: { createIfMissing?: boolean; resume?: boolean },
  ) => {
    if (options?.createIfMissing !== false || options?.resume !== false)
      throw new Error("Unexpected active connect");
    return { getState: () => state };
  },
);
mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox: syntheticConnect,
}));
const realDbMcpServers = await import("@/lib/db/mcp-servers");
const realDbSecrets = await import("@/lib/db/secrets");
const realGithubClient = await import("@/lib/github/client");
const realResolveMcpServerConfig =
  await import("@/lib/mcp/resolve-server-config");

// ── Spy state ──────────────────────────────────────────────────────

const writtenChunks: UIMessageChunk[] = [];
let failGitMarker: { type: "data-commit" | "data-pr"; status: string } | null =
  null;
let stallGitMarker: {
  type: "data-commit" | "data-pr";
  status: string;
  pending: Promise<void>;
  observed: number;
} | null = null;
let runStatus: string = "running";
const sleepCalls: unknown[] = [];
let onDurableSleep: (() => void) | undefined;

type TestResolvedChatSandboxRuntime = {
  cancelledReason?: "managed_pr_closed";
  sandboxState?: {
    type: "vercel";
    sandboxName: string;
    sandboxId?: string;
    expiresAt: number;
  };
  workingDirectory?: string;
  currentBranch?: string;
  environmentDetails?: string;
  skills: never[];
  didSetupWorkspace: boolean;
  sessionTitle: string;
  repoOwner?: string;
  repoName?: string;
};

function createResolvedChatSandboxRuntime(
  overrides: Partial<TestResolvedChatSandboxRuntime> = {},
): TestResolvedChatSandboxRuntime {
  return {
    sandboxState: {
      type: "vercel",
      sandboxName: "session_session-1",
      sandboxId: "synthetic-active-1",
      expiresAt: Date.now() + 3_600_000,
    },
    workingDirectory: "/vercel/sandbox",
    currentBranch: "main",
    environmentDetails: "test sandbox",
    skills: [],
    didSetupWorkspace: false,
    sessionTitle: "Session title",
    repoOwner: "acme",
    repoName: "repo",
    ...overrides,
  };
}

function acquireFixtureWorkspace() {
  simulateWorkspaceToolDemand = "active";
  testSessionRecord.sandboxState = {
    type: "boxd",
    machineName: "synthetic-active",
    machineId: "synthetic-active-1",
  };
  testSessionRecord.lifecycleState = "active";
  testSessionRecord.lifecycleVersion = 1;
}

const spies = {
  continueAgentWorkflowSegmentStep: mock(() =>
    Promise.resolve({
      continued: false as boolean,
      nextRunId: undefined as string | undefined,
      checkpointUnconfirmed: undefined as true | undefined,
      ownershipLost: undefined as true | undefined,
      handoffUnconfirmed: undefined as true | undefined,
    }),
  ),
  loadContinuationMessagesStep: mock(() => Promise.resolve([])),
  persistUserMessage: mock(() => Promise.resolve()),
  persistAssistantMessageWithToolResults: mock(() => Promise.resolve()),
  persistAssistantMessage: mock((_chatId?: unknown, _message?: unknown) =>
    Promise.resolve(),
  ),
  persistAssistantMessageInternal: mock(
    (_chatId?: unknown, _message?: unknown) => Promise.resolve(),
  ),
  persistUnconfirmedAssistantFailureStep: mock(
    (
      _chatId: unknown,
      fallback: unknown,
      _runId: unknown,
      _errorText: unknown,
    ) => Promise.resolve({ kind: "settled", message: fallback }),
  ),
  persistFinalAssistantMessage: mock(
    (
      _chatId?: unknown,
      _message?: unknown,
      _workflowRunId?: unknown,
      _status?: unknown,
    ) => Promise.resolve(true),
  ),
  reconcileSessionStatusStep: mock(
    (
      _sessionId?: unknown,
      _reason?: unknown,
      _telemetry?: unknown,
      _failureReason?: unknown,
    ) => Promise.resolve({ reconciled: true, telemetryPersisted: true }),
  ),
  persistSandboxState: mock((_sessionId?: unknown, sandboxState?: unknown) =>
    Promise.resolve(sandboxState),
  ),
  resolveChatSandboxRuntime: mock((_params: { assistantId?: string }) => {
    return Promise.resolve(createResolvedChatSandboxRuntime());
  }),
  claimActiveStream: mock(
    async (
      _chatId?: unknown,
      _workflowRunId?: unknown,
      writable?: WritableStream<UIMessageChunk>,
      messageId?: string,
    ) => {
      if (writable && messageId) {
        const writer = writable.getWriter();
        try {
          await writer.write({ type: "start", messageId });
        } finally {
          writer.releaseLock();
        }
      }
      return "claimed";
    },
  ),
  closeStream: mock((writable: WritableStream<UIMessageChunk>) =>
    writable.close(),
  ),
  clearActiveStream: mock((_chatId?: unknown, _workflowRunId?: unknown) =>
    Promise.resolve(),
  ),
  releaseUserBillingTurnStep: mock(
    (_userId?: unknown, _workflowRunId?: unknown) => Promise.resolve(),
  ),
  sendFinish: mock(async (writable: WritableStream<UIMessageChunk>) => {
    const writer = writable.getWriter();
    try {
      await writer.write({ type: "finish", finishReason: "stop" });
    } finally {
      writer.releaseLock();
    }
  }),
  recordWorkflowUsage: mock(() => Promise.resolve()),
  notifyChatFailedStep: mock((_params: unknown) => Promise.resolve()),
  finalizeAutomationOrPrReviewRunStep: mock((_params: unknown) =>
    Promise.resolve(),
  ),
  backupSessionWorkspaceStep: mock(
    (_sessionId?: unknown, _sandboxState?: unknown) => Promise.resolve(true),
  ),
  refreshDiffCache: mock((_sessionId?: unknown, _sandboxState?: unknown) =>
    Promise.resolve(),
  ),
  refreshLifecycleActivity: mock(() => Promise.resolve()),
  kickSandboxLifecycleStep: mock(() => Promise.resolve()),
  hasAutoCommitChangesStep: mock(() => Promise.resolve(true)),
  runAutoCommitStep: mock(() =>
    Promise.resolve({ committed: false, pushed: false }),
  ),
  runAutoCreatePrStep: mock(() =>
    Promise.resolve({
      created: true,
      syncedExisting: false,
      skipped: false,
      prNumber: 42,
      prUrl: "https://github.com/acme/repo/pull/42",
    }),
  ),
  // Defaults to "no prior failures" -- most tests don't care about the
  // repeat-failure note, only the dedicated test below overrides this.
  countRecentFailuresWithCategory: mock(() => Promise.resolve(0)),
  cancelWorkflowRunStep: mock((_workflowRunId?: unknown) => Promise.resolve()),
  finalizeAbortedChatStep: mock((_chatId?: unknown, _workflowRunId?: unknown) =>
    Promise.resolve(),
  ),
  settleManagedReviewClosureStep: mock(
    async (
      _scope: unknown,
      _result: unknown,
    ): Promise<"settled" | "ownership_conflict" | "not_closed"> => "settled",
  ),
  getUnreadInboxCountStep: mock((_chatId?: unknown) =>
    Promise.resolve({ unreadCount: 0 }),
  ),
  consumeUnreadInboxMessagesStep: mock((_chatId?: unknown) =>
    Promise.resolve({
      messages: [] as Array<{ id: string; content: string; createdAt: string }>,
    }),
  ),
  runPostTurnPluginsStep: mock(() => Promise.resolve()),
  dequeueNextQueuedUserMessageStep: mock(
    (): Promise<{
      message: {
        id: string;
        role: "user";
        parts: Array<{ type: "text"; text: string }>;
      };
      modelId?: string | null;
      reasoningEffort?: string | null;
    } | null> => Promise.resolve(null),
  ),
  startNextQueuedWorkflowStep: mock(
    (): Promise<{ started: boolean; runId?: string }> =>
      Promise.resolve({ started: false }),
  ),
};

let testSessionRecord: {
  sandboxState?: import("@entry-agents/sandbox").SandboxState | null;
  branch?: string;
  projectId?: string;
  lifecycleState?: string;
  lifecycleVersion?: number;
  kind?: "interactive" | "automation" | "pr_review";
  id: string;
  userId: string;
  autoCommitPushOverride: boolean | null;
  autoCreatePrOverride: boolean | null;
  repoOwner: string | null;
  repoName: string | null;
  permissionModeOverride?: "ask" | "autoAccept" | "fullAccess" | null;
};
let testAliasSessions: (typeof testSessionRecord)[] = [];
let sessionReadProbe: Array<{ lean: boolean; elapsedMs: number }> | null = null;
let testChatRecord: {
  id: string;
  sessionId: string;
  modelId: string | null;
  status?: string;
  activeStreamId?: string | null;
};
let chatReadProbe: Array<{ control: boolean; elapsedMs: number }> | null = null;
const monitorReleaseSpy = mock(async (_user?: string, _run?: string) => {});
let testPreferences: {
  defaultModelId: string;
  defaultSubagentModelId: string | null;
  defaultSandboxType: "vercel";
  defaultDiffMode: "unified";
  autoCommitPush: boolean;
  autoCreatePr: boolean;
  alertsEnabled: boolean;
  alertSoundEnabled: boolean;
  publicUsageEnabled: boolean;
  globalSkillRefs: never[];
  enabledModelIds: string[];
};

// Track what the agent stream yields
let agentStreamParts: Array<Record<string, unknown>> = [];
let agentStreamSetupError: Error | undefined;
let simulateGatewayExhaustion = false;
let gatewayFixturePrompt = "Synthetic gateway retry proof";
let gatewayFixtureRequests = 0;
let agentRawStreamError: Error | undefined;
let agentStreamAttempts = 0;
let agentMetadataStalls = false;
let agentMetadataRejection: Error | undefined;
let sdkStreamFixture: (() => unknown) | undefined;
let agentReceiptCollectionOverride: { value: unknown } | undefined;
let onAgentAttempt: ((attempt: number) => void) | undefined;
let agentSkipFinishCallback = false;
let agentPostFinishFault = false;
let agentPostFinishFaults = 0;
let testStoredAssistantRow:
  | { id: string; role: string; parts: unknown; metadata?: unknown }
  | undefined;
let simulateWorkspaceToolDemand: boolean | "reconnect" | "active" = false;
let simulateImageStagePath: string | undefined;
const stagedImageRefs = mock(async (_args: unknown) => ({ staged: true }));

let simulateVercelCliDemand = false;
let testVercelToken: string | null = null;
const vercelToolResults: unknown[] = [];
const vercelCallOrder: string[] = [];
let demandKickCalls = 0;
let agentAssistantParts: Array<Record<string, unknown>> | undefined;
let agentSkipReviewAttestation = false;
let agentFinishReason = "stop";
let agentRawFinishReason: string | undefined = "provider_stop";
let agentTotalUsage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
let agentResponseMessages: unknown[] = [];
let agentResponse: Record<string, unknown> = {
  messages: agentResponseMessages,
};
let streamOnFinishCallback:
  | ((args: { responseMessage: unknown }) => void)
  | undefined;
let agentWarnings: unknown[] | undefined;
let agentRequestBody: unknown;
let agentResponseHeaders: Record<string, string> | undefined;
let agentResponseBody: unknown;
let agentProviderMetadata: Record<string, unknown> | undefined;
let agentInputMessages: unknown;
const agentStreamOptions: Record<string, unknown>[] = [];

function buildAgentSteps() {
  return [
    {
      stepNumber: 0,
      model: {
        provider: "openai",
        modelId:
          typeof agentResponse.modelId === "string"
            ? agentResponse.modelId
            : "test-model",
      },
      finishReason: agentFinishReason,
      rawFinishReason: agentRawFinishReason,
      usage: agentTotalUsage,
      warnings: agentWarnings,
      content: [{ type: "text" }],
      toolCalls: [],
      toolResults: [],
      request: { body: agentRequestBody },
      response: {
        id:
          typeof agentResponse.id === "string"
            ? agentResponse.id
            : "response-1",
        modelId:
          typeof agentResponse.modelId === "string"
            ? agentResponse.modelId
            : "test-model",
        timestamp: new Date("2026-01-01T00:00:00.000Z"),
        headers: agentResponseHeaders,
        body: agentResponseBody,
        messages: agentResponseMessages,
      },
      providerMetadata: agentProviderMetadata,
    },
  ];
}

// ── Module mocks ───────────────────────────────────────────────────

mock.module("workflow", () => ({
  ...realWorkflowModule,
  getWorkflowMetadata: () => ({ workflowRunId: "wrun_test-123" }),
  sleep: async (duration: unknown) => {
    sleepCalls.push(duration);
    onDurableSleep?.();
  },
  getWritable: () => {
    const writable = new WritableStream<UIMessageChunk>({
      write(chunk) {
        if (
          stallGitMarker &&
          chunk.type === stallGitMarker.type &&
          (chunk as { data?: { status?: string } }).data?.status ===
            stallGitMarker.status
        ) {
          stallGitMarker.observed++;
          return stallGitMarker.pending;
        }
        if (
          failGitMarker &&
          chunk.type === failGitMarker.type &&
          (chunk as { data?: { status?: string } }).data?.status ===
            failGitMarker.status
        ) {
          throw new Error("Synthetic post-finish writable stream failure");
        }
        writtenChunks.push(chunk);
      },
    });
    return writable;
  },
}));

mock.module("workflow/api", () => ({
  ...realWorkflowApiModule,
  getRun: () => ({
    get status() {
      return Promise.resolve(runStatus);
    },
  }),
}));

mock.module("./chat-post-finish", () => ({
  ...spies,
  normalizeStoredChatMessage: realChatPostFinish.normalizeStoredChatMessage,
}));

mock.module("@/lib/db/workflow-runs", () => ({
  ...realDbWorkflowRuns,
  ...realChatPostFinish,
  countRecentFailuresWithCategory: spies.countRecentFailuresWithCategory,
}));

mock.module("@/app/config", () => ({
  ...realAppConfig,
  webAgent: {
    tools: {},
    stream: async ({
      messages,
      options,
    }: {
      messages: unknown;
      options: Record<string, unknown> & {
        sandboxLifecycleHooks?: { beforeCommand(): Promise<unknown> };
        sandboxControl?: { reconnect(): Promise<unknown> };
        vercel?: { run(input: { args: string }): Promise<unknown> };
      };
    }) => {
      agentStreamOptions.push(options);
      agentStreamAttempts++;
      onAgentAttempt?.(agentStreamAttempts);
      if (simulateGatewayExhaustion) {
        return realWebAgent.stream({
          prompt: gatewayFixturePrompt,
          options: {
            model: {
              id: "gpt-4",
              gatewayProtocols: ["openai-responses"],
              gatewayConfig: {
                baseURL: "https://retry.fixture.invalid/v1",
                apiKey: "fixture-only",
              },
            },
            toolset: [],
            ...(typeof options.onModelStreamError === "function"
              ? {
                  onModelStreamError: options.onModelStreamError as (
                    error: unknown,
                  ) => void,
                }
              : {}),
          },
        });
      }
      if (
        !agentSkipReviewAttestation &&
        typeof options.onReviewSubmission === "function"
      ) {
        for (const part of agentAssistantParts ?? []) {
          if (
            part.type === "tool-submit_pr_review" &&
            part.state === "output-available"
          ) {
            options.onReviewSubmission({
              toolCallId: part.toolCallId,
              payload: part.input,
            });
          }
        }
      }
      if (simulateVercelCliDemand) {
        if (!options.vercel) throw new Error("Missing Vercel context");
        try {
          vercelToolResults.push(await options.vercel.run({ args: "whoami" }));
        } catch {
          vercelToolResults.push({ workspaceRejected: true });
        }
      }
      if (simulateImageStagePath) {
        const tool = (options.extraTools as import("ai").ToolSet | undefined)
          ?.workspace_image_stage;
        if (!tool?.execute)
          throw new Error("Missing explicit attachment stage tool");
        await tool.execute({ path: simulateImageStagePath } as never, {
          toolCallId: "stage",
          messages: [],
        });
      }
      if (simulateWorkspaceToolDemand) {
        const gate =
          simulateWorkspaceToolDemand === "reconnect"
            ? options?.sandboxControl?.reconnect
            : options?.sandboxLifecycleHooks?.beforeCommand;
        if (!gate) throw new Error("Missing workspace demand gate");
        const results = await Promise.allSettled([gate(), gate(), gate()]);
        if (simulateWorkspaceToolDemand === "active") {
          if (results.some((r) => r.status !== "fulfilled"))
            throw new Error(
              "Expected actual workspace demand success: " + inspect(results),
            );
        } else if (results.some((r) => r.status !== "rejected"))
          throw new Error("Expected workspace refusal before execution");
      }
      if (agentStreamSetupError) throw agentStreamSetupError;
      agentInputMessages = structuredClone(messages);
      if (sdkStreamFixture) return sdkStreamFixture();
      const agentSteps = buildAgentSteps();
      return {
        toUIMessageStream: (opts: {
          sendStart?: boolean;
          sendFinish?: boolean;
          originalMessages?: Array<Record<string, unknown>>;
          messageMetadata?: (args: {
            part: Record<string, unknown>;
          }) => unknown;
          onFinish?: (args: { responseMessage: unknown }) => void;
          onError?: (error: unknown) => string;
        }) => {
          const priorAssistantMessage = opts.originalMessages?.at(-1);
          const assistantMessage = (
            priorAssistantMessage?.role === "assistant"
              ? structuredClone(priorAssistantMessage)
              : {
                  id: "assistant-1",
                  role: "assistant",
                  parts: agentAssistantParts ?? [
                    { type: "text", text: "Hello!" },
                  ],
                  metadata: {},
                }
          ) as {
            id: string;
            role: "assistant";
            parts: Array<Record<string, unknown>>;
            metadata?: unknown;
          };

          streamOnFinishCallback = opts.onFinish;
          // Return an async iterable that yields parts and calls onFinish
          return {
            async *[Symbol.asyncIterator]() {
              if (agentRawStreamError) {
                // Mirror the actual SDK: metadata sees the raw top-level
                // error, then onError converts it into a safe UI chunk.
                opts.messageMetadata?.({
                  part: { type: "error", error: agentRawStreamError },
                });
                yield {
                  type: "error",
                  errorText:
                    opts.onError?.(agentRawStreamError) ??
                    "Model request failed",
                };
                throw Object.assign(new Error("No output generated"), {
                  name: "AI_NoOutputGeneratedError",
                });
              }
              for (const part of agentStreamParts) {
                yield part;

                const metadata = opts.messageMetadata?.({ part });
                if (metadata) {
                  assistantMessage.metadata = Object.assign(
                    {},
                    assistantMessage.metadata as
                      | Record<string, unknown>
                      | undefined,
                    metadata as Record<string, unknown>,
                  );
                  yield {
                    type: "message-metadata",
                    messageMetadata: metadata,
                  };
                }
              }
              if (streamOnFinishCallback && !agentSkipFinishCallback) {
                streamOnFinishCallback({
                  responseMessage: assistantMessage,
                });
              }
              if (agentPostFinishFault) {
                agentPostFinishFaults++;
                throw new Error("Synthetic post-finish stream failure");
              }
            },
          };
        },
        totalUsage: Promise.resolve(agentTotalUsage),
        finishReason: Promise.resolve(agentFinishReason),
        rawFinishReason: Promise.resolve(agentRawFinishReason),
        response: Promise.resolve(agentResponse),
        get steps() {
          if (agentReceiptCollectionOverride)
            return Promise.resolve(agentReceiptCollectionOverride.value);
          if (agentMetadataRejection)
            return Promise.reject(
              new Error(agentMetadataRejection.message, {
                cause: agentMetadataRejection,
              }),
            );
          return agentMetadataStalls
            ? new Promise((resolve) => {
                setTimeout(() => resolve(agentSteps), 12_000);
              })
            : Promise.resolve(agentSteps);
        },
      };
    },
  },
}));

mock.module("ai", () => ({
  ...realAiModule,
  convertToModelMessages: async (
    msgs: Array<Record<string, unknown>>,
    options?: { convertDataPart?: (part: Record<string, unknown>) => unknown },
  ) =>
    msgs.map((message) => {
      const parts = Array.isArray(message.parts) ? message.parts : [];
      const content = parts.flatMap((part) => {
        if (typeof part !== "object" || part === null) {
          return [];
        }

        if (part.type === "text" && typeof part.text === "string") {
          return [{ type: "text", text: part.text }];
        }

        if (
          typeof part.type === "string" &&
          part.type.startsWith("data-") &&
          options?.convertDataPart
        ) {
          const convertedPart = options.convertDataPart(
            part as Record<string, unknown>,
          );
          return convertedPart === undefined ? [] : [convertedPart];
        }

        return [];
      });

      return {
        role: message.role,
        content,
      };
    }),
  generateId: () => "gen-id-1",
  isToolUIPart: (part: { type: string }) =>
    part.type === "tool-invocation" || part.type.startsWith("tool-"),
  pruneMessages: ({ messages }: { messages: Array<Record<string, unknown>> }) =>
    messages.filter((message) => {
      const content = message.content;
      return !Array.isArray(content) || content.length > 0;
    }),
}));

const realUiPartGuards = await import("@/lib/chat/ui-part-guards");
mock.module("@/lib/chat/ui-part-guards", () => ({
  ...realUiPartGuards,
  generateWorkflowMessageId: () => "gen-id-1",
}));

mock.module("@/lib/sandbox/provisioning-kick", () => ({
  kickSandboxProvisioningWorkflow: async (
    _sessionId: string,
    _queueId?: string,
    queueOnCapacity?: boolean,
  ) => {
    demandKickCalls++;
    if (simulateVercelCliDemand) vercelCallOrder.push("workspace");
    if (queueOnCapacity !== false)
      throw new Error("Automatic tool demand must not enqueue");
    Object.assign(testSessionRecord, {
      lifecycleState: "failed",
      lifecycleError:
        "SANDBOX_CONCURRENCY_LIMIT_REACHED: three workspaces active",
    });
    return { status: "started" };
  },
}));
const { decideAutoRouteStep } = await import("@entry-agents/agent");
mock.module("@entry-agents/agent", () => ({
  decideAutoRouteStep,
  isScaleDownConfigured: () => false,
}));

const pilotChatModelWrites = mock(
  async (_id: string, _updates: unknown) => testChatRecord,
);
mock.module("@/lib/db/sessions", () => ({
  ...realDbSessions,
  updateSession: async () => {},
  touchVerifiedWorkspaceDemand: workspaceDemandTouch,
  getSessionsByUserId: async () => testAliasSessions,

  updateChat: pilotChatModelWrites,
  getChatById: async (_id?: string, options?: { runControlOnly?: boolean }) => {
    if (!chatReadProbe) return testChatRecord;
    const control = options?.runControlOnly === true;
    const start = performance.now();
    // Synthetic transfer-delay fixture only; actual PG wire measured separately.
    await new Promise((resolve) => setTimeout(resolve, control ? 3 : 75));
    chatReadProbe.push({ control, elapsedMs: performance.now() - start });
    return control
      ? {
          status: testChatRecord.status,
          activeStreamId: testChatRecord.activeStreamId,
        }
      : testChatRecord;
  },
  getChatMessageByIdForChat: async (messageId: string, chatId: string) =>
    chatId === "chat-1" && testStoredAssistantRow?.id === messageId
      ? testStoredAssistantRow
      : undefined,
  getSessionById: async (
    _id: string,
    options?: { omitCachedDiff?: boolean },
  ) => {
    if (!sessionReadProbe) return testSessionRecord;
    const lean = options?.omitCachedDiff === true;
    const start = performance.now();
    // Synthetic transfer delay only; actual PG wire bytes measured separately.
    await new Promise((resolve) => setTimeout(resolve, lean ? 3 : 90));
    sessionReadProbe.push({ lean, elapsedMs: performance.now() - start });
    return testSessionRecord;
  },
}));

mock.module("@/lib/db/user-preferences", () => ({
  ...realDbUserPreferences,
  getUserPreferences: startupModelPreflight,
}));

// The billing feature (credit ledger, per-plan model gating, admin
// kill-switch) added several more dynamic-import DB touchpoints inside
// resolveChatModelRuntime/startStopMonitor (see those functions' own
// comments in chat.ts) that predate -- and were never added to -- this
// test file's mocks. Defaults below: a regular (non-admin), paid-plan
// user with plenty of balance, so none of the gating branches
// (free-tier block, credit-exhausted block, admin bypass) fire and every
// existing test's plain modelId pass-through assertions keep working
// unchanged. Tests that specifically want to exercise a gating branch
// override these via mock.module again, scoped locally with
// beforeEach/afterEach around that test (see below).
let testAdmin = false;
mock.module("@/lib/db/users", () => ({
  ...realDbUsers,
  isUserAdmin: mock(() => Promise.resolve(testAdmin)),
}));

let testFreeGateEnabled = true;
let testFreeGateReason: string | null = null;
let testFreeModelConfig: string | null = "deepseek/deepseek-v4.1-flash";
let testAutoModeEnabled = true;
const modelEligibilityReads: string[] = [];
let testFreeDailyExceeded = false;
let testFreeDailyMessageCount = 0;
const realPlatformSettings = await import("@/lib/db/platform-settings");
mock.module("@/lib/db/platform-settings", () => ({
  ...realPlatformSettings,
  getFreeTierGateStatus: mock(async () => {
    modelEligibilityReads.push("capacity");
    return { enabled: testFreeGateEnabled, reason: testFreeGateReason };
  }),
  getFreeTierModelId: mock(async () => {
    modelEligibilityReads.push("allowlist");
    return testFreeModelConfig;
  }),
  getAutoModeEnabled: mock(async () => {
    modelEligibilityReads.push("auto");
    return testAutoModeEnabled;
  }),
  setFreeTierModelId: mock(() => Promise.resolve()),
}));

let testBillingPlan: "free" | "pro" | "builder_monthly" | "sprint_monthly" =
  "pro";
let testBalanceCents = 100_000;
let testUsageWindowCents = 0;
let testPurchasedCreditCents = 0;
const { getDefaultModelDealsConfig } =
  await import("@/lib/billing/model-deals");
let testModelDealsConfig = getDefaultModelDealsConfig();
mock.module("@/lib/billing/model-deals-store", () => ({
  getModelDealsConfig: async () => testModelDealsConfig,
}));
const realCreditLedger = await import("@/lib/billing/credit-ledger");
const meteredDebits = mock(
  async (
    _userId: string,
    _usd: number,
    _options: { billingReference: string; modelCreditQuote?: string },
  ) => ({ debitedCents: 0 }),
);
mock.module("@/lib/billing/credit-ledger", () => ({
  ...realCreditLedger,
  getUserBillingState: mock(() =>
    Promise.resolve({
      plan: testBillingPlan,
      creditBalanceCents: testBalanceCents,
      billingCycleAnchor: null,
      billingCustomerCode: null,
      billingSubscriptionCode: null,
    }),
  ),
  enforcePlanExpiry: mock(() =>
    Promise.resolve({
      plan: testBillingPlan,
      creditBalanceCents: testBalanceCents,
      billingCycleAnchor: null,
      billingCustomerCode: null,
      billingSubscriptionCode: null,
    }),
  ),
  getUsageWindowTotals: mock(() =>
    Promise.resolve({
      last5HoursCents: testUsageWindowCents,
      last7DaysCents: testUsageWindowCents,
      last30DaysCents: testUsageWindowCents,
    }),
  ),
  getUserCreditBreakdown: mock(() =>
    Promise.resolve({ purchasedCreditCents: testPurchasedCreditCents }),
  ),
  expireStaleTopUps: mock(() => Promise.resolve({ expiredCents: 0 })),
  claimUserBillingTurn: mock(() => Promise.resolve(true)),
  heartbeatUserBillingTurn: mock(() => Promise.resolve()),
  recordBillableUsage: meteredDebits,
  releaseUserBillingTurn: monitorReleaseSpy,
}));

let testConcurrencyCode:
  | "SANDBOX_LIMIT_REACHED"
  | "PER_SANDBOX_CONCURRENCY_REACHED"
  | "CHAT_RUN_CONCURRENCY_REACHED"
  | null = null;
mock.module("@/lib/billing/turn-concurrency", () => ({
  checkAndAdmitConcurrentTurn: mock(() =>
    Promise.resolve(
      testConcurrencyCode
        ? {
            allowed: false,
            reason:
              testConcurrencyCode === "CHAT_RUN_CONCURRENCY_REACHED"
                ? "Up to 6 chats can run at once on your plan. Wait for one to finish."
                : "Temporary sandbox contention; retry when a slot frees.",
            code: testConcurrencyCode,
          }
        : {
            allowed: true,
            sharedSandbox: false,
            activeSandboxes: 0,
            limit: 1,
          },
    ),
  ),
}));

const realFreeDailyLimit = await import("@/lib/billing/free-daily-limit");
mock.module("@/lib/billing/free-daily-limit", () => ({
  ...realFreeDailyLimit,
  countUserMessagesLast24Hours: mock(async () => {
    modelEligibilityReads.push("daily");
    return testFreeDailyExceeded ? 6 : testFreeDailyMessageCount;
  }),
}));

// lib/billing/plans.ts is pure (no DB import) -- no mock needed, the
// real getPlanDefinition runs as-is.

mock.module("@/lib/github/client", () => ({
  ...realGithubClient,
  getUserOctokit: mock(() => Promise.resolve(null)),
}));
let testVercelToolAuth = false;
mock.module("@/lib/vercel/token", () => ({
  hasVercelAccountLinked: mock(() => Promise.resolve(false)),
  canAttemptVercelToolAuth: mock(() => Promise.resolve(testVercelToolAuth)),
  getUserVercelToken: mock(() => {
    vercelCallOrder.push("auth");
    return Promise.resolve(testVercelToken);
  }),
  refreshUserVercelToken: mock(() => Promise.resolve(null)),
  isVercelAuthFailure: mock(() => false),
}));

// fetchModelCostCatalogStep's dynamic import -- real implementation makes
// a live HTTP call to entry-gateway (GATEWAY_BASE_URL/GATEWAY_API_KEY),
// which isn't configured in tests. Already caught/defaulted to [] on
// failure so this was harmless, just noisy; mocked cleanly instead.
let mockModelCostCatalog: Array<{
  id: string;
  name: string;
  modelType: string;
  cost?: AvailableModelCost;
}> = [];

const defaultMockAvailableLanguageModels: AvailableModel[] = [
  {
    id: "gateway/latest-model",
    name: "Latest Gateway Model",
    modelType: "language",
    isLatest: true,
  },
];
let mockAvailableLanguageModels = defaultMockAvailableLanguageModels;

mock.module("@/lib/models-with-context", () => ({
  fetchAvailableLanguageModels: mock(() =>
    Promise.resolve(mockAvailableLanguageModels),
  ),
  resolveLatestGatewayModelId: mock(() =>
    Promise.resolve("gateway/latest-model"),
  ),
  // fetchModelCostCatalogStep switched to the unfiltered pricing catalog
  // on 2026-09-15 (PERF + 2026-08-17 pricing lesson).
  fetchModelCostCatalog: mock(() => Promise.resolve(mockModelCostCatalog)),
}));

const testDisabledModels = new Set<string>();
mock.module("@/lib/model-availability", () => ({
  isModelDisabled: mock((id: string) =>
    Promise.resolve(testDisabledModels.has(id)),
  ),
  // Keep filterDisabledModels mocked for any picker-path callers --
  // caught/defaulted to [] on failure either way, but mocked properly
  // here so that path doesn't spam a SyntaxError into every test's
  // console output.
  filterDisabledModels: mock(<T extends { id: string }>(models: T[]) =>
    Promise.resolve(models),
  ),
}));

mock.module("@/lib/db/mcp-servers", () => ({
  ...realDbMcpServers,
  getEnabledMcpServersForRequest: mock(() => Promise.resolve([])),
  recordMcpServerConnectionResult: mock(() => Promise.resolve()),
}));

mock.module("@/lib/db/secrets", () => ({
  ...realDbSecrets,
  getDecryptedUserSecretsForExecution: mock(() =>
    Promise.resolve({ secretCatalog: [], secrets: [] }),
  ),
  recordUserSecretsUsed: mock(() => Promise.resolve()),
}));

mock.module("@/lib/mcp/resolve-server-config", () => ({
  ...realResolveMcpServerConfig,
  prepareMcpServersForExecution: mock((servers: unknown[]) =>
    Promise.resolve({ resolvedServers: servers, failures: [] }),
  ),
}));

const testManagedReviewClosed = mock(async (_scope: unknown) => false);
mock.module("@/lib/db/pr-review-closure", () => ({
  isManagedReviewClosed: testManagedReviewClosed,
}));
mock.module("./chat-sandbox-runtime", () => ({
  ...realChatSandboxRuntime,
  resolveChatSandboxRuntime: spies.resolveChatSandboxRuntime,
  canStagePrivateWorkspaceImage: async () => true,
  materializeWorkspaceImagesForChat: stagedImageRefs,
}));

let mockCompactionChanged = false;
let mockCompactionPublicationUnconfirmed = false;
let mockCompactionFailure: Error | undefined;
let onMockCompaction: (() => void) | undefined;
const realChatCompaction = await import("./chat-compaction");
mock.module("./chat-compaction", () => ({
  ...realChatCompaction,
  loadCompactionCheckpointStep: mock(() => Promise.resolve(null)),
  compactAndCheckpointStep: mock(
    async ({ messages }: { messages: unknown[] }) => {
      onMockCompaction?.();
      if (mockCompactionFailure) throw mockCompactionFailure;
      return {
        messages,
        changed: mockCompactionChanged,
        didCheckpoint: false,
        ...(mockCompactionPublicationUnconfirmed
          ? { publicationUnconfirmed: true as const }
          : {}),
      };
    },
  ),
}));

const {
  runAgentWorkflow,
  collectSubagentMessageHistory,
  buildSubagentMessageHistory,
} = await import("./chat");

// ── Helpers ────────────────────────────────────────────────────────

function makeOptions(overrides?: Record<string, unknown>) {
  return {
    messages: [
      {
        id: "user-1",
        role: "user" as const,
        parts: [{ type: "text", text: "Hello" }],
      },
    ],
    chatId: "chat-1",
    sessionId: "session-1",
    userId: "user-1",
    requestUrl: "http://localhost/api/chat",
    authSession: {
      authProvider: "vercel" as const,
      user: {
        id: "user-1",
        username: "user",
        email: "user@example.com",
        avatar: "",
      },
    },
    selectedModelId: "gpt-4",
    modelId: "gpt-4",
    agentOptions: {},
    maxSteps: 1,
    ...overrides,
  } as Parameters<typeof runAgentWorkflow>[0];
}

// ── Tests ──────────────────────────────────────────────────────────

// Default implementations captured once, right after the spies object is
// created, so beforeEach can reinstall them after mockReset().
const spyDefaults = new Map(
  Object.entries(spies).map(([key, spy]) => [key, spy.getMockImplementation()]),
);

beforeEach(() => {
  startupPreflightAdmission.mockReset();
  startupPreflightAdmission.mockImplementation(async () => false);
  startupModelPreflight.mockClear();
  writtenChunks.length = 0;
  failGitMarker = null;
  stallGitMarker = null;
  sessionReadProbe = null;
  chatReadProbe = null;
  monitorReleaseSpy.mockClear();
  testManagedReviewClosed.mockClear();
  mockCompactionChanged = false;
  mockCompactionPublicationUnconfirmed = false;
  mockCompactionFailure = undefined;
  onMockCompaction = undefined;
  runStatus = "running";
  testAdmin = false;
  testFreeGateEnabled = true;
  testFreeGateReason = null;
  testFreeModelConfig = "deepseek/deepseek-v4.1-flash";
  testAutoModeEnabled = true;
  modelEligibilityReads.length = 0;
  testDisabledModels.clear();
  testFreeDailyExceeded = false;
  testFreeDailyMessageCount = 0;
  testPurchasedCreditCents = 0;
  testBillingPlan = "pro";
  testBalanceCents = 100_000;
  testUsageWindowCents = 0;
  testConcurrencyCode = null;
  testModelDealsConfig = getDefaultModelDealsConfig();
  testVercelToolAuth = false;
  sleepCalls.length = 0;
  meteredDebits.mockClear();
  onDurableSleep = undefined;
  agentStreamSetupError = undefined;
  simulateGatewayExhaustion = false;
  gatewayFixturePrompt = "Synthetic gateway retry proof";
  gatewayFixtureRequests = 0;
  agentRawStreamError = undefined;
  agentStreamAttempts = 0;
  agentMetadataStalls = false;
  agentMetadataRejection = undefined;
  sdkStreamFixture = undefined;
  agentReceiptCollectionOverride = undefined;
  onAgentAttempt = undefined;
  agentSkipFinishCallback = false;
  agentPostFinishFault = false;
  agentPostFinishFaults = 0;
  testStoredAssistantRow = undefined;
  simulateWorkspaceToolDemand = false;
  simulateImageStagePath = undefined;
  stagedImageRefs.mockClear();
  syntheticConnect.mockClear();
  workspaceDemandTouch.mockClear();
  testAliasSessions = [];
  simulateVercelCliDemand = false;
  testVercelToken = null;
  vercelToolResults.length = 0;
  vercelCallOrder.length = 0;
  demandKickCalls = 0;
  agentStreamParts = [
    { type: "text-start", id: "test-text" },
    { type: "text-delta", id: "test-text", delta: "Hello!" },
    { type: "text-end", id: "test-text" },
  ];
  agentAssistantParts = undefined;
  agentSkipReviewAttestation = false;
  agentFinishReason = "stop";
  agentRawFinishReason = "provider_stop";
  agentTotalUsage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  // Unrelated workflow fixtures use explicitly zero-rated synthetic models.
  // Tests of absent/invalid pricing override this catalog.
  mockModelCostCatalog = [
    "gpt-4",
    "openai/gpt-5.4",
    "anthropic/claude-opus-4.6",
    "gateway/latest-model",
    "fixture/model-a",
    "fixture/model-b",
    "fixture/free",
    "fixture/paid",
  ].map((id) => ({
    id,
    name: "Synthetic fixture",
    modelType: "language",
    cost: { input: 0, output: 0 },
  }));
  mockAvailableLanguageModels = defaultMockAvailableLanguageModels;
  agentResponseMessages = [
    { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
  ];
  agentResponse = { messages: agentResponseMessages };
  agentWarnings = undefined;
  agentRequestBody = undefined;
  agentResponseHeaders = undefined;
  agentResponseBody = undefined;
  agentProviderMetadata = undefined;
  agentInputMessages = undefined;
  agentStreamOptions.length = 0;
  streamOnFinishCallback = undefined;
  testSessionRecord = {
    id: "session-1",
    userId: "user-1",
    autoCommitPushOverride: null,
    autoCreatePrOverride: null,
    repoOwner: "acme",
    repoName: "repo",
  };
  testChatRecord = {
    id: "chat-1",
    sessionId: "session-1",
    modelId: null,
  };
  testPreferences = {
    defaultModelId: "anthropic/claude-haiku-4.5",
    defaultSubagentModelId: null,
    defaultSandboxType: "vercel",
    defaultDiffMode: "unified",
    autoCommitPush: false,
    autoCreatePr: false,
    alertsEnabled: true,
    alertSoundEnabled: true,
    publicUsageEnabled: false,
    globalSkillRefs: [],
    enabledModelIds: [],
  };
  // mockClear() does not drain queued mockImplementationOnce callbacks,
  // so an unconsumed once-implementation leaks into the next test (and
  // flips results between runs). Reset, then reinstall the default
  // implementation captured at creation time.
  for (const [key, spy] of Object.entries(spies)) {
    spy.mockReset();
    const fallback = spyDefaults.get(key);
    if (fallback) {
      // spy is a union of mock signatures; cast through unknown for the reset.
      spy.mockImplementation(fallback as never);
    }
  }
});

describe("subagent history immutable prefix", () => {
  function taskMessage(
    index: number,
    entries: number,
    sessionId = String(index % 13),
  ): WebAgentUIMessage {
    return {
      id: `message-${index}`,
      role: "assistant",
      parts: [
        {
          type: "tool-task",
          state: "output-available",
          toolCallId: `task-${index}`,
          input: { task: `fixture ${index}`, instructions: "Inspect" },
          output: {
            sessionId,
            final: Array.from({ length: entries }, (_, j) => ({
              role: "assistant",
              content: [
                {
                  text: `part ${index} ${j}`,
                  details: Array.from({ length: 12 }, (_, k) => ({
                    value: `v${k}`,
                    omit: undefined,
                  })),
                },
              ],
            })),
          },
        },
      ],
    } as unknown as WebAgentUIMessage;
  }

  test("matches full scan across 1,000 varied fixtures including numeric IDs and eviction", () => {
    for (let i = 0; i < 1000; i++) {
      const original = Array.from({ length: i % 43 }, (_, j) =>
        taskMessage(j, (i % 17) + 1),
      );
      const current = taskMessage(i + 99, (i % 19) + 1);
      const prefix = collectSubagentMessageHistory(original);
      const before = JSON.stringify(Array.from(prefix));
      const output = buildSubagentMessageHistory([current], prefix);
      expect(JSON.stringify(output)).toBe(
        JSON.stringify(buildSubagentMessageHistory([...original, current])),
      );
      expect(JSON.stringify(Array.from(prefix))).toBe(before);
    }
  });

  test("updated pending assistant replaces earlier pending projection without mutating the prefix", () => {
    const source = Array.from({ length: 10 }, (_, i) =>
      taskMessage(i, 2, `session-${i}`),
    );
    const beforeSource = JSON.stringify(source);
    const prefix = collectSubagentMessageHistory(source);
    expect(Array.from(prefix.keys())).toEqual(
      Array.from({ length: 8 }, (_, i) => `session-${i + 2}`),
    );
    const pending = taskMessage(20, 2, "session-4");
    const prior = buildSubagentMessageHistory([pending], prefix);
    expect(Object.keys(prior).at(-1)).toBe("session-4");
    expect(prior["session-4"]).toHaveLength(6);
    const next = taskMessage(21, 25, "session-4");
    const latest = buildSubagentMessageHistory([next], prefix);
    expect(latest["session-4"]).toHaveLength(12);
    expect(JSON.stringify(latest)).toBe(
      JSON.stringify(buildSubagentMessageHistory([...source, next])),
    );
    expect(JSON.stringify(prior)).not.toContain("part 21 ");
    expect(JSON.stringify(latest)).not.toContain("omit");
    expect(JSON.stringify(source)).toBe(beforeSource);
    expect(prefix.get("session-4")).toHaveLength(3);
  });

  test("benchmark same output and reduced historical task processing at 25 and 80 steps", () => {
    const original = Array.from({ length: 300 }, (_, i) => taskMessage(i, 16));
    for (const steps of [25, 80]) {
      const pending = Array.from({ length: steps }, (_, j) =>
        taskMessage(j + 500, 16),
      );
      const start = performance.now();
      const baseline = pending.map((current) =>
        JSON.stringify(buildSubagentMessageHistory([...original, current])),
      );
      const baselineMs = performance.now() - start;
      const nextStart = performance.now();
      const prefix = collectSubagentMessageHistory(original);
      const optimized = pending.map((current) =>
        JSON.stringify(buildSubagentMessageHistory([current], prefix)),
      );
      const optimizedMs = performance.now() - nextStart;
      expect(optimized).toEqual(baseline);
      console.info("synthetic immutable history benchmark", {
        steps,
        baselineMs,
        optimizedMs,
        baselineTaskPayloads: steps * (original.length + 1),
        optimizedTaskPayloads: original.length + steps,
      });
    }
  });
});

const autoObservationWrites = mock(async (_input: unknown) => true);
mock.module("@/lib/model-routing/auto-observation-store", () => ({
  recordAutoDecisionObservation: autoObservationWrites,
}));

const snapPilotConsent = mock(async (_userId: string) => true);
const snapShadowCalls = mock(async (_turn: unknown, _state: unknown) => {});
mock.module("@/lib/model-routing/snap-runtime-store", () => ({
  getSnapPilotConsent: snapPilotConsent,
}));
mock.module("@/lib/model-routing/snap-runtime-service", () => ({
  runSnapRuntimeShadow: snapShadowCalls,
}));

describe("runAgentWorkflow", () => {
  test("dormant ownership-first marker cannot enter preflight while gate denies", async () => {
    await runAgentWorkflow(
      makeOptions({ startupPreflightOrdering: "owner-first-v1" }),
    );
    expect(startupPreflightAdmission).toHaveBeenCalledTimes(1);
    expect(spies.claimActiveStream).not.toHaveBeenCalled();
    expect(spies.persistUserMessage).not.toHaveBeenCalled();
    expect(spies.persistAssistantMessageWithToolResults).not.toHaveBeenCalled();
    expect(startupModelPreflight).not.toHaveBeenCalled();
    expect(agentStreamAttempts).toBe(0);
  });

  test.each(["true", 1, {}, null])(
    "marked preflight rejects malformed durable gate result %o",
    async (receipt) => {
      startupPreflightAdmission.mockImplementationOnce(
        async () => receipt as boolean,
      );
      await runAgentWorkflow(
        makeOptions({ startupPreflightOrdering: "owner-first-v1" }),
      );
      expect(spies.claimActiveStream).not.toHaveBeenCalled();
      expect(spies.persistUserMessage).not.toHaveBeenCalled();
      expect(
        spies.persistAssistantMessageWithToolResults,
      ).not.toHaveBeenCalled();
      expect(startupModelPreflight).not.toHaveBeenCalled();
      expect(agentStreamAttempts).toBe(0);
    },
  );

  test.each(["unknown", true, {}, null])(
    "marked preflight rejects malformed durable claim result %o",
    async (receipt) => {
      startupPreflightAdmission.mockImplementationOnce(async () => true);
      spies.claimActiveStream.mockImplementationOnce(
        async () => receipt as string,
      );
      await expect(
        runAgentWorkflow(
          makeOptions({ startupPreflightOrdering: "owner-first-v1" }),
        ),
      ).rejects.toThrow("Chat run ownership could not be confirmed");
      expect(spies.persistUserMessage).not.toHaveBeenCalled();
      expect(
        spies.persistAssistantMessageWithToolResults,
      ).not.toHaveBeenCalled();
      expect(startupModelPreflight).not.toHaveBeenCalled();
      expect(agentStreamAttempts).toBe(0);
      expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledTimes(1);
      expect(spies.closeStream).toHaveBeenCalledTimes(1);
    },
  );

  test.each([
    { startupPreflightOrdering: "invalid" },
    {
      startupPreflightOrdering: "owner-first-v1",
      inputMessagesPersisted: true,
    },
    { startupPreflightOrdering: "owner-first-v1", isContinuationSegment: true },
    { startupPreflightOrdering: "owner-first-v1", unattended: true },
    { startupPreflightOrdering: "owner-first-v1", prReviewRunId: "review" },
    { startupPreflightOrdering: "owner-first-v1", messages: [] },
  ])(
    "malformed/non-fresh direct owner-first marker never falls through to legacy (%o)",
    async (options) => {
      await runAgentWorkflow(makeOptions(options));
      expect(startupPreflightAdmission).not.toHaveBeenCalled();
      expect(spies.claimActiveStream).not.toHaveBeenCalled();
      expect(spies.persistUserMessage).not.toHaveBeenCalled();
      expect(startupModelPreflight).not.toHaveBeenCalled();
      expect(agentStreamAttempts).toBe(0);
    },
  );

  test.each(["conflict", "error", "claimed"] as const)(
    "synthetic owner-first gate defers all effectful preflight until claim result %s",
    async (outcome) => {
      startupPreflightAdmission.mockImplementationOnce(async () => true);
      let finish: ((status: typeof outcome) => void) | undefined;
      spies.claimActiveStream.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const run = runAgentWorkflow(
        makeOptions({ startupPreflightOrdering: "owner-first-v1" }),
      );
      // Attach rejection handler before resolving the error case.
      const settled = run.then(
        () => null,
        (e: unknown) => e,
      );
      for (let i = 0; i < 100 && !finish; i++)
        await new Promise((resolve) => setTimeout(resolve, 1));
      expect(finish).toBeDefined();
      expect(spies.persistUserMessage).not.toHaveBeenCalled();
      expect(
        spies.persistAssistantMessageWithToolResults,
      ).not.toHaveBeenCalled();
      expect(startupModelPreflight).not.toHaveBeenCalled();
      expect(agentStreamAttempts).toBe(0);
      finish!(outcome);
      const failure = await settled;
      if (outcome === "claimed") {
        expect(failure).toBeNull();
        expect(spies.persistUserMessage).toHaveBeenCalledTimes(1);
        expect(
          spies.persistAssistantMessageWithToolResults,
        ).toHaveBeenCalledTimes(1);
        expect(startupModelPreflight).toHaveBeenCalled();
        expect(agentStreamAttempts).toBe(1);
      } else {
        expect(spies.persistUserMessage).not.toHaveBeenCalled();
        expect(
          spies.persistAssistantMessageWithToolResults,
        ).not.toHaveBeenCalled();
        expect(startupModelPreflight).not.toHaveBeenCalled();
        expect(agentStreamAttempts).toBe(0);
        if (outcome === "error")
          expect(String(failure)).toContain("ownership could not be confirmed");
      }
    },
  );

  test.each([
    {
      prompt: "/plan use the guided frontend workflow",
      later: undefined,
      plan: true,
      guided: true,
    },
    {
      prompt: "/plan use the guided frontend workflow",
      later: "Build something else",
      plan: true,
      guided: true,
    },
    {
      prompt: "Build something",
      later: "/plan use the guided frontend workflow",
      plan: false,
      guided: false,
    },
    {
      prompt: "Use guided frontend workflow",
      later: "Unrelated",
      plan: false,
      guided: true,
    },
  ])(
    "durable history continuation preserves original turn policy: $prompt / $later",
    async ({ prompt, later, plan, guided }) => {
      const route = {
        id: "gpt-4",
        name: "Fixture pinned",
        modelType: "language",
        cost: { input: 1, output: 2 },
      } satisfies AvailableModel;
      mockAvailableLanguageModels = [route];
      mockModelCostCatalog = [route];
      const persisted: WebAgentUIMessage[] = [
        {
          id: "user-original",
          role: "user",
          parts: [{ type: "text", text: prompt }],
        },
        {
          id: "compact_notice",
          role: "assistant",
          metadata: {
            isCompactionNotice: true,
            compactionMeta: { preTokens: 100, postTokens: 50 },
          },
          parts: [
            { type: "text", text: "Conversation compacted (100 → 50 tokens)" },
          ],
        },
        {
          id: "assistant-active",
          role: "assistant",
          parts: [{ type: "text", text: "Saved progress" }],
        },
        ...(later
          ? [
              {
                id: "user-later",
                role: "user" as const,
                parts: [{ type: "text" as const, text: later }],
              },
            ]
          : []),
      ];
      spies.loadContinuationMessagesStep.mockImplementationOnce(
        async () => persisted as never[],
      );
      await runAgentWorkflow(
        makeOptions({
          messages: [],
          isContinuationSegment: true,
          previousWorkflowRunId: "wrun_previous",
          assistantId: "assistant-active",
          continuationOriginUserId: "user-original",
          continuationOriginPolicy: {
            version: 1,
            planMode: plan,
            guidedTrigger: guided,
          },
          inputMessagesPersisted: true,
        }),
      );
      expect(spies.loadContinuationMessagesStep).toHaveBeenCalledTimes(1);
      expect(agentStreamAttempts).toBe(1);
      expect(Boolean(agentStreamOptions[0]?.planMode)).toBe(plan);
      expect(Boolean(agentStreamOptions[0]?.guidedFrontendWorkflow)).toBe(
        guided,
      );
      if (later)
        expect(JSON.stringify(agentInputMessages)).not.toContain(later);
    },
  );
  test.each([
    "empty",
    "missing-assistant",
    "duplicate-assistant",
    "missing-origin",
    "duplicate-user",
    "earlier-build-boundary",
    "spoof-notice",
    "wrong-origin-id",
    "legacy-consecutive-users",
    "empty-user-parts",
    "same-id-policy-drift",
    "same-id-guide-drift",
    "malformed-policy",
    "legacy-build",
  ] as const)(
    "unreliable durable continuation origin %s never claims, selects model or executes tools",
    async (kind) => {
      const user: WebAgentUIMessage = {
        id: "user-original",
        role: "user",
        parts: [{ type: "text", text: "/plan fixture" }],
      };
      const assistant: WebAgentUIMessage = {
        id: "assistant-active",
        role: "assistant",
        parts: [{ type: "text", text: "Saved progress" }],
      };
      const persisted =
        kind === "empty"
          ? []
          : kind === "missing-assistant"
            ? [user]
            : kind === "duplicate-assistant"
              ? [user, assistant, assistant]
              : kind === "missing-origin"
                ? [assistant]
                : kind === "earlier-build-boundary"
                  ? [
                      {
                        ...user,
                        id: "old-build",
                        parts: [{ type: "text", text: "Build old feature" }],
                      },
                      { ...assistant, id: "old-assistant" },
                      assistant,
                    ]
                  : kind === "spoof-notice"
                    ? [
                        {
                          ...user,
                          id: "old-build",
                          parts: [{ type: "text", text: "Build old feature" }],
                        },
                        {
                          ...assistant,
                          id: "old-assistant",
                          metadata: { isCompactionNotice: true },
                        },
                        assistant,
                      ]
                    : kind === "wrong-origin-id"
                      ? [user, assistant]
                      : kind === "legacy-consecutive-users"
                        ? [{ ...user, id: "older-user" }, user, assistant]
                        : kind === "empty-user-parts"
                          ? [{ ...user, parts: [] }, assistant]
                          : kind === "same-id-policy-drift" ||
                              kind === "legacy-build"
                            ? [
                                {
                                  ...user,
                                  parts: [
                                    { type: "text", text: "Build fixture" },
                                  ],
                                },
                                assistant,
                              ]
                            : kind === "same-id-guide-drift" ||
                                kind === "malformed-policy"
                              ? [user, assistant]
                              : [user, user, assistant];
      spies.loadContinuationMessagesStep.mockImplementationOnce(
        async () => persisted as never[],
      );
      await expect(
        runAgentWorkflow(
          makeOptions({
            messages: [],
            isContinuationSegment: true,
            previousWorkflowRunId: "wrun_previous",
            assistantId: assistant.id,
            ...(kind === "wrong-origin-id"
              ? {
                  continuationOriginUserId: "missing-user",
                  continuationOriginPolicy: {
                    version: 1,
                    planMode: true,
                    guidedTrigger: false,
                  },
                }
              : kind === "same-id-policy-drift" ||
                  kind === "same-id-guide-drift" ||
                  kind === "malformed-policy"
                ? {
                    continuationOriginUserId: user.id,
                    continuationOriginPolicy: {
                      version: 1,
                      planMode: kind === "malformed-policy" ? "true" : true,
                      guidedTrigger: kind === "same-id-guide-drift",
                    },
                  }
                : {}),
            inputMessagesPersisted: true,
          }),
        ),
      ).rejects.toThrow("Continuation turn origin could not be confirmed");
      expect(spies.claimActiveStream).not.toHaveBeenCalled();
      expect(spies.clearActiveStream).toHaveBeenCalledWith(
        "chat-1",
        "wrun_test-123",
      );
      expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledWith(
        "user-1",
        "wrun_test-123",
      );
      expect(startupModelPreflight).not.toHaveBeenCalled();
      expect(agentStreamAttempts).toBe(0);
    },
  );

  test("marked staged successor is denied while real activation is off, before history or model work", async () => {
    await runAgentWorkflow(
      makeOptions({
        messages: [],
        isContinuationSegment: true,
        previousWorkflowRunId: "old",
        assistantId: "assistant",
        stepOffset: 1,
        segmentHandoffIntentId: "fixture-intent",
      }),
    );
    expect(spies.loadContinuationMessagesStep).not.toHaveBeenCalled();
    expect(spies.claimActiveStream).not.toHaveBeenCalled();
    expect(agentStreamAttempts).toBe(0);
    expect(spies.persistFinalAssistantMessage).not.toHaveBeenCalled();
  });
  test.each(["unconfirmed", "ownership_lost", "handoff_unknown"] as const)(
    "continuation checkpoint %s stops model/tool execution without unauthorized finalization",
    async (kind) => {
      spies.continueAgentWorkflowSegmentStep.mockImplementationOnce(
        async () => ({
          continued: false,
          nextRunId: undefined,
          checkpointUnconfirmed: kind === "unconfirmed" ? true : undefined,
          ownershipLost: kind === "ownership_lost" ? true : undefined,
          handoffUnconfirmed: kind === "handoff_unknown" ? true : undefined,
        }),
      );
      mockModelCostCatalog = [
        {
          id: "gpt-4",
          name: "Local fixture",
          modelType: "language",
          cost: { input: 1, output: 2 },
        },
      ];
      let calls = 0,
        effects = 0;
      const model = new MockLanguageModelV3({
        modelId: "gpt-4",
        doStream: async () => {
          const n = ++calls;
          return {
            stream: simulateReadableStream({
              initialDelayInMs: null,
              chunkDelayInMs: null,
              chunks: [
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: "fixture-" + n,
                  toolName: "fixture_tool",
                  input: JSON.stringify({ n }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: {
                    inputTokens: {
                      total: 10,
                      noCache: 10,
                      cacheRead: 0,
                      cacheWrite: undefined,
                    },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        },
      });
      sdkStreamFixture = () =>
        realAiModule.streamText({
          model,
          prompt: "Synthetic fixture",
          stopWhen: realAiModule.stepCountIs(1),
          tools: {
            fixture_tool: realAiModule.tool({
              inputSchema: z.object({ n: z.number() }),
              execute: async () => {
                effects++;
                return { ok: true };
              },
            }),
          },
        });
      const running = runAgentWorkflow(
        makeOptions({ maxSteps: 5, segmentMaxSteps: 1 }),
      );
      if (kind === "unconfirmed") {
        await expect(running).rejects.toThrow(
          "The run was interrupted before its last step could be confirmed.",
        );
        expect(
          spies.persistUnconfirmedAssistantFailureStep,
        ).toHaveBeenCalledTimes(1);
      } else {
        await running;
        expect(
          spies.persistUnconfirmedAssistantFailureStep,
        ).not.toHaveBeenCalled();
        expect(spies.clearActiveStream).not.toHaveBeenCalled();
        expect(spies.reconcileSessionStatusStep).not.toHaveBeenCalled();
        expect(spies.notifyChatFailedStep).not.toHaveBeenCalled();
        expect(
          spies.finalizeAutomationOrPrReviewRunStep,
        ).not.toHaveBeenCalled();
        expect(spies.runPostTurnPluginsStep).not.toHaveBeenCalled();
        expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledTimes(1);
        expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledWith(
          "user-1",
          "wrun_test-123",
        );
      }
      expect(calls).toBe(1);
      expect(effects).toBe(1);
      expect(spies.continueAgentWorkflowSegmentStep).toHaveBeenCalledTimes(1);
      expect(spies.continueAgentWorkflowSegmentStep).toHaveBeenCalledWith(
        expect.objectContaining({
          continuationOriginUserId: "user-1",
          continuationOriginPolicy: {
            version: 1,
            planMode: false,
            guidedTrigger: false,
          },
        }),
      );
      expect(spies.persistFinalAssistantMessage).not.toHaveBeenCalled();
    },
  );
  test.each([
    "off",
    "admitted",
    "legacy-disabled",
    "revoked-legacy-disabled",
    "off-legacy-disabled",
    "no-consent",
    "non-admin",
    "wrong-owner",
    "conflict",
    "explicit",
    "model-override",
    "gateway-override",
    "continuation",
    "managed",
    "failure",
    "run-failed",
    "run-interrupted",
  ] as const)(
    "actual native Snap pilot Workflow boundary: %s",
    async (kind) => {
      const names = [
        "ENTRY_SNAP_RUNTIME_ENABLED",
        "ENTRY_SNAP_RUNTIME_OWNER_ID",
        "ENTRY_SNAP_RUNTIME_KEY",
        "ENTRY_SNAP_RUNTIME_CAP_MICROS",
        "ENTRY_SNAP_EVALUATION_KEY_FINGERPRINT",
      ] as const;
      const prior = Object.fromEntries(
        names.map((name) => [name, process.env[name]]),
      );
      process.env.ENTRY_SNAP_RUNTIME_ENABLED =
        kind === "off" || kind === "off-legacy-disabled" ? "0" : "1";
      process.env.ENTRY_SNAP_RUNTIME_OWNER_ID =
        kind === "wrong-owner" ? "other-user" : "user-1";
      process.env.ENTRY_SNAP_RUNTIME_KEY = "fixture-native-runtime-key";
      process.env.ENTRY_SNAP_RUNTIME_CAP_MICROS = "64000";
      process.env.ENTRY_SNAP_EVALUATION_KEY_FINGERPRINT = "a".repeat(64);
      snapPilotConsent.mockClear();
      snapShadowCalls.mockClear();
      spies.recordWorkflowUsage.mockClear();
      pilotChatModelWrites.mockClear();
      testAdmin = kind !== "non-admin";
      testSessionRecord.kind =
        kind === "managed" ? "automation" : "interactive";
      testChatRecord.modelId =
        kind === "explicit" ? "gateway/latest-model" : "auto";
      testAutoModeEnabled =
        kind !== "legacy-disabled" &&
        kind !== "revoked-legacy-disabled" &&
        kind !== "off-legacy-disabled";
      if (kind === "no-consent" || kind === "revoked-legacy-disabled")
        snapPilotConsent.mockImplementationOnce(async () => false);
      if (kind === "conflict")
        spies.claimActiveStream.mockImplementationOnce(async () => "conflict");
      if (kind === "failure")
        snapShadowCalls.mockImplementationOnce(async () => {
          throw new Error("fixture shadow outage");
        });
      if (kind === "run-failed")
        agentStreamSetupError = paidRouteUnavailableError();
      if (kind === "run-interrupted")
        sdkStreamFixture = () => {
          runStatus = "cancelled";
          throw Object.assign(new Error("The operation was aborted"), {
            name: "AbortError",
          });
        };
      try {
        const running = runAgentWorkflow(
          makeOptions({
            ...(kind === "continuation"
              ? {
                  isContinuationSegment: true,
                  previousWorkflowRunId: "previous",
                  selectedModelId: "auto",
                  modelId: "gateway/latest-model",
                  inputMessagesPersisted: true,
                }
              : {}),
            ...(kind === "model-override" || kind === "gateway-override"
              ? {
                  agentOptions: {
                    model: {
                      id: "gateway/latest-model",
                      ...(kind === "gateway-override"
                        ? {
                            gatewayConfig: {
                              baseURL: "https://override.fixture.invalid/v1",
                              apiKey: "fixture-override-key",
                            },
                          }
                        : {}),
                    },
                  },
                }
              : {}),
            messages: [
              {
                id: "user-1",
                role: "user",
                parts: [
                  {
                    type: "text",
                    text: "Implement function secret@example.invalid",
                  },
                ],
              },
            ],
          }),
        );
        if (kind === "run-failed")
          await expect(running).rejects.toThrow(/model unavailable/i);
        else await running;
        if (kind === "legacy-disabled")
          expect(pilotChatModelWrites).not.toHaveBeenCalled();
        else if (
          kind === "revoked-legacy-disabled" ||
          kind === "off-legacy-disabled"
        )
          expect(pilotChatModelWrites).toHaveBeenCalledWith("chat-1", {
            modelId: "gateway/latest-model",
          });
        if (
          kind === "admitted" ||
          kind === "legacy-disabled" ||
          kind === "failure" ||
          kind === "run-failed" ||
          kind === "run-interrupted"
        ) {
          expect(snapShadowCalls).toHaveBeenCalledTimes(1);
          expect(snapShadowCalls.mock.calls[0]?.[0]).toMatchObject({
            userId: "user-1",
            chatId: "chat-1",
            sessionId: "session-1",
            userMessageId: "user-1",
            workflowRunId: "wrun_test-123",
            baselineModelId: "gateway/latest-model",
          });
          expect(snapShadowCalls.mock.calls[0]?.[1]).toMatchObject({
            task: { length: "short", hints: ["coding"] },
          });
          expect(JSON.stringify(snapShadowCalls.mock.calls)).not.toContain(
            "secret@example.invalid",
          );
          expect(JSON.stringify(snapShadowCalls.mock.calls)).not.toContain(
            "fixture-native-runtime-key",
          );
          expect(agentStreamOptions[0]?.model).toMatchObject({
            id: "gateway/latest-model",
          });
          expect(agentStreamAttempts).toBe(1);
          const run = (spies.recordWorkflowUsage.mock.calls as unknown[][]).at(
            -1,
          )?.[5];
          expect(run).toMatchObject({
            snapTrainingExecution: {
              userMessageId: "user-1",
              outcome:
                kind === "run-failed"
                  ? "failed"
                  : kind === "run-interrupted"
                    ? "interrupted"
                    : "finished",
            },
          });
        } else {
          expect(snapShadowCalls).not.toHaveBeenCalled();
          const run = (spies.recordWorkflowUsage.mock.calls as unknown[][]).at(
            -1,
          )?.[5];
          expect(run).not.toHaveProperty("snapTrainingExecution");
        }
      } finally {
        for (const name of names) {
          if (prior[name] === undefined) delete process.env[name];
          else process.env[name] = prior[name];
        }
      }
    },
  );

  test.each([
    "default-off",
    "admitted",
    "claim-rejected",
    "explicit",
    "continuation",
    "blocked",
    "failure",
  ] as const)("actual Auto observability boundary: %s", async (kind) => {
    const prior = process.env.ENTRY_AUTO_OBSERVATION_ENABLED;
    autoObservationWrites.mockClear();
    if (kind === "default-off")
      delete process.env.ENTRY_AUTO_OBSERVATION_ENABLED;
    else process.env.ENTRY_AUTO_OBSERVATION_ENABLED = "1";
    testChatRecord.modelId =
      kind === "explicit" ? "gateway/latest-model" : "auto";
    testAutoModeEnabled = true;
    if (kind === "claim-rejected")
      spies.claimActiveStream.mockImplementationOnce(async () => "conflict");
    if (kind === "blocked") {
      testBillingPlan = "free";
      testFreeModelConfig = "auto,fixture/free";
    }
    if (kind === "failure")
      autoObservationWrites.mockImplementationOnce(async () => {
        throw new Error("Fixture store unavailable");
      });
    try {
      await runAgentWorkflow(
        makeOptions({
          messages: [
            {
              id: "user-1",
              role: "user",
              parts: [
                {
                  type: "text",
                  text: "Implement a function using secret-fixture@example.invalid",
                },
              ],
            },
          ],
          ...(kind === "continuation"
            ? {
                isContinuationSegment: true,
                previousWorkflowRunId: "previous",
                selectedModelId: "auto",
                modelId: "gateway/latest-model",
              }
            : {}),
        }),
      );
      if (kind === "admitted" || kind === "failure") {
        expect(autoObservationWrites).toHaveBeenCalledTimes(1);
        const write = autoObservationWrites.mock.calls[0]?.[0];
        expect(write).toMatchObject({
          userId: "user-1",
          chatId: "chat-1",
          sessionId: "session-1",
          userMessageId: "user-1",
          workflowRunId: "wrun_test-123",
          observation: {
            source: "legacy-auto",
            snapStatus: "not_dispatched",
            features: { task: { length: "short", hints: ["coding"] } },
            admittedModelId: "gateway/latest-model",
          },
        });
        expect(JSON.stringify(write)).not.toContain("secret-fixture");
        expect(agentStreamOptions[0]?.model).toMatchObject({
          id: "gateway/latest-model",
        });
        expect(agentStreamAttempts).toBe(1);
      } else {
        expect(autoObservationWrites).not.toHaveBeenCalled();
      }
    } finally {
      if (prior === undefined)
        delete process.env.ENTRY_AUTO_OBSERVATION_ENABLED;
      else process.env.ENTRY_AUTO_OBSERVATION_ENABLED = prior;
    }
  });

  test.each(["available", "disabled", "missing"] as const)(
    "Auto continuation retains exact provider and billing model or blocks: %s",
    async (availability) => {
      const pinnedId = "fixture/pinned-model";
      const newRouteId = "gateway/latest-model";
      const pinned = {
        id: pinnedId,
        name: "Previously selected model",
        modelType: "language",
        cost: { input: 1, output: 2 },
      } satisfies AvailableModel;
      const newRoute = {
        id: newRouteId,
        name: "Latest model",
        modelType: "language",
        cost: { input: 10, output: 20 },
      } satisfies AvailableModel;
      testChatRecord.modelId = "auto";
      testModelDealsConfig.autoRoute = {
        ...testModelDealsConfig.autoRoute,
        offPeakFlashModelId: newRouteId,
        peakFlashModelId: newRouteId,
        plannerModelId: newRouteId,
      };
      mockAvailableLanguageModels =
        availability === "missing" ? [newRoute] : [newRoute, pinned];
      mockModelCostCatalog = [newRoute, pinned];
      if (availability === "disabled") testDisabledModels.add(pinnedId);
      agentStreamParts = [
        { type: "start-step" },
        ...agentStreamParts,
        { type: "finish-step", finishReason: "stop", usage: agentTotalUsage },
      ];
      const savedPart = { type: "text", text: "Saved progress" };
      await runAgentWorkflow(
        makeOptions({
          selectedModelId: "auto",
          modelId: pinnedId,
          isContinuationSegment: true,
          inputMessagesPersisted: true,
          previousWorkflowRunId: "wrun_previous",
          assistantId: "assistant-1",
          messages: [
            {
              id: "user-1",
              role: "user",
              parts: [{ type: "text", text: "Continue work" }],
            },
            {
              id: "assistant-1",
              role: "assistant",
              parts: [savedPart],
              metadata: { selectedModelId: "auto", modelId: pinnedId },
            },
          ],
        }),
      );
      const final = spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[1];
      expect(final).toMatchObject({
        metadata: { selectedModelId: "auto", modelId: pinnedId },
      });
      if (availability === "available") {
        expect(agentStreamAttempts).toBe(1);
        expect(agentStreamOptions[0]?.model).toMatchObject({ id: pinnedId });
        expect(meteredDebits.mock.calls).toHaveLength(1);
        expect(meteredDebits.mock.calls[0]?.[2]).toMatchObject({
          modelId: pinnedId,
        });
        expect(meteredDebits.mock.calls[0]?.[1]).toBeCloseTo(0.00002, 8);
        const usage = spies.recordWorkflowUsage.mock.calls as unknown[][];
        expect(usage.at(-1)?.[1]).toBe(pinnedId);
      } else {
        expect(agentStreamAttempts).toBe(0);
        expect(meteredDebits).not.toHaveBeenCalled();
        expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
        expect(final).toMatchObject({
          parts: [savedPart],
          metadata: { turnErrorCode: "SETUP_BLOCKED" },
        });
      }
      expect(modelEligibilityReads).not.toContain("auto");
    },
  );

  test.each([
    {
      name: "capacity beats daily, model and balance",
      enabled: false,
      reason: "Temporarily full",
      count: 6,
      config: null,
      modelId: "auto",
      balance: 0,
      code: "FREE_TIER_TEMPORARILY_DISABLED",
      notice: "Temporarily full",
      reads: ["capacity"],
    },
    {
      name: "sixth persisted message beats model and balance",
      enabled: true,
      reason: null,
      count: 6,
      config: null,
      modelId: "auto",
      balance: 0,
      code: "FREE_DAILY_LIMIT_REACHED",
      notice:
        "Daily free limit reached (5 messages per day). Upgrade to Plus or Builder to continue chatting.",
      reads: ["capacity", "daily"],
    },
    {
      name: "empty allowlist beats balance",
      enabled: true,
      reason: null,
      count: 5,
      config: "__none__",
      modelId: "deepseek/deepseek-v4.1-flash",
      balance: 0,
      code: "MODEL_PLAN_REQUIRED",
      notice:
        "This model requires a paid plan. Upgrade your plan to chat with paid models.",
      reads: ["capacity", "daily", "allowlist"],
    },
    {
      name: "restricted Auto cannot bypass model gate",
      enabled: true,
      reason: null,
      count: 5,
      config: "deepseek/deepseek-v4.1-flash",
      modelId: "auto",
      balance: 100,
      code: "MODEL_PLAN_REQUIRED",
      notice:
        "This model requires a paid plan. Upgrade your plan to chat with paid models.",
      reads: ["capacity", "daily", "allowlist"],
    },
    {
      name: "valid selected Free model still requires positive balance",
      enabled: true,
      reason: null,
      count: 5,
      config: "deepseek/deepseek-v4.1-flash",
      modelId: "deepseek/deepseek-v4.1-flash",
      balance: 0,
      code: "PLAN_BALANCE_EXHAUSTED",
      notice:
        "Your free tier allowance has ended. Please upgrade your plan to continue using Entry.",
      reads: ["capacity", "daily", "allowlist"],
    },
  ])("model eligibility parity: $name", async (fixture) => {
    testBillingPlan = "free";
    testFreeGateEnabled = fixture.enabled;
    testFreeGateReason = fixture.reason;
    testFreeDailyMessageCount = fixture.count;
    testFreeModelConfig = fixture.config;
    testChatRecord.modelId = fixture.modelId;
    testBalanceCents = fixture.balance;
    await runAgentWorkflow(
      makeOptions({
        inputMessagesPersisted: true,
        selectedModelId: undefined,
        modelId: undefined,
      }),
    );
    expect(agentStreamAttempts).toBe(0);
    expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
    expect(spies.persistUserMessage).not.toHaveBeenCalled();
    expect(
      spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[1],
    ).toMatchObject({
      metadata: { turnErrorCode: fixture.code },
      parts: [{ type: "text", text: fixture.notice }],
    });
    expect(modelEligibilityReads).toEqual([...fixture.reads]);
  });

  test.each([
    {
      name: "primary free model selected for null request",
      plan: "free" as const,
      config: " fixture/model-a, fixture/model-b ",
      modelId: null,
      autoEnabled: true,
      admin: false,
      expected: "fixture/model-a",
      selected: "fixture/model-a",
      reads: ["capacity", "daily", "allowlist"],
    },
    {
      name: "configured second selected model preserved",
      plan: "free" as const,
      config: "fixture/model-a,fixture/model-b",
      modelId: "fixture/model-b",
      autoEnabled: true,
      admin: false,
      expected: "fixture/model-b",
      selected: "fixture/model-b",
      reads: ["capacity", "daily", "allowlist"],
    },
    {
      name: "unrestricted Free Auto enabled uses actual routing",
      plan: "free" as const,
      config: "__all__",
      modelId: "auto",
      autoEnabled: true,
      admin: false,
      expected: "gateway/latest-model",
      selected: "auto",
      reads: ["capacity", "daily", "allowlist", "auto"],
    },
    {
      name: "unrestricted Free Auto disabled retains existing fallback",
      plan: "free" as const,
      config: "__all__",
      modelId: "auto",
      autoEnabled: false,
      admin: false,
      expected: "gateway/latest-model",
      selected: "auto",
      reads: ["capacity", "daily", "allowlist", "auto"],
    },
    {
      name: "paid ignores disabled Free capacity and empty allowlist",
      plan: "pro" as const,
      config: "__none__",
      modelId: "fixture/paid",
      autoEnabled: true,
      admin: false,
      expected: "fixture/paid",
      selected: "fixture/paid",
      reads: ["allowlist"],
    },
    {
      name: "admin disregards Free eligibility while retaining selected model",
      plan: "free" as const,
      config: "__none__",
      modelId: "fixture/paid",
      autoEnabled: true,
      admin: true,
      expected: "fixture/paid",
      selected: "fixture/paid",
      reads: [],
    },
  ])("model eligibility parity: $name", async (fixture) => {
    testBillingPlan = fixture.plan;
    testAdmin = fixture.admin;
    testFreeGateEnabled = fixture.plan === "free" && !fixture.admin;
    testFreeDailyMessageCount = 5;
    testFreeModelConfig = fixture.config;
    testAutoModeEnabled = fixture.autoEnabled;
    testChatRecord.modelId = fixture.modelId;
    testBalanceCents = fixture.admin ? 0 : 100_000;
    await runAgentWorkflow(
      makeOptions({
        inputMessagesPersisted: true,
        selectedModelId: undefined,
        modelId: undefined,
      }),
    );
    expect(agentStreamAttempts).toBeGreaterThan(0);
    expect(agentStreamOptions[0]?.model).toMatchObject({
      id: fixture.expected,
    });
    const persisted =
      spies.persistAssistantMessageInternal.mock.calls.at(-1)?.[1];
    expect(persisted).toMatchObject({
      metadata: {
        selectedModelId: fixture.selected,
        modelId: fixture.expected,
      },
    });
    expect(modelEligibilityReads.slice(0, fixture.reads.length)).toEqual([
      ...fixture.reads,
    ]);
  });

  test("resolved Free subagent: allowed main cannot advertise outside-list saved subagent", async () => {
    testBillingPlan = "free";
    testFreeModelConfig = "fixture/free";
    testChatRecord.modelId = "fixture/free";
    testPreferences.defaultSubagentModelId = "fixture/paid";
    await runAgentWorkflow(
      makeOptions({
        inputMessagesPersisted: true,
        selectedModelId: undefined,
        modelId: undefined,
      }),
    );
    expect(agentStreamOptions[0]?.model).toMatchObject({ id: "fixture/free" });
    // Intended invariant: absent subagent means actual SDK falls back to
    // allowed main; explicit selection is allowed only when concrete allowed.
    expect(agentStreamOptions[0]?.subagentModel).toBeUndefined();
  });
  test("resolved Free subagent: disabled allowed preference cannot resolve outside-list fallback", async () => {
    testBillingPlan = "free";
    testFreeModelConfig = "fixture/free,fixture/disabled-free";
    testChatRecord.modelId = "fixture/free";
    testPreferences.defaultSubagentModelId = "fixture/disabled-free";
    testDisabledModels.add("fixture/disabled-free");
    await runAgentWorkflow(
      makeOptions({
        inputMessagesPersisted: true,
        selectedModelId: undefined,
        modelId: undefined,
      }),
    );
    expect(agentStreamOptions[0]?.model).toMatchObject({ id: "fixture/free" });
    expect(agentStreamOptions[0]?.subagentModel).toBeUndefined();
  });
  test("resolved Free subagent: public role pin outside list falls back to allowed main", async () => {
    testBillingPlan = "free";
    testFreeModelConfig = "fixture/free";
    testChatRecord.modelId = "fixture/free";
    await runAgentWorkflow(
      makeOptions({
        inputMessagesPersisted: true,
        selectedModelId: undefined,
        modelId: undefined,
        teamRoleModels: { executor: "fixture/paid" },
      }),
    );
    expect(agentStreamOptions[0]?.model).toMatchObject({ id: "fixture/free" });
    expect(agentStreamOptions[0]?.teamRoleModels).toEqual({
      executor: "fixture/free",
    });
  });

  test("resolved Free subagent: disabled allowed choice can keep an explicitly allowed concrete fallback", async () => {
    testBillingPlan = "free";
    testFreeModelConfig =
      "fixture/free,fixture/disabled-free,gateway/latest-model";
    testChatRecord.modelId = "fixture/free";
    testPreferences.defaultSubagentModelId = "fixture/disabled-free";
    testDisabledModels.add("fixture/disabled-free");
    await runAgentWorkflow(
      makeOptions({
        inputMessagesPersisted: true,
        selectedModelId: undefined,
        modelId: undefined,
      }),
    );
    expect(agentStreamOptions[0]?.model).toMatchObject({ id: "fixture/free" });
    expect(agentStreamOptions[0]?.subagentModel).toMatchObject({
      id: "gateway/latest-model",
    });
  });

  test.each([
    {
      name: "allowed Free child",
      plan: "free",
      config: "fixture/free,fixture/paid",
      admin: false,
    },
    {
      name: "unrestricted Free child",
      plan: "free",
      config: "__all__",
      admin: false,
    },
    { name: "paid child", plan: "pro", config: "__none__", admin: false },
    { name: "admin child", plan: "free", config: "__none__", admin: true },
  ] as const)(
    "resolved Free subagent: $name stays selected",
    async (fixture) => {
      testBillingPlan = fixture.plan;
      testFreeModelConfig = fixture.config;
      testAdmin = fixture.admin;
      testChatRecord.modelId = "fixture/free";
      testPreferences.defaultSubagentModelId = "fixture/paid";
      await runAgentWorkflow(
        makeOptions({
          inputMessagesPersisted: true,
          selectedModelId: undefined,
          modelId: undefined,
        }),
      );
      expect(agentStreamOptions[0]?.model).toMatchObject({
        id: "fixture/free",
      });
      expect(agentStreamOptions[0]?.subagentModel).toMatchObject({
        id: "fixture/paid",
      });
    },
  );
  test("resolved Free model: actual disabled-request resolver returns outside-list fallback but workflow must reject before inference", async () => {
    testBillingPlan = "free";
    testFreeModelConfig = "fixture/free";
    testChatRecord.modelId = "fixture/free";
    testDisabledModels.add("fixture/free");
    const { resolveChatModelSelection } =
      await import("@/app/api/chat/_lib/model-selection");
    const realFallback = await resolveChatModelSelection({
      selectedModelId: "fixture/free",
      missingModelLabel: "Selected model",
    });
    expect(realFallback.id).toBe("gateway/latest-model");
    await runAgentWorkflow(
      makeOptions({
        inputMessagesPersisted: true,
        selectedModelId: undefined,
        modelId: undefined,
      }),
    );
    // The legacy workflow selected the outside-list gateway model here. The
    // controlled agent stream exposes its exact provider selection, with no
    // real inference or sandbox creation by this fixture.
    expect(agentStreamOptions.map((o) => o.model)).toEqual([]);
    expect(agentStreamAttempts).toBe(0);
    expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
    expect(
      spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[1],
    ).toMatchObject({
      metadata: { turnErrorCode: "MODEL_PLAN_REQUIRED" },
      parts: [
        syntheticTerminalTextPart(
          createSyntheticTerminalTextReceipt(
            "wrun_test-123",
            "setup-blocked",
            "This model requires a paid plan. Upgrade your plan to chat with paid models.",
          ),
        ),
      ],
    });
  });

  test("resolved Free model: configured Auto cannot use concrete outside-list model", async () => {
    testBillingPlan = "free";
    testFreeModelConfig = "auto,fixture/free";
    testChatRecord.modelId = "auto";
    testAutoModeEnabled = true;
    await runAgentWorkflow(
      makeOptions({
        inputMessagesPersisted: true,
        selectedModelId: undefined,
        modelId: undefined,
      }),
    );
    expect(agentStreamOptions.map((o) => o.model)).toEqual([]);
    expect(agentStreamAttempts).toBe(0);
    expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
    expect(
      spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[1],
    ).toMatchObject({ metadata: { turnErrorCode: "MODEL_PLAN_REQUIRED" } });
  });

  test.each([
    {
      name: "explicitly configured alternate",
      plan: "free" as const,
      admin: false,
      config: "fixture/free,gateway/latest-model",
    },
    {
      name: "unrestricted Free",
      plan: "free" as const,
      admin: false,
      config: "__all__",
    },
    {
      name: "paid",
      plan: "pro" as const,
      admin: false,
      config: "fixture/free",
    },
    {
      name: "admin",
      plan: "free" as const,
      admin: true,
      config: "fixture/free",
    },
  ])(
    "resolved Free model: $name preserves existing alternate resolution",
    async (fixture) => {
      testBillingPlan = fixture.plan;
      testAdmin = fixture.admin;
      testFreeModelConfig = fixture.config;
      testChatRecord.modelId = "fixture/free";
      testDisabledModels.add("fixture/free");
      await runAgentWorkflow(
        makeOptions({
          inputMessagesPersisted: true,
          selectedModelId: undefined,
          modelId: undefined,
        }),
      );
      expect(agentStreamAttempts).toBeGreaterThan(0);
      expect(agentStreamOptions[0]?.model).toMatchObject({
        id: "gateway/latest-model",
      });
    },
  );

  test("credit policy parity: a purchased-credit balance bypasses paid pacing but not exhausted overall balance", async () => {
    testBillingPlan = "builder_monthly";
    testUsageWindowCents = 100_000;
    testPurchasedCreditCents = 1;
    await runAgentWorkflow(makeOptions());
    expect(agentStreamAttempts).toBeGreaterThan(0);
    expect(spies.resolveChatSandboxRuntime).toHaveBeenCalled();
  });

  test("credit policy parity: purchased credits do not bypass exhausted total balance", async () => {
    testBillingPlan = "builder_monthly";
    testUsageWindowCents = 100_000;
    testPurchasedCreditCents = 1;
    testBalanceCents = 0;
    await runAgentWorkflow(makeOptions());
    expect(agentStreamAttempts).toBe(0);
    expect(
      spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[1],
    ).toMatchObject({ metadata: { turnErrorCode: "PLAN_BALANCE_EXHAUSTED" } });
  });

  test("credit policy parity: admin bypasses paid pacing and exhausted balance", async () => {
    testAdmin = true;
    testBillingPlan = "builder_monthly";
    testUsageWindowCents = 100_000;
    testBalanceCents = 0;
    await runAgentWorkflow(makeOptions());
    expect(agentStreamAttempts).toBeGreaterThan(0);
  });

  test("credit policy parity: effective Free after expiry uses real fifth-message boundary", async () => {
    // The actual expiry helper returns the effective plan before this gate;
    // this fixture stubs its returned downgraded state, not the DB mutation.
    testBillingPlan = "free";
    testChatRecord.modelId = "deepseek/deepseek-v4.1-flash";
    testFreeDailyMessageCount = 5;
    await runAgentWorkflow(makeOptions());
    expect(agentStreamAttempts).toBeGreaterThan(0);
  });

  test("credit policy parity: effective Free after expiry blocks sixth real counted message", async () => {
    testBillingPlan = "free";
    testChatRecord.modelId = "deepseek/deepseek-v4.1-flash";
    testFreeDailyMessageCount = 6;
    await runAgentWorkflow(makeOptions());
    expect(agentStreamAttempts).toBe(0);
    expect(
      spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[1],
    ).toMatchObject({
      metadata: { turnErrorCode: "FREE_DAILY_LIMIT_REACHED" },
    });
  });

  test("admin distinct sandbox capacity is not a model-start failure", async () => {
    testAdmin = true;
    testConcurrencyCode = "SANDBOX_LIMIT_REACHED";

    await runAgentWorkflow(makeOptions());
    expect(spies.resolveChatSandboxRuntime).toHaveBeenCalled();
    expect(agentStreamAttempts).toBeGreaterThan(0);
  });

  test.each([
    "PER_SANDBOX_CONCURRENCY_REACHED",
    "CHAT_RUN_CONCURRENCY_REACHED",
  ] as const)(
    "a typed admission stop preserves prior tool work and is independent of credits (%s)",
    async (code) => {
      testConcurrencyCode = code;
      const priorParts = [
        { type: "text" as const, text: "Previous work is retained." },
        {
          type: "tool-bash" as const,
          state: "output-available" as const,
          toolCallId: "prior-command",
          input: { command: "pnpm test" },
          output: { stdout: "All tests pass", exitCode: 0 },
        },
      ];
      await runAgentWorkflow(
        makeOptions({
          messages: [
            {
              id: "assistant-1",
              role: "assistant",
              parts: priorParts,
              metadata: {},
            },
          ],
        }),
      );
      expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
      expect(agentStreamAttempts).toBe(0);
      const persisted = spies.persistFinalAssistantMessage.mock
        .calls[0]?.[1] as {
        parts: unknown[];
        metadata?: { turnError?: string; turnErrorCode?: string };
      };
      expect(persisted.parts).toEqual(priorParts);
      expect(persisted.metadata).toMatchObject({
        turnError:
          code === "CHAT_RUN_CONCURRENCY_REACHED"
            ? "Up to 6 chats can run at once on your plan. Wait for one to finish."
            : "Temporary sandbox contention; retry when a slot frees.",
        turnErrorCode: code,
      });
      expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
      expect(spies.kickSandboxLifecycleStep).not.toHaveBeenCalled();
    },
  );

  test("throws when no messages provided", async () => {
    try {
      await runAgentWorkflow(makeOptions({ messages: [] }));
      expect(true).toBe(false);
    } catch (error) {
      expect((error as Error).message).toContain("at least one message");
    }
  });

  test("exits before side effects when another workflow owns the stream slot", async () => {
    spies.claimActiveStream.mockImplementationOnce(() =>
      Promise.resolve("conflict"),
    );

    await runAgentWorkflow(makeOptions());

    expect(writtenChunks).toEqual([]);
    expect(agentInputMessages).toBeUndefined();
    expect(spies.persistAssistantMessage).not.toHaveBeenCalled();
    expect(spies.clearActiveStream).not.toHaveBeenCalled();
    expect(spies.recordWorkflowUsage).not.toHaveBeenCalled();
  });

  test("unconfirmed startup claim cannot run inference or write assistant output", async () => {
    spies.claimActiveStream.mockImplementationOnce(async () => "error");
    await expect(runAgentWorkflow(makeOptions())).rejects.toThrow(
      "ownership could not be confirmed",
    );
    expect(agentStreamAttempts).toBe(0);
    expect(agentInputMessages).toBeUndefined();
    expect(writtenChunks).toEqual([]);
    expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
    expect(spies.persistAssistantMessageInternal).not.toHaveBeenCalled();
    expect(spies.persistAssistantMessage).not.toHaveBeenCalled();
    expect(spies.clearActiveStream).not.toHaveBeenCalled();
    expect(spies.recordWorkflowUsage).not.toHaveBeenCalled();
    expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledWith(
      "user-1",
      "wrun_test-123",
    );
    expect(spies.closeStream).toHaveBeenCalledTimes(1);
  });

  test.each([
    {
      name: "explicit alias",
      raw: {
        input_tokens: 100,
        output_tokens: 5,
        total_tokens: 105,
        prompt_cache_hit_tokens: 80,
      },
      expectedCost: 0.000038,
      failed: false,
    },
    {
      name: "ambiguous additive aliases",
      raw: {
        input_tokens: 100,
        output_tokens: 5,
        total_tokens: 105,
        cacheReadInputTokens: 80,
      },
      expectedCost: 0,
      failed: true,
    },
    {
      name: "contradictory aggregate aliases",
      raw: {
        input_tokens: 100,
        output_tokens: 5,
        total_tokens: 105,
        totalTokenCount: 205,
      },
      expectedCost: 0,
      failed: true,
    },
    {
      name: "raw nested cache partition exceeds total",
      raw: {
        input_tokens: 100,
        output_tokens: 5,
        total_tokens: 105,
        prompt_tokens_details: { cached_tokens: 70, cache_write_tokens: 40 },
      },
      expectedCost: 0,
      failed: true,
    },
    { name: "empty receipt", raw: {}, expectedCost: 0, failed: true },
    { name: "missing receipt", raw: undefined, expectedCost: 0, failed: true },
    {
      name: "truncated response",
      raw: undefined,
      expectedCost: 0,
      failed: true,
      truncate: true,
    },
    {
      name: "known zero",
      raw: { prompt_tokens: 0, completion_tokens: 0 },
      expectedCost: 0,
      failed: false,
    },
  ])("actual compatible wire usage accounting $name", async (scenario) => {
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Synthetic",
        modelType: "language",
        cost: { input: 1, output: 2, cache_read: 0.1 },
      },
    ];
    const originalFetch = globalThis.fetch;
    let providerCalls = 0;
    const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
    const envelope = { id: "fixture", created: 1, model: "gpt-4" };
    const body =
      frame({
        ...envelope,
        choices: [
          {
            index: 0,
            delta: { content: "Saved fixture progress" },
            finish_reason: null,
          },
        ],
      }) +
      (scenario.truncate
        ? ""
        : frame({
            ...envelope,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })) +
      (scenario.raw === undefined
        ? ""
        : frame({ ...envelope, choices: [], usage: scenario.raw })) +
      (scenario.truncate ? "" : "data: [DONE]\n\n");
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0]) => {
      expect(String(url)).toBe("https://fixture.invalid/v1/chat/completions");
      providerCalls++;
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;
    try {
      const model = sharedProvider("gpt-4", {
        protocol: "openai-chat",
        config: {
          baseURL: "https://fixture.invalid/v1",
          apiKey: "fixture-only-key",
        },
      });
      sdkStreamFixture = () =>
        realAiModule.streamText({
          model,
          prompt: "Synthetic usage receipt",
          maxRetries: 0,
          stopWhen: realAiModule.stepCountIs(1),
        });
      await runAgentWorkflow(makeOptions());
      expect(providerCalls).toBe(1);
      const final = spies.persistFinalAssistantMessage.mock.calls.at(
        -1,
      )?.[1] as WebAgentUIMessage;
      expect(final.parts).toContainEqual(
        expect.objectContaining({
          type: "text",
          text: "Saved fixture progress",
        }),
      );
      expect(
        meteredDebits.mock.calls.reduce((sum, c) => sum + c[1], 0),
      ).toBeCloseTo(scenario.expectedCost, 8);
      if (scenario.failed) {
        expect(final.metadata?.usageCostUnverified).toBe(true);
        expect(final.metadata?.turnError).toContain(
          "complete usage cost could not be verified",
        );
        expect(final.metadata?.totalMessageCost).toBeUndefined();
        expect(meteredDebits).not.toHaveBeenCalled();
        expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
        expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
      } else {
        expect(final.metadata?.usageCostUnverified).toBeUndefined();
        expect(final.metadata?.turnError).toBeUndefined();
        expect(final.metadata?.totalMessageCost).toBeCloseTo(
          scenario.expectedCost,
          8,
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  (
    [
      ["complete", 10000, 5, 0.01001],
      ["explicit-zero", 0, 5, 0.00001],
      ["missing-input", undefined, 5, 0.00001],
      ["missing-output", 10000, undefined, 0.01],
      ["missing-both", undefined, undefined, 0],
      ["known-zero", 0, 0, 0],
      ["unpriced", 10000, 5, 0],
      ["invalid-price", 10000, 5, 0],
    ] as const
  ).forEach(([name, input, output, cost]) => {
    test(`required normalized usage ${name}`, async () => {
      mockModelCostCatalog = [
        {
          id: "gpt-4",
          name: "Synthetic",
          modelType: "language",
          cost:
            name === "unpriced"
              ? undefined
              : name === "invalid-price"
                ? { input: -1, output: 2 }
                : { input: 1, output: 2 },
        },
      ];
      let providerCalls = 0;
      const model = new MockLanguageModelV3({
        modelId: "gpt-4",
        doStream: async () => {
          providerCalls++;
          return {
            stream: simulateReadableStream({
              initialDelayInMs: null,
              chunkDelayInMs: null,
              chunks: [
                { type: "stream-start", warnings: [] },
                { type: "text-start", id: "result" },
                {
                  type: "text-delta",
                  id: "result",
                  delta: "Visible verified result",
                },
                { type: "text-end", id: "result" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: {
                      total: input,
                      noCache: input,
                      cacheRead: 0,
                      cacheWrite: undefined,
                    },
                    outputTokens: { total: output, text: output, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        },
      });
      sdkStreamFixture = () =>
        realAiModule.streamText({
          model,
          prompt: "Synthetic required usage",
          stopWhen: realAiModule.stepCountIs(1),
        });
      if (name === "unpriced" || name === "invalid-price") {
        await expect(runAgentWorkflow(makeOptions())).rejects.toThrow(
          "pricing could not be verified",
        );
        expect(providerCalls).toBe(0);
        expect(meteredDebits).not.toHaveBeenCalled();
        expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
        expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
        return;
      }
      await runAgentWorkflow(makeOptions());
      expect(providerCalls).toBe(1);
      expect(
        meteredDebits.mock.calls.reduce((sum, c) => sum + c[1], 0),
      ).toBeCloseTo(cost, 8);
      const final = spies.persistFinalAssistantMessage.mock.calls.at(
        -1,
      )?.[1] as WebAgentUIMessage;
      expect(final.parts).toContainEqual(
        expect.objectContaining({
          type: "text",
          text: "Visible verified result",
        }),
      );
      if (name === "missing-both") {
        expect(final.metadata?.usageCostUnverified).toBe(true);
        expect(final.metadata?.stepBreakdown?.at(-1)?.usageCostUnverified).toBe(
          true,
        );
        expect(spies.persistAssistantMessageInternal).toHaveBeenCalledWith(
          "chat-1",
          expect.objectContaining({
            metadata: expect.objectContaining({ usageCostUnverified: true }),
          }),
          "wrun_test-123",
        );
        expect(
          writtenChunks.some(
            (chunk) =>
              chunk.type === "message-metadata" &&
              (
                chunk.messageMetadata as
                  | { usageCostUnverified?: boolean }
                  | undefined
              )?.usageCostUnverified === true,
          ),
        ).toBe(true);
        expect(final.metadata?.stepBreakdown?.at(-1)?.cost).toBeUndefined();
        expect(final.metadata?.lastStepCost).toBeUndefined();
        expect(final.metadata?.totalMessageCost).toBeUndefined();
        expect(meteredDebits).not.toHaveBeenCalled();
      }
      if (name === "known-zero") {
        expect(final.metadata?.usageCostUnverified).toBeUndefined();
        expect(final.metadata?.stepBreakdown?.at(-1)?.cost).toBe(0);
        expect(final.metadata?.lastStepCost).toBe(0);
      }
      if (input === undefined || output === undefined) {
        const notice = final.metadata?.turnError;
        expect(notice).toContain("lower bound");
        expect(spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[3]).toBe(
          "failed",
        );
        expect(spies.reconcileSessionStatusStep).toHaveBeenCalledWith(
          "session-1",
          "failed",
          expect.objectContaining({ finishReason: "usage_unverified" }),
          notice,
        );
        const usage = spies.recordWorkflowUsage.mock.calls as unknown[][];
        expect(usage.at(-1)?.[5]).toMatchObject({
          status: "failed",
          errorMessage: notice,
        });
        expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
        expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
      } else {
        expect(final.metadata?.turnError).toBeUndefined();
        expect(
          spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[3],
        ).toBeUndefined();
        expect(spies.reconcileSessionStatusStep).toHaveBeenCalledWith(
          "session-1",
          "completed",
          expect.objectContaining({ finishReason: "stop" }),
        );
        const usage = spies.recordWorkflowUsage.mock.calls as unknown[][];
        expect(usage.at(-1)?.[5]).toMatchObject({ status: "completed" });
      }
    });
  });

  (["interactive", "review", "automation"] as const)
    .flatMap((kind) =>
      (["missing-input", "unpriced", "invalid-price"] as const).map(
        (condition) => ({ kind, condition }),
      ),
    )
    .forEach(({ kind, condition }) => {
      test(`required usage tool checkpoint ${kind} ${condition}`, async () => {
        mockModelCostCatalog = [
          {
            id: "gpt-4",
            name: "Synthetic",
            modelType: "language",
            cost:
              condition === "unpriced"
                ? undefined
                : condition === "invalid-price"
                  ? { input: -1, output: 2 }
                  : { input: 1, output: 2 },
          },
        ];
        let providerCalls = 0;
        let toolCalls = 0;
        const input = condition === "missing-input" ? undefined : 10000;
        const output = 5;
        const cost = condition === "missing-input" ? 0.00001 : 0;
        const model = new MockLanguageModelV3({
          modelId: "gpt-4",
          doStream: async () => {
            providerCalls++;
            return {
              stream: simulateReadableStream({
                initialDelayInMs: null,
                chunkDelayInMs: null,
                chunks: [
                  { type: "stream-start", warnings: [] },
                  { type: "text-start", id: "result" },
                  {
                    type: "text-delta",
                    id: "result",
                    delta: "Visible verified result",
                  },
                  { type: "text-end", id: "result" },
                  {
                    type: "tool-call",
                    toolCallId: "required-fixture-call",
                    toolName: "fixture_tool",
                    input: "{}",
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage: {
                      inputTokens: {
                        total: input,
                        noCache: input,
                        cacheRead: 0,
                        cacheWrite: undefined,
                      },
                      outputTokens: {
                        total: output,
                        text: output,
                        reasoning: 0,
                      },
                    },
                  },
                ],
              }),
            };
          },
        });
        sdkStreamFixture = () =>
          realAiModule.streamText({
            model,
            prompt: "Synthetic required usage",
            stopWhen: realAiModule.stepCountIs(1),
            tools: {
              fixture_tool: realAiModule.tool({
                inputSchema: z.object({}),
                execute: async () => {
                  toolCalls++;
                  return { ok: true };
                },
              }),
            },
          });
        const options = makeOptions(
          kind === "review"
            ? { prReviewRunId: "review-test", unattended: true, maxSteps: 10 }
            : kind === "automation"
              ? {
                  automationRunId: "run-test",
                  automationId: "auto-test",
                  unattended: true,
                  maxSteps: 10,
                }
              : { maxSteps: 10 },
        );
        if (condition !== "missing-input") {
          await expect(runAgentWorkflow(options)).rejects.toThrow(
            "pricing could not be verified",
          );
          expect(toolCalls).toBe(0);
          expect(providerCalls).toBe(0);
          expect(meteredDebits).not.toHaveBeenCalled();
          expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
          expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
          return;
        }
        await runAgentWorkflow(options);
        expect(toolCalls).toBe(1);
        expect(providerCalls).toBe(1);
        expect(
          meteredDebits.mock.calls.reduce((sum, c) => sum + c[1], 0),
        ).toBeCloseTo(cost, 8);
        const final = spies.persistFinalAssistantMessage.mock.calls.at(
          -1,
        )?.[1] as WebAgentUIMessage;
        expect(final.parts).toContainEqual(
          expect.objectContaining({
            type: "text",
            text: "Visible verified result",
          }),
        );
        {
          const notice = final.metadata?.turnError;
          expect(notice).toContain("lower bound");
          expect(
            spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[3],
          ).toBe("failed");
          expect(spies.reconcileSessionStatusStep).toHaveBeenCalledWith(
            "session-1",
            "failed",
            expect.objectContaining({ finishReason: "usage_unverified" }),
            notice,
          );
          const usage = spies.recordWorkflowUsage.mock.calls as unknown[][];
          expect(usage.at(-1)?.[5]).toMatchObject({
            status: "failed",
            errorMessage: notice,
          });
          expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
          expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
        }
        expect(final.parts).toContainEqual(
          expect.objectContaining({
            type: "tool-fixture_tool",
            state: "output-available",
          }),
        );
        if (kind !== "interactive")
          expect(
            spies.finalizeAutomationOrPrReviewRunStep,
          ).toHaveBeenCalledWith(
            expect.objectContaining({
              workflowStatus: "failed",
              assistantText: "",
            }),
          );
      });
    });

  test("runtime session control reads omit unused cached diff without changing live permission or provider/tool work", async () => {
    sessionReadProbe = [];
    testSessionRecord.permissionModeOverride = "ask";
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Synthetic Gateway Model",
        modelType: "language",
        cost: { input: 1, output: 2 },
      },
    ];
    let providerCalls = 0,
      toolCalls = 0;
    const model = new MockLanguageModelV3({
      modelId: "gpt-4",
      doStream: async () => {
        const n = ++providerCalls;
        const withTool = n < 5;
        if (n === 1) testSessionRecord.permissionModeOverride = "autoAccept";
        return {
          stream: simulateReadableStream({
            initialDelayInMs: null,
            chunkDelayInMs: null,
            chunks: [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: `text-${n}` },
              { type: "text-delta", id: `text-${n}`, delta: `Output ${n}` },
              { type: "text-end", id: `text-${n}` },
              ...(withTool
                ? ([
                    {
                      type: "tool-call",
                      toolCallId: `fixture-call-${n}`,
                      toolName: "fixture_tool",
                      input: JSON.stringify({ n }),
                    },
                  ] as const)
                : []),
              {
                type: "finish",
                finishReason: {
                  unified: withTool ? "tool-calls" : "stop",
                  raw: withTool ? "tool_calls" : "stop",
                },
                usage: {
                  inputTokens: {
                    total: 10,
                    noCache: 10,
                    cacheRead: 0,
                    cacheWrite: undefined,
                  },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
              },
            ],
          }),
        };
      },
    });
    sdkStreamFixture = () =>
      realAiModule.streamText({
        model,
        prompt: "Synthetic local provider",
        stopWhen: realAiModule.stepCountIs(1),
        tools: {
          fixture_tool: realAiModule.tool({
            inputSchema: z.object({ n: z.number() }),
            execute: async ({ n }) => {
              toolCalls++;
              return { ok: true, n };
            },
          }),
        },
      });
    const start = performance.now();
    await runAgentWorkflow(makeOptions({ maxSteps: 8 }));
    const elapsed = performance.now() - start;
    const observations = sessionReadProbe!;
    console.log(
      "SESSION_CONTROL_BENCH",
      JSON.stringify({
        elapsedMs: Math.round(elapsed),
        reads: observations.length,
        full: observations.filter((r) => !r.lean).length,
        lean: observations.filter((r) => r.lean).length,
        totalReadMs: Math.round(
          observations.reduce((n, r) => n + r.elapsedMs, 0),
        ),
        providerCalls,
        toolCalls,
      }),
    );
    expect(providerCalls).toBe(5);
    expect(toolCalls).toBe(4);
    expect(sleepCalls).toHaveLength(0);
    expect(agentStreamOptions.map((o) => o.permissionMode)).toEqual([
      "ask",
      "autoAccept",
      "autoAccept",
      "autoAccept",
      "autoAccept",
    ]);
    expect(meteredDebits.mock.calls.map((c) => c[2].billingReference)).toEqual(
      [1, 2, 3, 4, 5].map((n) => `wrun_test-123:main-step:${n}`),
    );
    expect(meteredDebits.mock.calls.map((c) => c[1])).toEqual([
      0.00002, 0.00002, 0.00002, 0.00002, 0.00002,
    ]);
    const final = spies.persistFinalAssistantMessage.mock.calls.at(
      -1,
    )?.[1] as WebAgentUIMessage;
    expect(final.metadata?.totalMessageUsage).toMatchObject({
      inputTokens: 50,
      outputTokens: 25,
    });
    expect(final.metadata?.turnError).toBeUndefined();
    expect(final.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "Output 5" }),
    );
    expect(observations.length).toBeGreaterThanOrEqual(6);
    // Only the benchmark's comparison mode is configurable; production has no flag.
    if (process.env.ENTRY_LATENCY_BASELINE_FIXTURE === "1")
      expect(observations.filter((r) => r.lean)).toHaveLength(0);
    else expect(observations.filter((r) => r.lean)).toHaveLength(6);
  });

  test("run-control reads omit rich queued prompts while model/tool and billing remain unchanged", async () => {
    chatReadProbe = [];
    testChatRecord.status = "running";
    testChatRecord.activeStreamId = "wrun_test-123";
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Synthetic",
        modelType: "language",
        cost: { input: 1, output: 2 },
      },
    ];
    let providerCalls = 0,
      toolCalls = 0;
    const model = new MockLanguageModelV3({
      modelId: "gpt-4",
      doStream: async () => {
        const n = ++providerCalls,
          withTool = n < 3;
        return {
          stream: simulateReadableStream({
            initialDelayInMs: n === 1 ? 1300 : null,
            chunkDelayInMs: null,
            chunks: [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: `text-${n}` },
              { type: "text-delta", id: `text-${n}`, delta: `Output ${n}` },
              { type: "text-end", id: `text-${n}` },
              ...(withTool
                ? ([
                    {
                      type: "tool-call",
                      toolCallId: `fixture-call-${n}`,
                      toolName: "fixture_tool",
                      input: JSON.stringify({ n }),
                    },
                  ] as const)
                : []),
              {
                type: "finish",
                finishReason: {
                  unified: withTool ? "tool-calls" : "stop",
                  raw: withTool ? "tool_calls" : "stop",
                },
                usage: {
                  inputTokens: {
                    total: 10,
                    noCache: 10,
                    cacheRead: 0,
                    cacheWrite: undefined,
                  },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
              },
            ],
          }),
        };
      },
    });
    sdkStreamFixture = () =>
      realAiModule.streamText({
        model,
        prompt: "Synthetic local provider",
        stopWhen: realAiModule.stepCountIs(1),
        tools: {
          fixture_tool: realAiModule.tool({
            inputSchema: z.object({ n: z.number() }),
            execute: async ({ n }) => {
              toolCalls++;
              return { ok: true, n };
            },
          }),
        },
      });
    const start = performance.now();
    await runAgentWorkflow(makeOptions({ maxSteps: 5 }));
    const elapsed = performance.now() - start;
    const reads = chatReadProbe!;
    console.log(
      "CHAT_CONTROL_BENCH",
      JSON.stringify({
        elapsedMs: Math.round(elapsed),
        reads: reads.length,
        full: reads.filter((r) => !r.control).length,
        control: reads.filter((r) => r.control).length,
        totalReadMs: Math.round(reads.reduce((n, r) => n + r.elapsedMs, 0)),
        providerCalls,
        toolCalls,
      }),
    );
    expect(providerCalls).toBe(3);
    expect(toolCalls).toBe(2);
    expect(sleepCalls).toHaveLength(0);
    expect(monitorReleaseSpy).not.toHaveBeenCalled();
    expect(meteredDebits.mock.calls.map((c) => c[2].billingReference)).toEqual(
      [1, 2, 3].map((n) => `wrun_test-123:main-step:${n}`),
    );
    expect(meteredDebits.mock.calls.map((c) => c[1])).toEqual([
      0.00002, 0.00002, 0.00002,
    ]);
    const final = spies.persistFinalAssistantMessage.mock.calls.at(
      -1,
    )?.[1] as WebAgentUIMessage;
    expect(final.metadata?.totalMessageUsage).toMatchObject({
      inputTokens: 30,
      outputTokens: 15,
    });
    expect(final.metadata?.turnError).toBeUndefined();
    expect(final.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "Output 3" }),
    );
    expect(reads.length).toBeGreaterThanOrEqual(10);
    if (process.env.ENTRY_CANCEL_LATENCY_BASELINE_FIXTURE === "1")
      expect(reads.filter((r) => r.control)).toHaveLength(0);
    else expect(reads.filter((r) => !r.control)).toHaveLength(1);
  });

  test.each([
    {
      name: "superseded",
      status: "running",
      active: "wrun_successor",
      stops: true,
    },
    {
      name: "cancelled",
      status: "cancelled",
      active: "wrun_test-123",
      stops: true,
    },
    { name: "empty stream string", status: "running", active: "", stops: true },
    { name: "null stream", status: "running", active: null, stops: false },
  ])(
    "cooperative stop monitor preserves exact old-run release behavior: $name",
    async (fixture) => {
      chatReadProbe = [];
      testChatRecord.status = "running";
      testChatRecord.activeStreamId = "wrun_test-123";
      mockModelCostCatalog = [
        {
          id: "gpt-4",
          name: "Synthetic",
          modelType: "language",
          cost: { input: 1, output: 2 },
        },
      ];
      const model = new MockLanguageModelV3({
        modelId: "gpt-4",
        doStream: async () => {
          testChatRecord.activeStreamId = fixture.active;
          testChatRecord.status = fixture.status;
          return {
            stream: simulateReadableStream({
              initialDelayInMs: 1600,
              chunkDelayInMs: null,
              chunks: [
                { type: "stream-start", warnings: [] },
                { type: "text-start", id: "answer" },
                { type: "text-delta", id: "answer", delta: "Local result" },
                { type: "text-end", id: "answer" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: {
                      total: 10,
                      noCache: 10,
                      cacheRead: 0,
                      cacheWrite: undefined,
                    },
                    outputTokens: { total: 0, text: 0, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        },
      });
      sdkStreamFixture = () =>
        realAiModule.streamText({
          model,
          prompt: "Synthetic local provider",
          stopWhen: realAiModule.stepCountIs(1),
        });
      await runAgentWorkflow(makeOptions({ maxSteps: 3 }));
      expect(agentStreamAttempts).toBe(1);
      if (fixture.stops)
        expect(monitorReleaseSpy).toHaveBeenCalledWith(
          "user-1",
          "wrun_test-123",
        );
      else expect(monitorReleaseSpy).not.toHaveBeenCalled();
      expect(monitorReleaseSpy.mock.calls).not.toContainEqual([
        "user-1",
        "wrun_successor",
      ]);
      if (fixture.stops)
        expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
      else {
        const final = spies.persistFinalAssistantMessage.mock.calls.at(
          -1,
        )?.[1] as WebAgentUIMessage;
        expect(final.parts).toContainEqual(
          expect.objectContaining({ type: "text", text: "Local result" }),
        );
      }
      expect(sleepCalls).toHaveLength(0);
    },
  );

  test("real SDK receipts preserve completed tool work and the continuation reply", async () => {
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Synthetic Gateway Model",
        modelType: "language",
        cost: { input: 1, output: 2, cache_read: 0.25, cache_write: 1.25 },
      },
    ];
    let providerCalls = 0;
    let toolCalls = 0;
    const model = new MockLanguageModelV3({
      modelId: "gpt-4",
      doStream: async () => {
        providerCalls++;
        const withTool = providerCalls === 1;
        return {
          stream: simulateReadableStream({
            initialDelayInMs: null,
            chunkDelayInMs: null,
            chunks: [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: `text-${providerCalls}` },
              {
                type: "text-delta",
                id: `text-${providerCalls}`,
                delta: withTool ? "Before tool" : "After tool",
              },
              { type: "text-end", id: `text-${providerCalls}` },
              ...(withTool
                ? ([
                    {
                      type: "tool-call",
                      toolCallId: "fixture-receipt-call",
                      toolName: "fixture_tool",
                      input: "{}",
                    },
                  ] as const)
                : []),
              {
                type: "finish",
                finishReason: {
                  unified: withTool ? "tool-calls" : "stop",
                  raw: withTool ? "tool_calls" : "stop",
                },
                usage: {
                  inputTokens: {
                    total: 10,
                    noCache: 8,
                    cacheRead: 2,
                    cacheWrite: undefined,
                  },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
                providerMetadata: { gateway: { cacheWriteTokens: 3 } },
              },
            ],
          }),
        };
      },
    });
    sdkStreamFixture = () =>
      realAiModule.streamText({
        model,
        prompt: "Synthetic local provider",
        stopWhen: realAiModule.stepCountIs(1),
        tools: {
          fixture_tool: realAiModule.tool({
            inputSchema: z.object({}),
            execute: async () => {
              toolCalls++;
              return { ok: true };
            },
          }),
        },
      });
    await runAgentWorkflow(makeOptions({ maxSteps: 3 }));
    expect(providerCalls).toBe(2);
    expect(toolCalls).toBe(1);
    expect(sleepCalls).toHaveLength(0);
    const final = spies.persistFinalAssistantMessage.mock.calls.at(
      -1,
    )?.[1] as WebAgentUIMessage;
    expect(final.metadata?.turnError).toBeUndefined();
    expect(
      final.metadata?.stepBreakdown?.map((step) => step.toolCallNames),
    ).toEqual([["fixture_tool"], []]);
    expect(final.metadata?.totalMessageUsage).toMatchObject({
      inputTokens: 20,
      outputTokens: 10,
    });
    expect(final.parts).toContainEqual(
      expect.objectContaining({
        type: "tool-fixture_tool",
        state: "output-available",
      }),
    );
    expect(final.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "After tool" }),
    );
    expect(meteredDebits).toHaveBeenCalledTimes(2);
  });

  test.each([false, true])(
    "real reasoning-only SDK receipt uses bounded empty-output retry (persistent=%s)",
    async (persistent) => {
      let providerCalls = 0;
      const model = new MockLanguageModelV3({
        modelId: "gpt-4",
        doStream: async () => {
          providerCalls++;
          const reasoningOnly = persistent || providerCalls === 1;
          return {
            stream: simulateReadableStream({
              initialDelayInMs: null,
              chunkDelayInMs: null,
              chunks: [
                { type: "stream-start", warnings: [] },
                ...(reasoningOnly
                  ? ([
                      { type: "reasoning-start", id: "analysis" },
                      {
                        type: "reasoning-delta",
                        id: "analysis",
                        delta: "Synthetic internal token",
                      },
                      { type: "reasoning-end", id: "analysis" },
                    ] as const)
                  : ([
                      { type: "text-start", id: "reply" },
                      {
                        type: "text-delta",
                        id: "reply",
                        delta: "Recovered reply",
                      },
                      { type: "text-end", id: "reply" },
                    ] as const)),
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: {
                      total: 10,
                      noCache: 10,
                      cacheRead: 0,
                      cacheWrite: 0,
                    },
                    outputTokens: {
                      total: 5,
                      text: reasoningOnly ? 0 : 5,
                      reasoning: reasoningOnly ? 5 : 0,
                    },
                  },
                },
              ],
            }),
          };
        },
      });
      sdkStreamFixture = () =>
        realAiModule.streamText({
          model,
          prompt: "Synthetic local provider",
          stopWhen: realAiModule.stepCountIs(1),
        });
      if (persistent) {
        await expect(runAgentWorkflow(makeOptions())).rejects.toThrow(
          /empty response/i,
        );
        expect(providerCalls).toBe(3);
        expect(sleepCalls).toHaveLength(2);
      } else {
        await runAgentWorkflow(makeOptions());
        expect(providerCalls).toBe(2);
        expect(sleepCalls).toHaveLength(1);
        const final = spies.persistFinalAssistantMessage.mock.calls.at(
          -1,
        )?.[1] as WebAgentUIMessage;
        expect(final.metadata?.turnError).toBeUndefined();
        expect(final.parts).toContainEqual(
          expect.objectContaining({ type: "text", text: "Recovered reply" }),
        );
      }
    },
  );

  test.each(["valid", "missing", "malformed", "override", "mixed"] as const)(
    "actual Gateway route evidence stream persistence (%s)",
    async (kind) => {
      const originalFetch = globalThis.fetch;
      const priorUrl = process.env.GATEWAY_BASE_URL;
      const priorKey = process.env.GATEWAY_API_KEY;
      process.env.GATEWAY_BASE_URL = "https://fixture.invalid/v1";
      process.env.GATEWAY_API_KEY = "fixture-only";
      const expected = {
        routeIdentity: `gre1_route_${"a".repeat(64)}`,
        revision: `gre1_rev_${"b".repeat(64)}`,
        tariffIdentity: `gre1_tariff_${"c".repeat(64)}`,
      };
      const headers = {
        "content-type": "text/event-stream",
        "x-gateway-route-identity": expected.routeIdentity,
        "x-gateway-route-revision": expected.revision,
        ...(kind === "missing"
          ? {}
          : {
              "x-gateway-tariff-identity":
                kind === "malformed"
                  ? expected.tariffIdentity + ", forged"
                  : expected.tariffIdentity,
            }),
        "x-unrelated-private-header": "DO-NOT-PERSIST-FIXTURE",
      };
      mockModelCostCatalog = [
        {
          id: "gpt-4",
          name: "Fixture",
          modelType: "language",
          cost: { input: 1, output: 2 },
        },
      ];
      mockAvailableLanguageModels = [
        {
          ...mockModelCostCatalog[0]!,
          protocols: ["openai-chat"],
        },
      ];
      let requests = 0;
      let sdkStepsPromise:
        | PromiseLike<
            ReadonlyArray<{ response: { headers?: Record<string, string> } }>
          >
        | undefined;
      const chunk = {
        id: "fixture",
        object: "chat.completion.chunk",
        model: "gpt-4",
        created: 1,
      };
      const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
        expect(String(input)).toBe(
          kind === "override"
            ? "https://override.invalid/v1/chat/completions"
            : "https://fixture.invalid/v1/chat/completions",
        );
        requests++;
        const toolStep = kind === "mixed" && requests === 1;
        return new Response(
          [
            frame({
              ...chunk,
              choices: [
                {
                  index: 0,
                  delta: toolStep
                    ? {
                        role: "assistant",
                        tool_calls: [
                          {
                            index: 0,
                            id: "fixture-call",
                            type: "function",
                            function: { name: "fixture_tool", arguments: "{}" },
                          },
                        ],
                      }
                    : { role: "assistant", content: "Fixture receipt" },
                  finish_reason: null,
                },
              ],
            }),
            frame({
              ...chunk,
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: toolStep ? "tool_calls" : "stop",
                },
              ],
            }),
            frame({
              ...chunk,
              choices: [],
              usage: {
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15,
              },
            }),
            "data: [DONE]\n\n",
          ].join(""),
          {
            headers:
              kind === "mixed" && requests === 2
                ? { "content-type": "text/event-stream" }
                : headers,
          },
        );
      }) as typeof fetch;
      sdkStreamFixture = () => {
        const selection = agentStreamOptions.at(-1)?.model as {
          id: string;
          gatewayConfig?: { baseURL: string; apiKey: string };
        };
        const model = sharedProvider(selection.id, {
          protocol: "openai-chat",
          config: selection.gatewayConfig,
        });
        const result = realAiModule.streamText({
          model,
          prompt: "Fixture",
          maxRetries: 0,
          stopWhen: realAiModule.stepCountIs(kind === "mixed" ? 2 : 1),
          tools: {
            fixture_tool: realAiModule.tool({
              inputSchema: z.object({}),
              execute: async () => ({ ok: true }),
            }),
          },
        });
        sdkStepsPromise = result.steps;
        return result;
      };
      try {
        await runAgentWorkflow(
          makeOptions(
            kind === "override"
              ? {
                  agentOptions: {
                    model: {
                      id: "gpt-4",
                      gatewayConfig: {
                        baseURL: "https://override.invalid/v1",
                        apiKey: "fixture-only",
                      },
                    },
                  },
                }
              : {},
          ),
        );
        expect(requests).toBe(kind === "mixed" ? 2 : 1);
        const sdkSteps = await sdkStepsPromise!;
        expect(
          sdkSteps[0]?.response.headers?.["x-gateway-route-identity"],
        ).toBe(expected.routeIdentity);
        if (kind === "mixed") {
          expect(sdkSteps).toHaveLength(2);
          expect(
            sdkSteps[1]?.response.headers?.["x-gateway-route-identity"],
          ).toBeUndefined();
        }
        const checkpoint = spies.persistAssistantMessageInternal.mock.calls.at(
          -1,
        )?.[1] as WebAgentUIMessage;
        const final = spies.persistFinalAssistantMessage.mock.calls.at(
          -1,
        )?.[1] as WebAgentUIMessage;
        for (const message of [checkpoint, final]) {
          const step = message.metadata?.stepBreakdown?.[0];
          expect(step?.gatewayRouteEvidence).toEqual(
            kind === "valid" || kind === "mixed" ? expected : undefined,
          );
          if (kind === "mixed") {
            expect(message.metadata?.stepBreakdown).toHaveLength(2);
            expect(
              message.metadata?.stepBreakdown?.[1]?.gatewayRouteEvidence,
            ).toBeUndefined();
          }
          expect(step?.cost).toBeCloseTo(0.00002, 8);
          expect(JSON.stringify(message)).not.toContain(
            "DO-NOT-PERSIST-FIXTURE",
          );
          expect(JSON.stringify(message)).not.toContain("fixture-only");
        }
        expect(
          meteredDebits.mock.calls.reduce((sum, c) => sum + c[1], 0),
        ).toBeCloseTo(kind === "mixed" ? 0.00004 : 0.00002, 8);
      } finally {
        globalThis.fetch = originalFetch;
        if (priorUrl === undefined) delete process.env.GATEWAY_BASE_URL;
        else process.env.GATEWAY_BASE_URL = priorUrl;
        if (priorKey === undefined) delete process.env.GATEWAY_API_KEY;
        else process.env.GATEWAY_API_KEY = priorKey;
      }
    },
  );

  test.each([false, true])(
    "actual OpenAI-compatible wire missing finish_reason after reasoning uses bounded recovery (persistent=%s)",
    async (persistent) => {
      let requests = 0;
      const nativeFetch = globalThis.fetch;
      const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
      const model = sharedProvider("hy4-flash", {
        protocol: "openai-chat",
        config: {
          baseURL: "https://fixture.invalid/v1",
          apiKey: "fixture-only",
        },
      });
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
        expect(String(input)).toBe(
          "https://fixture.invalid/v1/chat/completions",
        );
        requests++;
        const missing = persistent || requests === 1;
        const chunk = {
          id: "fixture",
          object: "chat.completion.chunk",
          model: "hy4-flash",
          created: 1,
        };
        const body = [
          frame({
            ...chunk,
            choices: [
              {
                index: 0,
                delta: missing
                  ? {
                      role: "assistant",
                      reasoning_content: "Synthetic reasoning",
                    }
                  : { role: "assistant", content: "Recovered reply" },
                finish_reason: null,
              },
            ],
          }),
          ...(missing
            ? []
            : [
                frame({
                  ...chunk,
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                }),
              ]),
          frame({
            ...chunk,
            choices: [],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
            },
          }),
          "data: [DONE]\n\n",
        ].join("");
        return new Response(body, {
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch;
      sdkStreamFixture = () =>
        realAiModule.streamText({
          model,
          prompt: "Synthetic fixture",
          maxRetries: 0,
          stopWhen: realAiModule.stepCountIs(1),
        });
      try {
        if (persistent) {
          await expect(runAgentWorkflow(makeOptions())).rejects.toThrow(
            /empty response/i,
          );
          expect(requests).toBe(3);
          expect(sleepCalls).toHaveLength(2);
        } else {
          await runAgentWorkflow(makeOptions());
          expect(requests).toBe(2);
          expect(sleepCalls).toHaveLength(1);
          const final = spies.persistFinalAssistantMessage.mock.calls.at(
            -1,
          )?.[1] as WebAgentUIMessage;
          expect(final.parts).toContainEqual(
            expect.objectContaining({ type: "text", text: "Recovered reply" }),
          );
        }
      } finally {
        globalThis.fetch = nativeFetch;
      }
    },
  );

  test.each([
    "visible text",
    "partial tool input",
    "completed tool",
    "explicit raw reason",
    "unsettled prior tool",
    "user cancellation",
  ] as const)("missing finish reason never retries %s", async (kind) => {
    agentFinishReason = "other";
    agentRawFinishReason =
      kind === "explicit raw reason" ? "provider_other" : undefined;
    agentAssistantParts = [];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    const finish = {
      type: "finish-step",
      finishReason: "other",
      rawFinishReason: agentRawFinishReason,
      usage: agentTotalUsage,
    };
    const start = { type: "start-step" };
    let options = makeOptions();
    if (kind === "visible text") {
      agentAssistantParts = [{ type: "text", text: "Visible work" }];
      agentStreamParts = [
        start,
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "Visible work" },
        { type: "text-end", id: "t" },
        finish,
      ];
    } else if (kind === "partial tool input") {
      // The receipt fails to reconstruct the incomplete tool. A partial UI
      // input chunk is still evidence that the request must not replay.
      agentStreamParts = [
        start,
        {
          type: "tool-input-start",
          toolCallId: "partial",
          toolName: "fixture_tool",
        },
        {
          type: "tool-input-delta",
          toolCallId: "partial",
          inputTextDelta: "{",
        },
        finish,
      ];
    } else if (kind === "completed tool") {
      agentAssistantParts = [
        {
          type: "tool-fixture_tool",
          toolCallId: "completed",
          state: "output-available",
          input: {},
          output: { ok: true },
        },
      ];
      agentStreamParts = [
        start,
        {
          type: "tool-input-available",
          toolCallId: "completed",
          toolName: "fixture_tool",
          input: {},
        },
        {
          type: "tool-output-available",
          toolCallId: "completed",
          output: { ok: true },
        },
        finish,
      ];
    } else if (kind === "unsettled prior tool") {
      const previous = {
        id: "assistant-1",
        role: "assistant" as const,
        parts: [
          {
            type: "tool-fixture_tool",
            toolCallId: "uncertain",
            state: "input-streaming",
            input: {},
          },
        ],
      };
      options = makeOptions({ messages: [previous] });
      agentAssistantParts = previous.parts;
      agentStreamParts = [start, finish];
    } else {
      agentStreamParts = [start, finish];
    }
    if (kind === "user cancellation") {
      onAgentAttempt = () => {
        runStatus = "cancelled";
      };
    }
    await runAgentWorkflow(options);
    expect(agentStreamAttempts).toBe(1);
    expect(sleepCalls).toHaveLength(0);
  });

  test("actual compatible wire missing finish reason after a completed tool never replays it", async () => {
    const nativeFetch = globalThis.fetch;
    let providerCalls = 0,
      toolCalls = 0;
    const model = sharedProvider("hy4-flash", {
      protocol: "openai-chat",
      config: { baseURL: "https://fixture.invalid/v1", apiKey: "fixture-only" },
    });
    const chunk = {
      id: "fixture",
      object: "chat.completion.chunk",
      model: "hy4-flash",
      created: 1,
    };
    const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      expect(String(input)).toBe("https://fixture.invalid/v1/chat/completions");
      providerCalls++;
      return new Response(
        [
          frame({
            ...chunk,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "fixture-call",
                      type: "function",
                      function: { name: "fixture_tool", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
          frame({
            ...chunk,
            choices: [],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
            },
          }),
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;
    sdkStreamFixture = () =>
      realAiModule.streamText({
        model,
        prompt: "synthetic fixture",
        maxRetries: 0,
        stopWhen: realAiModule.stepCountIs(1),
        tools: {
          fixture_tool: realAiModule.tool({
            inputSchema: z.object({}),
            execute: async () => {
              toolCalls++;
              return { ok: true };
            },
          }),
        },
      });
    try {
      await runAgentWorkflow(makeOptions());
      expect(providerCalls).toBe(1);
      expect(toolCalls).toBe(1);
      expect(sleepCalls).toHaveLength(0);
      const final = spies.persistFinalAssistantMessage.mock.calls.at(
        -1,
      )?.[1] as WebAgentUIMessage;
      expect(final.parts).toContainEqual(
        expect.objectContaining({
          type: "tool-fixture_tool",
          state: "output-available",
        }),
      );
    } finally {
      globalThis.fetch = nativeFetch;
    }
  });

  test("managed review recovery never substitutes a textual answer for a verified submission", async () => {
    agentFinishReason = "other";
    agentRawFinishReason = undefined;
    agentAssistantParts = [];
    agentResponseMessages = [];
    agentResponse = { messages: [] };
    agentStreamParts = [
      { type: "start-step" },
      { type: "finish-step", finishReason: "other", usage: agentTotalUsage },
    ];
    onDurableSleep = () => {
      agentFinishReason = "stop";
      agentRawFinishReason = "stop";
      agentAssistantParts = [
        { type: "text", text: "Unverified review verdict" },
      ];
      agentResponseMessages = [
        {
          role: "assistant",
          content: [{ type: "text", text: "Unverified review verdict" }],
        },
      ];
      agentResponse = { messages: agentResponseMessages };
      agentStreamParts = [
        { type: "start-step" },
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: "Unverified review verdict" },
        { type: "text-end", id: "text" },
        {
          type: "finish-step",
          finishReason: "stop",
          rawFinishReason: "stop",
          usage: agentTotalUsage,
        },
      ];
    };
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "fixture-review",
        unattended: true,
        maxSteps: 10,
      }),
    );
    expect(agentStreamAttempts).toBe(2);
    expect(sleepCalls).toHaveLength(1);
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({ workflowStatus: "failed", assistantText: "" }),
    );
  });

  test("malformed SDK receipt collection uses observed text recovery instead of crashing", async () => {
    agentReceiptCollectionOverride = { value: undefined };
    await runAgentWorkflow(makeOptions());
    expect(agentStreamAttempts).toBe(1);
    expect(sleepCalls).toHaveLength(0);
    const final = spies.persistFinalAssistantMessage.mock.calls.at(
      -1,
    )?.[1] as WebAgentUIMessage;
    expect(final.metadata?.turnError).toBeUndefined();
    expect(final.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "Hello!" }),
    );
  });

  test("empty provider stop does not end a background turn; durable retry produces the missing reply", async () => {
    agentStreamParts = [
      { type: "start-step" },
      { type: "finish-step", finishReason: "stop", usage: agentTotalUsage },
    ];
    agentAssistantParts = [];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    onDurableSleep = () => {
      agentStreamParts = [
        { type: "text-start", id: "retry-text" },
        { type: "text-delta", id: "retry-text", delta: "Recovered reply" },
        { type: "text-end", id: "retry-text" },
      ];
      agentAssistantParts = [{ type: "text", text: "Recovered reply" }];
      agentResponseMessages = [
        {
          role: "assistant",
          content: [{ type: "text", text: "Recovered reply" }],
        },
      ];
      agentResponse = { messages: agentResponseMessages };
    };
    await runAgentWorkflow(makeOptions());
    expect(sleepCalls.length).toBe(1);
    expect(
      writtenChunks.some(
        (chunk) =>
          chunk.type === "text-delta" && chunk.delta === "Recovered reply",
      ),
    ).toBe(true);
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledTimes(1);
  });

  test("metered empty attempt carries its reported usage and cost into the next attempt and distinct debit reference", async () => {
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Priced Gateway Model",
        modelType: "language",
        cost: { input: 100, output: 300 },
      },
    ];
    const finish = {
      type: "finish-step",
      finishReason: "stop",
      usage: agentTotalUsage,
    };
    agentStreamParts = [{ type: "start-step" }, finish];
    agentAssistantParts = [];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    onDurableSleep = () => {
      agentStreamParts = [
        { type: "text-start", id: "retry" },
        { type: "text-delta", id: "retry", delta: "Recovered" },
        { type: "text-end", id: "retry" },
        finish,
      ];
      agentAssistantParts = [{ type: "text", text: "Recovered" }];
      agentResponseMessages = [
        { role: "assistant", content: [{ type: "text", text: "Recovered" }] },
      ];
      agentResponse = { messages: agentResponseMessages };
    };
    await runAgentWorkflow(makeOptions());
    expect(sleepCalls).toHaveLength(1);
    expect(
      meteredDebits.mock.calls.map((call) => call[2].billingReference),
    ).toEqual([
      "wrun_test-123:main-step:1",
      "wrun_test-123:main-step:1:retry:1",
    ]);
    expect(meteredDebits.mock.calls.map((call) => call[1])).toEqual([
      0.0025, 0.0025,
    ]);
    const recorded = spies.recordWorkflowUsage.mock.calls as unknown[][];
    expect(recorded.at(-1)?.[2]).toMatchObject({
      inputTokens: 20,
      outputTokens: 10,
    });
    const finalCalls = spies.persistFinalAssistantMessage.mock
      .calls as unknown[][];
    expect(finalCalls.at(-1)?.[1]).toMatchObject({
      metadata: {
        totalMessageCost: 0.005,
        totalMessageUsage: { inputTokens: 20, outputTokens: 10 },
      },
    });
  });

  test("reported costs of empty retries count toward turn cap and stop further attempts", async () => {
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Priced Gateway Model",
        modelType: "language",
        cost: { input: 0.4, output: 1 },
      },
    ];
    // A realistic input-only empty response: 10k tokens at $0.40/M.
    agentTotalUsage = {
      inputTokens: 10_000,
      outputTokens: 0,
      totalTokens: 10_000,
    };
    agentStreamParts = [
      { type: "start-step" },
      { type: "finish-step", finishReason: "stop", usage: agentTotalUsage },
    ];
    agentAssistantParts = [];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    // Each reported attempt costs $0.004; cumulative $0.008 rounds to
    // the existing one-cent cap. It must not schedule a third attempt.
    await runAgentWorkflow(makeOptions({ maxTurnSpendCents: 1 }));
    expect(sleepCalls).toHaveLength(1);
    expect(agentStreamAttempts).toBe(2);
    expect(meteredDebits.mock.calls.map((call) => call[1])).toEqual([
      0.004, 0.004,
    ]);
  });

  test("turn cap rejects unaffordable input before the provider is called", async () => {
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Expensive Gateway Model",
        modelType: "language",
        cost: { input: 200, output: 400 },
      },
    ];
    await runAgentWorkflow(makeOptions({ maxTurnSpendCents: 1 }));
    expect(agentStreamAttempts).toBe(0);
    expect(sleepCalls).toHaveLength(0);
    expect(meteredDebits).not.toHaveBeenCalled();
  });

  test.each([400, 180_000])(
    "turn spend preflight checks %p chars of next-step tool context before calling model",
    async (size) => {
      mockModelCostCatalog = [
        {
          id: "gpt-4",
          name: "Priced model",
          modelType: "language",
          cost: { input: 2, output: 6 },
        },
      ];
      agentTotalUsage = {
        inputTokens: 10_000,
        outputTokens: 100,
        totalTokens: 10_100,
      };
      agentFinishReason = "tool-calls";
      agentStreamParts = [
        {
          type: "finish-step",
          finishReason: "tool-calls",
          usage: agentTotalUsage,
        },
      ];
      agentResponseMessages = [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "read-1",
              toolName: "read",
              input: { path: "src" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "read-1",
              toolName: "read",
              output: { type: "text", value: "x".repeat(size) },
            },
          ],
        },
      ];
      agentResponse = { messages: agentResponseMessages };
      await runAgentWorkflow(
        makeOptions({ maxSteps: 2, maxTurnSpendCents: 10 }),
      );
      expect(agentStreamAttempts).toBe(size < 1000 ? 2 : 1);
      if (size >= 1000) expect(meteredDebits.mock.calls).toHaveLength(1);
    },
  );

  function paidRouteUnavailableError() {
    return Object.assign(
      new Error(
        "This model is unavailable for free. The paid version is available now - use this slug instead: meta/muse-ember-1.1",
      ),
      {
        name: "AI_APICallError",
        statusCode: 404,
        isRetryable: false,
        url: "https://offline.invalid/v1/chat/completions",
      },
    );
  }

  test.each([
    {
      label: "verified exhausted Gateway 502",
      status: 502,
      verified: true,
      expectedRequests: 3,
      expectedCalls: 1,
      expectedSleeps: 0,
    },
    {
      label: "generic Gateway 502",
      status: 502,
      verified: false,
      expectedRequests: 15,
      expectedCalls: 5,
      expectedSleeps: 4,
    },
    {
      label: "ordinary provider 503",
      status: 503,
      verified: false,
      expectedRequests: 15,
      expectedCalls: 5,
      expectedSleeps: 4,
    },
    {
      label: "ordinary provider 429",
      status: 429,
      verified: false,
      expectedRequests: 15,
      expectedCalls: 5,
      expectedSleeps: 4,
    },
    {
      label: "managed exhausted circuit 503",
      status: 503,
      verified: false,
      circuit: "all",
      expectedRequests: 3,
      expectedCalls: 1,
      expectedSleeps: 0,
    },
    {
      label: "mixed managed circuit and ordinary 503",
      status: 503,
      verified: false,
      circuit: "mixed",
      expectedRequests: 15,
      expectedCalls: 5,
      expectedSleeps: 4,
    },
  ])(
    "real SDK retry policy: $label",
    async ({
      status,
      verified,
      circuit,
      expectedRequests,
      expectedCalls,
      expectedSleeps,
    }) => {
      const originalFetch = globalThis.fetch;
      const originalTimer = globalThis.setTimeout;
      const originalBase = process.env.GATEWAY_BASE_URL;
      const sdkCooldowns: number[] = [];
      if (circuit) {
        process.env.GATEWAY_BASE_URL = "https://retry.fixture.invalid/v1";
        globalThis.setTimeout = Object.assign(
          (
            fn: (...args: unknown[]) => void,
            delay?: number,
            ...args: unknown[]
          ) => {
            if (delay === 30_000) sdkCooldowns.push(delay);
            return originalTimer(fn, delay === 30_000 ? 0 : delay, ...args);
          },
          { __promisify__: originalTimer.__promisify__ },
        ) as typeof setTimeout;
      }
      simulateGatewayExhaustion = true;
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url !== "https://retry.fixture.invalid/v1/responses")
            throw new Error("Unexpected external fixture request");
          gatewayFixtureRequests++;
          const requestId = `gw_1798384211787_${gatewayFixtureRequests.toString(36).padStart(6, "0")}`;
          const circuitResponse =
            circuit === "all" ||
            (circuit === "mixed" && gatewayFixtureRequests % 3 !== 2);
          return Response.json(
            {
              error: circuitResponse
                ? {
                    type: "ServiceUnavailableError",
                    message:
                      "All routes for gpt-4 are temporarily unavailable: circuit breaker open after repeated upstream failures.",
                    requestId,
                    failures: [],
                  }
                : verified
                  ? {
                      type: "UpstreamError",
                      message: "All compatible upstream routes failed.",
                      requestId,
                      failures: ["conifer: Upstream 503: unavailable"],
                    }
                  : {
                      type: "provider_error",
                      message: "Synthetic transient provider failure",
                    },
            },
            {
              status,
              headers: {
                "x-gateway-request-id": requestId,
                ...(circuit
                  ? { "retry-after": "30" }
                  : { "retry-after-ms": "1" }),
              },
            },
          );
        },
        { preconnect: () => {} },
      );
      try {
        await expect(runAgentWorkflow(makeOptions())).rejects.toThrow();
        expect(gatewayFixtureRequests).toBe(expectedRequests);
        expect(agentStreamAttempts).toBe(expectedCalls);
        expect(sleepCalls.length).toBe(expectedSleeps);
        expect(meteredDebits).not.toHaveBeenCalled();
        if (circuit) expect(sdkCooldowns).toHaveLength(expectedCalls * 2);
      } finally {
        globalThis.fetch = originalFetch;
        globalThis.setTimeout = originalTimer;
        if (originalBase === undefined) delete process.env.GATEWAY_BASE_URL;
        else process.env.GATEWAY_BASE_URL = originalBase;
      }
    },
  );

  test("verified exhaustion exposes only bounded gateway IDs and no SDK or durable provider payload", async () => {
    const originalFetch = globalThis.fetch;
    const originalError = console.error;
    const originalWarn = console.warn;
    const logs: unknown[][] = [];
    const requestMarker = "SYNTH_PRIVATE_GATEWAY_REQUEST_MARKER";
    const responseMarker = "SYNTH_PRIVATE_GATEWAY_RESPONSE_MARKER";
    const headerMarker = "SYNTH_PRIVATE_GATEWAY_HEADER_MARKER";
    let sawPrivateRequest = false;
    let caught: unknown;
    simulateGatewayExhaustion = true;
    gatewayFixturePrompt = requestMarker;
    console.error = (...args: unknown[]) => {
      logs.push(args);
    };
    console.warn = (...args: unknown[]) => {
      logs.push(args);
    };
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) !== "https://retry.fixture.invalid/v1/responses")
          throw new Error("Unexpected fixture target");
        if (String(init?.body).includes(requestMarker))
          sawPrivateRequest = true;
        gatewayFixtureRequests++;
        const requestId = `gw_1798384211787_${gatewayFixtureRequests.toString(36).padStart(6, "0")}`;
        return Response.json(
          {
            error: {
              type: "UpstreamError",
              message: "All compatible upstream routes failed.",
              requestId,
              failures: [`fixture: Upstream 503: ${responseMarker}`],
            },
          },
          {
            status: 502,
            headers: {
              "x-gateway-request-id": requestId,
              "retry-after-ms": "1",
              "x-private-fixture": headerMarker,
            },
          },
        );
      },
      { preconnect: () => {} },
    );
    try {
      try {
        await runAgentWorkflow(makeOptions());
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(sawPrivateRequest).toBe(true);
      expect(gatewayFixtureRequests).toBe(3);
      expect(agentStreamAttempts).toBe(1);
      expect(sleepCalls).toHaveLength(0);
      expect(meteredDebits).not.toHaveBeenCalled();
      const serialized = inspect(
        { logs, caught },
        { depth: 16, showHidden: true, maxStringLength: 65536 },
      );
      for (const marker of [requestMarker, responseMarker, headerMarker])
        expect(serialized.includes(marker)).toBe(false);
      const diagnostics = logs.filter(
        (args) => args[0] === "[workflow] Gateway compatible routes exhausted",
      );
      expect(diagnostics).toEqual([
        [
          "[workflow] Gateway compatible routes exhausted",
          {
            statusCode: 502,
            gatewayRequestIds: [
              "gw_1798384211787_000001",
              "gw_1798384211787_000002",
              "gw_1798384211787_000003",
            ],
          },
        ],
      ]);
      expect((caught as Error).cause).toMatchObject({ statusCode: 502 });
      expect((caught as Error).cause).not.toHaveProperty("cause");
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
      console.warn = originalWarn;
    }
  });

  test.each([502, 503])(
    "verified exhausted gateway %s after a completed tool step retains saved progress and prior metered usage",
    async (status) => {
      const originalFetch = globalThis.fetch;
      const originalTimer = globalThis.setTimeout;
      const originalBase = process.env.GATEWAY_BASE_URL;
      if (status === 503) {
        process.env.GATEWAY_BASE_URL = "https://retry.fixture.invalid/v1";
        globalThis.setTimeout = Object.assign(
          (
            fn: (...args: unknown[]) => void,
            delay?: number,
            ...args: unknown[]
          ) => originalTimer(fn, delay === 30_000 ? 0 : delay, ...args),
          { __promisify__: originalTimer.__promisify__ },
        ) as typeof setTimeout;
      }
      mockModelCostCatalog = [
        {
          id: "gpt-4",
          name: "Priced fixture",
          modelType: "language",
          cost: { input: 2, output: 6 },
        },
      ];
      agentFinishReason = "tool-calls";
      agentAssistantParts = [
        { type: "text", text: "Completed prior work" },
        {
          type: "tool-read",
          state: "output-available",
          toolCallId: "fixture-read",
          input: { path: "fixture" },
          output: { success: true },
        },
      ];
      agentStreamParts = [
        { type: "text-start", id: "progress" },
        { type: "text-delta", id: "progress", delta: "Completed prior work" },
        { type: "text-end", id: "progress" },
        {
          type: "finish-step",
          finishReason: "tool-calls",
          usage: agentTotalUsage,
        },
      ];
      agentResponseMessages = [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "fixture-read",
              toolName: "read",
              input: { path: "fixture" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "fixture-read",
              toolName: "read",
              output: { type: "json", value: { success: true } },
            },
          ],
        },
      ];
      agentResponse = { messages: agentResponseMessages };
      onAgentAttempt = (attempt) => {
        if (attempt === 2) simulateGatewayExhaustion = true;
      };
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL) => {
          if (String(input) !== "https://retry.fixture.invalid/v1/responses")
            throw new Error("Unexpected external fixture request");
          gatewayFixtureRequests++;
          const requestId = `gw_1798384211787_${gatewayFixtureRequests.toString(36).padStart(6, "0")}`;
          return Response.json(
            {
              error: {
                type:
                  status === 503 ? "ServiceUnavailableError" : "UpstreamError",
                message:
                  status === 503
                    ? "All routes for gpt-4 are temporarily unavailable: circuit breaker open after repeated upstream failures."
                    : "All compatible upstream routes failed.",
                requestId,
                failures: ["conifer: Upstream 503: unavailable"],
              },
            },
            {
              status,
              headers: {
                "x-gateway-request-id": requestId,
                ...(status === 503
                  ? { "retry-after": "30" }
                  : { "retry-after-ms": "1" }),
              },
            },
          );
        },
        { preconnect: () => {} },
      );
      try {
        await expect(
          runAgentWorkflow(makeOptions({ maxSteps: 5 })),
        ).rejects.toThrow();
        expect([
          gatewayFixtureRequests,
          agentStreamAttempts,
          sleepCalls.length,
        ]).toEqual([3, 2, 0]);
        expect(meteredDebits).toHaveBeenCalledTimes(1);
        expect(
          spies.persistAssistantMessageInternal.mock.calls.some(
            (call) =>
              JSON.stringify(call).includes("Completed prior work") &&
              JSON.stringify(call).includes("fixture-read"),
          ),
        ).toBe(true);
        expect(
          spies.persistAssistantMessage.mock.calls.some(
            (call) =>
              JSON.stringify(call).includes("Completed prior work") &&
              JSON.stringify(call).includes("fixture-read"),
          ),
        ).toBe(true);
      } finally {
        globalThis.fetch = originalFetch;
        globalThis.setTimeout = originalTimer;
        if (originalBase === undefined) delete process.env.GATEWAY_BASE_URL;
        else process.env.GATEWAY_BASE_URL = originalBase;
      }
    },
  );

  test("permanent Muse route 404 in a streamed error is not converted into no-output or retried", async () => {
    agentRawStreamError = paidRouteUnavailableError();
    await expect(runAgentWorkflow(makeOptions())).rejects.toThrow(
      "Model unavailable. Pick another model and resend.",
    );
    expect(agentStreamAttempts).toBe(1);
    expect(sleepCalls).toHaveLength(0);
    expect(meteredDebits).not.toHaveBeenCalled();
    expect(spies.persistAssistantMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({
        parts: expect.arrayContaining([
          syntheticTerminalTextPart(
            createSyntheticTerminalTextReceipt(
              "wrun_test-123",
              "setup-error",
              "Model unavailable. Pick another model and resend.",
            ),
          ),
        ]),
      }),
      "wrun_test-123",
    );
    const recorded = spies.recordWorkflowUsage.mock.calls as unknown[][];
    expect(recorded.at(-1)?.[5]).toMatchObject({
      errorMessage: expect.stringContaining("Provider HTTP 404"),
    });
    expect(JSON.stringify(writtenChunks)).not.toContain(
      "paid version is available",
    );
  });

  test("metadata stall after a later UI step retains its newer fenced checkpoint and fails the review without replay", async () => {
    agentFinishReason = "tool-calls";
    agentAssistantParts = [{ type: "text", text: "Initial review progress" }];
    agentStreamParts = [
      { type: "text-start", id: "first-text" },
      {
        type: "text-delta",
        id: "first-text",
        delta: "Initial review progress",
      },
      { type: "text-end", id: "first-text" },
      {
        type: "finish-step",
        finishReason: "tool-calls",
        usage: agentTotalUsage,
      },
    ];
    agentResponseMessages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "first",
            toolName: "github_read",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "first",
            toolName: "github_read",
            output: { type: "json", value: { ok: true } },
          },
        ],
      },
    ];
    agentResponse = { messages: agentResponseMessages };
    const laterTool = {
      type: "tool-github_read",
      toolCallId: "second",
      state: "output-available",
      input: {},
      output: { ok: true },
    };
    const oldUsage = { ...agentTotalUsage };
    onAgentAttempt = (attempt) => {
      if (attempt !== 2) return;
      agentMetadataStalls = true;
      agentSkipFinishCallback = true;
      agentFinishReason = "stop";
      agentTotalUsage = { inputTokens: 40, outputTokens: 12, totalTokens: 52 };
      agentStreamParts = [
        { type: "start-step" },
        { type: "text-start", id: "later" },
        { type: "text-delta", id: "later", delta: "New second-step progress" },
        { type: "text-end", id: "later" },
        {
          type: "tool-input-available",
          toolCallId: "second",
          toolName: "github_read",
          input: {},
        },
        {
          type: "tool-output-available",
          toolCallId: "second",
          output: { ok: true },
        },
        { type: "finish-step", finishReason: "stop", usage: agentTotalUsage },
      ];
    };
    spies.persistUnconfirmedAssistantFailureStep.mockImplementationOnce(
      async (_chatId, fallback, _runId, errorText) => {
        const old = fallback as { parts: unknown[] };
        expect(old.parts).not.toContainEqual({
          type: "text",
          text: "New second-step progress",
        });
        const current = spies.persistAssistantMessageInternal.mock.calls.at(
          -1,
        )?.[1] as {
          id: string;
          role: "assistant";
          parts: unknown[];
          metadata: Record<string, unknown>;
        };
        expect(current.parts).toContainEqual({
          type: "text",
          text: "New second-step progress",
        });
        expect(current.parts).toContainEqual(
          expect.objectContaining(laterTool),
        );
        expect(current.metadata.totalMessageUsage).toMatchObject({
          inputTokens: 50,
          outputTokens: 17,
        });
        return {
          kind: "settled",
          message: {
            ...current,
            metadata: { ...current.metadata, turnError: errorText },
          },
        };
      },
    );

    await expect(
      runAgentWorkflow(
        makeOptions({
          prReviewRunId: "review-test",
          unattended: true,
          maxSteps: 10,
        }),
      ),
    ).rejects.toThrow(
      "The run was interrupted before its last step could be confirmed.",
    );
    expect(agentStreamAttempts).toBe(2);
    expect(sleepCalls).toHaveLength(0);
    expect(spies.persistUnconfirmedAssistantFailureStep).toHaveBeenCalledTimes(
      1,
    );
    expect(spies.persistAssistantMessage).not.toHaveBeenCalled();
    expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledWith(
      "user-1",
      "wrun_test-123",
    );
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({ workflowStatus: "failed", assistantText: "" }),
    );
    const usage = spies.recordWorkflowUsage.mock.calls.at(-1) as
      | unknown[]
      | undefined;
    expect(usage?.[2]).toMatchObject(oldUsage);
    expect(usage?.[3]).toMatchObject({
      parts: expect.arrayContaining([expect.objectContaining(laterTool)]),
      metadata: expect.objectContaining({
        totalMessageUsage: expect.objectContaining({
          inputTokens: 50,
          outputTokens: 17,
        }),
      }),
    });
  }, 20_000);

  test.each(["interactive", "review"])(
    "lost-step recovery with superseded/cancelled %s ownership skips session and PR finalization",
    async (kind) => {
      agentStreamSetupError = new Error(
        'Step "runAgentStep" exceeded max retries (0 retries): attempt 1 started and never recorded a result.',
      );
      spies.persistUnconfirmedAssistantFailureStep.mockImplementationOnce(
        async () => ({ kind: "conflict", message: undefined }),
      );
      await runAgentWorkflow(
        makeOptions(
          kind === "review"
            ? { prReviewRunId: "review-stale", unattended: true }
            : {},
        ),
      );
      expect(
        spies.persistUnconfirmedAssistantFailureStep,
      ).toHaveBeenCalledTimes(1);
      expect(spies.persistAssistantMessage).not.toHaveBeenCalled();
      expect(spies.reconcileSessionStatusStep).not.toHaveBeenCalled();
      expect(spies.finalizeAutomationOrPrReviewRunStep).not.toHaveBeenCalled();
      expect(spies.notifyChatFailedStep).not.toHaveBeenCalled();
      expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledWith(
        "user-1",
        "wrun_test-123",
      );
      expect(spies.closeStream).toHaveBeenCalledTimes(1);
    },
  );

  test("lost-step recovery DB error is not proof of superseded ownership", async () => {
    agentStreamSetupError = new Error(
      'Step "runAgentStep" exceeded max retries (0 retries): attempt 1 started and never recorded a result.',
    );
    spies.persistUnconfirmedAssistantFailureStep.mockImplementationOnce(
      async () => {
        throw new Error("DB unavailable");
      },
    );
    await expect(
      runAgentWorkflow(
        makeOptions({ prReviewRunId: "review-db-error", unattended: true }),
      ),
    ).rejects.toThrow(/last step could be confirmed/);
    expect(spies.persistAssistantMessage).not.toHaveBeenCalled();
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({ workflowStatus: "failed", assistantText: "" }),
    );
  });

  test.each(["legacy", "wrapped"])(
    "generic failure recovery reads the stored %s assistant",
    async (shape) => {
      const wrapped = shape === "wrapped";
      const parts = [{ type: "text", text: "Saved live progress" }];
      const metadata = { totalMessageCost: 0.005 };
      testStoredAssistantRow = {
        id: "gen-id-1",
        role: "assistant",
        parts: wrapped
          ? { id: "gen-id-1", role: "assistant", parts, metadata }
          : parts,
        metadata,
      };
      agentStreamSetupError = paidRouteUnavailableError();
      await expect(runAgentWorkflow(makeOptions())).rejects.toThrow(
        /model unavailable/i,
      );
      expect(spies.persistAssistantMessage).toHaveBeenCalledWith(
        "chat-1",
        expect.objectContaining({
          parts,
          metadata: expect.objectContaining({
            totalMessageCost: 0.005,
            turnError: expect.stringContaining("Model unavailable"),
          }),
        }),
        "wrun_test-123",
      );
    },
  );

  test("permanent provider setup errors make one attempt without transport or durable retry", async () => {
    agentStreamSetupError = paidRouteUnavailableError();
    await expect(runAgentWorkflow(makeOptions())).rejects.toThrow(
      /model unavailable/i,
    );
    expect(agentStreamAttempts).toBe(1);
    expect(sleepCalls).toHaveLength(0);
    expect(meteredDebits).not.toHaveBeenCalled();
  });

  test("persistent provider no-output is retried twice durably, never in a nested transport loop", async () => {
    agentStreamSetupError = Object.assign(
      new Error("No output generated by provider"),
      { name: "AI_NoOutputGeneratedError" },
    );
    await expect(runAgentWorkflow(makeOptions())).rejects.toThrow(
      /empty response/i,
    );
    expect(agentStreamAttempts).toBe(3);
    expect(sleepCalls).toHaveLength(2);
    expect(meteredDebits).not.toHaveBeenCalled();
    expect(spies.persistAssistantMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({
        parts: expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: expect.stringMatching(/empty response/i),
          }),
        ]),
      }),
      "wrun_test-123",
    );
  });

  test("sends start and finish chunks to writable", async () => {
    await runAgentWorkflow(makeOptions());

    const types = writtenChunks.map((c) => c.type);
    expect(types[0]).toBe("start");
    expect(types[types.length - 1]).toBe("finish");
  });

  test("does not stream transient workspace setup status from runtime prep", async () => {
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => {
      return createResolvedChatSandboxRuntime({
        didSetupWorkspace: true,
      });
    });

    await runAgentWorkflow(makeOptions());

    expect(writtenChunks[0]).toEqual({ type: "start", messageId: "gen-id-1" });
    expect(
      writtenChunks.some((chunk) => chunk.type === "data-workspace-status"),
    ).toBe(false);
  });

  test("streams a user-visible message when workspace setup fails", async () => {
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => {
      throw new Error("Connect GitHub to access repositories");
    });

    // The rejection itself is deliberately sanitized to the generic
    // message (see toFriendlyChatErrorText's docstring in
    // lib/chat/friendly-error.ts -- raw setup-error text never escapes
    // the workflow this way). The *streamed* text and persisted message
    // below are where the real, specific "Connect GitHub..." copy is
    // asserted.
    await expect(runAgentWorkflow(makeOptions())).rejects.toThrow();

    expect(writtenChunks).toEqual(
      expect.arrayContaining([
        { type: "start", messageId: "gen-id-1" },
        {
          type: "text-start",
          id: "setup-error",
          providerMetadata: syntheticTerminalProviderMetadata(
            createSyntheticTerminalTextReceipt(
              "wrun_test-123",
              "setup-error",
              "Connect GitHub to access this repository, then try again.",
            ),
          ),
        },
        {
          type: "text-delta",
          id: "setup-error",
          delta: "Connect GitHub to access this repository, then try again.",
        },
        { type: "text-end", id: "setup-error" },
      ]),
    );
    expect(spies.persistAssistantMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({
        id: "gen-id-1",
        role: "assistant",
        parts: [
          syntheticTerminalTextPart(
            createSyntheticTerminalTextReceipt(
              "wrun_test-123",
              "setup-error",
              "Connect GitHub to access this repository, then try again.",
            ),
          ),
        ],
      }),
      "wrun_test-123",
    );
  });

  test("streams an archived-session setup message when runtime rejects", async () => {
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => {
      throw new Error("Session is archived");
    });

    // Same sanitization note as the test above -- the rejection is
    // generic; the streamed "This session is archived..." text below is
    // the real assertion.
    await expect(runAgentWorkflow(makeOptions())).rejects.toThrow();

    expect(writtenChunks).toEqual(
      expect.arrayContaining([
        {
          type: "text-delta",
          id: "setup-error",
          delta: "This session is archived. Unarchive it to continue.",
        },
      ]),
    );
  });

  test("appends a repeat-failure note when this chat already failed with the same error category", async () => {
    spies.countRecentFailuresWithCategory.mockImplementationOnce(() =>
      Promise.resolve(2),
    );
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => {
      throw new Error("boom");
    });

    await expect(runAgentWorkflow(makeOptions())).rejects.toThrow();

    expect(writtenChunks).toEqual(
      expect.arrayContaining([
        {
          type: "text-delta",
          id: "setup-error",
          delta:
            "The model request was interrupted before finishing. Send your next message or switch models if the issue persists.",
        },
      ]),
    );
    expect(spies.countRecentFailuresWithCategory).toHaveBeenCalledWith(
      "chat-1",
      "unknown",
      "wrun_test-123",
    );
  });

  test("checks provider unavailability against the effective model", async () => {
    spies.countRecentFailuresWithCategory.mockImplementationOnce(() =>
      Promise.resolve(0),
    );
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => {
      throw new Error(
        "Provider HTTP 502: All compatible upstream routes failed.",
      );
    });

    await expect(runAgentWorkflow(makeOptions())).rejects.toThrow();

    expect(spies.countRecentFailuresWithCategory).toHaveBeenCalledWith(
      "chat-1",
      "provider_unavailable",
      "wrun_test-123",
      undefined,
      "gpt-4",
    );
    expect(writtenChunks).toEqual(
      expect.arrayContaining([
        {
          type: "text-delta",
          id: "setup-error",
          delta: "Model temporarily unavailable. Try again.",
        },
      ]),
    );
  });

  test("does not append a repeat-failure note for a user-initiated abort", async () => {
    spies.countRecentFailuresWithCategory.mockImplementationOnce(() =>
      Promise.resolve(5),
    );
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => {
      throw new Error("The operation was aborted");
    });

    await expect(runAgentWorkflow(makeOptions())).rejects.toThrow();

    expect(spies.countRecentFailuresWithCategory).not.toHaveBeenCalled();
    expect(
      writtenChunks.some(
        (chunk) =>
          chunk.type === "text-delta" &&
          (chunk as { delta?: string }).delta?.includes("multiple times"),
      ),
    ).toBe(false);
  });

  test("persists assistant message after run", async () => {
    await runAgentWorkflow(makeOptions());

    expect(spies.persistAssistantMessageInternal).toHaveBeenCalledTimes(2);
    expect(spies.persistAssistantMessage).not.toHaveBeenCalled();
    const paCalls = spies.persistAssistantMessageInternal.mock
      .calls as unknown[][];
    expect(paCalls[0][0]).toBe("chat-1");
  });

  test("persists incoming messages during workflow startup", async () => {
    await runAgentWorkflow(makeOptions());

    expect(spies.persistUserMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({ id: "user-1", role: "user" }),
    );
    expect(spies.persistAssistantMessageWithToolResults).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({ id: "user-1", role: "user" }),
    );
  });

  test("records usage after run", async () => {
    await runAgentWorkflow(makeOptions());

    expect(spies.recordWorkflowUsage).toHaveBeenCalledTimes(1);
    const rwCalls = spies.recordWorkflowUsage.mock.calls as unknown[][];
    expect(rwCalls[0][0]).toBe("user-1");
    expect(rwCalls[0][1]).toBe("gpt-4");
  });

  test("persists model metadata even without a finish-step chunk", async () => {
    await runAgentWorkflow(
      makeOptions({
        selectedModelId: "variant:builtin:gpt-5.4-xhigh",
        modelId: "openai/gpt-5.4",
      }),
    );

    const persistCalls = spies.persistAssistantMessageInternal.mock
      .calls as unknown[][];
    const persistedMessage = persistCalls.at(-1)?.[1] as {
      metadata?: {
        selectedModelId?: string;
        modelId?: string;
      };
    };

    expect(persistedMessage.metadata).toMatchObject({
      selectedModelId: "variant:builtin:gpt-5.4-xhigh",
      modelId: "openai/gpt-5.4",
    });
  });

  test("streams model metadata in finish-step chunks", async () => {
    agentStreamParts = [
      {
        type: "finish-step",
        finishReason: "stop",
        rawFinishReason: "provider_stop",
        usage: agentTotalUsage,
      },
    ];

    await runAgentWorkflow(
      makeOptions({
        selectedModelId: "variant:builtin:gpt-5.4-xhigh",
        modelId: "openai/gpt-5.4",
      }),
    );

    const metadataChunks = writtenChunks.filter(
      (
        chunk,
      ): chunk is UIMessageChunk & {
        type: "message-metadata";
        messageMetadata: {
          selectedModelId?: string;
          modelId?: string;
        };
      } => chunk.type === "message-metadata",
    );

    expect(metadataChunks.at(-1)?.messageMetadata).toMatchObject({
      selectedModelId: "variant:builtin:gpt-5.4-xhigh",
      modelId: "openai/gpt-5.4",
    });

    const persistCalls = spies.persistAssistantMessageInternal.mock
      .calls as unknown[][];
    const persistedMessage = persistCalls.at(-1)?.[1] as {
      metadata?: {
        selectedModelId?: string;
        modelId?: string;
      };
    };

    expect(persistedMessage.metadata).toMatchObject({
      selectedModelId: "variant:builtin:gpt-5.4-xhigh",
      modelId: "openai/gpt-5.4",
    });
  });

  test("overwrites model metadata when resuming an assistant message", async () => {
    agentStreamParts = [
      {
        type: "finish-step",
        finishReason: "stop",
        rawFinishReason: "provider_stop",
        usage: agentTotalUsage,
      },
    ];

    await runAgentWorkflow(
      makeOptions({
        messages: [
          {
            id: "assistant-1",
            role: "assistant" as const,
            parts: [{ type: "text", text: "Need your approval" }],
            metadata: {
              selectedModelId: "variant:builtin:gpt-5.4-xhigh",
              modelId: "openai/gpt-5.4",
            },
          },
        ],
        selectedModelId: "anthropic/claude-opus-4.6",
        modelId: "anthropic/claude-opus-4.6",
      }),
    );

    const persistCalls = spies.persistAssistantMessageInternal.mock
      .calls as unknown[][];
    const persistedMessage = persistCalls.at(-1)?.[1] as {
      metadata?: {
        selectedModelId?: string;
        modelId?: string;
      };
    };

    expect(persistedMessage.metadata).toMatchObject({
      selectedModelId: "anthropic/claude-opus-4.6",
      modelId: "anthropic/claude-opus-4.6",
    });
  });

  test("managed final budget step is tool-free across a global segment offset", async () => {
    await runAgentWorkflow(
      makeOptions({
        automationRunId: "run-test",
        automationId: "auto-test",
        unattended: true,
        maxSteps: 51,
        stepOffset: 50,
      }),
    );
    expect(agentStreamOptions).toHaveLength(1);
    expect(agentStreamOptions[0]).toMatchObject({
      managedFinalStep: true,
      toolset: [],
    });
  });

  test.each(["review", "automation", "interactive"] as const)(
    "managed missing-terminal settlement: tool error with aggregate stop (%s)",
    async (kind) => {
      const progress = "Synthetic progress retained.";
      const terminalTool = {
        type: "tool-github_read",
        state: "output-error",
        toolCallId: "fixture-read",
        errorText: "Synthetic tool error",
      };
      agentFinishReason = "stop";
      agentRawFinishReason = undefined;
      agentAssistantParts = [
        { type: "step-start" },
        { type: "text", text: progress },
        terminalTool,
      ];
      agentResponseMessages = [{ role: "assistant", content: progress }];
      agentResponse = { messages: agentResponseMessages };
      agentStreamParts = [
        { type: "start-step" },
        { type: "text-start", id: "p" },
        { type: "text-delta", id: "p", delta: progress },
        { type: "text-end", id: "p" },
        {
          type: "tool-input-error",
          toolCallId: "fixture-read",
          toolName: "github_read",
          errorText: "Synthetic tool error",
        },
        { type: "finish-step", finishReason: "other", usage: agentTotalUsage },
      ];
      await runAgentWorkflow(
        makeOptions({
          maxSteps: 10,
          ...(kind === "review"
            ? { prReviewRunId: "review-missing-terminal", unattended: true }
            : kind === "automation"
              ? {
                  automationRunId: "automation-missing-terminal",
                  automationId: "automation-fixture",
                  unattended: true,
                }
              : {}),
        }),
      );
      const notice =
        "The run ended without a verified terminal result. Open the run chat for details.";
      expect(agentStreamAttempts).toBe(1);
      const call = spies.persistFinalAssistantMessage.mock.calls.at(-1);
      const persisted = call?.[1] as WebAgentUIMessage;
      expect(persisted.parts).toContainEqual(
        expect.objectContaining({ type: "text", text: progress }),
      );
      expect(persisted.parts).toContainEqual(
        expect.objectContaining(terminalTool),
      );
      if (kind === "interactive") {
        expect(call?.[3]).toBeUndefined();
        expect(persisted.metadata?.turnError).not.toBe(notice);
        expect(
          spies.finalizeAutomationOrPrReviewRunStep,
        ).not.toHaveBeenCalled();
      } else {
        expect(call?.[3]).toBe("failed");
        expect(persisted.metadata?.turnError).toBe(notice);
        expect(spies.reconcileSessionStatusStep).toHaveBeenCalledWith(
          "session-1",
          "failed",
          expect.objectContaining({ finishReason: "error" }),
          notice,
        );
        expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledTimes(
          1,
        );
        expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
          expect.objectContaining({
            workflowStatus: "failed",
            assistantText: "",
            errorMessage: notice,
          }),
        );
        const usage = spies.recordWorkflowUsage.mock.calls as unknown[][];
        expect(usage.at(-1)?.[5]).toMatchObject({
          status: "failed",
          errorMessage: notice,
        });
        expect(writtenChunks).toContainEqual(
          expect.objectContaining({
            type: "message-metadata",
            messageMetadata: expect.objectContaining({ turnError: notice }),
          }),
        );
      }
    },
  );

  test.each([
    ["typed-review", "typed", false, false],
    ["mention", "Synthetic mention reply", false, false],
    [
      "mention",
      '```json\n{"reply":"Synthetic mention reply"}\n```',
      true,
      false,
    ],
    [
      "mention",
      '```json\n{"reply":"<think>private</think>"}\n```',
      false,
      false,
    ],
    ["automation", "Outcome: Completed\nSynthetic completion", true, false],
    ["automation", "## No changes\nSynthetic check", true, false],
    ["automation", "Synthetic progress only", false, false],
    ["automation", "Outcome: Completed", false, false],
    [
      "automation",
      "Outcome: Completed\nOutcome: Blocked\nSynthetic",
      false,
      false,
    ],
    ["automation", "Outcome: Completed\n<think>private</think>", false, false],
    ["automation", "Outcome: Partial\nSynthetic partial", false, false],
    ["automation", "Outcome: Blocked\nSynthetic blocker", false, false],
    ["automation", "Outcome: Partial\nSynthetic CAS loser", false, true],
  ] as const)(
    "managed terminal contract: %s %s",
    async (kind, fixtureText, expectedSuccess, loseOwnership) => {
      if (loseOwnership)
        spies.persistFinalAssistantMessage.mockResolvedValueOnce(false);
      const text =
        kind === "typed-review"
          ? "```json\n" +
            JSON.stringify({
              verdict: "comment",
              coverage: "partial",
              summary: "Synthetic review without typed receipt",
              findings: [],
              confidence: 2,
            }) +
            "\n```"
          : fixtureText;
      const reportedFailure =
        kind === "automation" && /^Outcome: (Partial|Blocked)\n/.test(text);
      agentFinishReason = "stop";
      agentAssistantParts = [{ type: "step-start" }, { type: "text", text }];
      agentResponseMessages = [{ role: "assistant", content: text }];
      agentResponse = { messages: agentResponseMessages };
      agentStreamParts = [
        { type: "start-step" },
        { type: "text-start", id: "p" },
        { type: "text-delta", id: "p", delta: text },
        { type: "text-end", id: "p" },
        { type: "finish-step", finishReason: "stop", usage: agentTotalUsage },
      ];
      await runAgentWorkflow(
        makeOptions({
          maxSteps: 10,
          unattended: true,
          ...(kind === "automation"
            ? {
                automationRunId: "automation-valid",
                automationId: "automation-fixture",
              }
            : {
                prReviewRunId: "review-text",
                ...(kind === "mention" ? { isMentionCustomTask: true } : {}),
              }),
        }),
      );
      expect(agentStreamAttempts).toBe(1);
      const call = spies.persistFinalAssistantMessage.mock.calls.at(-1);
      const usage = spies.recordWorkflowUsage.mock.calls as unknown[][];
      if (loseOwnership) {
        expect(
          spies.finalizeAutomationOrPrReviewRunStep,
        ).not.toHaveBeenCalled();
        expect(spies.reconcileSessionStatusStep).not.toHaveBeenCalled();
        expect(usage.at(-1)?.[5]).toMatchObject({ status: "aborted" });
        return;
      }
      expect(usage.at(-1)?.[5]).toMatchObject({
        status: expectedSuccess ? "completed" : "failed",
      });
      expect(spies.reconcileSessionStatusStep.mock.calls[0]?.[1]).toBe(
        expectedSuccess ? "completed" : "failed",
      );
      const notice = reportedFailure
        ? "The automation reported a partial or blocked outcome. Open the run chat for details."
        : "The run ended without a verified terminal result. Open the run chat for details.";
      if (!expectedSuccess) {
        expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
          expect.objectContaining({
            workflowStatus: "failed",
            assistantText: reportedFailure ? text : "",
            ...(reportedFailure
              ? { automationReportedFailure: true }
              : { errorMessage: notice }),
          }),
        );
        expect(call?.[3]).toBe("failed");
        expect(call?.[1]).toMatchObject({
          metadata: { turnError: notice },
          parts: expect.arrayContaining([
            expect.objectContaining({ type: "text", text }),
          ]),
        });
      } else {
        expect(call?.[3]).toBeUndefined();
        expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
          expect.objectContaining({
            workflowStatus: "completed",
            assistantText: text,
          }),
        );
      }
    },
  );

  test("managed missing-terminal settlement: ownership conflict cannot publish or reconcile a successor", async () => {
    spies.persistFinalAssistantMessage.mockResolvedValueOnce(false);
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-lost-owner",
        unattended: true,
        maxSteps: 10,
      }),
    );
    expect(agentStreamAttempts).toBe(1);
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({
        metadata: expect.objectContaining({
          turnError: expect.stringContaining(
            "without a verified terminal result",
          ),
        }),
      }),
      "wrun_test-123",
      "failed",
    );
    expect(spies.finalizeAutomationOrPrReviewRunStep).not.toHaveBeenCalled();
    expect(spies.reconcileSessionStatusStep).not.toHaveBeenCalled();
    const usage = spies.recordWorkflowUsage.mock.calls as unknown[][];
    expect(usage.at(-1)?.[5]).toMatchObject({ status: "aborted" });
  });

  test("managed missing-terminal settlement: reconciliation retry retains exact terminal failure", async () => {
    spies.reconcileSessionStatusStep.mockResolvedValueOnce({
      reconciled: false,
      telemetryPersisted: false,
    });
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-missing-reconcile",
        unattended: true,
        maxSteps: 10,
      }),
    );
    const notice =
      "The run ended without a verified terminal result. Open the run chat for details.";
    expect(agentStreamAttempts).toBe(1);
    expect(spies.reconcileSessionStatusStep).toHaveBeenCalledTimes(2);
    expect(spies.reconcileSessionStatusStep.mock.calls[0]).toEqual([
      "session-1",
      "failed",
      expect.objectContaining({ finishReason: "error" }),
      notice,
    ]);
    expect(spies.reconcileSessionStatusStep.mock.calls[1]).toEqual([
      "session-1",
      "failed",
      undefined,
      notice,
    ]);
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledTimes(1);
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowStatus: "failed",
        assistantText: "",
        errorMessage: notice,
      }),
    );
  });

  test("managed missing-terminal settlement: tool-only partial response keeps evidence and a visible notice", async () => {
    agentFinishReason = "stop";
    agentRawFinishReason = undefined;
    const terminalTool = {
      type: "tool-github_read",
      state: "output-error",
      toolCallId: "fixture-read",
      errorText: "Synthetic tool error",
    };
    agentAssistantParts = [{ type: "step-start" }, terminalTool];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    agentStreamParts = [
      { type: "start-step" },
      {
        type: "tool-input-error",
        toolCallId: "fixture-read",
        toolName: "github_read",
        errorText: "Synthetic tool error",
      },
      { type: "finish-step", finishReason: "other", usage: agentTotalUsage },
    ];
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-tool-only",
        unattended: true,
        maxSteps: 10,
      }),
    );
    const notice =
      "The run ended without a verified terminal result. Open the run chat for details.";
    expect(agentStreamAttempts).toBe(1);
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({
        metadata: expect.objectContaining({ turnError: notice }),
        parts: expect.arrayContaining([
          expect.objectContaining(terminalTool),
          syntheticTerminalTextPart(
            createSyntheticTerminalTextReceipt(
              "wrun_test-123",
              "managed-terminal",
              notice,
            ),
          ),
        ]),
      }),
      "wrun_test-123",
      "failed",
    );
    expect(writtenChunks).toContainEqual(
      expect.objectContaining({ type: "text-delta", delta: notice }),
    );
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowStatus: "failed",
        assistantText: "",
        errorMessage: notice,
      }),
    );
  });

  test("managed review at a spent budget cannot publish text from a tool step", async () => {
    agentFinishReason = "tool-calls";
    agentRawFinishReason = "provider_tool_use";
    agentAssistantParts = [
      { type: "text", text: "Private progress, not a terminal review." },
      {
        type: "tool-github_read",
        state: "output-available",
        toolCallId: "read-1",
        input: {},
        output: {},
      },
    ];
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-test",
        unattended: true,
        maxSteps: 51,
        stepOffset: 50,
      }),
    );
    expect(agentStreamOptions[0]).toMatchObject({
      managedFinalStep: true,
      toolset: ["submit_pr_review"],
    });
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowStatus: "failed",
        assistantText: "",
        errorMessage: expect.stringContaining("execution step budget"),
      }),
    );
  });

  test.each([
    ["tool_use", 10, 0, false],
    ["tool_calls", 51, 50, false],
    ["provider-executed", 10, 0, true],
  ] as const)(
    "typed review submission ends after exactly one inference (%s)",
    async (rawFinish, maxSteps, stepOffset, spoofed) => {
      agentSkipReviewAttestation = spoofed;
      const payload = {
        verdict: "approve",
        coverage: "complete",
        confidence: 3,
        summary: "No merge-blocking issue established in the verified scope.",
        findings: [],
      };
      const receipt = {
        ok: true,
        kind: "entry-pr-review-submission-v1",
        payload,
      };
      const prefix = "Unpublished synthetic narration. ".repeat(16);
      agentFinishReason = "tool-calls";
      agentRawFinishReason = rawFinish;
      agentAssistantParts = [
        { type: "step-start" },
        { type: "text", text: prefix },
        {
          type: "tool-submit_pr_review",
          state: "output-available",
          toolCallId: "current-submission",
          input: payload,
          output: receipt,
        },
      ];
      agentResponseMessages = [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolName: "submit_pr_review",
              toolCallId: "current-submission",
              input: payload,
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolName: "submit_pr_review",
              toolCallId: "current-submission",
              output: { type: "json", value: receipt },
            },
          ],
        },
      ];
      agentResponse = { messages: agentResponseMessages };
      agentStreamParts = [
        { type: "start-step" },
        { type: "text-start", id: "preamble" },
        { type: "text-delta", id: "preamble", delta: prefix },
        { type: "text-end", id: "preamble" },
        {
          type: "finish-step",
          finishReason: "tool-calls",
          usage: agentTotalUsage,
        },
      ];
      await runAgentWorkflow(
        makeOptions({
          prReviewRunId: "review-typed",
          unattended: true,
          maxSteps,
          stepOffset,
        }),
      );
      expect(agentStreamAttempts).toBe(1);
      if (stepOffset)
        expect(agentStreamOptions[0]).toMatchObject({
          managedFinalStep: true,
          toolset: ["submit_pr_review"],
        });
      expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledTimes(
        1,
      );
      const finalized = spies.finalizeAutomationOrPrReviewRunStep.mock
        .calls[0]?.[0] as {
        workflowStatus: string;
        assistantText: string;
      };
      expect(finalized.workflowStatus).toBe(spoofed ? "failed" : "completed");
      if (spoofed) expect(finalized.assistantText).toBe("");
      else expect(finalized.assistantText).toContain(payload.summary);
      expect(finalized.assistantText).not.toContain("Unpublished synthetic");
      expect(spies.persistFinalAssistantMessage).toHaveBeenCalledTimes(1);
      const persisted = spies.persistFinalAssistantMessage.mock.calls[0]?.[1] as
        | WebAgentUIMessage
        | undefined;
      if (spoofed) {
        expect(persisted?.metadata?.reviewSubmissionDiagnostic).toEqual({
          beforeBoundary: "attestation_count",
          afterBoundary: "attestation_count",
          metadataReconstructed: false,
        });
      } else {
        expect(persisted?.metadata?.reviewSubmissionDiagnostic).toBeUndefined();
      }
    },
  );

  test.each(["local", "no-attestation", "provider-executed"] as const)(
    "typed review completed-step catch preserves only verified local receipts (%s)",
    async (mode) => {
      const payload = {
        verdict: "comment",
        coverage: "partial",
        confidence: 2,
        summary: "A verified synthetic review summary.",
        findings: [],
      };
      const receipt = {
        ok: true,
        kind: "entry-pr-review-submission-v1",
        payload,
      };
      agentPostFinishFault = true;
      agentSkipReviewAttestation = mode === "no-attestation";
      agentFinishReason = "tool-calls";
      agentRawFinishReason = "tool_use";
      agentAssistantParts = [
        { type: "step-start" },
        {
          type: "tool-submit_pr_review",
          state: "output-available",
          toolCallId: "recovered-review",
          input: payload,
          output: receipt,
        },
      ];
      agentStreamParts = [
        { type: "start-step" },
        {
          type: "tool-input-available",
          toolCallId: "recovered-review",
          toolName: "submit_pr_review",
          input: payload,
          providerExecuted: mode === "provider-executed",
        },
        {
          type: "tool-output-available",
          toolCallId: "recovered-review",
          output: receipt,
        },
        {
          type: "finish-step",
          finishReason: "tool-calls",
          rawFinishReason: "tool_use",
          usage: agentTotalUsage,
        },
      ];
      // The injected exception happens after the finish metadata and UI
      // completion callback; runAgentStep must enter its completed catch
      // projection, not its healthy SDK metadata return or retry branch.
      await runAgentWorkflow(
        makeOptions({
          prReviewRunId: "review-recovered",
          unattended: true,
          maxSteps: 10,
        }),
      );
      expect(agentPostFinishFaults).toBe(1);
      expect(agentStreamAttempts).toBe(1);
      expect(sleepCalls).toHaveLength(0);
      expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledTimes(
        1,
      );
      const finalized = spies.finalizeAutomationOrPrReviewRunStep.mock
        .calls[0]?.[0] as { workflowStatus: string; assistantText: string };
      expect(finalized.workflowStatus).toBe(
        mode === "local" ? "completed" : "failed",
      );
      if (mode === "local")
        expect(finalized.assistantText).toContain(payload.summary);
      else {
        expect(finalized.assistantText).toBe("");
        const persisted = spies.persistFinalAssistantMessage.mock
          .calls[0]?.[1] as WebAgentUIMessage;
        expect(persisted.metadata?.reviewSubmissionDiagnostic).toEqual({
          beforeBoundary: "attestation_count",
          afterBoundary: "attestation_count",
          metadataReconstructed: true,
        });
      }
    },
  );

  test("mixed-tool submission fails without another inference or publication text", async () => {
    agentFinishReason = "tool-calls";
    const payload = {
      verdict: "comment",
      coverage: "partial",
      confidence: 1,
      summary: "Incomplete.",
      findings: [],
    };
    agentAssistantParts = [
      { type: "step-start" },
      {
        type: "tool-submit_pr_review",
        state: "output-available",
        toolCallId: "current-submission",
        input: payload,
        output: { ok: true, kind: "entry-pr-review-submission-v1", payload },
      },
      {
        type: "tool-github_read",
        state: "output-available",
        toolCallId: "sibling",
        input: {},
        output: {},
      },
    ];
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-mixed",
        unattended: true,
        maxSteps: 10,
      }),
    );
    expect(agentStreamAttempts).toBe(1);
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({
        metadata: expect.objectContaining({
          turnError: expect.stringContaining("submission was invalid"),
        }),
      }),
      "wrun_test-123",
      "failed",
    );
    expect(spies.reconcileSessionStatusStep).toHaveBeenCalledWith(
      "session-1",
      "failed",
      expect.objectContaining({ finishReason: "invalid_review_submission" }),
      expect.stringContaining("submission was invalid"),
    );
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowStatus: "failed",
        assistantText: "",
        errorMessage:
          "The review submission was invalid. Nothing was posted to GitHub.",
      }),
    );
  });

  test("exhausted interactive step budget settles failed with preserved progress", async () => {
    agentFinishReason = "tool-calls";
    agentRawFinishReason = "provider_tool_use";
    agentAssistantParts = [
      { type: "text", text: "Saved work." },
      {
        type: "tool-bash",
        state: "output-available",
        toolCallId: "budget-1",
        input: {},
        output: {},
      },
    ];
    await runAgentWorkflow(makeOptions({ maxSteps: 1 }));
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        parts: expect.arrayContaining([{ type: "text", text: "Saved work." }]),
        metadata: expect.objectContaining({
          turnError: expect.stringContaining("step limit"),
          totalMessageUsage: expect.objectContaining({ inputTokens: 10 }),
        }),
      }),
      expect.any(String),
      "failed",
    );
    expect(spies.reconcileSessionStatusStep).toHaveBeenCalledWith(
      expect.any(String),
      "failed",
      expect.objectContaining({ finishReason: "max_steps" }),
      expect.stringContaining("step limit"),
    );
    expect(spies.reconcileSessionStatusStep).toHaveBeenCalledTimes(1);
    expect(writtenChunks).toContainEqual(
      expect.objectContaining({
        type: "message-metadata",
        messageMetadata: expect.objectContaining({
          turnError: expect.stringContaining("step limit"),
        }),
      }),
    );
    expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
  });

  for (const managed of [false, true]) {
    test(`resumed ${managed ? "managed" : "interactive"} turn with already spent budget fails without dispatch`, async () => {
      const priorText = "Saved work from previous segment.";
      await runAgentWorkflow(
        makeOptions({
          maxSteps: 50,
          stepOffset: 50,
          messages: [
            {
              id: "assistant-1",
              role: "assistant",
              parts: [{ type: "text", text: priorText }],
              metadata: { totalMessageUsage: { inputTokens: 40 } },
            },
          ],
          ...(managed
            ? { prReviewRunId: "review-test", unattended: true }
            : {}),
        }),
      );

      expect(agentStreamOptions).toHaveLength(0);
      expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          parts: [{ type: "text", text: priorText }],
          metadata: expect.objectContaining({
            turnError: expect.stringContaining("step limit"),
            totalMessageUsage: expect.objectContaining({ inputTokens: 40 }),
          }),
        }),
        "wrun_test-123",
        "failed",
      );
      expect(spies.reconcileSessionStatusStep).toHaveBeenCalledWith(
        expect.any(String),
        "failed",
        expect.objectContaining({ finishReason: "max_steps" }),
        expect.stringContaining("step limit"),
      );
      expect(writtenChunks).toContainEqual(
        expect.objectContaining({
          type: "message-metadata",
          messageMetadata: expect.objectContaining({
            turnError: expect.stringContaining("step limit"),
          }),
        }),
      );
      expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
      expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
      if (managed) {
        expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
          expect.objectContaining({
            workflowStatus: "failed",
            assistantText: "",
            errorMessage: expect.stringContaining("execution step budget"),
          }),
        );
      }
    });
  }

  test("final budget step with natural answer still completes", async () => {
    await runAgentWorkflow(makeOptions({ maxSteps: 1 }));
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        parts: expect.arrayContaining([{ type: "text", text: "Hello!" }]),
      }),
      expect.any(String),
    );
    expect(spies.reconcileSessionStatusStep).toHaveBeenCalledWith(
      expect.any(String),
      "completed",
      expect.objectContaining({ finishReason: "stop" }),
    );
    expect(spies.startNextQueuedWorkflowStep).toHaveBeenCalledTimes(1);
  });

  test("tool-only exhausted budget includes a durable and streamed notice", async () => {
    agentFinishReason = "tool-calls";
    agentRawFinishReason = "provider_tool_use";
    agentAssistantParts = [
      {
        type: "tool-bash",
        state: "output-available",
        toolCallId: "budget-1",
        input: {},
        output: {},
      },
    ];
    agentStreamParts = [];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    await runAgentWorkflow(makeOptions({ maxSteps: 1 }));
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        parts: expect.arrayContaining([
          expect.objectContaining({ type: "tool-bash" }),
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining("step limit"),
          }),
        ]),
        metadata: expect.objectContaining({
          turnError: expect.stringContaining("step limit"),
        }),
      }),
      expect.any(String),
      "failed",
    );
    expect(writtenChunks).toContainEqual(
      expect.objectContaining({
        type: "text-delta",
        id: "step-budget-error",
        delta: expect.stringContaining("step limit"),
      }),
    );
    const message = spies.persistFinalAssistantMessage.mock.calls.at(
      -1,
    )?.[1] as WebAgentUIMessage;
    const receipt = message.metadata?.syntheticTerminalText;
    expect(receipt?.id).toBe("wrun_test-123:step-budget");
    const partIndex = resolveSyntheticTerminalTextIndex(
      message.metadata,
      message.parts,
    );
    expect(partIndex).toBe(message.parts.length - 1);
    expect(message.parts[partIndex!]).toEqual(
      syntheticTerminalTextPart(receipt!),
    );
    expect(writtenChunks).toContainEqual(
      expect.objectContaining({
        type: "message-metadata",
        messageMetadata: expect.objectContaining({
          syntheticTerminalText: receipt,
        }),
      }),
    );
    expect(writtenChunks).toContainEqual({
      type: "text-start",
      id: "step-budget-error",
      providerMetadata: syntheticTerminalProviderMetadata(receipt!),
    });
  });

  test("model-produced sole matching step-budget sentence after tools is not marked as synthetic", async () => {
    const text =
      "This turn reached its step limit before finishing. Saved progress is available; send a follow-up to continue.";
    agentFinishReason = "tool-calls";
    agentRawFinishReason = "provider_tool_use";
    agentAssistantParts = [
      {
        type: "tool-bash",
        state: "output-available",
        toolCallId: "budget-real",
        input: {},
        output: {},
      },
      { type: "text", text },
    ];
    await runAgentWorkflow(makeOptions({ maxSteps: 1 }));
    const message = spies.persistFinalAssistantMessage.mock.calls.at(
      -1,
    )?.[1] as WebAgentUIMessage;
    expect(message.metadata).toMatchObject({
      turnError: text,
      syntheticTerminalText: null,
    });
    expect(message.parts.filter((part) => part.type === "text")).toEqual([
      { type: "text", text },
    ]);
    expect(
      resolveSyntheticTerminalTextIndex(message.metadata, message.parts),
    ).toBeUndefined();
    expect(
      writtenChunks.some(
        (part) => part.type === "text-start" && part.id === "step-budget-error",
      ),
    ).toBe(false);
  });

  test.each([false, true])(
    "pre-step compaction no-op vs unconfirmed publication (%s)",
    async (unconfirmed) => {
      mockCompactionPublicationUnconfirmed = unconfirmed;
      const messages = Array.from({ length: 61 }, (_, index) => ({
        id: "history-" + index,
        role: index % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: "History " + index }],
      }));
      await runAgentWorkflow(makeOptions({ maxSteps: 2, messages }));
      expect(agentStreamAttempts).toBe(unconfirmed ? 0 : 1);
      expect(sleepCalls).toHaveLength(0);
      if (unconfirmed) {
        expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            metadata: expect.objectContaining({
              turnError: expect.stringContaining("compaction"),
            }),
          }),
          expect.any(String),
          "failed",
        );
        expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
        expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
        expect(meteredDebits).not.toHaveBeenCalled();
      } else expect(spies.startNextQueuedWorkflowStep).toHaveBeenCalledTimes(1);
    },
  );

  test.each([false, true])(
    "context recovery no-op vs unconfirmed publication (%s)",
    async (unconfirmed) => {
      mockCompactionPublicationUnconfirmed = unconfirmed;
      let providerCalls = 0;
      const model = new MockLanguageModelV3({
        doStream: async () => {
          providerCalls++;
          throw new realAiModule.APICallError({
            message: "Maximum context length exceeded.",
            url: "https://fixture.invalid/v1/responses",
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
            data: {
              error: {
                type: "invalid_request_error",
                code: "context_length_exceeded",
                message: "Maximum context length exceeded.",
              },
            },
          });
        },
      });
      sdkStreamFixture = () =>
        realAiModule.streamText({
          model,
          prompt: "synthetic fixture only",
          maxRetries: 0,
        });
      onDurableSleep = () => {
        sdkStreamFixture = undefined;
      };
      const messages = Array.from({ length: 7 }, (_, index) => ({
        id: "small-" + index,
        role: index % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: "small history " + index }],
      }));
      await runAgentWorkflow(makeOptions({ maxSteps: 3, messages }));
      expect(providerCalls).toBe(1);
      expect(agentStreamAttempts).toBe(unconfirmed ? 1 : 2);
      expect(sleepCalls).toHaveLength(unconfirmed ? 0 : 1);
      if (unconfirmed) {
        expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            metadata: expect.objectContaining({
              turnError: expect.stringContaining("compaction"),
            }),
          }),
          expect.any(String),
          "failed",
        );
        expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
        expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
      } else expect(spies.startNextQueuedWorkflowStep).toHaveBeenCalledTimes(1);
    },
  );

  const longCompactionFixtureMessages = () => {
    return Array.from({ length: 61 }, (_, index) => ({
      id: "history-" + index,
      role: index % 2 === 0 ? "user" : "assistant",
      parts: [{ type: "text", text: "History " + index }],
    }));
  };

  test.each([false, true])(
    "pre-step compaction failure compatibility vs known lost result (%s)",
    async (lost) => {
      mockCompactionFailure = new Error(
        lost
          ? 'Step "compactAndCheckpointStep" exceeded max retries (0 retries): attempt 1 started and never recorded a result. The invocation could have hit its timeout or was stopped.'
          : "Synthetic recoverable compaction failure",
      );
      await runAgentWorkflow(
        makeOptions({ maxSteps: 2, messages: longCompactionFixtureMessages() }),
      );
      expect(agentStreamAttempts).toBe(lost ? 0 : 1);
      if (lost) {
        expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            metadata: expect.objectContaining({
              turnError: expect.stringContaining("compaction"),
            }),
          }),
          expect.any(String),
          "failed",
        );
        expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
      } else expect(spies.startNextQueuedWorkflowStep).toHaveBeenCalledTimes(1);
    },
  );

  test("unconfirmed compaction after Stop does not publish a failure or queue", async () => {
    mockCompactionPublicationUnconfirmed = true;
    onMockCompaction = () => {
      runStatus = "cancelled";
    };
    await runAgentWorkflow(
      makeOptions({ maxSteps: 2, messages: longCompactionFixtureMessages() }),
    );
    expect(agentStreamAttempts).toBe(0);
    expect(spies.persistFinalAssistantMessage).not.toHaveBeenCalled();
    expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
    expect(writtenChunks).not.toContainEqual(
      expect.objectContaining({
        type: "message-metadata",
        messageMetadata: expect.objectContaining({
          turnError: expect.stringContaining("compaction"),
        }),
      }),
    );
  });

  test("unconfirmed compaction losing final ownership does not publish failure or reconcile", async () => {
    mockCompactionPublicationUnconfirmed = true;
    spies.persistFinalAssistantMessage.mockImplementationOnce(
      async () => false,
    );
    await runAgentWorkflow(
      makeOptions({ maxSteps: 2, messages: longCompactionFixtureMessages() }),
    );
    expect(agentStreamAttempts).toBe(0);
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledTimes(1);
    expect(spies.reconcileSessionStatusStep).not.toHaveBeenCalled();
    expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
    expect(writtenChunks).not.toContainEqual(
      expect.objectContaining({
        type: "message-metadata",
        messageMetadata: expect.objectContaining({
          turnError: expect.stringContaining("compaction"),
        }),
      }),
    );
  });

  test("unconfirmed compaction after completed tool step retains metered progress and does not publish managed result", async () => {
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Priced fixture",
        modelType: "language",
        cost: { input: 2, output: 6 },
      },
    ];
    mockCompactionPublicationUnconfirmed = true;
    agentTotalUsage = {
      inputTokens: 200_000,
      outputTokens: 5,
      totalTokens: 200_005,
    };
    agentFinishReason = "tool-calls";
    agentAssistantParts = [
      { type: "text", text: "Completed prior work" },
      {
        type: "tool-read",
        state: "output-available",
        toolCallId: "fixture-read",
        input: { path: "fixture" },
        output: { success: true },
      },
    ];
    agentStreamParts = [
      { type: "text-start", id: "progress" },
      { type: "text-delta", id: "progress", delta: "Completed prior work" },
      { type: "text-end", id: "progress" },
      {
        type: "finish-step",
        finishReason: "tool-calls",
        usage: agentTotalUsage,
      },
    ];
    agentResponseMessages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "fixture-read",
            toolName: "read",
            input: { path: "fixture" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "fixture-read",
            toolName: "read",
            output: { type: "json", value: { success: true } },
          },
        ],
      },
    ];
    agentResponse = { messages: agentResponseMessages };
    await runAgentWorkflow(
      makeOptions({
        maxSteps: 5,
        automationRunId: "fixture-run",
        unattended: true,
      }),
    );
    expect(agentStreamAttempts).toBe(1);
    expect(sleepCalls).toHaveLength(0);
    expect(meteredDebits).toHaveBeenCalledTimes(1);
    const persisted = spies.persistFinalAssistantMessage.mock.calls.at(
      -1,
    )?.[1] as WebAgentUIMessage;
    expect(persisted.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "Completed prior work" }),
    );
    expect(persisted.metadata).toMatchObject({
      turnError: expect.stringContaining("compaction"),
      totalMessageUsage: expect.objectContaining({ inputTokens: 200_000 }),
    });
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowStatus: "failed",
        assistantText: "",
        errorMessage: expect.stringContaining("compaction"),
      }),
    );
    expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
  });

  test("last-step compaction nudge with no final text exhausts the budget", async () => {
    mockCompactionChanged = true;
    agentFinishReason = "length";
    agentRawFinishReason = "length";
    agentStreamParts = [];
    agentAssistantParts = [];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    const messages = Array.from({ length: 61 }, (_, index) => ({
      id: "history-" + index,
      role: index % 2 === 0 ? "user" : "assistant",
      parts: [{ type: "text", text: "History " + index }],
    }));
    await runAgentWorkflow(makeOptions({ maxSteps: 1, messages }));
    expect(agentStreamOptions[0]).toMatchObject({ skipCompaction: true });
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        metadata: expect.objectContaining({
          turnError: expect.stringContaining("step limit"),
        }),
      }),
      expect.any(String),
      "failed",
    );
    expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
  });

  test("budget stop losing final ownership does not emit notice or reconcile", async () => {
    agentFinishReason = "tool-calls";
    agentRawFinishReason = "provider_tool_use";
    spies.persistFinalAssistantMessage.mockImplementationOnce(
      async () => false,
    );
    await runAgentWorkflow(makeOptions({ maxSteps: 1 }));
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.any(String),
      "failed",
    );
    expect(spies.reconcileSessionStatusStep).not.toHaveBeenCalled();
    expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
    expect(writtenChunks).not.toContainEqual(
      expect.objectContaining({
        type: "message-metadata",
        messageMetadata: expect.objectContaining({
          turnError: expect.stringContaining("step limit"),
        }),
      }),
    );
  });

  test("managed run before the global final step still receives normal tool scope", async () => {
    await runAgentWorkflow(
      makeOptions({
        automationRunId: "run-test",
        automationId: "auto-test",
        unattended: true,
        maxSteps: 52,
        stepOffset: 50,
      }),
    );
    expect(agentStreamOptions[0]?.managedFinalStep).toBeUndefined();
    expect(agentStreamOptions[0]?.toolset).not.toEqual([]);
  });

  test("ordinary chat retains tools on its final step", async () => {
    await runAgentWorkflow(makeOptions({ maxSteps: 1 }));
    expect(agentStreamOptions[0]?.managedFinalStep).toBeUndefined();
    expect(agentStreamOptions[0]?.toolset).not.toEqual([]);
  });

  test("marks workflow run as failed when maxSteps is exhausted", async () => {
    agentFinishReason = "tool-calls";
    agentRawFinishReason = "provider_tool_use";

    await runAgentWorkflow(
      makeOptions({
        maxSteps: 2,
      }),
    );

    const rwCalls = spies.recordWorkflowUsage.mock.calls as unknown[][];
    const workflowRun = rwCalls[0][5] as {
      workflowRunId: string;
      status: string;
      totalDurationMs: number;
      stepTimings: Array<{
        stepNumber: number;
        durationMs: number;
        finishReason?: string;
        phaseTiming?: import("@/lib/chat/agent-phase-timing").AgentPhaseTiming;
      }>;
    };

    expect(workflowRun.workflowRunId).toBe("wrun_test-123");
    expect(workflowRun.status).toBe("failed");
    expect(workflowRun.totalDurationMs).toBeGreaterThanOrEqual(0);
    expect(workflowRun.stepTimings).toHaveLength(2);
    for (const timing of workflowRun.stepTimings) {
      const phases = timing.phaseTiming!;
      expect(phases.version).toBe(1);
      expect(phases.phases.catalog).toBeDefined();
      expect(phases.phases.model_open).toBeDefined();
      expect(phases.phases.stream_and_tools).toBeDefined();
      expect(phases.phases.persist_result).toBeDefined();
      expect(phases.phases.cleanup_dependencies).toBeDefined();
      expect(
        Object.values(phases.phases).reduce(
          (sum, value) => sum + (value ?? 0),
          0,
        ),
      ).toBe(phases.wallMs);
    }
    expect(workflowRun.stepTimings).toEqual([
      expect.objectContaining({
        stepNumber: 1,
        durationMs: expect.any(Number),
        finishReason: "tool-calls",
      }),
      expect.objectContaining({
        stepNumber: 2,
        durationMs: expect.any(Number),
        finishReason: "tool-calls",
      }),
    ]);
  });

  test("other-finish diagnostics omit synthetic private response, reasoning, tool, header, request and metadata markers", async () => {
    const markers = [
      "SYNTH_PRIVATE_RESPONSE_Q17",
      "SYNTH_PRIVATE_REASONING_Q17",
      "SYNTH_PRIVATE_TOOL_Q17",
      "SYNTH_PRIVATE_HEADER_Q17",
      "SYNTH_PRIVATE_REQUEST_Q17",
      "SYNTH_PRIVATE_PROVIDER_META_Q17",
      "SYNTH_PRIVATE_WARNING_Q17",
      "SYNTH_PRIVATE_BODY_Q17",
      "SYNTH_PRIVATE_KEY_Q17",
    ];
    agentFinishReason = "other";
    agentRawFinishReason = "provider_other";
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Known model",
        modelType: "language",
        cost: { input: 0, output: 0 },
      },
      {
        id: "test-model",
        name: "Known provider model",
        modelType: "language",
        cost: { input: 0, output: 0 },
      },
    ];
    agentResponseMessages = [
      {
        role: "assistant",
        content: [
          { type: "text", text: markers[0] },
          { type: "reasoning", text: markers[1] },
          {
            type: "tool-call",
            toolName: "github_read",
            toolCallId: "fixture",
            input: { secret: markers[2] },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "github_read",
            toolCallId: "fixture",
            output: { type: "json", value: { secret: markers[2] } },
          },
        ],
      },
    ];
    agentResponse = {
      id: markers[0],
      messages: agentResponseMessages,
      modelId: "test-model",
    };
    agentAssistantParts = [
      { type: "step-start" },
      { type: "text", text: markers[0] },
      { type: "reasoning", text: markers[1] },
      {
        type: "tool-github_read",
        state: "output-available",
        toolCallId: "fixture",
        input: { secret: markers[2] },
        output: { secret: markers[2] },
      },
    ];
    agentStreamParts = [
      { type: "start-step" },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: markers[0] },
      { type: "text-end", id: "t" },
      {
        type: "finish-step",
        finishReason: "other",
        rawFinishReason: "provider_other",
        usage: agentTotalUsage,
      },
    ];
    agentWarnings = [{ type: "unsupported-setting", details: markers[6] }];
    agentRequestBody = {
      model: "gpt-4",
      reasoning: { secret: markers[4] },
      input: [
        { role: "user", content: [{ type: "input_text", text: markers[4] }] },
      ],
      tool_choice: { secret: markers[4] },
    };
    agentResponseHeaders = {
      authorization: `Bearer ${markers[8]}`,
      "x-request-id": markers[3],
    };
    agentResponseBody = {
      id: markers[7],
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens", detail: markers[7] },
      error: { message: markers[7] },
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: markers[7] }],
        },
      ],
      usage: { total_tokens: 15, secret: markers[7] },
      service_tier: "default",
    };
    agentProviderMetadata = {
      openai: { responseId: markers[5], secret: markers[5] },
    };
    const originalWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      await runAgentWorkflow(makeOptions());
      const warning = warnings.find(
        (args) =>
          typeof args[0] === "string" &&
          args[0].startsWith(
            "[workflow] Agent step finished with reason 'other':\n",
          ),
      )?.[0];
      expect(typeof warning).toBe("string");
      for (const marker of markers) expect(warning).not.toContain(marker);
      const payload = JSON.parse(
        (warning as string).replace(
          "[workflow] Agent step finished with reason 'other':\n",
          "",
        ),
      );
      expect(payload).toMatchObject({
        workflowRunId: "wrun_test-123",
        modelId: "gpt-4",
        finishReason: "other",
        rawFinishReason: "provider_other",
        stepCount: 1,
        stepDiagnostics: [
          {
            stepNumber: 0,
            provider: "openai",
            modelId: "test-model",
            finishReason: "other",
            rawFinishReason: "provider_other",
            warningCount: 1,
            providerStatus: "incomplete",
            incompleteReason: "max_output_tokens",
            responseMessageCount: 2,
          },
        ],
        recovery: {
          metadataReconstructed: false,
          stepFinished: true,
          invocationFinishReason: "other",
        },
      });
      expect(payload).not.toHaveProperty("response");
      expect(payload).not.toHaveProperty("responseMessage");
      expect((warning as string).length).toBeLessThan(8192);
    } finally {
      console.warn = originalWarn;
    }
  });

  test.each([undefined, "stop", "other"] as const)(
    "metadata promise rejection never logs the raw SDK error (%s)",
    async (finish) => {
      const marker = "SYNTH_PRIVATE_METADATA_Q17";
      agentMetadataRejection = Object.assign(new Error(marker), {
        responseBody: { text: marker, authorization: marker },
        cause: new Error(marker),
      });
      agentFinishReason = finish ?? "stop";
      agentAssistantParts = [
        { type: "step-start" },
        { type: "text", text: "Synthetic progress" },
      ];
      agentStreamParts = [
        { type: "start-step" },
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "Synthetic progress" },
        { type: "text-end", id: "t" },
        ...(finish === undefined
          ? []
          : [
              {
                type: "finish-step",
                finishReason: finish,
                usage: agentTotalUsage,
              },
            ]),
      ];
      const originals = { warn: console.warn, error: console.error };
      const diagnostics: unknown[][] = [];
      console.warn = (...args: unknown[]) => {
        diagnostics.push(args);
      };
      console.error = (...args: unknown[]) => {
        diagnostics.push(args);
      };
      try {
        await runAgentWorkflow(makeOptions({ maxSteps: 10 }));
        expect(agentStreamAttempts).toBe(1);
        const warning = diagnostics.find(
          (args) =>
            typeof args[0] === "string" &&
            args[0].includes("Stream metadata promises rejected"),
        );
        expect(warning).toBeDefined();
        expect(warning?.map(String).join(" ")).not.toContain(marker);
        expect(JSON.stringify(warning)).not.toContain(marker);
        expect(
          diagnostics.flatMap((args) => args.map(String)).join(" "),
        ).not.toContain(marker);
        expect(JSON.stringify(diagnostics)).not.toContain(marker);
        expect(warning).toEqual([
          "[workflow] Stream metadata promises rejected",
          {
            phase: "stream-metadata-settlement",
            deadlineExpired: false,
            invocationFinishObserved: finish !== undefined,
            otherFinish: finish === "other",
            stepFinished: finish !== undefined,
            streamOutputObserved: true,
            streamWriteFailed: false,
            liveToolCount: 0,
            recoveryEligible: true,
          },
        ]);
        expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
          "chat-1",
          expect.objectContaining({
            parts: expect.arrayContaining([
              expect.objectContaining({
                type: "text",
                text: "Synthetic progress",
              }),
            ]),
          }),
          "wrun_test-123",
        );
      } finally {
        console.warn = originals.warn;
        console.error = originals.error;
      }
    },
  );

  test("other-finish quota diagnostic never includes the provider's raw text", async () => {
    const marker = "SYNTH_PRIVATE_QUOTA_TEXT_Q17";
    const text = `monthly token quota limit reached ${marker}`;
    agentFinishReason = "other";
    agentAssistantParts = [{ type: "text", text }];
    agentResponseMessages = [{ role: "assistant", content: text }];
    agentResponse = { messages: agentResponseMessages };
    agentStreamParts = [
      { type: "start-step" },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: text },
      { type: "text-end", id: "t" },
      { type: "finish-step", finishReason: "other", usage: agentTotalUsage },
    ];
    const oldWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      await runAgentWorkflow(makeOptions()).catch(() => {});
      const quota = warnings.find(
        (args) =>
          typeof args[0] === "string" &&
          args[0].includes("provider-side quota exhaustion"),
      );
      expect(quota).toBeDefined();
      expect(JSON.stringify(quota)).not.toContain(marker);
    } finally {
      console.warn = oldWarn;
    }
  });

  test("required usage survives completed-step recovery and prevents managed publication", async () => {
    agentFinishReason = "stop";
    agentPostFinishFault = true;
    const marker = "Synthetic saved response";
    agentAssistantParts = [{ type: "text", text: marker }];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    agentStreamParts = [
      { type: "start-step" },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: marker },
      { type: "text-end", id: "t" },
      {
        type: "finish-step",
        finishReason: "stop",
        usage: { ...agentTotalUsage, inputTokens: undefined },
      },
    ];
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-usage-recovery",
        unattended: true,
      }),
    );
    expect(agentPostFinishFaults).toBe(1);
    expect(agentStreamAttempts).toBe(1);
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({
        parts: expect.arrayContaining([
          expect.objectContaining({ type: "text", text: marker }),
        ]),
        metadata: expect.objectContaining({
          turnError: expect.stringContaining("lower bound"),
        }),
      }),
      "wrun_test-123",
      "failed",
    );
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowStatus: "failed",
        assistantText: "",
        errorMessage: expect.stringContaining("complete usage"),
      }),
    );
  });

  test("other-finish completed-step recovery emits bounded provenance without replaying the partial tool", async () => {
    const marker = "SYNTH_PRIVATE_RECOVERED_OTHER_Q17";
    agentFinishReason = "other";
    agentRawFinishReason = undefined;
    agentPostFinishFault = true;
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Known model",
        modelType: "language",
        cost: { input: 0, output: 0 },
      },
    ];
    agentAssistantParts = [
      { type: "step-start" },
      { type: "text", text: marker },
      {
        type: "tool-github_read",
        state: "output-error",
        toolCallId: "fixture-read",
        errorText: marker,
      },
    ];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    agentStreamParts = [
      { type: "start-step" },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: marker },
      { type: "text-end", id: "t" },
      {
        type: "tool-input-error",
        toolCallId: "fixture-read",
        toolName: "github_read",
        input: { action: "invalid-fixture" },
        errorText: marker,
      },
      { type: "finish-step", finishReason: "other", usage: agentTotalUsage },
    ];
    const oldWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      await runAgentWorkflow(
        makeOptions({
          maxSteps: 10,
          prReviewRunId: "review-other-recovered",
          unattended: true,
        }),
      );
      expect(agentPostFinishFaults).toBe(1);
      expect(agentStreamAttempts).toBe(1);
      const warning = warnings.find(
        (args) =>
          typeof args[0] === "string" &&
          args[0].startsWith(
            "[workflow] Agent step recovered after reason 'other':\n",
          ),
      )?.[0];
      expect(typeof warning).toBe("string");
      expect(warning).not.toContain(marker);
      const payload = JSON.parse(
        (warning as string).replace(
          "[workflow] Agent step recovered after reason 'other':\n",
          "",
        ),
      );
      expect(payload).toMatchObject({
        workflowRunId: "wrun_test-123",
        modelId: "gpt-4",
        finishReason: "other",
        stepCount: 0,
        recovery: {
          phase: "completed-step-recovery",
          invocationFinishReason: "other",
          recoveredFinishReason: "stop",
          metadataReconstructed: true,
          stepFinished: true,
          liveToolCount: 1,
          completedToolCount: 1,
        },
      });
      expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
        expect.objectContaining({
          workflowStatus: "failed",
          assistantText: "",
        }),
      );
    } finally {
      console.warn = oldWarn;
    }
  });

  [
    { managed: true, inputEvent: "tool-input-available", input: undefined },
    { managed: false, inputEvent: "tool-input-available", input: undefined },
    { managed: true, inputEvent: "tool-input-error", input: undefined },
    { managed: false, inputEvent: "tool-input-error", input: undefined },
    {
      managed: false,
      inputEvent: "tool-input-available",
      input: { action: "read" },
    },
    { managed: false, inputEvent: "tool-input-available", input: null },
    {
      managed: false,
      inputEvent: "tool-input-error",
      input: { action: "invalid-fixture" },
    },
  ].forEach((fixture) => {
    test(`completed-step recovery preserves known inputs and rejects absent inputs (${fixture.managed}, ${fixture.inputEvent}, ${JSON.stringify(fixture.input)})`, async () => {
      agentFinishReason = "tool-calls";
      agentRawFinishReason = "tool_calls";
      agentPostFinishFault = true;
      agentResponseMessages = [];
      agentResponse = { messages: agentResponseMessages };
      agentAssistantParts = [
        { type: "step-start" },
        { type: "text", text: "Synthetic progress" },
        {
          type: "tool-github_read",
          state: "output-error",
          toolCallId: "fixture-ambiguous",
          errorText: "Synthetic unknown effect",
          ...(fixture.input !== undefined ? { input: fixture.input } : {}),
        },
      ];
      agentStreamParts = [
        { type: "start-step" },
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "Synthetic progress" },
        { type: "text-end", id: "t" },
        {
          type: fixture.inputEvent,
          toolName: "github_read",
          toolCallId: "fixture-ambiguous",
          ...(fixture.input !== undefined ? { input: fixture.input } : {}),
          ...(fixture.inputEvent === "tool-input-error"
            ? { errorText: "Synthetic unknown effect" }
            : {}),
        },
        ...(fixture.inputEvent === "tool-input-error"
          ? []
          : [
              {
                type: "tool-output-error",
                toolCallId: "fixture-ambiguous",
                errorText: "Synthetic unknown effect",
              },
            ]),
        {
          type: "finish-step",
          finishReason: "tool-calls",
          usage: agentTotalUsage,
        },
      ];
      onAgentAttempt = (attempt) => {
        if (attempt !== 2) return;
        agentPostFinishFault = false;
        agentFinishReason = "stop";
        agentRawFinishReason = "stop";
        agentAssistantParts = [
          { type: "step-start" },
          { type: "text", text: "Synthetic follow-up" },
        ];
        agentResponseMessages = [
          { role: "assistant", content: "Synthetic follow-up" },
        ];
        agentResponse = { messages: agentResponseMessages };
        agentStreamParts = [
          { type: "start-step" },
          { type: "text-start", id: "next" },
          { type: "text-delta", id: "next", delta: "Synthetic follow-up" },
          { type: "text-end", id: "next" },
          { type: "finish-step", finishReason: "stop", usage: agentTotalUsage },
        ];
      };
      const run = runAgentWorkflow(
        makeOptions({
          ...(fixture.managed
            ? { prReviewRunId: "review-ambiguous", unattended: true }
            : {}),
          maxSteps: 10,
        }),
      );
      if (fixture.input === undefined) {
        await expect(run).rejects.toThrow();
        expect(agentPostFinishFaults).toBe(1);
        expect(agentStreamAttempts).toBe(1);
        const persisted = spies.persistAssistantMessageInternal.mock.calls.map(
          (args) => args[1],
        );
        expect(persisted).toContainEqual(
          expect.objectContaining({
            parts: expect.arrayContaining([
              expect.objectContaining({
                type: "tool-github_read",
                state: "output-error",
                toolCallId: "fixture-ambiguous",
                errorText: "Synthetic unknown effect",
              }),
            ]),
            metadata: expect.objectContaining({
              totalMessageUsage: expect.objectContaining({
                inputTokens: agentTotalUsage.inputTokens,
              }),
            }),
          }),
        );
        // Both omitted and explicitly undefined are unknown; neither may
        // become a fabricated object in the saved evidence.
        const terminalParts = persisted
          .flatMap(
            (message) =>
              (
                message as {
                  parts?: Array<{
                    toolCallId?: string;
                    state?: string;
                    input?: unknown;
                  }>;
                }
              )?.parts ?? [],
          )
          .filter(
            (part) =>
              part.toolCallId === "fixture-ambiguous" &&
              part.state === "output-error",
          );
        expect(terminalParts.length).toBeGreaterThan(0);
        expect(terminalParts.every((part) => part.input === undefined)).toBe(
          true,
        );
        if (fixture.managed) {
          expect(
            spies.finalizeAutomationOrPrReviewRunStep,
          ).toHaveBeenCalledWith(
            expect.objectContaining({
              workflowStatus: "failed",
              assistantText: "",
            }),
          );
        }
        return;
      }
      await run;
      expect(agentPostFinishFaults).toBe(1);
      expect(agentStreamAttempts).toBe(2);
      const messages = agentInputMessages as Array<{
        role: string;
        content: unknown;
      }>;
      const parts = messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content : [],
      );
      const call = parts.find(
        (p) => p?.type === "tool-call" && p.toolCallId === "fixture-ambiguous",
      );
      expect(call).toMatchObject({
        toolName: "github_read",
        input: fixture.input,
      });
      expect(
        parts.some(
          (p) =>
            p?.type === "tool-result" && p.toolCallId === "fixture-ambiguous",
        ),
      ).toBe(true);
    });
  });

  test("persists raw finish reasons for each agent step in message metadata", async () => {
    agentFinishReason = "tool-calls";
    agentStreamParts = [
      { type: "text-delta", textDelta: "Hi" },
      {
        type: "finish-step",
        finishReason: "tool-calls",
        rawFinishReason: "provider_tool_use",
        usage: agentTotalUsage,
      },
    ];

    await runAgentWorkflow(
      makeOptions({
        maxSteps: 2,
      }),
    );

    const persistCalls = spies.persistAssistantMessageInternal.mock
      .calls as unknown[][];
    const persistedMessage = persistCalls.at(-1)?.[1] as {
      metadata?: {
        lastStepFinishReason?: string;
        lastStepRawFinishReason?: string;
        stepFinishReasons?: Array<{
          finishReason: string;
          rawFinishReason?: string;
        }>;
      };
    };

    expect(persistedMessage.metadata?.lastStepFinishReason).toBe("tool-calls");
    expect(persistedMessage.metadata?.lastStepRawFinishReason).toBe(
      "provider_tool_use",
    );
    expect(persistedMessage.metadata?.stepFinishReasons).toEqual([
      {
        finishReason: "tool-calls",
        rawFinishReason: "provider_tool_use",
      },
      {
        finishReason: "tool-calls",
        rawFinishReason: "provider_tool_use",
      },
    ]);
  });

  test("streams and persists cumulative total message usage", async () => {
    agentFinishReason = "tool-calls";
    agentStreamParts = [
      {
        type: "finish-step",
        finishReason: "tool-calls",
        rawFinishReason: "provider_tool_use",
        usage: agentTotalUsage,
      },
    ];

    await runAgentWorkflow(
      makeOptions({
        maxSteps: 2,
      }),
    );

    const metadataChunks = writtenChunks.filter(
      (
        chunk,
      ): chunk is UIMessageChunk & {
        type: "message-metadata";
        messageMetadata: {
          totalMessageUsage?: {
            inputTokens?: number;
            outputTokens?: number;
            totalTokens?: number;
          };
        };
      } => chunk.type === "message-metadata",
    );

    expect(
      metadataChunks
        .filter(
          (chunk) => chunk.messageMetadata.totalMessageUsage !== undefined,
        )
        .map((chunk) => ({
          inputTokens: chunk.messageMetadata.totalMessageUsage?.inputTokens,
          outputTokens: chunk.messageMetadata.totalMessageUsage?.outputTokens,
          totalTokens: chunk.messageMetadata.totalMessageUsage?.totalTokens,
        })),
    ).toEqual([
      { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    ]);

    const persistCalls = spies.persistAssistantMessageInternal.mock
      .calls as unknown[][];
    const persistedMessage = persistCalls.at(-1)?.[1] as {
      metadata?: {
        totalMessageUsage?: {
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
        };
      };
    };

    expect({
      inputTokens: persistedMessage.metadata?.totalMessageUsage?.inputTokens,
      outputTokens: persistedMessage.metadata?.totalMessageUsage?.outputTokens,
      totalTokens: persistedMessage.metadata?.totalMessageUsage?.totalTokens,
    }).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
  });

  test("streams and persists cumulative catalog cost", async () => {
    // (10 * 100 + 5 * 300) / 1e6 = 0.0025 per step
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Latest Gateway Model",
        modelType: "language",
        cost: { input: 100, output: 300 },
      },
    ];
    agentFinishReason = "tool-calls";
    agentStreamParts = [
      {
        type: "finish-step",
        finishReason: "tool-calls",
        rawFinishReason: "provider_tool_use",
        usage: agentTotalUsage,
      },
    ];

    await runAgentWorkflow(
      makeOptions({
        maxSteps: 2,
      }),
    );

    const metadataChunks = writtenChunks.filter(
      (
        chunk,
      ): chunk is UIMessageChunk & {
        type: "message-metadata";
        messageMetadata: {
          lastStepCost?: number;
          totalMessageCost?: number;
        };
      } => chunk.type === "message-metadata",
    );

    expect(
      metadataChunks
        .filter((chunk) => chunk.messageMetadata.totalMessageCost !== undefined)
        .map((chunk) => ({
          lastStepCost: chunk.messageMetadata.lastStepCost,
          totalMessageCost: chunk.messageMetadata.totalMessageCost,
        })),
    ).toEqual([
      { lastStepCost: 0.0025, totalMessageCost: 0.0025 },
      { lastStepCost: 0.0025, totalMessageCost: 0.005 },
    ]);

    const persistCalls = spies.persistAssistantMessageInternal.mock
      .calls as unknown[][];
    const persistedMessage = persistCalls.at(-1)?.[1] as {
      metadata?: {
        lastStepCost?: number;
        totalMessageCost?: number;
      };
    };

    expect(persistedMessage.metadata?.lastStepCost).toBe(0.0025);
    expect(persistedMessage.metadata?.totalMessageCost).toBeCloseTo(0.005, 10);
  });

  test("a live two-step turn keeps the admitted 0.5 quote across an admin edit while raw usage stays raw", async () => {
    testModelDealsConfig.deals = [
      {
        modelId: "gpt-4",
        label: "Fixture model",
        category: "frontier",
        byPlan: {},
        defaultRule: {
          enabled: true,
          stretchMultiplier: 1,
          creditValueMultiplier: 0.5,
        },
      },
    ];
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Fixture",
        modelType: "language",
        cost: { input: 100, output: 300 },
      },
    ];
    agentFinishReason = "tool-calls";
    agentStreamParts = [
      {
        type: "finish-step",
        finishReason: "tool-calls",
        rawFinishReason: "provider_tool_use",
        usage: agentTotalUsage,
      },
    ];
    onAgentAttempt = (attempt) => {
      if (attempt === 1)
        testModelDealsConfig.deals[0]!.defaultRule.creditValueMultiplier = 0.25;
    };
    await runAgentWorkflow(makeOptions({ maxSteps: 2 }));
    expect(
      meteredDebits.mock.calls.map((call) => [
        call[1],
        call[2].modelCreditQuote,
      ]),
    ).toEqual([
      [0.0025, "0.5"],
      [0.0025, "0.5"],
    ]);
    const persisted = spies.persistAssistantMessageInternal.mock.calls.at(
      -1,
    )?.[1] as { metadata?: { totalMessageCost?: number } };
    expect(persisted.metadata?.totalMessageCost).toBeCloseTo(0.005, 10);
  });

  test.each([
    "normal",
    "recoverable",
    "transient",
    "managed",
    "subagent",
    "sibling",
    "cancelled",
    "sibling-stop",
    "sibling-superseded",
    "sibling-owner-lost",
  ] as const)("unconfirmed debit containment: %s", async (scenario) => {
    acquireFixtureWorkspace();
    testModelDealsConfig.deals = [
      {
        modelId: "gpt-4",
        label: "Fixture model",
        category: "frontier",
        byPlan: {},
        defaultRule: {
          enabled: true,
          stretchMultiplier: 1,
          creditValueMultiplier: 0.5,
        },
      },
    ];
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Fixture",
        modelType: "language",
        cost: { input: 100, output: 300 },
      },
    ];
    const recoverable = scenario === "recoverable";
    const transient = scenario === "transient";
    const managed = scenario === "managed";
    const lateStop = scenario === "sibling-stop";
    const superseded = scenario === "sibling-superseded";
    const ownerLost = scenario === "sibling-owner-lost";
    const sibling =
      scenario === "sibling" || lateStop || superseded || ownerLost;
    const cancelled = scenario === "cancelled";
    const shouldAbort = cancelled || lateStop || superseded;
    const subagent = scenario === "subagent" || sibling;
    if (recoverable) {
      agentFinishReason = "stop";
      agentStreamParts = [
        { type: "start-step" },
        { type: "finish-step", finishReason: "stop", usage: agentTotalUsage },
      ];
      agentAssistantParts = [];
      agentResponseMessages = [];
    } else {
      agentFinishReason = "tool-calls";
      agentStreamParts = [
        {
          type: "finish-step",
          finishReason: "tool-calls",
          rawFinishReason: "provider_tool_use",
          usage: agentTotalUsage,
        },
      ];
      agentAssistantParts = [{ type: "text", text: "Saved work." }];
      agentResponseMessages = [{ role: "assistant", content: "Saved work." }];
    }
    agentResponse = { messages: agentResponseMessages };
    const { compactAndCheckpointStep } = await import("./chat-compaction");
    const compaction = compactAndCheckpointStep as unknown as ReturnType<
      typeof mock
    >;
    let compactionsAtDispatch = 0;
    onAgentAttempt = (attempt) => {
      if (attempt === 1) {
        compactionsAtDispatch = compaction.mock.calls.length;
        if (cancelled) {
          runStatus = "cancelled";
          testChatRecord.status = "cancelled";
        }
        if (subagent) {
          const guard = agentStreamOptions.at(-1)?.billingGuard as {
            noteSubagentStepUsage(
              modelId: string,
              usage: typeof agentTotalUsage,
              stepId: string,
            ): void;
          };
          guard.noteSubagentStepUsage(
            "gpt-4",
            agentTotalUsage,
            "fixture-task:1",
          );
        }
        return;
      }
      if (attempt !== 2) return;
      agentFinishReason = "stop";
      agentRawFinishReason = "stop";
      agentAssistantParts = [
        { type: "step-start" },
        { type: "text", text: "Synthetic follow-up" },
      ];
      agentResponseMessages = [
        { role: "assistant", content: "Synthetic follow-up" },
      ];
      agentResponse = { messages: agentResponseMessages };
      agentStreamParts = [
        { type: "start-step" },
        { type: "text-start", id: "next" },
        { type: "text-delta", id: "next", delta: "Synthetic follow-up" },
        { type: "text-end", id: "next" },
        { type: "finish-step", finishReason: "stop", usage: agentTotalUsage },
      ];
    };
    const normalDebit = meteredDebits.getMockImplementation()!;
    let debitInvocations = 0;
    let releaseSibling!: () => void;
    let markSiblingStarted!: () => void;
    const siblingGate = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    const siblingStarted = new Promise<void>((resolve) => {
      markSiblingStarted = resolve;
    });
    const perReference = new Map<string, number>();
    const originalError = console.error;
    const settlementDiagnostics: unknown[][] = [];
    if (shouldAbort) {
      console.error = (...args: unknown[]) => {
        if (
          String(args[0]).startsWith("[chat-workflow] Settlement unconfirmed")
        )
          settlementDiagnostics.push(args);
        else originalError(...args);
      };
    }
    try {
      meteredDebits.mockImplementation(async (_owner, _usd, opts) => {
        debitInvocations++;
        const count = (perReference.get(opts.billingReference) ?? 0) + 1;
        perReference.set(opts.billingReference, count);
        if (
          sibling &&
          count === 4 &&
          opts.billingReference.includes(":subagent-step:")
        ) {
          markSiblingStarted();
          await siblingGate;
          return { debitedCents: 0 };
        }
        // On the transient route, all three per-step attempts fail,
        // but the existing post-step flush succeeds.
        if (!transient || debitInvocations <= 3)
          throw new Error("Synthetic durable debit unavailable");
        return { debitedCents: 0 };
      });
      const running = runAgentWorkflow(
        makeOptions({
          maxSteps: 2,
          autoCommitEnabled: !transient,
          autoCreatePrEnabled: !transient,
          ...(managed
            ? {
                unattended: true,
                automationRunId: "automation-fixture-run",
                automationId: "automation-fixture",
              }
            : {}),
        }),
      );
      if (sibling) {
        try {
          await Promise.race([
            siblingStarted,
            running.then(() => {
              throw new Error("Workflow ended before sibling flush began");
            }),
          ]);
          expect(
            await Promise.race([
              running.then(() => "finished"),
              new Promise<string>((resolve) =>
                setTimeout(() => resolve("pending"), 25),
              ),
            ]),
          ).toBe("pending");
          expect(spies.persistFinalAssistantMessage).not.toHaveBeenCalled();
          expect(spies.kickSandboxLifecycleStep).not.toHaveBeenCalled();
          expect(monitorReleaseSpy).not.toHaveBeenCalled();
          // The model has returned and the failed sibling is known; this
          // control change arrives while the other debit is still pending.
          if (lateStop) {
            runStatus = "cancelled";
            testChatRecord.status = "cancelled";
          }
          if (superseded) testChatRecord.activeStreamId = "wrun_successor";
          if (ownerLost) {
            testChatRecord.activeStreamId = null;
            // Model the final DB owner CAS rejecting an absent ownership
            // record even when the read-only control probe can't confirm Stop.
            spies.persistFinalAssistantMessage.mockResolvedValueOnce(false);
          }
        } finally {
          releaseSibling();
          await running;
        }
      } else {
        await running;
      }
      const calls = meteredDebits.mock.calls;
      const usage = spies.recordWorkflowUsage.mock.calls.at(-1) as
        | unknown[]
        | undefined;
      if (transient) {
        expect(agentStreamAttempts).toBe(2);
        expect(calls).toHaveLength(5);
        expect(usage?.[5]).toMatchObject({
          status: "completed",
        });
        return;
      }
      expect(agentStreamAttempts).toBe(1);
      expect(calls).toHaveLength(subagent ? 8 : 4);
      expect(
        calls.every(
          (c) => c[0] === "user-1" && c[2].modelCreditQuote === "0.5",
        ),
      ).toBe(true);
      expect(new Set(calls.map((c) => c[2].billingReference)).size).toBe(
        subagent ? 2 : 1,
      );
      expect(sleepCalls).toHaveLength(0);
      expect(compaction.mock.calls.length).toBe(compactionsAtDispatch);
      expect(spies.continueAgentWorkflowSegmentStep).not.toHaveBeenCalled();
      expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
      expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
      expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
      if (ownerLost) {
        expect(spies.persistFinalAssistantMessage).toHaveBeenCalledTimes(1);
        expect(spies.reconcileSessionStatusStep).not.toHaveBeenCalled();
        expect(
          spies.finalizeAutomationOrPrReviewRunStep,
        ).not.toHaveBeenCalled();
        return;
      }
      if (shouldAbort) {
        expect(spies.finalizeAbortedChatStep).toHaveBeenCalledWith(
          "chat-1",
          "wrun_test-123",
        );
        expect(spies.persistFinalAssistantMessage).not.toHaveBeenCalled();
        expect(usage?.[5]).toMatchObject({
          status: "aborted",
        });
        // Stop remains the primary outcome; secondary diagnostic is bounded
        // to count/chat ID and excludes receipt payloads or raw exceptions.
        expect(settlementDiagnostics).toEqual([
          [
            `[chat-workflow] Settlement unconfirmed in batch of ${sibling ? 2 : 1} deferred debit(s) in chat chat-1`,
          ],
        ]);
        return;
      }
      // Cleanup and saved-work backup remain deliberately permitted.
      expect(spies.backupSessionWorkspaceStep).toHaveBeenCalled();
      expect(spies.kickSandboxLifecycleStep).toHaveBeenCalled();
      const final = spies.persistFinalAssistantMessage.mock.calls.at(-1);
      expect(final?.[3]).toBe("failed");
      expect(final?.[1]).toMatchObject({
        metadata: expect.objectContaining({
          turnError:
            "Billing could not be confirmed. This run stopped; saved progress is available.",
          totalMessageCost: subagent ? 0.005 : 0.0025,
          totalMessageUsage: expect.objectContaining({ inputTokens: 10 }),
        }),
        ...(recoverable
          ? {}
          : {
              parts: expect.arrayContaining([
                { type: "text", text: "Saved work." },
              ]),
            }),
      });
      expect(usage?.[5]).toMatchObject({
        status: "failed",
      });
      expect(spies.reconcileSessionStatusStep).toHaveBeenCalledWith(
        expect.any(String),
        "failed",
        expect.objectContaining({ finishReason: "settlement_unconfirmed" }),
        "Billing could not be confirmed. This run stopped; saved progress is available.",
      );
      if (managed) {
        expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
          expect.objectContaining({
            workflowStatus: "failed",
            assistantText: "",
            errorMessage:
              "Billing could not be confirmed. This run stopped; saved progress is available.",
          }),
        );
      }
    } finally {
      releaseSibling();
      console.error = originalError;
      meteredDebits.mockImplementation(normalDebit);
    }
  });

  test("preserves previously accumulated catalog cost when resuming an assistant message", async () => {
    const existingTotalMessageCost = 0.0025;
    const resumedStepCost = 0.001;
    const expectedTotalMessageCost = existingTotalMessageCost + resumedStepCost;

    // (10 * 50 + 5 * 100) / 1e6 = 0.001
    mockModelCostCatalog = [
      {
        id: "gpt-4",
        name: "Latest Gateway Model",
        modelType: "language",
        cost: { input: 50, output: 100 },
      },
    ];

    agentStreamParts = [
      {
        type: "finish-step",
        finishReason: "stop",
        rawFinishReason: "provider_stop",
        usage: agentTotalUsage,
      },
    ];

    await runAgentWorkflow(
      makeOptions({
        messages: [
          {
            id: "assistant-1",
            role: "assistant",
            parts: [{ type: "text", text: "Need your approval" }],
            metadata: {
              totalMessageCost: existingTotalMessageCost,
            },
          },
        ],
      }),
    );

    const metadataChunks = writtenChunks.filter(
      (
        chunk,
      ): chunk is UIMessageChunk & {
        type: "message-metadata";
        messageMetadata: {
          lastStepCost?: number;
          totalMessageCost?: number;
        };
      } => chunk.type === "message-metadata",
    );

    expect(metadataChunks.at(-1)?.messageMetadata.lastStepCost).toBe(
      resumedStepCost,
    );
    expect(metadataChunks.at(-1)?.messageMetadata.totalMessageCost).toBeCloseTo(
      expectedTotalMessageCost,
      10,
    );

    const persistCalls = spies.persistAssistantMessageInternal.mock
      .calls as unknown[][];
    const persistedMessage = persistCalls.at(-1)?.[1] as {
      metadata?: {
        lastStepCost?: number;
        totalMessageCost?: number;
      };
    };

    expect(persistedMessage.metadata?.lastStepCost).toBe(resumedStepCost);
    expect(persistedMessage.metadata?.totalMessageCost).toBeCloseTo(
      expectedTotalMessageCost,
      10,
    );
  });

  test.each([
    { name: "catalog absent", cost: undefined },
    { name: "model price absent", cost: null },
    { name: "input-only price", cost: { input: 1 } },
    { name: "output-only price", cost: { output: 2 } },
    { name: "invalid rate", cost: { input: -1, output: 2 } },
  ])(
    "refuses an unpriced model before the first provider invocation ($name)",
    async ({ cost }) => {
      mockModelCostCatalog =
        cost === undefined
          ? []
          : [
              {
                id: "gpt-4",
                name: "Synthetic",
                modelType: "language",
                cost: cost ?? undefined,
              },
            ];
      await expect(runAgentWorkflow(makeOptions())).rejects.toThrow(
        "pricing could not be verified",
      );
      expect(agentStreamAttempts).toBe(0);
      expect(meteredDebits).not.toHaveBeenCalled();
      expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
      expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
      const final = spies.persistAssistantMessage.mock.calls.at(
        -1,
      )?.[1] as WebAgentUIMessage;
      expect(final.metadata?.turnError).toContain(
        "pricing could not be verified",
      );
      expect(final.metadata?.usageCostUnverified).toBeUndefined();
      expect(final.metadata?.totalMessageCost).toBeUndefined();
      const recorded = spies.recordWorkflowUsage.mock.calls as unknown[][];
      expect(recorded.at(-1)?.[5]).toMatchObject({ status: "failed" });
    },
  );

  test("refreshes lifecycle activity before clearing the active stream", async () => {
    acquireFixtureWorkspace();
    const callOrder: string[] = [];
    spies.refreshLifecycleActivity.mockImplementationOnce(async () => {
      callOrder.push("refresh-lifecycle");
    });
    spies.clearActiveStream.mockImplementationOnce(async () => {
      callOrder.push("clear-stream");
    });

    await runAgentWorkflow(makeOptions());

    expect(spies.refreshLifecycleActivity).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["refresh-lifecycle", "clear-stream"]);
  });

  test("true first-tool capacity refusal preserves output and stops further model calls without automatic queue or upgrade", async () => {
    simulateWorkspaceToolDemand = true;
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => ({
      didSetupWorkspace: false,
      sessionTitle: "Capacity test",
      skills: [],
    }));
    const partial = [
      { type: "text" as const, text: "Already completed read-only analysis." },
      {
        type: "tool-bash",
        toolCallId: "blocked-tool",
        state: "output-error",
        input: { command: "pnpm test" },
        errorText: "Workspace unavailable",
      },
    ];
    agentAssistantParts = partial;
    agentFinishReason = "tool-calls";
    agentStreamParts = [
      {
        type: "finish-step",
        finishReason: "tool-calls",
        usage: agentTotalUsage,
      },
    ];
    await runAgentWorkflow(
      makeOptions({ maxSteps: 5, autoCommitEnabled: true }),
    );
    expect(agentStreamAttempts).toBe(1);
    expect(demandKickCalls).toBe(1);
    expect(spies.persistAssistantMessage).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({
        parts: partial,
        metadata: expect.objectContaining({
          turnErrorCode: "SANDBOX_CAPACITY_UNAVAILABLE",
          turnError: expect.stringContaining("operation did not start"),
        }),
      }),
      "wrun_test-123",
    );
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
  });

  test.each([true, "reconnect"] as const)(
    "retired Modal volume stops after first workspace demand (%s) and preserves prior output",
    async (action) => {
      simulateWorkspaceToolDemand = action;
      Object.assign(testSessionRecord, {
        lifecycleState: "active",
        sandboxState: { type: "modal", volumeName: "legacy-volume" },
      });
      spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => ({
        didSetupWorkspace: false,
        sessionTitle: "Recovery test",
        skills: [],
      }));
      const partial = [
        {
          type: "text" as const,
          text: "Already completed read-only analysis.",
        },
        {
          type: "tool-bash",
          toolCallId: "blocked-tool",
          state: "output-error",
          input: { command: "pnpm test" },
          errorText: "Workspace unavailable",
        },
      ];
      agentAssistantParts = partial;
      agentFinishReason = "tool-calls";
      agentStreamParts = [
        {
          type: "finish-step",
          finishReason: "tool-calls",
          usage: agentTotalUsage,
        },
      ];
      await runAgentWorkflow(
        makeOptions({ maxSteps: 5, autoCommitEnabled: true }),
      );
      expect(agentStreamAttempts).toBe(1);
      expect(demandKickCalls).toBe(0);
      expect(spies.persistAssistantMessage).toHaveBeenCalledWith(
        "chat-1",
        expect.objectContaining({
          parts: partial,
          metadata: expect.objectContaining({
            turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED",
            turnError: expect.stringContaining(
              "original workspace reference was retained",
            ),
          }),
        }),
        "wrun_test-123",
      );
      expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
    },
  );

  test("plain chat without a live workspace never persists/connects a sandbox", async () => {
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => ({
      didSetupWorkspace: false,
      sessionTitle: "Plain chat",
      skills: [],
    }));
    await runAgentWorkflow(makeOptions());
    expect(spies.persistSandboxState).not.toHaveBeenCalled();
    expect(spies.hasAutoCommitChangesStep).not.toHaveBeenCalled();
    expect(spies.refreshLifecycleActivity).not.toHaveBeenCalled();
    expect(spies.kickSandboxLifecycleStep).not.toHaveBeenCalled();
  });

  test("ordinary text does not connect or renew even with an active retained hint and auto Git", async () => {
    testSessionRecord.sandboxState = {
      type: "boxd",
      machineName: "synthetic-active",
      machineId: "synthetic-active-1",
    };
    testSessionRecord.lifecycleState = "active";
    await runAgentWorkflow(
      makeOptions({ autoCommitEnabled: true, autoCreatePrEnabled: true }),
    );
    expect(agentStreamAttempts).toBe(1);
    expect(syntheticConnect).not.toHaveBeenCalled();
    expect(demandKickCalls).toBe(0);
    expect(spies.persistSandboxState).not.toHaveBeenCalled();
    expect(spies.backupSessionWorkspaceStep).not.toHaveBeenCalled();
    expect(spies.refreshLifecycleActivity).not.toHaveBeenCalled();
    expect(spies.refreshDiffCache).not.toHaveBeenCalled();
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
    expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
    expect(spies.kickSandboxLifecycleStep).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    "explicit Boxd demand keeps compatible project alias and refuses a contradictory checkout (%s)",
    async (compatible) => {
      acquireFixtureWorkspace();
      simulateWorkspaceToolDemand = compatible ? "active" : true;
      testSessionRecord.branch = "main";
      testAliasSessions = [
        {
          ...testSessionRecord,
          id: "another",
          repoName: compatible ? "repo" : "unrelated",
        },
      ];
      await runAgentWorkflow(makeOptions());
      expect(demandKickCalls).toBe(0);
      if (compatible) expect(syntheticConnect).toHaveBeenCalled();
      else {
        expect(syntheticConnect).not.toHaveBeenCalled();
        expect(spies.persistSandboxState).not.toHaveBeenCalled();
      }
    },
  );

  test.each(["free", "sprint_monthly"] as const)(
    "legacy compatible unscoped %s existing aliases still execute without allocating",
    async (plan) => {
      testBillingPlan = plan;
      if (plan === "free") {
        testFreeModelConfig = "fixture/free";
        testChatRecord.modelId = "fixture/free";
      }
      acquireFixtureWorkspace();
      Object.assign(testSessionRecord, { repoOwner: null, repoName: null });
      testAliasSessions = [{ ...testSessionRecord, id: "other-unscoped" }];
      await runAgentWorkflow(
        makeOptions(
          plan === "free"
            ? {
                inputMessagesPersisted: true,
                selectedModelId: undefined,
                modelId: undefined,
              }
            : {},
        ),
      );
      expect(agentStreamAttempts).toBe(1);
      expect(syntheticConnect).toHaveBeenCalled();
      expect(workspaceDemandTouch).toHaveBeenCalled();
      expect(demandKickCalls).toBe(0);
    },
  );

  test("stale active Boxd pointer cannot renew activity or allocate during real demand", async () => {
    acquireFixtureWorkspace();
    simulateWorkspaceToolDemand = true;
    const original = syntheticConnect.getMockImplementation()!;
    syntheticConnect.mockImplementation(async () => {
      throw new Error("Synthetic missing VM");
    });
    try {
      await runAgentWorkflow(makeOptions());
      expect(syntheticConnect).toHaveBeenCalled();
      expect(workspaceDemandTouch).not.toHaveBeenCalled();
      expect(demandKickCalls).toBe(0);
      expect(spies.persistSandboxState).not.toHaveBeenCalled();
    } finally {
      syntheticConnect.mockImplementation(original);
    }
  });

  test.each([false, true])(
    "ordinary tool does not stage historical attachments; explicit image stage uses exactly selected ref (%s)",
    async (explicit) => {
      acquireFixtureWorkspace();
      const old = {
        id: "old-image",
        role: "user",
        parts: [
          {
            type: "file",
            mediaType: "image/png",
            url: "data:image/png;base64,YQ==",
          },
          {
            type: "file",
            mediaType: "image/png",
            url: "data:image/png;base64,Yg==",
          },
        ],
      };
      const images = old.parts.map((part) => ({
        messageId: old.id,
        mediaType: part.mediaType,
        dataUrl: part.url,
      }));
      const refs = await realChatSandboxRuntime.planWorkspaceImageReferences({
        chatId: "chat-1",
        images,
      });
      if (explicit) {
        simulateWorkspaceToolDemand = false;
        simulateImageStagePath = refs[1]!.path;
      }
      await runAgentWorkflow(
        makeOptions({
          messages: [
            old,
            {
              id: "latest",
              role: "user",
              parts: [{ type: "text", text: "Continue" }],
            },
          ],
        }),
      );
      expect(agentStreamAttempts).toBe(1);
      if (explicit) {
        expect(stagedImageRefs).toHaveBeenCalledTimes(1);
        expect(stagedImageRefs).toHaveBeenCalledWith(
          expect.objectContaining({ references: [refs[1]] }),
        );
      } else expect(stagedImageRefs).not.toHaveBeenCalled();
      expect(syntheticConnect).toHaveBeenCalled();
    },
  );

  test("persists sandbox state after admitted tool demand", async () => {
    acquireFixtureWorkspace();
    await runAgentWorkflow(makeOptions());
    expect(syntheticConnect).toHaveBeenCalled();
    expect(workspaceDemandTouch).toHaveBeenCalled();
    expect(spies.persistSandboxState).toHaveBeenCalledTimes(1);
  });

  test("clears active stream in finally block", async () => {
    await runAgentWorkflow(makeOptions());

    expect(spies.clearActiveStream).toHaveBeenCalledWith(
      "chat-1",
      "wrun_test-123",
    );
  });

  test("skips diff cache refresh when no file-changing tools ran", async () => {
    await runAgentWorkflow(makeOptions());

    expect(spies.refreshDiffCache).not.toHaveBeenCalled();
  });

  test("refreshes diff cache after a write tool runs", async () => {
    acquireFixtureWorkspace();
    agentStreamParts = [];
    agentResponseMessages = [];
    agentResponse = { messages: agentResponseMessages };
    streamOnFinishCallback = undefined;
    const writeToolPart = {
      type: "tool-write",
      toolCallId: "write-1",
      state: "output-available",
      input: { filePath: "app/page.tsx" },
      output: { success: true },
    };
    agentAssistantParts = [writeToolPart];

    await runAgentWorkflow(makeOptions());

    expect(spies.refreshDiffCache).toHaveBeenCalledTimes(1);
  });

  test("runs auto-commit when enabled and not aborted", async () => {
    acquireFixtureWorkspace();
    await runAgentWorkflow(
      makeOptions({
        autoCommitEnabled: true,
        sessionTitle: "My session",
        repoOwner: "acme",
        repoName: "repo",
      }),
    );

    expect(spies.runAutoCommitStep).toHaveBeenCalledTimes(1);
    expect(spies.runAutoCommitStep).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        repoOwner: "acme",
        repoName: "repo",
      }),
    );
  });

  test("stale advertised Vercel CLI with unusable auth never demands a workspace", async () => {
    simulateVercelCliDemand = true;
    testVercelToolAuth = true;
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => ({
      didSetupWorkspace: false,
      sessionTitle: "Capability fixture",
      skills: [],
    }));
    await runAgentWorkflow(makeOptions());
    expect(vercelCallOrder).toEqual(["auth"]);
    expect(demandKickCalls).toBe(0);
    expect(vercelToolResults).toEqual([
      {
        success: false,
        error: expect.stringContaining("No usable Vercel access token"),
      },
    ]);
  });

  test("Vercel CLI acquires auth once before a workspace gate can reject", async () => {
    simulateVercelCliDemand = true;
    testVercelToolAuth = true;
    testVercelToken = "fixture-only-not-real";
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => ({
      didSetupWorkspace: false,
      sessionTitle: "Capability fixture",
      skills: [],
    }));
    await runAgentWorkflow(makeOptions());
    // The synthetic gate refuses capacity; no CLI or provider operation.
    expect(vercelCallOrder).toEqual(["auth", "workspace"]);
    expect(demandKickCalls).toBe(1);
    expect(vercelToolResults).toEqual([{ workspaceRejected: true }]);
    expect(JSON.stringify(vercelToolResults)).not.toContain(testVercelToken);
  });

  test("explicit legacy image configuration stays available until gateway migration is activated", async () => {
    const keys = [
      "IMAGE_GEN_API_URL",
      "IMAGE_GEN_API_KEY",
      "OPENAI_API_KEY",
      "ENTRY_GATEWAY_IMAGE_GENERATION_ENABLED",
    ] as const;
    const previous = Object.fromEntries(
      keys.map((key) => [key, process.env[key]]),
    );
    try {
      for (const key of keys) delete process.env[key];
      await runAgentWorkflow(makeOptions());
      expect(agentStreamOptions[0]?.generateImage).toBeUndefined();
      expect(agentStreamOptions[0]?.vercel).toMatchObject({ connected: false });

      // A second turn after valid configuration (only the capability is
      // inspected; this stream fixture never executes the callbacks).
      agentStreamOptions.length = 0;
      process.env.IMAGE_GEN_API_URL = "https://images.fixture.invalid/v1";
      process.env.IMAGE_GEN_API_KEY = "fixture-only";
      testVercelToolAuth = true;
      await runAgentWorkflow(makeOptions());
      expect(agentStreamOptions[0]?.generateImage).toMatchObject({
        generate: expect.any(Function),
      });
      expect(agentStreamOptions[0]?.vercel).toMatchObject({ connected: true });
      // Explicit migration request fails closed while the shared billing gate is unwired.
      process.env.ENTRY_GATEWAY_IMAGE_GENERATION_ENABLED = "true";
      agentStreamOptions.length = 0;
      await runAgentWorkflow(makeOptions());
      expect(agentStreamOptions[0]?.generateImage).toBeUndefined();
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

  test("closed managed review startup settles cancelled without any model call or workspace kick", async () => {
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => ({
      cancelledReason: "managed_pr_closed" as const,
      didSetupWorkspace: false,
      sessionTitle: "Fixture",
      skills: [],
    }));
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-1",
        unattended: true,
        readOnlyGithub: true,
        sandboxFreeOnly: true,
      }),
    );
    expect(agentStreamOptions).toHaveLength(0);
    expect(spies.settleManagedReviewClosureStep).toHaveBeenCalledTimes(1);
    expect(spies.finalizeAbortedChatStep).not.toHaveBeenCalled();
    expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledTimes(1);
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({
        prReviewRunId: "review-1",
        workflowStatus: "aborted",
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
    );
    expect(spies.kickSandboxLifecycleStep).not.toHaveBeenCalled();
    expect(spies.notifyChatFailedStep).not.toHaveBeenCalled();
    expect(spies.closeStream).toHaveBeenCalledTimes(1);
    expect(testManagedReviewClosed).not.toHaveBeenCalled();
  });

  test("PR closes after workspace resolution but before next model request", async () => {
    testManagedReviewClosed.mockResolvedValueOnce(true);
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-1",
        unattended: true,
        readOnlyGithub: true,
      }),
    );
    expect(testManagedReviewClosed).toHaveBeenCalledTimes(1);
    expect(agentStreamOptions).toHaveLength(0);
    expect(spies.settleManagedReviewClosureStep).toHaveBeenCalledTimes(1);
    expect(spies.finalizeAbortedChatStep).not.toHaveBeenCalled();
    expect(spies.releaseUserBillingTurnStep).toHaveBeenCalled();
    expect(spies.persistSandboxState).not.toHaveBeenCalled();
    expect(spies.kickSandboxLifecycleStep).not.toHaveBeenCalled();
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({
        prReviewRunId: "review-1",
        workflowStatus: "aborted",
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
    );
  });

  test("PR merges between two agent steps: retains prior work and charges no second inference", async () => {
    testManagedReviewClosed
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    agentFinishReason = "tool-calls";
    agentAssistantParts = [
      { type: "text", text: "Reviewed first file" },
      {
        type: "tool-github_read",
        state: "output-available",
        toolCallId: "read-1",
        input: {},
        output: { ok: true },
      },
    ];
    agentResponse = {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "read-1",
              toolName: "github_read",
              input: {},
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "read-1",
              toolName: "github_read",
              output: { type: "json", value: { ok: true } },
            },
          ],
        },
      ],
    };
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-1",
        unattended: true,
        readOnlyGithub: true,
        maxSteps: 10,
      }),
    );
    expect(testManagedReviewClosed).toHaveBeenCalledTimes(2);
    expect(agentStreamOptions).toHaveLength(1);
    expect(spies.settleManagedReviewClosureStep).toHaveBeenCalledTimes(1);
    expect(spies.finalizeAbortedChatStep).not.toHaveBeenCalled();
    expect(spies.persistSandboxState).not.toHaveBeenCalled();
    expect(spies.kickSandboxLifecycleStep).not.toHaveBeenCalled();
    expect(spies.finalizeAutomationOrPrReviewRunStep).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowStatus: "aborted",
        inputTokens: agentTotalUsage.inputTokens,
        outputTokens: agentTotalUsage.outputTokens,
      }),
    );
  });

  test("closure read became stale when a newer stream claimed the slot: no generic finalizer", async () => {
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => ({
      cancelledReason: "managed_pr_closed" as const,
      didSetupWorkspace: false,
      sessionTitle: "Fixture",
      skills: [],
    }));
    spies.settleManagedReviewClosureStep.mockResolvedValueOnce(
      "ownership_conflict",
    );
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-1",
        unattended: true,
        readOnlyGithub: true,
      }),
    );
    expect(agentStreamOptions).toHaveLength(0);
    expect(spies.finalizeAbortedChatStep).not.toHaveBeenCalled();
    expect(spies.finalizeAutomationOrPrReviewRunStep).not.toHaveBeenCalled();
    expect(spies.releaseUserBillingTurnStep).toHaveBeenCalled();
  });

  test("PR reopened between observation and atomic settlement: re-resolves and runs normally", async () => {
    spies.resolveChatSandboxRuntime.mockImplementationOnce(async () => ({
      cancelledReason: "managed_pr_closed" as const,
      didSetupWorkspace: false,
      sessionTitle: "Fixture",
      skills: [],
    }));
    spies.settleManagedReviewClosureStep.mockResolvedValueOnce("not_closed");
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-1",
        unattended: true,
        readOnlyGithub: true,
        maxSteps: 1,
      }),
    );
    expect(spies.resolveChatSandboxRuntime).toHaveBeenCalledTimes(2);
    expect(agentStreamOptions).toHaveLength(1);
    expect(spies.finalizeAbortedChatStep).not.toHaveBeenCalled();
  });

  test("forwards sandbox-free mode to runtime and blocks automatic commits even with an existing sandbox", async () => {
    await runAgentWorkflow(
      makeOptions({
        sandboxFreeOnly: true,
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
      }),
    );
    expect(spies.resolveChatSandboxRuntime).toHaveBeenCalledWith({
      userId: "user-1",
      sessionId: "session-1",
      sandboxFreeOnly: true,
    });
    expect(spies.hasAutoCommitChangesStep).not.toHaveBeenCalled();
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
    expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
  });

  test("read-only review does not auto-commit or push even with enabled user settings", async () => {
    await runAgentWorkflow(
      makeOptions({
        readOnlyGithub: true,
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
      }),
    );
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
    expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
  });

  test("runs auto PR creation when enabled and not aborted", async () => {
    acquireFixtureWorkspace();
    await runAgentWorkflow(
      makeOptions({
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
        sessionTitle: "My session",
        repoOwner: "acme",
        repoName: "repo",
      }),
    );

    expect(spies.runAutoCreatePrStep).toHaveBeenCalledTimes(1);
    expect(spies.runAutoCreatePrStep).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        repoOwner: "acme",
        repoName: "repo",
      }),
    );
  });

  test("skips optimistic commit streaming when preflight finds no changes", async () => {
    acquireFixtureWorkspace();
    spies.hasAutoCommitChangesStep.mockImplementationOnce(() =>
      Promise.resolve(false),
    );

    await runAgentWorkflow(
      makeOptions({
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
        repoOwner: "acme",
        repoName: "repo",
      }),
    );

    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
    expect(spies.runAutoCreatePrStep).toHaveBeenCalledTimes(1);
    expect(
      writtenChunks.filter((chunk) => chunk.type === "data-commit"),
    ).toEqual([]);
  });

  test.each([
    ["data-commit", "pending", 0, 0, "error", "skipped"],
    ["data-commit", "success", 1, 0, "success", "skipped"],
    ["data-pr", "pending", 1, 0, "success", "skipped"],
    ["data-pr", "success", 1, 1, "success", "success"],
  ] as const)(
    "post-LLM Git marker %s %s sink failure preserves receipts and never repeats effects",
    async (type, status, commitCalls, prCalls, commitStatus, prStatus) => {
      acquireFixtureWorkspace();
      failGitMarker = { type, status };
      spies.runAutoCommitStep.mockImplementationOnce(async () => ({
        committed: true,
        pushed: true,
        commitSha: "synthetic-commit",
      }));
      await runAgentWorkflow(
        makeOptions({
          autoCommitEnabled: true,
          autoCreatePrEnabled: true,
          repoOwner: "acme",
          repoName: "repo",
        }),
      );
      expect(agentStreamAttempts).toBe(1);
      expect(spies.runAutoCommitStep).toHaveBeenCalledTimes(commitCalls);
      expect(spies.runAutoCreatePrStep).toHaveBeenCalledTimes(prCalls);
      expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
        "chat-1",
        expect.objectContaining({
          parts: expect.arrayContaining([
            expect.objectContaining({
              type: "data-commit",
              data: expect.objectContaining({ status: commitStatus }),
            }),
            expect.objectContaining({
              type: "data-pr",
              data: expect.objectContaining({ status: prStatus }),
            }),
          ]),
        }),
        "wrun_test-123",
      );
      expect(spies.notifyChatFailedStep).not.toHaveBeenCalled();
      const usage = spies.recordWorkflowUsage.mock.calls as unknown[][];
      expect(usage.at(-1)?.[5]).toMatchObject({ status: "completed" });
    },
  );

  test.each([
    ["never", "data-commit", "pending", 0, "error"],
    ["late resolve", "data-commit", "success", 1, "success"],
    ["late reject", "data-pr", "pending", 1, "success"],
  ] as const)(
    "post-LLM Git marker timeout (%s) holds new actions and preserves durable results",
    async (settlement, type, status, commitCalls, commitStatus) => {
      acquireFixtureWorkspace();
      let resolvePending!: () => void;
      let rejectPending!: (error: Error) => void;
      const pending = new Promise<void>((resolve, reject) => {
        resolvePending = resolve;
        rejectPending = reject;
      });
      const marker = { type, status, pending, observed: 0 };
      stallGitMarker = marker;
      spies.runAutoCommitStep.mockImplementationOnce(async () => ({
        committed: true,
        pushed: true,
        commitSha: "synthetic-commit",
      }));
      // Deliberately isolate the marker deadline: terminal transport
      // finish/close are mocked here, not themselves proven bounded.
      spies.sendFinish.mockImplementationOnce(async () => {});
      spies.closeStream.mockImplementationOnce(async () => {});
      const unhandled: unknown[] = [];
      const capture = (error: unknown) => unhandled.push(error);
      process.on("unhandledRejection", capture);
      try {
        const startedAt = performance.now();
        await runAgentWorkflow(
          makeOptions({
            autoCommitEnabled: true,
            autoCreatePrEnabled: true,
            repoOwner: "acme",
            repoName: "repo",
          }),
        );
        expect(performance.now() - startedAt).toBeGreaterThanOrEqual(4_800);
        expect(marker.observed).toBe(1);
        expect(agentStreamAttempts).toBe(1);
        expect(spies.runAutoCommitStep).toHaveBeenCalledTimes(commitCalls);
        expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
        expect(spies.persistFinalAssistantMessage).toHaveBeenCalledWith(
          "chat-1",
          expect.objectContaining({
            parts: expect.arrayContaining([
              expect.objectContaining({
                type: "data-commit",
                data: expect.objectContaining({
                  status: commitStatus,
                  ...(commitStatus === "success"
                    ? {
                        committed: true,
                        pushed: true,
                        commitSha: "synthetic-commit",
                      }
                    : { committed: false, pushed: false }),
                }),
              }),
              expect.objectContaining({
                type: "data-pr",
                data: expect.objectContaining({ status: "skipped" }),
              }),
            ]),
          }),
          "wrun_test-123",
        );
        expect(spies.notifyChatFailedStep).not.toHaveBeenCalled();
        const usage = spies.recordWorkflowUsage.mock.calls as unknown[][];
        expect(usage.at(-1)?.[5]).toMatchObject({ status: "completed" });
        // The underlying write can settle after the bounded caller moved on.
        if (settlement === "late resolve") resolvePending();
        if (settlement === "late reject")
          rejectPending(new Error("Synthetic late sink rejection"));
        await Bun.sleep(20);
        expect(unhandled).toEqual([]);
        expect(spies.runAutoCommitStep).toHaveBeenCalledTimes(commitCalls);
        expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
        expect(marker.observed).toBe(1);
      } finally {
        process.off("unhandledRejection", capture);
      }
    },
    15_000,
  );

  test("streams and persists resolved git data parts", async () => {
    acquireFixtureWorkspace();
    spies.runAutoCommitStep.mockImplementationOnce(() =>
      Promise.resolve({
        committed: true,
        pushed: true,
        commitMessage: "feat: add auto git status",
        commitSha: "abc123",
      }),
    );
    spies.runAutoCreatePrStep.mockImplementationOnce(() =>
      Promise.resolve({
        created: true,
        syncedExisting: false,
        skipped: false,
        prNumber: 101,
        prUrl: "https://github.com/acme/repo/pull/101",
      }),
    );

    await runAgentWorkflow(
      makeOptions({
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
        repoOwner: "acme",
        repoName: "repo",
      }),
    );

    expect(
      writtenChunks.filter((chunk) => chunk.type === "data-commit"),
    ).toEqual([
      {
        type: "data-commit",
        id: "gen-id-1:commit",
        data: { status: "pending" },
      },
      {
        type: "data-commit",
        id: "gen-id-1:commit",
        data: {
          status: "success",
          committed: true,
          pushed: true,
          commitMessage: "feat: add auto git status",
          commitSha: "abc123",
          url: "https://github.com/acme/repo/commit/abc123",
        },
      },
    ]);
    expect(writtenChunks.filter((chunk) => chunk.type === "data-pr")).toEqual([
      {
        type: "data-pr",
        id: "gen-id-1:pr",
        data: { status: "pending" },
      },
      {
        type: "data-pr",
        id: "gen-id-1:pr",
        data: {
          status: "success",
          created: true,
          syncedExisting: false,
          prNumber: 101,
          url: "https://github.com/acme/repo/pull/101",
        },
      },
    ]);

    const persistCalls = spies.persistAssistantMessage.mock
      .calls as unknown[][];
    const persistedMessage = persistCalls.at(-1)?.[1] as {
      parts: Array<Record<string, unknown>>;
    };

    expect(persistedMessage.parts).toEqual(
      expect.arrayContaining([
        {
          type: "data-commit",
          id: "gen-id-1:commit",
          data: {
            status: "success",
            committed: true,
            pushed: true,
            commitMessage: "feat: add auto git status",
            commitSha: "abc123",
            url: "https://github.com/acme/repo/commit/abc123",
          },
        },
        {
          type: "data-pr",
          id: "gen-id-1:pr",
          data: {
            status: "success",
            created: true,
            syncedExisting: false,
            prNumber: 101,
            url: "https://github.com/acme/repo/pull/101",
          },
        },
      ]),
    );
  });

  test("prunes synthetic git-only assistant messages before the next model call", async () => {
    await runAgentWorkflow(
      makeOptions({
        messages: [
          {
            id: "user-1",
            role: "user",
            parts: [{ type: "text", text: "Hello" }],
          },
          {
            id: "assistant-git-1",
            role: "assistant",
            parts: [
              {
                type: "data-commit",
                id: "assistant-git-1:commit",
                data: { status: "success" },
              },
            ],
            metadata: {},
          },
          {
            id: "user-2",
            role: "user",
            parts: [{ type: "text", text: "What changed?" }],
          },
        ],
      }),
    );

    expect(agentInputMessages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "What changed?" }],
      },
    ]);
  });

  test("skips auto PR creation when auto-commit does not push the latest commit", async () => {
    acquireFixtureWorkspace();
    spies.runAutoCommitStep.mockImplementationOnce(() =>
      Promise.resolve({
        committed: true,
        pushed: false,
        error: "Commit succeeded but push failed",
      }),
    );

    await runAgentWorkflow(
      makeOptions({
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
        repoOwner: "acme",
        repoName: "repo",
      }),
    );

    expect(spies.runAutoCommitStep).toHaveBeenCalledTimes(1);
    expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
  });

  test("skips post-finish automation when the agent pauses for tool input", async () => {
    agentFinishReason = "tool-calls";
    agentRawFinishReason = "provider_tool_use";
    agentStreamParts = [
      {
        type: "finish-step",
        finishReason: "tool-calls",
        rawFinishReason: "provider_tool_use",
        usage: agentTotalUsage,
      },
    ];

    await runAgentWorkflow(
      makeOptions({
        messages: [
          {
            id: "assistant-1",
            role: "assistant",
            parts: [
              {
                type: "tool-invocation",
                state: "approval-requested",
              },
            ],
            metadata: {},
          },
        ],
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
        repoOwner: "acme",
        repoName: "repo",
      }),
    );

    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
    expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
  });

  test("skips auto PR creation when not enabled", async () => {
    await runAgentWorkflow(
      makeOptions({
        autoCommitEnabled: true,
        autoCreatePrEnabled: false,
        repoOwner: "acme",
        repoName: "repo",
      }),
    );

    expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
  });

  test("skips auto-commit when not enabled", async () => {
    await runAgentWorkflow(
      makeOptions({
        autoCommitEnabled: false,
      }),
    );

    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
  });

  test("skips auto-commit when repoOwner is missing", async () => {
    spies.resolveChatSandboxRuntime.mockImplementationOnce(() =>
      Promise.resolve(
        createResolvedChatSandboxRuntime({
          repoOwner: undefined,
          repoName: "repo",
        }),
      ),
    );

    await runAgentWorkflow(
      makeOptions({
        autoCommitEnabled: true,
      }),
    );

    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
  });

  test("skips auto-commit when repoName is missing", async () => {
    spies.resolveChatSandboxRuntime.mockImplementationOnce(() =>
      Promise.resolve(
        createResolvedChatSandboxRuntime({
          repoOwner: "acme",
          repoName: undefined,
        }),
      ),
    );

    await runAgentWorkflow(
      makeOptions({
        autoCommitEnabled: true,
      }),
    );

    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
  });

  test("stop plus pending approval does not dequeue a user prompt or mutate GitHub", async () => {
    agentAssistantParts = [
      {
        type: "tool-bash",
        toolCallId: "approval-1",
        state: "approval-requested",
        input: { command: "pnpm test" },
        approval: { id: "approval-1" },
      },
      { type: "text", text: "Waiting for approval." },
    ];

    await runAgentWorkflow(
      makeOptions({ autoCommitEnabled: true, autoCreatePrEnabled: true }),
    );

    expect(spies.persistFinalAssistantMessage).toHaveBeenCalled();
    expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
    expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
  });

  test("known length stop preserves explicit queued user continuation without an auto-commit", async () => {
    agentFinishReason = "length";
    agentRawFinishReason = "length";
    await runAgentWorkflow(
      makeOptions({ autoCommitEnabled: true, autoCreatePrEnabled: true }),
    );

    expect(spies.persistFinalAssistantMessage).toHaveBeenCalled();
    expect(spies.startNextQueuedWorkflowStep).toHaveBeenCalledTimes(1);
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
    expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
  });

  test("losing final ownership skips publication and queued successor side effects", async () => {
    spies.persistFinalAssistantMessage.mockImplementationOnce(
      async () => false,
    );
    await runAgentWorkflow(
      makeOptions({
        prReviewRunId: "review-stale",
        unattended: true,
        maxSteps: 2,
      }),
    );
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledTimes(1);
    expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
    expect(spies.reconcileSessionStatusStep).not.toHaveBeenCalled();
    expect(spies.finalizeAutomationOrPrReviewRunStep).not.toHaveBeenCalled();
  });
  test("chains next queued prompt into a fresh durable workflow after turn finalization", async () => {
    const callOrder: string[] = [];
    spies.persistFinalAssistantMessage.mockImplementationOnce(async () => {
      callOrder.push("persistFinalAssistantMessage");
      return true;
    });
    spies.releaseUserBillingTurnStep.mockImplementationOnce(async () => {
      callOrder.push("releaseUserBillingTurnStep");
    });
    spies.startNextQueuedWorkflowStep.mockImplementationOnce(async () => {
      callOrder.push("startNextQueuedWorkflowStep");
      return { started: true, runId: "wrun_queued-2" };
    });
    spies.closeStream.mockImplementationOnce(async (writable) => {
      callOrder.push("closeStream");
      await writable.close();
    });

    await runAgentWorkflow(makeOptions({ maxSteps: 2 }));

    expect(spies.startNextQueuedWorkflowStep).toHaveBeenCalledTimes(1);
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual([
      "persistFinalAssistantMessage",
      "releaseUserBillingTurnStep",
      "startNextQueuedWorkflowStep",
      "closeStream",
    ]);
  });

  test("continues execution, checkpoints live tool parts to Postgres mid-step, and persists final message", async () => {
    agentStreamParts = [
      { type: "start-step" },
      {
        type: "tool-input-available",
        toolCallId: "tool_bash_1",
        toolName: "bash",
        input: { command: "pnpm test" },
      },
      {
        type: "tool-output-available",
        toolCallId: "tool_bash_1",
        output: { stdout: "All tests pass", exitCode: 0 },
      },
      { type: "text-start", id: "txt_1" },
      { type: "text-delta", id: "txt_1", delta: "Completed in the cloud." },
      {
        type: "finish-step",
        finishReason: "stop",
        rawFinishReason: "stop",
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      },
    ];
    agentAssistantParts = [
      { type: "step-start" },
      {
        type: "tool-bash",
        toolCallId: "tool_bash_1",
        state: "output-available",
        input: { command: "pnpm test" },
        output: { stdout: "All tests pass", exitCode: 0 },
      },
      { type: "text", text: "Completed in the cloud." },
    ];

    await runAgentWorkflow(makeOptions());

    expect(spies.persistAssistantMessageInternal).toHaveBeenCalled();
    const firstCheckpointCall =
      spies.persistAssistantMessageInternal.mock.calls[0];
    expect(firstCheckpointCall?.[0]).toBe("chat-1");
    expect(firstCheckpointCall?.[1]).toMatchObject({
      role: "assistant",
      parts: expect.arrayContaining([
        expect.objectContaining({
          type: "tool-bash",
          toolCallId: "tool_bash_1",
        }),
      ]),
    });
    expect(spies.persistFinalAssistantMessage).toHaveBeenCalledTimes(1);
  });

  test("preserves preliminary: true on mid-step tool-output-available checkpoints", async () => {
    agentStreamParts = [
      { type: "start-step" },
      {
        type: "tool-input-available",
        toolCallId: "tool_task_prelim_1",
        toolName: "task",
        input: { subagentType: "explorer", task: "Audit routes" },
      },
      {
        type: "tool-output-available",
        toolCallId: "tool_task_prelim_1",
        preliminary: true,
        output: { status: "running", streamedText: "Inspecting..." },
      },
      {
        type: "tool-input-available",
        toolCallId: "tool_read_trigger",
        toolName: "read",
        input: { filePath: "README.md" },
      },
      {
        type: "finish-step",
        finishReason: "stop",
        rawFinishReason: "stop",
        usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
      },
    ];
    agentAssistantParts = [
      { type: "step-start" },
      {
        type: "tool-task",
        toolCallId: "tool_task_prelim_1",
        state: "output-available",
        preliminary: false,
        input: { subagentType: "explorer", task: "Audit routes" },
        output: { status: "completed" },
      },
      { type: "text", text: "Done." },
    ];

    await runAgentWorkflow(makeOptions());

    const checkpointPayloads =
      spies.persistAssistantMessageInternal.mock.calls.map(
        (call) => call[1] as { parts?: Array<Record<string, unknown>> },
      );
    const sawPreliminaryTask = checkpointPayloads.some((msg) =>
      msg?.parts?.some(
        (p) =>
          p.type === "tool-task" &&
          p.toolCallId === "tool_task_prelim_1" &&
          p.state === "output-available" &&
          p.preliminary === true,
      ),
    );
    expect(sawPreliminaryTask).toBe(true);
  });

  test("still clears stream and sends finish even on step error", async () => {
    // Mock the agent to throw
    mock.module("@/app/config", () => ({
      ...realAppConfig,
      webAgent: {
        tools: {},
        stream: async () => {
          throw Object.assign(new Error("Session is archived"), {
            name: "FatalError",
          });
        },
      },
    }));

    // Re-import to pick up new mock
    const { runAgentWorkflow: reloadedRun } = await import("./chat");

    try {
      await reloadedRun(makeOptions());
    } catch {
      // Expected to throw
    }

    // The finally block should still fire
    expect(spies.clearActiveStream).toHaveBeenCalled();
  });

  test("cancels workflow run and releases billing turn when startup claim conflicts", async () => {
    spies.claimActiveStream.mockImplementationOnce(async () => "conflict");

    await runAgentWorkflow(makeOptions());

    expect(spies.cancelWorkflowRunStep).toHaveBeenCalledWith("wrun_test-123");
    expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledWith(
      "user-1",
      "wrun_test-123",
    );
    expect(spies.closeStream).toHaveBeenCalledTimes(1);
    expect(spies.persistFinalAssistantMessage).not.toHaveBeenCalled();
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
  });

  test("finalizes aborted workflow without overwriting cancelled status or running post-finish automation", async () => {
    mock.module("@/app/config", () => ({
      ...realAppConfig,
      webAgent: {
        tools: {},
        stream: async () => {
          runStatus = "cancelled";
          throw Object.assign(new Error("The operation was aborted"), {
            name: "AbortError",
          });
        },
      },
    }));

    const { runAgentWorkflow: reloadedRun } = await import("./chat");
    await reloadedRun(
      makeOptions({
        autoCommitEnabled: true,
        autoCreatePrEnabled: true,
        repoOwner: "acme",
        repoName: "repo",
      }),
    );

    expect(spies.finalizeAbortedChatStep).toHaveBeenCalledWith(
      "chat-1",
      "wrun_test-123",
    );
    expect(spies.releaseUserBillingTurnStep).toHaveBeenCalledWith(
      "user-1",
      "wrun_test-123",
    );
    expect(spies.persistFinalAssistantMessage).not.toHaveBeenCalled();
    expect(spies.reconcileSessionStatusStep).not.toHaveBeenCalled();
    expect(spies.runAutoCommitStep).not.toHaveBeenCalled();
    expect(spies.runAutoCreatePrStep).not.toHaveBeenCalled();
    expect(spies.startNextQueuedWorkflowStep).not.toHaveBeenCalled();
    expect(spies.recordWorkflowUsage).toHaveBeenCalledWith(
      "user-1",
      expect.any(String),
      undefined,
      expect.any(Object),
      undefined,
      expect.objectContaining({
        workflowRunId: "wrun_test-123",
        status: "aborted",
      }),
    );
  });

  test("delivers steering inbox messages atomically once so they never trigger repeated inbox loops", async () => {
    let unreadCalls = 0;
    mock.module("@/lib/db/inbox", () => ({
      getUnreadInboxMessages: async () => {
        unreadCalls += 1;
        return unreadCalls === 1
          ? [
              {
                id: "m1",
                content: "Focus on TypeScript",
                createdAt: new Date(),
              },
            ]
          : [];
      },
      markInboxMessagesRead: async () => {},
    }));

    const seenMessagesPerStep: Array<Array<Record<string, unknown>>> = [];
    let callIndex = 0;

    mock.module("@/app/config", () => ({
      ...realAppConfig,
      webAgent: {
        tools: {},
        stream: async ({
          messages,
        }: {
          messages: Array<Record<string, unknown>>;
        }) => {
          callIndex += 1;
          seenMessagesPerStep.push(structuredClone(messages));
          if (callIndex === 1) {
            return {
              toUIMessageStream: async function* ({
                onFinish,
              }: {
                onFinish?: (ev: { responseMessage: unknown }) => void;
              }) {
                yield { type: "start-step" };
                yield {
                  type: "tool-input-available",
                  toolCallId: "tc-inbox-1",
                  toolName: "inbox",
                  input: {},
                };
                yield {
                  type: "tool-output-available",
                  toolCallId: "tc-inbox-1",
                  output: {
                    success: true,
                    unreadCount: 1,
                    newlyReadCount: 1,
                    messages: [{ id: "m1", content: "Focus on TypeScript" }],
                  },
                };
                onFinish?.({
                  responseMessage: {
                    id: "assistant-1",
                    role: "assistant",
                    parts: [
                      {
                        type: "tool-inbox",
                        toolCallId: "tc-inbox-1",
                        state: "output-available",
                        input: {},
                        output: {
                          success: true,
                          unreadCount: 1,
                          newlyReadCount: 1,
                        },
                      },
                    ],
                  },
                });
              },
              totalUsage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
              finishReason: Promise.resolve("tool-calls"),
              rawFinishReason: Promise.resolve("tool_calls"),
              response: Promise.resolve({
                messages: [
                  {
                    role: "assistant",
                    content: [
                      {
                        type: "tool-call",
                        toolCallId: "tc-inbox-1",
                        toolName: "inbox",
                        input: {},
                      },
                    ],
                  },
                  {
                    role: "tool",
                    content: [
                      {
                        type: "tool-result",
                        toolCallId: "tc-inbox-1",
                        toolName: "inbox",
                        output: {
                          type: "json",
                          value: {
                            success: true,
                            unreadCount: 1,
                            newlyReadCount: 1,
                          },
                        },
                      },
                    ],
                  },
                ],
              }),
              steps: Promise.resolve([]),
            };
          }
          return {
            toUIMessageStream: async function* ({
              onFinish,
            }: {
              onFinish?: (ev: { responseMessage: unknown }) => void;
            }) {
              yield { type: "start-step" };
              yield { type: "text-start", id: "t2" };
              yield {
                type: "text-delta",
                id: "t2",
                delta: "Done with research.",
              };
              onFinish?.({
                responseMessage: {
                  id: "assistant-1",
                  role: "assistant",
                  parts: [{ type: "text", text: "Done with research." }],
                },
              });
            },
            totalUsage: Promise.resolve({ inputTokens: 12, outputTokens: 8 }),
            finishReason: Promise.resolve("stop"),
            rawFinishReason: Promise.resolve("stop"),
            response: Promise.resolve({
              messages: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Done with research." }],
                },
              ],
            }),
            steps: Promise.resolve([]),
          };
        },
      },
    }));

    const { runAgentWorkflow: reloadedRun } = await import("./chat");
    await reloadedRun(makeOptions({ maxSteps: 5 }));

    expect(seenMessagesPerStep).toHaveLength(2);
    const step1Text = JSON.stringify(seenMessagesPerStep[0]);
    const step2Text = JSON.stringify(seenMessagesPerStep[1]);
    expect(step1Text).toContain("STEERING MESSAGE FROM USER");
    expect(step1Text).toContain("Focus on TypeScript");
    expect(step1Text).not.toContain(
      "HIGH-PRIORITY STEERING INBOX INTERVENTION",
    );
    expect(step2Text).not.toContain(
      "HIGH-PRIORITY STEERING INBOX INTERVENTION",
    );
    expect(step2Text).toContain("tc-inbox-1");
  });

  test("reasoning-only stream interrupted after finish metadata retries rather than returning a false success", async () => {
    let streamCalls = 0;
    mock.module("@/app/config", () => ({
      ...realAppConfig,
      webAgent: {
        tools: {},
        stream: async () => {
          streamCalls++;
          const interrupted = streamCalls === 1;
          return {
            toUIMessageStream: async function* ({
              messageMetadata,
              onFinish,
            }: {
              messageMetadata?: (ev: {
                part: Record<string, unknown>;
              }) => unknown;
              onFinish?: (ev: { responseMessage: unknown }) => void;
            }) {
              yield { type: "start-step" };
              if (interrupted) {
                yield { type: "reasoning-start", id: "r1" };
                yield { type: "reasoning-delta", id: "r1", delta: "Thinking" };
                messageMetadata?.({
                  part: {
                    type: "finish-step",
                    finishReason: "stop",
                    rawFinishReason: "stop",
                    usage: { inputTokens: 10, outputTokens: 5 },
                  },
                });
                throw new Error("provider stream closed");
              }
              yield { type: "text-start", id: "recovered" };
              yield { type: "text-delta", id: "recovered", delta: "Recovered" };
              onFinish?.({
                responseMessage: {
                  id: "assistant-1",
                  role: "assistant",
                  parts: [{ type: "text", text: "Recovered" }],
                },
              });
            },
            totalUsage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
            finishReason: Promise.resolve("stop"),
            rawFinishReason: Promise.resolve("stop"),
            response: Promise.resolve({
              messages: interrupted
                ? []
                : [{ role: "assistant", content: "Recovered" }],
            }),
            steps: Promise.resolve([]),
          };
        },
      },
    }));
    const { runAgentWorkflow: reloadedRun } = await import("./chat");
    await reloadedRun(makeOptions({ maxSteps: 10 }));
    expect(streamCalls).toBe(2);
    expect(sleepCalls).toHaveLength(1);
    expect(
      writtenChunks.some(
        (chunk) => chunk.type === "text-delta" && chunk.delta === "Recovered",
      ),
    ).toBe(true);
  });

  test("does not replay a tool after its stream is interrupted before a result", async () => {
    let streamCalls = 0;
    mock.module("@/app/config", () => ({
      ...realAppConfig,
      webAgent: {
        tools: {},
        stream: async () => {
          streamCalls++;
          return {
            toUIMessageStream: async function* ({
              messageMetadata,
            }: {
              messageMetadata?: (ev: {
                part: Record<string, unknown>;
              }) => unknown;
            }) {
              yield { type: "start-step" };
              yield {
                type: "tool-input-available",
                toolCallId: "possibly-executed-write",
                toolName: "write",
                input: { filePath: "app/page.tsx", content: "hello" },
              };
              messageMetadata?.({
                part: {
                  type: "finish-step",
                  finishReason: "tool-calls",
                  rawFinishReason: "tool_calls",
                  usage: { inputTokens: 10, outputTokens: 5 },
                },
              });
              throw new Error("provider stream closed after tool execution");
            },
            totalUsage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
            finishReason: Promise.resolve("error"),
            rawFinishReason: Promise.resolve("error"),
            response: Promise.resolve({ messages: [] }),
            steps: Promise.resolve([]),
          };
        },
      },
    }));
    const { runAgentWorkflow: reloadedRun } = await import("./chat");
    await expect(reloadedRun(makeOptions({ maxSteps: 10 }))).rejects.toThrow();
    expect(streamCalls).toBe(1);
    expect(sleepCalls).toHaveLength(0);
    expect(spies.persistAssistantMessageInternal).toHaveBeenCalled();
  });

  test("reconstructs completed tool history on metadata rejection and breaks zero-progress tool-calls loops instead of repeating forever", async () => {
    let streamCalls = 0;
    mock.module("@/app/config", () => ({
      ...realAppConfig,
      webAgent: {
        tools: {},
        stream: async () => {
          streamCalls += 1;
          return {
            toUIMessageStream: async function* ({
              messageMetadata,
            }: {
              messageMetadata?: (ev: {
                part: Record<string, unknown>;
              }) => unknown;
            }) {
              yield { type: "start-step" };
              yield { type: "text-start", id: `t-${streamCalls}` };
              yield {
                type: "text-delta",
                id: `t-${streamCalls}`,
                delta: `I'll research attempt ${streamCalls}.`,
              };
              messageMetadata?.({
                part: {
                  type: "finish-step",
                  finishReason: "tool-calls",
                  rawFinishReason: "tool_calls",
                  usage: { inputTokens: 10, outputTokens: 5 },
                },
              });
            },
            totalUsage: Promise.reject(new Error("metadata stream dropped")),
            finishReason: Promise.reject(new Error("metadata stream dropped")),
            rawFinishReason: Promise.reject(
              new Error("metadata stream dropped"),
            ),
            response: Promise.reject(new Error("metadata stream dropped")),
            steps: Promise.reject(new Error("metadata stream dropped")),
          };
        },
      },
    }));

    const { runAgentWorkflow: reloadedRun } = await import("./chat");
    await reloadedRun(makeOptions({ maxSteps: 10 }));

    // Downgrades to finishReason="stop" immediately on step 1 because zero
    // completed (tool-call, tool-result) pairs exist — never loops 10 times!
    expect(streamCalls).toBe(1);
  });

  test("breaks runaway loop when consecutive tool-calls steps append zero tool results", async () => {
    let streamCalls = 0;
    mock.module("@/app/config", () => ({
      ...realAppConfig,
      webAgent: {
        tools: {},
        stream: async () => {
          streamCalls += 1;
          return {
            toUIMessageStream: async function* ({
              onFinish,
            }: {
              onFinish?: (ev: { responseMessage: unknown }) => void;
            }) {
              yield { type: "start-step" };
              yield { type: "text-start", id: `t-${streamCalls}` };
              yield {
                type: "text-delta",
                id: `t-${streamCalls}`,
                delta: `Opening attempt ${streamCalls}`,
              };
              onFinish?.({
                responseMessage: {
                  id: "assistant-1",
                  role: "assistant",
                  parts: [
                    { type: "text", text: `Opening attempt ${streamCalls}` },
                  ],
                },
              });
            },
            totalUsage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
            finishReason: Promise.resolve("tool-calls"),
            rawFinishReason: Promise.resolve("tool_calls"),
            response: Promise.resolve({
              // Assistant emits a dangling tool-call with NO tool-result
              messages: [
                {
                  role: "assistant",
                  content: [
                    { type: "text", text: `Opening attempt ${streamCalls}` },
                    {
                      type: "tool-call",
                      toolCallId: `dangling-${streamCalls}`,
                      toolName: "web_search",
                      input: { query: `query-${streamCalls}` },
                    },
                  ],
                },
              ],
            }),
            steps: Promise.resolve([]),
          };
        },
      },
    }));

    const { runAgentWorkflow: reloadedRun } = await import("./chat");
    await reloadedRun(makeOptions({ maxSteps: 10 }));

    // Stops at 2 zero-progress steps instead of looping 10+ times!
    expect(streamCalls).toBe(2);
  });

  test("skips LLM execution and preserves unread inbox messages when chat is cancelled before step", async () => {
    const markReadSpy = mock(async () => {});
    let streamCalls = 0;

    mock.module("@/lib/db/sessions", () => ({
      ...realDbSessions,
      getChatById: async () => ({
        ...testChatRecord,
        status: "cancelled",
      }),
      getSessionById: async () => testSessionRecord,
    }));
    mock.module("@/lib/db/inbox", () => ({
      getUnreadInboxMessages: async () => [
        {
          id: "unread-1",
          content: "do not swallow me",
          createdAt: new Date(),
        },
      ],
      markInboxMessagesRead: markReadSpy,
    }));
    mock.module("@/app/config", () => ({
      ...realAppConfig,
      webAgent: {
        tools: {},
        stream: async () => {
          streamCalls += 1;
          throw new Error("should not call stream when cancelled");
        },
      },
    }));

    try {
      const { runAgentWorkflow: reloadedRun } = await import("./chat");
      await reloadedRun(makeOptions({ maxSteps: 3 }));

      expect(streamCalls).toBe(0);
      expect(markReadSpy).not.toHaveBeenCalled();
      expect(spies.finalizeAbortedChatStep).toHaveBeenCalledWith(
        "chat-1",
        "wrun_test-123",
      );
      expect(spies.persistAssistantMessage).not.toHaveBeenCalled();
    } finally {
      mock.module("@/lib/db/sessions", () => ({
        ...realDbSessions,
        getChatById: async () => testChatRecord,
        getSessionById: async () => testSessionRecord,
      }));
    }
  });

  test("halts multi-step loop immediately when post-step cancellation is detected inside runAgentStep", async () => {
    let streamCalls = 0;
    let chatCancelled = false;

    mock.module("@/lib/db/sessions", () => ({
      ...realDbSessions,
      getChatById: async () => ({
        ...testChatRecord,
        status: chatCancelled ? "cancelled" : "running",
      }),
      getSessionById: async () => testSessionRecord,
    }));
    mock.module("@/lib/db/inbox", () => ({
      getUnreadInboxMessages: async () => [],
      markInboxMessagesRead: async () => {},
    }));
    mock.module("@/app/config", () => ({
      ...realAppConfig,
      webAgent: {
        tools: {},
        stream: async () => {
          streamCalls += 1;
          // Simulate user clicking Stop while step 1 is finishing
          chatCancelled = true;
          return {
            toUIMessageStream: async function* ({
              onFinish,
            }: {
              onFinish?: (ev: { responseMessage: unknown }) => void;
            }) {
              yield { type: "start-step" };
              yield { type: "text-start", id: "t1" };
              yield { type: "text-delta", id: "t1", delta: "Working..." };
              onFinish?.({
                responseMessage: {
                  id: "assistant-1",
                  role: "assistant",
                  parts: [{ type: "text", text: "Working..." }],
                },
              });
            },
            totalUsage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
            finishReason: Promise.resolve("tool-calls"),
            rawFinishReason: Promise.resolve("tool_calls"),
            response: Promise.resolve({
              messages: [
                {
                  role: "assistant",
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: "tc-1",
                      toolName: "read",
                      input: { filePath: "README.md" },
                    },
                  ],
                },
                {
                  role: "tool",
                  content: [
                    {
                      type: "tool-result",
                      toolCallId: "tc-1",
                      toolName: "read",
                      output: { type: "json", value: { content: "ok" } },
                    },
                  ],
                },
              ],
            }),
            steps: Promise.resolve([]),
          };
        },
      },
    }));

    try {
      const { runAgentWorkflow: reloadedRun } = await import("./chat");
      await reloadedRun(makeOptions({ maxSteps: 5 }));

      expect(streamCalls).toBe(1);
      expect(spies.finalizeAbortedChatStep).toHaveBeenCalledWith(
        "chat-1",
        "wrun_test-123",
      );
      expect(spies.persistAssistantMessageInternal).toHaveBeenCalled();
      // Only called once by post-loop abort finalization (not inside the step loop).
      expect(spies.persistAssistantMessage).toHaveBeenCalledTimes(1);
    } finally {
      mock.module("@/lib/db/sessions", () => ({
        ...realDbSessions,
        getChatById: async () => testChatRecord,
        getSessionById: async () => testSessionRecord,
      }));
    }
  });

  test("authoritative free daily, free temporary capacity, balance and paid window gates persist distinct codes", async () => {
    const previousPlan = testBillingPlan;
    const previousModel = testChatRecord.modelId;
    try {
      for (const scenario of [
        {
          plan: "free" as const,
          daily: true,
          enabled: true,
          balance: 100_000,
          usage: 0,
          code: "FREE_DAILY_LIMIT_REACHED",
        },
        {
          plan: "free" as const,
          daily: false,
          enabled: false,
          balance: 100_000,
          usage: 0,
          code: "FREE_TIER_TEMPORARILY_DISABLED",
        },
        {
          plan: "pro" as const,
          daily: false,
          enabled: true,
          balance: 0,
          usage: 0,
          code: "PLAN_BALANCE_EXHAUSTED",
        },
        {
          plan: "builder_monthly" as const,
          daily: false,
          enabled: true,
          balance: 100_000,
          usage: 100_000,
          code: "PLAN_WINDOW_LIMIT_REACHED",
        },
      ]) {
        testBillingPlan = scenario.plan;
        testChatRecord.modelId = "deepseek/deepseek-v4.1-flash";
        testFreeDailyExceeded = scenario.daily;
        testFreeGateEnabled = scenario.enabled;
        testBalanceCents = scenario.balance;
        testUsageWindowCents = scenario.usage;
        await runAgentWorkflow(makeOptions());
        expect(
          spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[1],
        ).toMatchObject({ metadata: { turnErrorCode: scenario.code } });
      }
      expect(agentStreamAttempts).toBe(0);
      expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
    } finally {
      testBillingPlan = previousPlan;
      testChatRecord.modelId = previousModel;
    }
  });

  test("managed session inference is blocked after a downgrade independently of launch route", async () => {
    const previous = testBillingPlan;
    try {
      testBillingPlan = "free";
      for (const kind of ["automation", "pr_review"] as const) {
        testSessionRecord.kind = kind;
        await runAgentWorkflow(makeOptions());
        const persisted =
          spies.persistFinalAssistantMessage.mock.calls.at(-1)?.[1];
        expect(persisted).toMatchObject({
          metadata: { turnErrorCode: "SETUP_BLOCKED" },
        });
        expect(JSON.stringify(persisted)).toContain(
          "require an active paid plan",
        );
      }
      expect(agentStreamAttempts).toBe(0);
      expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
    } finally {
      testBillingPlan = previous;
      delete testSessionRecord.kind;
    }
  });

  test("a setup gate appends its notice without erasing previously persisted assistant work", async () => {
    const previousPlan = testBillingPlan;
    const previousModelId = testChatRecord.modelId;
    testBillingPlan = "free";
    testChatRecord = {
      ...testChatRecord,
      modelId: "anthropic/claude-opus-4.6",
    };
    const priorParts = [
      { type: "text" as const, text: "Completed earlier checkpoint." },
      {
        type: "tool-bash" as const,
        state: "output-available" as const,
        toolCallId: "prior-command",
        input: { command: "pnpm test" },
        output: { stdout: "All tests pass", exitCode: 0 },
      },
    ];
    try {
      await runAgentWorkflow(
        makeOptions({
          messages: [
            {
              id: "assistant-1",
              role: "assistant",
              parts: priorParts,
              metadata: {},
            },
          ],
        }),
      );
      expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
      expect(spies.persistFinalAssistantMessage).toHaveBeenCalledTimes(1);
      const persisted = spies.persistFinalAssistantMessage.mock
        .calls[0]?.[1] as {
        parts: unknown[];
        metadata?: { turnError?: string; turnErrorCode?: string };
      };
      expect(persisted.parts).toEqual(priorParts);
      expect(persisted.metadata).toMatchObject({
        turnError:
          "This model requires a paid plan. Upgrade your plan to chat with paid models.",
        turnErrorCode: "MODEL_PLAN_REQUIRED",
      });
    } finally {
      testBillingPlan = previousPlan;
      testChatRecord = { ...testChatRecord, modelId: previousModelId };
    }
  });

  test("stops instantly with paid-plan error reply without provisioning sandbox when a free user sends to a paid model", async () => {
    const previousPlan = testBillingPlan;
    const previousModelId = testChatRecord.modelId;
    testBillingPlan = "free";
    testChatRecord = {
      ...testChatRecord,
      modelId: "anthropic/claude-opus-4.6",
    };

    try {
      await runAgentWorkflow({
        messages: [
          {
            id: "user-paid-block-1",
            role: "user",
            parts: [{ type: "text", text: "Build me a landing page" }],
          },
        ],
        chatId: "chat-1",
        sessionId: "session-1",
        userId: "user-1",
        requestUrl: "http://localhost:3000/api/chat",
        authSession: null,
        assistantId: "assistant-paid-block-1",
      });

      expect(spies.resolveChatSandboxRuntime).not.toHaveBeenCalled();
      expect(spies.kickSandboxLifecycleStep).not.toHaveBeenCalled();
      expect(spies.persistFinalAssistantMessage).toHaveBeenCalledTimes(1);
      const persistedMsg = spies.persistFinalAssistantMessage.mock
        .calls[0]?.[1] as {
        role: string;
        parts: Array<{ type: string; text?: string }>;
      };
      expect(persistedMsg.role).toBe("assistant");
      expect(persistedMsg.parts).toEqual([
        syntheticTerminalTextPart(
          createSyntheticTerminalTextReceipt(
            "wrun_test-123",
            "setup-blocked",
            "This model requires a paid plan. Upgrade your plan to chat with paid models.",
          ),
        ),
      ]);
      expect(spies.clearActiveStream).toHaveBeenCalledTimes(1);
      expect(spies.sendFinish).toHaveBeenCalledTimes(1);
      expect(spies.closeStream).toHaveBeenCalledTimes(1);
    } finally {
      testBillingPlan = previousPlan;
      testChatRecord = {
        ...testChatRecord,
        modelId: previousModelId,
      };
    }
  });
});

// ── Subagent billing references ────────────────────────────────────
// billing_usage_events dedupes on (userId, reference) with
// onConflictDoNothing, so the subagent segment of a billing reference
// must identify the (subagent, model step) pair itself -- not this
// execution's finish order. chat.ts's runAgentStep keys it on the
// launching task tool call's own toolCallId plus the subagent's internal
// step index (see packages/agent tools/task.ts), forwarded through the
// guard's spendCents callback. These tests exercise that same
// guard -> spendCents -> buildSubagentBillingReference wiring.

const SUBAGENT_BILLING_TEST_COST: AvailableModelCost = {
  input: 2,
  output: 6,
  cache_read: 0.25,
  cache_write: 2,
};

const subagentStepUsage = (inputTokens: number) =>
  ({
    inputTokens,
    cachedInputTokens: 0, // deprecated field: adapters leave it at 0
    inputTokenDetails: { cacheReadTokens: 0 },
    outputTokens: 100,
    totalTokens: inputTokens + 100,
    outputTokenDetails: {},
  }) as unknown as LanguageModelUsage;

function makeUsageRecordingGuard() {
  const recorded: Array<{
    costUsd: number | undefined;
    modelId: string | undefined;
    subagentStepId: string | undefined;
  }> = [];
  const guard = buildSubagentBudgetGuard({
    getWindowRemainingCents: () => null,
    getBalanceRemainingCents: () => 100_000,
    getEnforceCreditBlock: () => true,
    getCost: () => SUBAGENT_BILLING_TEST_COST,
    spendCents: (costCents, costUsd, modelId, subagentStepId) => {
      recorded.push({ costUsd, modelId, subagentStepId });
      return applySpendToBudgets({
        remainingWindowBudgetCents: null,
        remainingBalanceCents: 100_000,
        enforceCreditBlock: true,
        costCents,
      });
    },
  });
  return { guard, recorded };
}

const referenceFor = (subagentStepId: string | undefined) =>
  buildSubagentBillingReference({
    workflowRunId: "wrun_test-123",
    stepNumber: 3,
    subagentStepId: subagentStepId ?? "",
  });

describe("subagent billing references (replay-safe attribution)", () => {
  test("two subagents recording usage produce different references", () => {
    // Two task tool calls launched from the SAME workflow step with the
    // same model and per-step cost: every reference is distinct, so the
    // ledger can never drop one subagent's usage as another's duplicate,
    // whatever the finish order.
    const { guard, recorded } = makeUsageRecordingGuard();
    guard.noteSubagentStepUsage(
      "qwen3.8-max",
      subagentStepUsage(10_000),
      "toolu_alpha:1",
    );
    guard.noteSubagentStepUsage(
      "qwen3.8-max",
      subagentStepUsage(10_000),
      "toolu_beta:1",
    );
    guard.noteSubagentStepUsage(
      "qwen3.8-max",
      subagentStepUsage(10_000),
      "toolu_alpha:2",
    );
    guard.noteSubagentStepUsage(
      "qwen3.8-max",
      subagentStepUsage(10_000),
      "toolu_beta:2",
    );

    expect(recorded).toHaveLength(4);
    // The guard actually forwards the step ids -- the wiring chat.ts's
    // reference builder relies on.
    expect(recorded.map((r) => r.subagentStepId)).toEqual([
      "toolu_alpha:1",
      "toolu_beta:1",
      "toolu_alpha:2",
      "toolu_beta:2",
    ]);

    const references = recorded.map((r) => referenceFor(r.subagentStepId));
    expect(references).toHaveLength(new Set(references).size);
    expect(references).toEqual([
      "wrun_test-123:main-step:3:subagent-step:toolu_alpha:1",
      "wrun_test-123:main-step:3:subagent-step:toolu_beta:1",
      "wrun_test-123:main-step:3:subagent-step:toolu_alpha:2",
      "wrun_test-123:main-step:3:subagent-step:toolu_beta:2",
    ]);
  });

  test("a replayed sequence produces the same references as the first execution", () => {
    // The reference is a pure function of (workflowRunId, stepNumber,
    // subagent step id): a replayed step re-maps the same subagent
    // sequence to the identical references (so the ledger's dedupe --
    // not a reshuffled counter -- decides what happens), and even a
    // replay whose concurrent subagents finish in a different
    // interleaving maps every step to the same reference it had before.
    const firstExecution = [
      "toolu_alpha:1",
      "toolu_beta:1",
      "toolu_alpha:2",
      "toolu_beta:2",
    ];
    expect(firstExecution.map(referenceFor)).toEqual(
      [...firstExecution].map(referenceFor),
    );

    // Same steps, different finish order on the replay: same references.
    const replayedDifferentOrder = [
      "toolu_beta:1",
      "toolu_alpha:2",
      "toolu_beta:2",
      "toolu_alpha:1",
    ];
    expect(new Set(replayedDifferentOrder.map(referenceFor))).toEqual(
      new Set(firstExecution.map(referenceFor)),
    );
  });
});
// diag: trivial no-op comment to trigger a real CI run and confirm
// whether the local "export not found" bun-test failure for this file
// is sandbox-specific or a genuine issue. Safe to remove/close without
// merging once confirmed either way.
