export {
  type GatewayConfig,
  type GatewayOptions,
  type GatewayProtocol,
  resolveGatewayProtocol,
  type ProviderOptionsByProvider,
  type SharedProviderModelId,
  createInertPlaceholderModel,
  isGeminiModelId,
  sharedProvider,
  gateway,
} from "./models";
export type {
  AgentModelSelection,
  AgentSandboxContext,
  OpenAgentCallOptions,
  OpenAgentModelInput,
} from "./open-agent";
export { defaultModel, defaultModelLabel, openAgent } from "./open-agent";
export {
  DEFAULT_AGENT_AUTO_ROUTE_CONFIG,
  decideAutoRouteStep,
  isComplexCodingPrompt,
  isDeepSeekPeakUtcHour,
  resolveDynamicAutoModels,
  selectFlashExecutorModel,
  type AutoRouteCandidateModel,
  type AutoRouteConfig,
  type AutoRouteDecision,
  type AutoRouteDecisionInput,
} from "./lib/auto-route";
export {
  SCALEDOWN_COMPRESS_MIN_CHARS,
  classifyPromptComplexityWithScaleDown,
  getScaleDownApiKey,
  isScaleDownConfigured,
  scaleDownClassify,
  scaleDownCompress,
  scaleDownSummarize,
  type ScaleDownClassifyLabel,
  type ScaleDownClassifyOptions,
  type ScaleDownClassifyResult,
  type ScaleDownCompressOptions,
  type ScaleDownCompressResult,
  type ScaleDownSummarizeOptions,
} from "./lib/scaledown";
// Skills exports
export { discoverSkills, parseSkillFrontmatter } from "./skills/discovery";
export {
  BUILTIN_SKILLS,
  getBuiltinSkillsMetadata,
  seedBuiltinSkills,
} from "./skills/builtin/seed";
export { extractSkillBody, substituteArguments } from "./skills/loader";
export type {
  SkillFrontmatter,
  SkillMetadata,
  SkillOptions,
} from "./skills/types";
export { frontmatterToOptions, skillFrontmatterSchema } from "./skills/types";
// Subagent type exports
export type {
  SubagentMessageMetadata,
  SubagentUIMessage,
} from "./subagents/types";
export type {
  AutomationMemoryContext,
  SubagentBudgetGuard,
  SubagentBudgetPlan,
} from "./types";
export type { BuildSystemPromptOptions } from "./system-prompt";
export { buildSystemPrompt } from "./system-prompt";
export {
  type AskUserQuestionInput,
  type AskUserQuestionOutput,
  type AskUserQuestionToolUIPart,
} from "./tools/ask-user-question";
export type { SkillToolInput } from "./tools/skill";
export { isAllowedWebUrl, isPrivateHost } from "./tools/fetch";
export {
  createSecretRedactor,
  isHostAllowedForSecret,
  isUrlAllowedForSecret,
  resolveSecretRecordTemplates,
  resolveSecretTemplates,
  SecretTemplateError,
  type RuntimeSecret,
  type SecretCatalogEntry,
  type SecretRedactor,
} from "./lib/secret-redactor";
export {
  createMcpToolSet,
  discoverMcpServerTools,
  namespacedMcpToolName,
  type CreateMcpToolSetOptions,
  type McpDiscoveredTool,
  type McpServerConfig,
  type McpToolSetResult,
  type McpConnectionFailure,
} from "./tools/mcp";
// Tool exports
export type {
  TaskPendingToolCall,
  TaskToolOutput,
  TaskToolUIPart,
} from "./tools/task";
export type {
  AgentContext,
  GenerateImageAspectRatio,
  GenerateImageToolContext,
  GenerateImageToolResult,
  GithubApiRequestInput,
  GithubApiResult,
  GithubCliToolResult,
  GithubCommitToolResult,
  GithubRawCliResult,
  GithubToolContext,
  TodoItem,
  TodoStatus,
  VercelApiRequestInput,
  VercelApiResult,
  VercelCliToolResult,
  VercelToolContext,
} from "./types";
export {
  generateImageTool,
  type GenerateImageToolInput,
  type GenerateImageToolOutput,
} from "./tools/generate-image";
export {
  filterToolsForPlanMode,
  hasPlanModeTrigger,
  PLAN_MODE_ALLOWED_SUBAGENTS,
  PLAN_MODE_ALLOWED_TOOL_NAMES,
} from "./tools/plan-mode";
export {
  addLanguageModelUsage,
  collectTaskToolUsage,
  collectTaskToolUsageEvents,
  enrichUsageWithProviderCache,
  extractCachedInputTokens,
  extractCacheWriteTokens,
  extractReportedCacheWriteTokens,
  sumLanguageModelUsage,
} from "./usage";
export {
  TurnSpeedTracker,
  aggregateTurnSpeedFromSteps,
  extractModelDeltaText,
  formatTtft,
  type StepSpeedInput,
  type StepTimingResult,
  type TurnSpeedSummary,
  type TurnSpeedTrackerOptions,
} from "./telemetry/speed-tracker";
export {
  runWithCompactionSink,
  emitCompactionEvent,
} from "./context-management/compaction-telemetry";
export type { CompactionEvent } from "./context-management/compaction-telemetry";
export {
  AUTO_COMPACT_THRESHOLD,
  SYSTEM_AND_TOOLS_OVERHEAD_TOKENS,
  PROTECTED_RECENT_MESSAGES,
  compactMessagesWithStats,
  estimateMessagesTokens,
  maybeCompactMessages,
  selectProtectedRecentStart,
  type CompactionStatsResult,
} from "./context-management/auto-compact";
// Plugins exports
export {
  BUILTIN_PLUGIN_CATALOG,
  PLUGIN_HOOK_EVENTS,
  PLUGIN_SLUG_PATTERN,
  applyPluginHooksToTools,
  createPluginRunner,
  getBuiltinPluginBySlug,
  pluginCategorySchema,
  pluginConfigFieldSchema,
  pluginHookEventSchema,
  pluginManifestSchema,
  pluginRuleSetSchema,
  pluginSlashCommandSchema,
  type EntryPluginRuntimeHooks,
  type PluginAfterToolInput,
  type PluginBeforeToolInput,
  type PluginBeforeToolResult,
  type PluginCategory,
  type PluginConfigField,
  type PluginContextHookInput,
  type PluginContextHookResult,
  type PluginHookEvent,
  type PluginManifest,
  type PluginPermissionInput,
  type PluginPermissionResult,
  type PluginRuleSet,
  type PluginRunner,
  type PluginSlashCommand,
  type ResolvedEntryPlugin,
} from "./plugins";
// Multi-agent team exports
export {
  TeamBoard,
  WORKTREE_ISOLATED_ROLES,
  clearTeamBoard,
  computeExecutionWaves,
  extractMentions,
  findFileOwnershipConflicts,
  formatTeamContextSummary,
  getOrCreateTeamBoard,
  isWorktreeEligibleRole,
  prepareSubagentWorktree,
  rebuildTeamBoardFromMessages,
  type SubagentWorktree,
  type TeamBoardEntry,
  type TeamBoardEntryKind,
  type TeamBoardSnapshot,
  type TeamExecutionWave,
  type TeamFileConflict,
  type TeamTaskStatus,
  type TeamWorkItem,
  type WorktreeCleanupResult,
  type WorktreeDiffSummary,
} from "./team";
export type {
  TeamBoardToolInput,
  TeamBoardToolOutput,
  TeamBoardToolUIPart,
} from "./tools/team";
export {
  SUBAGENT_REGISTRY,
  SUBAGENT_TYPES,
  type SubagentType,
} from "./subagents/registry";
